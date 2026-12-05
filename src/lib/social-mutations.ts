import type { Sql } from "@/lib/db";
import { getSql } from "@/lib/db";
import { getSocialSql, withSocialTransaction } from "@/lib/social-db";
import {
  recordSocialOutboxEvent,
  dispatchSocialOutboxEventImmediately,
} from "@/lib/social-outbox";
import {
  getBlockedUserIds,
  socialCountFollowers,
  socialIsFollowing,
  socialHasPendingRequest,
} from "@/lib/social-queries";

export interface FollowMutationResult {
  status: "none" | "following" | "requested";
  following: boolean;
  hasPendingRequest: boolean;
  followersCount: number;
  message?: string;
}

/**
 * Execute follow user or request follow if target profile is private.
 * Enforces:
 * 1. Auth check in CORE
 * 2. Block checks in CORE (user_block)
 * 3. Target profile privacy & permissions in CORE (profile)
 * 4. Atomic relationship + outbox event in SOCIAL (user_follow / user_follow_request)
 * 5. Outbox event dispatched to CORE
 */
export async function socialFollowUser(params: {
  viewerId: string;
  targetUserId: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<FollowMutationResult> {
  const viewerId = params.viewerId.trim();
  const targetId = params.targetUserId.trim();

  if (!viewerId) {
    throw new Error("É necessário estar autenticado para seguir usuários.");
  }
  if (!targetId || viewerId === targetId) {
    throw new Error("Você não pode seguir a si próprio.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  // 1. Check target user existence and permissions in CORE
  const targetRows = await coreSql<{
    id: string;
    accountType: string | null;
    allowFollowers: boolean | null;
  }>`
    SELECT
      u."id",
      p."accountType",
      p."allowFollowers"
    FROM "user" u
    LEFT JOIN "profile" p ON p."userId" = u."id"
    WHERE u."id" = ${targetId}
    LIMIT 1
  `;

  const targetUser = targetRows[0];
  if (!targetUser) {
    throw new Error("Usuário alvo não encontrado.");
  }

  // 2. Check blocks in CORE
  const blockRows = await coreSql<{ count: string }>`
    SELECT count(*)::text AS count
    FROM "user_block"
    WHERE ("blockerId" = ${viewerId} AND "blockedId" = ${targetId})
       OR ("blockerId" = ${targetId} AND "blockedId" = ${viewerId})
    LIMIT 1
  `;
  if (Number(blockRows[0]?.count ?? "0") > 0) {
    throw new Error("Não é possível interagir com este perfil devido a um bloqueio.");
  }

  // 3. Check allowFollowers in CORE
  const allowFollowers = targetUser.allowFollowers ?? true;
  if (!allowFollowers) {
    throw new Error("Este usuário não está aceitando novos seguidores.");
  }

  // 4. Check if already following in SOCIAL
  const isAlreadyFollowing = await socialIsFollowing(socialSql, viewerId, targetId);
  const targetBlockedSet = await getBlockedUserIds(coreSql, targetId);

  if (isAlreadyFollowing) {
    const followersCount = await socialCountFollowers(
      socialSql,
      targetId,
      Array.from(targetBlockedSet),
    );
    return {
      status: "following",
      following: true,
      hasPendingRequest: false,
      followersCount,
      message: "Você já está seguindo este usuário.",
    };
  }

  // Fetch actor's display name from CORE for notification payload
  const actorRow = await coreSql<{ name: string | null }>`
    SELECT coalesce(p."displayName", p."nick", u."name", 'Usuário') AS name
    FROM "user" u
    LEFT JOIN "profile" p ON p."userId" = u."id"
    WHERE u."id" = ${viewerId}
    LIMIT 1
  `;
  const actorName = actorRow[0]?.name || "Usuário";
  const isPrivate = targetUser.accountType === "private";

  let outboxEventId: string | null = null;

  if (params.socialSqlOverride) {
    // Test mode / custom sql transaction runner
    if (isPrivate) {
      await socialSql`
        INSERT INTO "user_follow_request" ("requesterId", "targetId", "status", "createdAt", "updatedAt")
        VALUES (${viewerId}, ${targetId}, 'pending', NOW(), NOW())
        ON CONFLICT ("requesterId", "targetId")
        DO UPDATE SET "status" = 'pending', "updatedAt" = NOW()
      `;
      const outbox = await recordSocialOutboxEvent(socialSql, {
        eventType: "follow_request",
        actorId: viewerId,
        targetUserId: targetId,
        payload: { actorName },
      });
      outboxEventId = outbox.id;
    } else {
      await socialSql`
        INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
        VALUES (${viewerId}, ${targetId}, NOW())
        ON CONFLICT ("followerId", "followingId") DO NOTHING
      `;
      await socialSql`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${viewerId} AND "targetId" = ${targetId}
      `;
      const outbox = await recordSocialOutboxEvent(socialSql, {
        eventType: "new_follower",
        actorId: viewerId,
        targetUserId: targetId,
        payload: { actorName },
      });
      outboxEventId = outbox.id;
    }
  } else {
    // Production mode using withSocialTransaction
    outboxEventId = await withSocialTransaction(async (tx) => {
      if (isPrivate) {
        await tx`
          INSERT INTO "user_follow_request" ("requesterId", "targetId", "status", "createdAt", "updatedAt")
          VALUES (${viewerId}, ${targetId}, 'pending', NOW(), NOW())
          ON CONFLICT ("requesterId", "targetId")
          DO UPDATE SET "status" = 'pending', "updatedAt" = NOW()
        `;
        const outbox = await recordSocialOutboxEvent(tx, {
          eventType: "follow_request",
          actorId: viewerId,
          targetUserId: targetId,
          payload: { actorName },
        });
        return outbox.id;
      } else {
        await tx`
          INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
          VALUES (${viewerId}, ${targetId}, NOW())
          ON CONFLICT ("followerId", "followingId") DO NOTHING
        `;
        await tx`
          DELETE FROM "user_follow_request"
          WHERE "requesterId" = ${viewerId} AND "targetId" = ${targetId}
        `;
        const outbox = await recordSocialOutboxEvent(tx, {
          eventType: "new_follower",
          actorId: viewerId,
          targetUserId: targetId,
          payload: { actorName },
        });
        return outbox.id;
      }
    });
  }

  // Attempt non-blocking immediate dispatch to CORE
  if (outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal: background cron will dispatch
    }
  }

  const followersCount = await socialCountFollowers(
    socialSql,
    targetId,
    Array.from(targetBlockedSet),
  );

  if (isPrivate) {
    return {
      status: "requested",
      following: false,
      hasPendingRequest: true,
      followersCount,
      message: "Solicitação para seguir enviada com sucesso.",
    };
  }

  return {
    status: "following",
    following: true,
    hasPendingRequest: false,
    followersCount,
    message: "Agora você está seguindo este usuário.",
  };
}

/**
 * Unfollow user in SOCIAL and record outbox event.
 */
export async function socialUnfollowUser(params: {
  viewerId: string;
  targetUserId: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<FollowMutationResult> {
  const viewerId = params.viewerId.trim();
  const targetId = params.targetUserId.trim();

  if (!viewerId || !targetId || viewerId === targetId) {
    throw new Error("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  let outboxEventId: string | null = null;

  if (params.socialSqlOverride) {
    await socialSql`
      DELETE FROM "user_follow"
      WHERE "followerId" = ${viewerId} AND "followingId" = ${targetId}
    `;
    await socialSql`
      DELETE FROM "user_follow_request"
      WHERE "requesterId" = ${viewerId} AND "targetId" = ${targetId}
    `;
    const outbox = await recordSocialOutboxEvent(socialSql, {
      eventType: "unfollow",
      actorId: viewerId,
      targetUserId: targetId,
    });
    outboxEventId = outbox.id;
  } else {
    outboxEventId = await withSocialTransaction(async (tx) => {
      await tx`
        DELETE FROM "user_follow"
        WHERE "followerId" = ${viewerId} AND "followingId" = ${targetId}
      `;
      await tx`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${viewerId} AND "targetId" = ${targetId}
      `;
      const outbox = await recordSocialOutboxEvent(tx, {
        eventType: "unfollow",
        actorId: viewerId,
        targetUserId: targetId,
      });
      return outbox.id;
    });
  }

  // Attempt non-blocking immediate dispatch to clean up CORE notifications
  if (outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  // Clean up CORE notification immediately as an extra fail-safe
  try {
    await coreSql`
      DELETE FROM "notification"
      WHERE "userId" = ${targetId}
        AND "actorId" = ${viewerId}
        AND "type" IN ('new_follower', 'follow_accept')
    `;
  } catch {
    // Non-fatal
  }

  const targetBlockedSet = await getBlockedUserIds(coreSql, targetId);
  const followersCount = await socialCountFollowers(
    socialSql,
    targetId,
    Array.from(targetBlockedSet),
  );

  return {
    status: "none",
    following: false,
    hasPendingRequest: false,
    followersCount,
    message: "Você deixou de seguir este usuário.",
  };
}

/**
 * Cancel pending follow request in SOCIAL.
 */
export async function socialCancelFollowRequest(params: {
  viewerId: string;
  targetUserId: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<FollowMutationResult> {
  const viewerId = params.viewerId.trim();
  const targetId = params.targetUserId.trim();

  if (!viewerId || !targetId || viewerId === targetId) {
    throw new Error("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  let outboxEventId: string | null = null;

  if (params.socialSqlOverride) {
    const deleted = await socialSql<{ requesterId: string }>`
      DELETE FROM "user_follow_request"
      WHERE "requesterId" = ${viewerId}
        AND "targetId" = ${targetId}
        AND "status" = 'pending'
      RETURNING "requesterId"
    `;
    if (deleted.length === 0) {
      throw new Error("Nenhuma solicitação pendente encontrada para cancelar.");
    }
    const outbox = await recordSocialOutboxEvent(socialSql, {
      eventType: "cancel_request",
      actorId: viewerId,
      targetUserId: targetId,
    });
    outboxEventId = outbox.id;
  } else {
    outboxEventId = await withSocialTransaction(async (tx) => {
      const deleted = await tx<{ requesterId: string }>`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${viewerId}
          AND "targetId" = ${targetId}
          AND "status" = 'pending'
        RETURNING "requesterId"
      `;
      if (deleted.length === 0) {
        throw new Error("Nenhuma solicitação pendente encontrada para cancelar.");
      }
      const outbox = await recordSocialOutboxEvent(tx, {
        eventType: "cancel_request",
        actorId: viewerId,
        targetUserId: targetId,
      });
      return outbox.id;
    });
  }

  if (outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  try {
    await coreSql`
      DELETE FROM "notification"
      WHERE "userId" = ${targetId}
        AND "actorId" = ${viewerId}
        AND "type" = 'follow_request'
    `;
  } catch {
    // Non-fatal
  }

  const targetBlockedSet = await getBlockedUserIds(coreSql, targetId);
  const followersCount = await socialCountFollowers(
    socialSql,
    targetId,
    Array.from(targetBlockedSet),
  );

  return {
    status: "none",
    following: false,
    hasPendingRequest: false,
    followersCount,
    message: "Solicitação cancelada com sucesso.",
  };
}

/**
 * Accept received follow request in SOCIAL.
 */
export async function socialAcceptFollowRequest(params: {
  ownerId: string;
  requesterId: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<{ success: boolean; message: string }> {
  const ownerId = params.ownerId.trim();
  const requesterId = params.requesterId.trim();

  if (!ownerId || !requesterId || ownerId === requesterId) {
    throw new Error("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  // Check blocks in CORE
  const blockRows = await coreSql<{ count: string }>`
    SELECT count(*)::text AS count
    FROM "user_block"
    WHERE ("blockerId" = ${ownerId} AND "blockedId" = ${requesterId})
       OR ("blockerId" = ${requesterId} AND "blockedId" = ${ownerId})
    LIMIT 1
  `;
  if (Number(blockRows[0]?.count ?? "0") > 0) {
    throw new Error("Não é possível aceitar solicitação de um usuário bloqueado.");
  }

  // Get owner name for notification
  const ownerRow = await coreSql<{ name: string | null }>`
    SELECT coalesce(p."displayName", p."nick", u."name", 'Usuário') AS name
    FROM "user" u
    LEFT JOIN "profile" p ON p."userId" = u."id"
    WHERE u."id" = ${ownerId}
    LIMIT 1
  `;
  const ownerName = ownerRow[0]?.name || "Usuário";

  let outboxEventId: string | null = null;

  if (params.socialSqlOverride) {
    const req = await socialSql<{ requesterId: string }>`
      SELECT "requesterId" FROM "user_follow_request"
      WHERE "requesterId" = ${requesterId} AND "targetId" = ${ownerId} AND "status" = 'pending'
      LIMIT 1
    `;
    if (req.length === 0) {
      throw new Error("Solicitação pendente não encontrada.");
    }
    await socialSql`
      INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
      VALUES (${requesterId}, ${ownerId}, NOW())
      ON CONFLICT ("followerId", "followingId") DO NOTHING
    `;
    await socialSql`
      DELETE FROM "user_follow_request"
      WHERE "requesterId" = ${requesterId} AND "targetId" = ${ownerId}
    `;
    const outbox = await recordSocialOutboxEvent(socialSql, {
      eventType: "follow_accept",
      actorId: ownerId,
      targetUserId: requesterId,
      payload: { actorName: ownerName },
    });
    outboxEventId = outbox.id;
  } else {
    outboxEventId = await withSocialTransaction(async (tx) => {
      const req = await tx<{ requesterId: string }>`
        SELECT "requesterId" FROM "user_follow_request"
        WHERE "requesterId" = ${requesterId} AND "targetId" = ${ownerId} AND "status" = 'pending'
        LIMIT 1
      `;
      if (req.length === 0) {
        throw new Error("Solicitação pendente não encontrada.");
      }
      await tx`
        INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
        VALUES (${requesterId}, ${ownerId}, NOW())
        ON CONFLICT ("followerId", "followingId") DO NOTHING
      `;
      await tx`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${requesterId} AND "targetId" = ${ownerId}
      `;
      const outbox = await recordSocialOutboxEvent(tx, {
        eventType: "follow_accept",
        actorId: ownerId,
        targetUserId: requesterId,
        payload: { actorName: ownerName },
      });
      return outbox.id;
    });
  }

  if (outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  // Clean up pending follow_request notification in CORE
  try {
    await coreSql`
      DELETE FROM "notification"
      WHERE "userId" = ${ownerId}
        AND "actorId" = ${requesterId}
        AND "type" = 'follow_request'
    `;
  } catch {
    // Non-fatal
  }

  return {
    success: true,
    message: "Solicitação aceita com sucesso.",
  };
}

/**
 * Reject received follow request in SOCIAL.
 */
export async function socialRejectFollowRequest(params: {
  ownerId: string;
  requesterId: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<{ success: boolean; message: string }> {
  const ownerId = params.ownerId.trim();
  const requesterId = params.requesterId.trim();

  if (!ownerId || !requesterId || ownerId === requesterId) {
    throw new Error("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  let outboxEventId: string | null = null;

  if (params.socialSqlOverride) {
    const req = await socialSql<{ requesterId: string }>`
      SELECT "requesterId" FROM "user_follow_request"
      WHERE "requesterId" = ${requesterId} AND "targetId" = ${ownerId} AND "status" = 'pending'
      LIMIT 1
    `;
    if (req.length === 0) {
      throw new Error("Solicitação pendente não encontrada.");
    }
    await socialSql`
      DELETE FROM "user_follow_request"
      WHERE "requesterId" = ${requesterId} AND "targetId" = ${ownerId}
    `;
    const outbox = await recordSocialOutboxEvent(socialSql, {
      eventType: "follow_request_rejected",
      actorId: ownerId,
      targetUserId: requesterId,
    });
    outboxEventId = outbox.id;
  } else {
    outboxEventId = await withSocialTransaction(async (tx) => {
      const req = await tx<{ requesterId: string }>`
        SELECT "requesterId" FROM "user_follow_request"
        WHERE "requesterId" = ${requesterId} AND "targetId" = ${ownerId} AND "status" = 'pending'
        LIMIT 1
      `;
      if (req.length === 0) {
        throw new Error("Solicitação pendente não encontrada.");
      }
      await tx`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${requesterId} AND "targetId" = ${ownerId}
      `;
      const outbox = await recordSocialOutboxEvent(tx, {
        eventType: "follow_request_rejected",
        actorId: ownerId,
        targetUserId: requesterId,
      });
      return outbox.id;
    });
  }

  if (outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  try {
    await coreSql`
      DELETE FROM "notification"
      WHERE "userId" = ${ownerId}
        AND "actorId" = ${requesterId}
        AND "type" = 'follow_request'
    `;
  } catch {
    // Non-fatal
  }

  return {
    success: true,
    message: "Solicitação recusada.",
  };
}

/**
 * Remove follower from own follower list in SOCIAL.
 */
export async function socialRemoveFollower(params: {
  ownerId: string;
  followerId: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<{ success: boolean; removed: boolean; message: string }> {
  const ownerId = params.ownerId.trim();
  const followerId = params.followerId.trim();

  if (!ownerId || !followerId || ownerId === followerId) {
    throw new Error("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  let outboxEventId: string | null = null;
  let removed = false;

  if (params.socialSqlOverride) {
    const deleted = await socialSql<{ followerId: string }>`
      DELETE FROM "user_follow"
      WHERE "followerId" = ${followerId} AND "followingId" = ${ownerId}
      RETURNING "followerId"
    `;
    removed = deleted.length > 0;
    if (removed) {
      const outbox = await recordSocialOutboxEvent(socialSql, {
        eventType: "unfollow",
        actorId: followerId,
        targetUserId: ownerId,
      });
      outboxEventId = outbox.id;
    }
  } else {
    outboxEventId = await withSocialTransaction(async (tx) => {
      const deleted = await tx<{ followerId: string }>`
        DELETE FROM "user_follow"
        WHERE "followerId" = ${followerId} AND "followingId" = ${ownerId}
        RETURNING "followerId"
      `;
      removed = deleted.length > 0;
      if (removed) {
        const outbox = await recordSocialOutboxEvent(tx, {
          eventType: "unfollow",
          actorId: followerId,
          targetUserId: ownerId,
        });
        return outbox.id;
      }
      return null;
    });
  }

  if (outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  try {
    await coreSql`
      DELETE FROM "notification"
      WHERE "userId" = ${ownerId}
        AND "actorId" = ${followerId}
        AND "type" = 'new_follower'
    `;
  } catch {
    // Non-fatal
  }

  return {
    success: true,
    removed,
    message: "Seguidor removido com sucesso.",
  };
}

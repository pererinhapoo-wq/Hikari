import type { Sql } from "@/lib/db";
import { getSql } from "@/lib/db";
import {
  assertTransactionalSocialOverride,
  getSocialSql,
  withSocialTransaction,
} from "@/lib/social-db";
import {
  findExistingSocialOutboxEventOrThrowConflict,
  recordSocialOutboxEvent,
  dispatchSocialOutboxEventImmediately,
  SocialOutboxConflictError,
} from "@/lib/social-outbox";
import { validateSocialOperationId } from "@/lib/social-operation-id";
import {
  getBlockedUserIds,
  socialCountFollowers,
  socialIsFollowing,
} from "@/lib/social-queries";

export class SocialMutationError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "SocialMutationError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class SocialBadRequestError extends SocialMutationError {
  constructor(message: string, code = "INVALID_INPUT") {
    super(400, code, message);
    this.name = "SocialBadRequestError";
  }
}

export class SocialUnauthorizedError extends SocialMutationError {
  constructor(message: string, code = "UNAUTHENTICATED") {
    super(401, code, message);
    this.name = "SocialUnauthorizedError";
  }
}

export class SocialForbiddenError extends SocialMutationError {
  constructor(message: string, code = "FORBIDDEN") {
    super(403, code, message);
    this.name = "SocialForbiddenError";
  }
}

export class SocialNotFoundError extends SocialMutationError {
  constructor(message: string, code = "NOT_FOUND") {
    super(404, code, message);
    this.name = "SocialNotFoundError";
  }
}

export class SocialSemanticError extends SocialMutationError {
  constructor(message: string, code = "SEMANTICALLY_INVALID") {
    super(422, code, message);
    this.name = "SocialSemanticError";
  }
}

export interface FollowMutationResult {
  status: "none" | "following" | "requested";
  following: boolean;
  hasPendingRequest: boolean;
  followersCount: number;
  replayed?: boolean;
  message?: string;
}

export interface BlockFollowRequestCleanupResult {
  outgoingCancelled: boolean;
  incomingRejected: boolean;
  outboxEventIds: string[];
  replayed?: boolean;
}

export type SocialMutationOperationKind =
  | "follow_public"
  | "follow_private"
  | "unfollow_relationship"
  | "unfollow_cancel_request"
  | "cancel_request"
  | "accept_request"
  | "reject_request"
  | "remove_follower"
  | "block_cancel_request"
  | "block_reject_request";

const ALL_SOCIAL_MUTATION_OPERATIONS = new Set<SocialMutationOperationKind>([
  "follow_public",
  "follow_private",
  "unfollow_relationship",
  "unfollow_cancel_request",
  "cancel_request",
  "accept_request",
  "reject_request",
  "remove_follower",
  "block_cancel_request",
  "block_reject_request",
]);

export interface ParsedSocialOperationDedupKey {
  operation: SocialMutationOperationKind;
  callerId: string;
  targetUserId: string;
  operationId: string;
  dedupKey: string;
}

/**
 * Derive a deterministic, transition-scoped `dedupKey` when the caller supplies
 * an explicit `operationId`. Validates strictly via `validateSocialOperationId`
 * without mutating the supplied value. Avoids permanent `(eventType, actorId, targetUserId)`
 * locks so future cycles (follow -> unfollow -> follow) remain valid.
 */
export function buildSocialOperationDedupKey(params: {
  operation: SocialMutationOperationKind;
  actorId: string;
  targetUserId: string;
  operationId?: string;
}): string | undefined {
  const validatedOperationId = validateSocialOperationId(
    params.operationId,
    "operationId",
  );
  if (validatedOperationId === undefined) {
    return undefined;
  }
  return `${params.operation}:${params.actorId.trim()}:${params.targetUserId.trim()}:op:${validatedOperationId}`;
}

export function parseSocialOperationDedupKeyForCaller(
  dedupKey: string,
  callerId: string,
  operationId: string,
): ParsedSocialOperationDedupKey | null {
  const opSuffix = `:op:${operationId}`;
  if (!dedupKey.endsWith(opSuffix)) {
    return null;
  }
  const firstColon = dedupKey.indexOf(":");
  if (firstColon <= 0) {
    return null;
  }
  const operation = dedupKey.slice(0, firstColon) as SocialMutationOperationKind;
  if (!ALL_SOCIAL_MUTATION_OPERATIONS.has(operation)) {
    return null;
  }
  const rest = dedupKey.slice(firstColon + 1, dedupKey.length - opSuffix.length);
  const callerPrefix = `${callerId}:`;
  if (!rest.startsWith(callerPrefix)) {
    return null;
  }
  const targetUserId = rest.slice(callerPrefix.length);
  if (!targetUserId) {
    return null;
  }
  return {
    operation,
    callerId,
    targetUserId,
    operationId,
    dedupKey,
  };
}

/**
 * Nota arquitetural sobre unicidade atômica de `(actorId, operationId)`:
 * - Alternativa 1 (tabela dedicada `social_operation_idempotency` com PK `(actorId, operationId)`):
 *   exige migration remota no Neon SOCIAL (bloqueada nesta etapa) e um `INSERT` adicional em toda mutação.
 * - Alternativa 2 (índice único direto em `social_outbox_events`): inviável isoladamente porque
 *   operações compostas legítimas (`block` com cancel + reject; `unfollow` com relationship + request)
 *   podem registrar até 2 eventos na mesma transação e operações no-op não gravam eventos fantasma.
 * - Alternativa adotada (menor impacto operacional e 100% compatível com o schema `0001`+`0002`):
 *   lock transacional `pg_advisory_xact_lock(hashtext('social_op_actor:' || callerId), hashtext(operationId))`
 *   combinado com verificação dentro da própria transação em `social_outbox_events`.
 *   Futura migration pode opcionalmente acrescentar `social_operation_idempotency ("actorId", "operationId")`
 *   para reivindicar também operações no-op sequenciais entre transações distintas.
 */
export async function acquireSocialOperationAdvisoryLock(
  tx: Sql,
  callerId: string,
  operationId?: string,
): Promise<void> {
  if (operationId === undefined) {
    return;
  }
  const lockScope = `social_op_actor:${callerId.trim()}`;
  await tx`
    SELECT pg_advisory_xact_lock(
      hashtext(${lockScope}),
      hashtext(${operationId})
    )
  `;
}

export interface CallerOperationMatch {
  parsed: ParsedSocialOperationDedupKey;
  event: Awaited<ReturnType<typeof findExistingSocialOutboxEventOrThrowConflict>> & {};
}

export async function findCallerSocialOperationsByOperationIdInTx(
  tx: Sql,
  callerId: string,
  operationId: string,
): Promise<{ parsed: ParsedSocialOperationDedupKey; dedupKey: string }[]> {
  const cleanCallerId = callerId.trim();
  const pattern = `%:op:${operationId}`;
  const rows = await tx<{ dedupKey: string }>`
    SELECT "dedupKey"
    FROM "social_outbox_events"
    WHERE "dedupKey" LIKE ${pattern}
  `;

  const matches: { parsed: ParsedSocialOperationDedupKey; dedupKey: string }[] = [];
  for (const row of rows) {
    const parsed = parseSocialOperationDedupKeyForCaller(
      row.dedupKey,
      cleanCallerId,
      operationId,
    );
    if (parsed) {
      matches.push({ parsed, dedupKey: row.dedupKey });
    }
  }
  return matches;
}

async function assertNoConflictingSocialOperationInTx(
  tx: Sql,
  params: {
    callerId: string;
    targetUserId: string;
    operationId?: string;
    allowedOperations: readonly SocialMutationOperationKind[];
    requestedDedupKey?: string;
  },
): Promise<{ parsed: ParsedSocialOperationDedupKey; dedupKey: string }[]> {
  if (params.operationId === undefined) {
    return [];
  }
  const cleanCallerId = params.callerId.trim();
  const cleanTargetId = params.targetUserId.trim();
  const allowedSet = new Set<SocialMutationOperationKind>(params.allowedOperations);
  const fallbackKey =
    params.requestedDedupKey ??
    `${params.allowedOperations[0]}:${cleanCallerId}:${cleanTargetId}:op:${params.operationId}`;

  const matches = await findCallerSocialOperationsByOperationIdInTx(
    tx,
    cleanCallerId,
    params.operationId,
  );

  for (const match of matches) {
    if (match.parsed.targetUserId !== cleanTargetId) {
      throw new SocialOutboxConflictError(
        fallbackKey,
        "Idempotency-Key já utilizado para outro destinatário.",
      );
    }
    if (!allowedSet.has(match.parsed.operation)) {
      throw new SocialOutboxConflictError(
        fallbackKey,
        "Idempotency-Key já utilizado em uma ação incompatível.",
      );
    }
  }

  return matches;
}

async function executeInSocialTx<T>(
  socialSqlOverride: Sql | undefined,
  existingTx: Sql | undefined,
  fn: (tx: Sql) => Promise<T>,
): Promise<T> {
  if (existingTx) {
    return fn(existingTx);
  }
  return withSocialTransaction(fn, socialSqlOverride);
}

async function readCurrentRelationshipStateInTx(
  tx: Sql,
  followerId: string,
  followingId: string,
): Promise<{ isFollowing: boolean; hasPendingRequest: boolean }> {
  const [followRows, requestRows] = await Promise.all([
    tx<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM "user_follow"
        WHERE "followerId" = ${followerId} AND "followingId" = ${followingId}
      ) AS "exists"
    `,
    tx<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM "user_follow_request"
        WHERE "requesterId" = ${followerId}
          AND "targetId" = ${followingId}
          AND "status" = 'pending'
      ) AS "exists"
    `,
  ]);

  return {
    isFollowing: Boolean(followRows[0]?.exists),
    hasPendingRequest: Boolean(requestRows[0]?.exists),
  };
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
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  _socialTx?: Sql;
}): Promise<FollowMutationResult> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(params.operationId, "operationId");

  const viewerId = params.viewerId.trim();
  const targetId = params.targetUserId.trim();

  if (!viewerId) {
    throw new SocialUnauthorizedError(
      "É necessário estar autenticado para seguir usuários.",
    );
  }
  if (!targetId) {
    throw new SocialBadRequestError("ID do usuário alvo é obrigatório.");
  }
  if (viewerId === targetId) {
    throw new SocialSemanticError("Você não pode seguir a si próprio.");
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
    throw new SocialNotFoundError("Usuário alvo não encontrado.");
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
    throw new SocialForbiddenError(
      "Não é possível interagir com este perfil devido a um bloqueio.",
      "BLOCKED_INTERACTION",
    );
  }

  // 3. Check allowFollowers in CORE
  const allowFollowers = targetUser.allowFollowers ?? true;
  if (!allowFollowers) {
    throw new SocialForbiddenError(
      "Este usuário não está aceitando novos seguidores.",
      "FOLLOWERS_DISABLED",
    );
  }

  // 4. Fast pre-check when not running inside an existing HTTP tx (preserves concurrency barrier testability)
  const preCheckedFollowing = params._socialTx
    ? false
    : await socialIsFollowing(socialSql, viewerId, targetId);
  const targetBlockedSet = await getBlockedUserIds(coreSql, targetId);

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

  const txOutcome = await executeInSocialTx(
    params.socialSqlOverride,
    params._socialTx,
    async (tx) => {
      await acquireSocialOperationAdvisoryLock(tx, viewerId, operationId);

      const requestedDedupKey = buildSocialOperationDedupKey({
        operation: isPrivate ? "follow_private" : "follow_public",
        actorId: viewerId,
        targetUserId: targetId,
        operationId,
      });

      const priorMatches = await assertNoConflictingSocialOperationInTx(tx, {
        callerId: viewerId,
        targetUserId: targetId,
        operationId,
        allowedOperations: ["follow_public", "follow_private"],
        requestedDedupKey,
      });

      const isAlreadyFollowing = preCheckedFollowing
        ? true
        : (await readCurrentRelationshipStateInTx(tx, viewerId, targetId)).isFollowing;

      if (operationId !== undefined && priorMatches.length > 0) {
        const existingMatch = priorMatches[0];
        const expectedEventType =
          existingMatch.parsed.operation === "follow_private"
            ? "follow_request"
            : "new_follower";
        const existing = await findExistingSocialOutboxEventOrThrowConflict(tx, {
          eventType: expectedEventType,
          actorId: viewerId,
          targetUserId: targetId,
          dedupKey: existingMatch.dedupKey,
          payload: { actorName },
        });
        if (existing) {
          const currentState = await readCurrentRelationshipStateInTx(
            tx,
            viewerId,
            targetId,
          );
          return {
            outboxEventId: existing.id,
            replayed: true,
            isPrivate: existingMatch.parsed.operation === "follow_private",
            alreadyFollowingOnly: false,
            currentState,
          };
        }
      }

      if (isAlreadyFollowing) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          viewerId,
          targetId,
        );
        return {
          outboxEventId: null as string | null,
          replayed: false,
          isPrivate,
          alreadyFollowingOnly: true,
          currentState,
        };
      }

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
          dedupKey: requestedDedupKey,
        });
        return {
          outboxEventId: outbox.id,
          replayed: false,
          isPrivate: true,
          alreadyFollowingOnly: false,
          currentState: { isFollowing: false, hasPendingRequest: true },
        };
      }

      const insertedFollows = await tx<{ followerId: string }>`
        INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
        VALUES (${viewerId}, ${targetId}, NOW())
        ON CONFLICT ("followerId", "followingId") DO NOTHING
        RETURNING "followerId"
      `;
      await tx`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${viewerId} AND "targetId" = ${targetId}
      `;
      if (insertedFollows.length === 0) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          viewerId,
          targetId,
        );
        return {
          outboxEventId: null as string | null,
          replayed: false,
          isPrivate: false,
          alreadyFollowingOnly: true,
          currentState,
        };
      }
      const outbox = await recordSocialOutboxEvent(tx, {
        eventType: "new_follower",
        actorId: viewerId,
        targetUserId: targetId,
        payload: { actorName },
        dedupKey: requestedDedupKey,
      });
      return {
        outboxEventId: outbox.id,
        replayed: false,
        isPrivate: false,
        alreadyFollowingOnly: false,
        currentState: { isFollowing: true, hasPendingRequest: false },
      };
    },
  );

  // Attempt non-blocking immediate dispatch to CORE only when transaction has already committed
  const outboxEventId = txOutcome.outboxEventId;
  if (outboxEventId && !params._socialTx) {
    try {
      await dispatchSocialOutboxEventImmediately(outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal: background cron will dispatch
    }
  }

  const countReader = params._socialTx ?? socialSql;
  const followersCount = await socialCountFollowers(
    countReader,
    targetId,
    Array.from(targetBlockedSet),
  );

  if (txOutcome.replayed) {
    const { isFollowing, hasPendingRequest } = txOutcome.currentState;
    const status = isFollowing
      ? "following"
      : hasPendingRequest
        ? "requested"
        : "none";
    const message = isFollowing
      ? "Agora você está seguindo este usuário."
      : hasPendingRequest
        ? "Solicitação para seguir enviada com sucesso."
        : "Operação já processada anteriormente; estado atual mantido.";
    return {
      status,
      following: isFollowing,
      hasPendingRequest,
      followersCount,
      replayed: true,
      message,
    };
  }

  if (txOutcome.alreadyFollowingOnly) {
    return {
      status: "following",
      following: true,
      hasPendingRequest: false,
      followersCount,
      replayed: false,
      message: "Você já está seguindo este usuário.",
    };
  }

  if (txOutcome.isPrivate) {
    return {
      status: "requested",
      following: false,
      hasPendingRequest: true,
      followersCount,
      replayed: false,
      message: "Solicitação para seguir enviada com sucesso.",
    };
  }

  return {
    status: "following",
    following: true,
    hasPendingRequest: false,
    followersCount,
    replayed: false,
    message: "Agora você está seguindo este usuário.",
  };
}

/**
 * Unfollow user in SOCIAL and record outbox event atomically.
 */
export async function socialUnfollowUser(params: {
  viewerId: string;
  targetUserId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  _socialTx?: Sql;
}): Promise<FollowMutationResult> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(params.operationId, "operationId");

  const viewerId = params.viewerId.trim();
  const targetId = params.targetUserId.trim();

  if (!viewerId || !targetId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (viewerId === targetId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const txResult = await executeInSocialTx(
    params.socialSqlOverride,
    params._socialTx,
    async (tx) => {
      await acquireSocialOperationAdvisoryLock(tx, viewerId, operationId);

      const unfollowDedupKey = buildSocialOperationDedupKey({
        operation: "unfollow_relationship",
        actorId: viewerId,
        targetUserId: targetId,
        operationId,
      });

      await assertNoConflictingSocialOperationInTx(tx, {
        callerId: viewerId,
        targetUserId: targetId,
        operationId,
        allowedOperations: ["unfollow_relationship", "unfollow_cancel_request"],
        requestedDedupKey: unfollowDedupKey,
      });

      const ids: string[] = [];
      let replayed = false;

      const existingUnfollow = unfollowDedupKey
        ? await findExistingSocialOutboxEventOrThrowConflict(tx, {
            eventType: "unfollow",
            actorId: viewerId,
            targetUserId: targetId,
            dedupKey: unfollowDedupKey,
            payload: {},
          })
        : null;

      if (existingUnfollow) {
        ids.push(existingUnfollow.id);
        replayed = true;
      } else {
        const deletedFollows = await tx<{ followerId: string }>`
          DELETE FROM "user_follow"
          WHERE "followerId" = ${viewerId} AND "followingId" = ${targetId}
          RETURNING "followerId"
        `;
        if (deletedFollows.length > 0) {
          const outbox = await recordSocialOutboxEvent(tx, {
            eventType: "unfollow",
            actorId: viewerId,
            targetUserId: targetId,
            dedupKey: unfollowDedupKey,
          });
          ids.push(outbox.id);
        }
      }

      const cancelDedupKey = buildSocialOperationDedupKey({
        operation: "unfollow_cancel_request",
        actorId: viewerId,
        targetUserId: targetId,
        operationId,
      });
      const existingCancel = cancelDedupKey
        ? await findExistingSocialOutboxEventOrThrowConflict(tx, {
            eventType: "cancel_request",
            actorId: viewerId,
            targetUserId: targetId,
            dedupKey: cancelDedupKey,
            payload: {},
          })
        : null;

      if (existingCancel) {
        ids.push(existingCancel.id);
        replayed = true;
      } else {
        const deletedRequests = await tx<{ requesterId: string }>`
          DELETE FROM "user_follow_request"
          WHERE "requesterId" = ${viewerId}
            AND "targetId" = ${targetId}
            AND "status" = 'pending'
          RETURNING "requesterId"
        `;
        if (deletedRequests.length > 0) {
          const outbox = await recordSocialOutboxEvent(tx, {
            eventType: "cancel_request",
            actorId: viewerId,
            targetUserId: targetId,
            dedupKey: cancelDedupKey,
          });
          ids.push(outbox.id);
        }
      }

      const currentState = replayed
        ? await readCurrentRelationshipStateInTx(tx, viewerId, targetId)
        : { isFollowing: false, hasPendingRequest: false };

      return { ids, replayed, currentState };
    },
  );

  // Attempt non-blocking immediate dispatch to clean up CORE notifications after commit
  if (!params._socialTx) {
    for (const outboxEventId of txResult.ids) {
      try {
        await dispatchSocialOutboxEventImmediately(outboxEventId, {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });
      } catch {
        // Non-fatal
      }
    }

    // Clean up CORE notification immediately as an extra fail-safe only on fresh execution
    if (!txResult.replayed) {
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
    }
  }

  const targetBlockedSet = await getBlockedUserIds(coreSql, targetId);
  const countReader = params._socialTx ?? socialSql;
  const followersCount = await socialCountFollowers(
    countReader,
    targetId,
    Array.from(targetBlockedSet),
  );

  if (txResult.replayed) {
    const { isFollowing, hasPendingRequest } = txResult.currentState;
    const status = isFollowing
      ? "following"
      : hasPendingRequest
        ? "requested"
        : "none";
    return {
      status,
      following: isFollowing,
      hasPendingRequest,
      followersCount,
      replayed: true,
      message:
        isFollowing || hasPendingRequest
          ? "Operação já processada anteriormente; estado atual mantido."
          : "Você deixou de seguir este usuário.",
    };
  }

  return {
    status: "none",
    following: false,
    hasPendingRequest: false,
    followersCount,
    replayed: false,
    message: "Você deixou de seguir este usuário.",
  };
}

/**
 * Cancel pending follow request in SOCIAL atomically.
 */
export async function socialCancelFollowRequest(params: {
  viewerId: string;
  targetUserId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  _socialTx?: Sql;
}): Promise<FollowMutationResult> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(params.operationId, "operationId");

  const viewerId = params.viewerId.trim();
  const targetId = params.targetUserId.trim();

  if (!viewerId || !targetId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (viewerId === targetId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const txResult = await executeInSocialTx(
    params.socialSqlOverride,
    params._socialTx,
    async (tx) => {
      await acquireSocialOperationAdvisoryLock(tx, viewerId, operationId);

      const dedupKey = buildSocialOperationDedupKey({
        operation: "cancel_request",
        actorId: viewerId,
        targetUserId: targetId,
        operationId,
      });

      await assertNoConflictingSocialOperationInTx(tx, {
        callerId: viewerId,
        targetUserId: targetId,
        operationId,
        allowedOperations: ["cancel_request"],
        requestedDedupKey: dedupKey,
      });

      if (dedupKey) {
        const existing = await findExistingSocialOutboxEventOrThrowConflict(tx, {
          eventType: "cancel_request",
          actorId: viewerId,
          targetUserId: targetId,
          dedupKey,
          payload: {},
        });
        if (existing) {
          const currentState = await readCurrentRelationshipStateInTx(
            tx,
            viewerId,
            targetId,
          );
          return { outboxEventId: existing.id, replayed: true, currentState };
        }
      }

      const deleted = await tx<{ requesterId: string }>`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${viewerId}
          AND "targetId" = ${targetId}
          AND "status" = 'pending'
        RETURNING "requesterId"
      `;
      if (deleted.length === 0) {
        throw new SocialNotFoundError(
          "Nenhuma solicitação pendente encontrada para cancelar.",
        );
      }
      const outbox = await recordSocialOutboxEvent(tx, {
        eventType: "cancel_request",
        actorId: viewerId,
        targetUserId: targetId,
        dedupKey,
      });
      return {
        outboxEventId: outbox.id,
        replayed: false,
        currentState: { isFollowing: false, hasPendingRequest: false },
      };
    },
  );

  if (txResult.outboxEventId && !params._socialTx) {
    try {
      await dispatchSocialOutboxEventImmediately(txResult.outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  if (!txResult.replayed && !params._socialTx) {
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
  }

  const targetBlockedSet = await getBlockedUserIds(coreSql, targetId);
  const countReader = params._socialTx ?? socialSql;
  const followersCount = await socialCountFollowers(
    countReader,
    targetId,
    Array.from(targetBlockedSet),
  );

  if (txResult.replayed) {
    const { isFollowing, hasPendingRequest } = txResult.currentState;
    const status = isFollowing
      ? "following"
      : hasPendingRequest
        ? "requested"
        : "none";
    return {
      status,
      following: isFollowing,
      hasPendingRequest,
      followersCount,
      replayed: true,
      message:
        isFollowing || hasPendingRequest
          ? "Operação já processada anteriormente; estado atual mantido."
          : "Solicitação cancelada com sucesso.",
    };
  }

  return {
    status: "none",
    following: false,
    hasPendingRequest: false,
    followersCount,
    replayed: false,
    message: "Solicitação cancelada com sucesso.",
  };
}

/**
 * Accept received follow request in SOCIAL atomically.
 */
export async function socialAcceptFollowRequest(params: {
  ownerId: string;
  requesterId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<{
  success: boolean;
  message: string;
  replayed?: boolean;
  following?: boolean;
  hasPendingRequest?: boolean;
}> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(params.operationId, "operationId");

  const ownerId = params.ownerId.trim();
  const requesterId = params.requesterId.trim();

  if (!ownerId || !requesterId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (ownerId === requesterId) {
    throw new SocialSemanticError("Operação inválida.");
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
    throw new SocialForbiddenError(
      "Não é possível aceitar solicitação de um usuário bloqueado.",
      "BLOCKED_INTERACTION",
    );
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

  const txResult = await withSocialTransaction(async (tx) => {
    await acquireSocialOperationAdvisoryLock(tx, ownerId, operationId);

    const dedupKey = buildSocialOperationDedupKey({
      operation: "accept_request",
      actorId: ownerId,
      targetUserId: requesterId,
      operationId,
    });

    await assertNoConflictingSocialOperationInTx(tx, {
      callerId: ownerId,
      targetUserId: requesterId,
      operationId,
      allowedOperations: ["accept_request"],
      requestedDedupKey: dedupKey,
    });

    if (dedupKey) {
      const existing = await findExistingSocialOutboxEventOrThrowConflict(tx, {
        eventType: "follow_accept",
        actorId: ownerId,
        targetUserId: requesterId,
        dedupKey,
        payload: { actorName: ownerName },
      });
      if (existing) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          requesterId,
          ownerId,
        );
        return {
          outboxEventId: existing.id,
          replayed: true,
          currentState,
        };
      }
    }

    const deleted = await tx<{ requesterId: string }>`
      DELETE FROM "user_follow_request"
      WHERE "requesterId" = ${requesterId}
        AND "targetId" = ${ownerId}
        AND "status" = 'pending'
      RETURNING "requesterId"
    `;
    if (deleted.length === 0) {
      throw new SocialNotFoundError("Solicitação pendente não encontrada.");
    }
    await tx`
      INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
      VALUES (${requesterId}, ${ownerId}, NOW())
      ON CONFLICT ("followerId", "followingId") DO NOTHING
    `;
    const outbox = await recordSocialOutboxEvent(tx, {
      eventType: "follow_accept",
      actorId: ownerId,
      targetUserId: requesterId,
      payload: { actorName: ownerName },
      dedupKey,
    });
    return {
      outboxEventId: outbox.id,
      replayed: false,
      currentState: { isFollowing: true, hasPendingRequest: false },
    };
  }, params.socialSqlOverride);

  if (txResult.outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(txResult.outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  // Clean up pending follow_request notification in CORE
  if (!txResult.replayed) {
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
  }

  if (txResult.replayed) {
    const { isFollowing, hasPendingRequest } = txResult.currentState;
    return {
      success: isFollowing,
      replayed: true,
      following: isFollowing,
      hasPendingRequest,
      message: isFollowing
        ? "Solicitação aceita com sucesso."
        : "Solicitação já processada anteriormente, mas o vínculo atual não está mais ativo.",
    };
  }

  return {
    success: true,
    replayed: false,
    following: true,
    hasPendingRequest: false,
    message: "Solicitação aceita com sucesso.",
  };
}

/**
 * Reject received follow request in SOCIAL atomically.
 */
export async function socialRejectFollowRequest(params: {
  ownerId: string;
  requesterId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<{
  success: boolean;
  message: string;
  replayed?: boolean;
  following?: boolean;
  hasPendingRequest?: boolean;
}> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(params.operationId, "operationId");

  const ownerId = params.ownerId.trim();
  const requesterId = params.requesterId.trim();

  if (!ownerId || !requesterId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (ownerId === requesterId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const txResult = await withSocialTransaction(async (tx) => {
    await acquireSocialOperationAdvisoryLock(tx, ownerId, operationId);

    const dedupKey = buildSocialOperationDedupKey({
      operation: "reject_request",
      actorId: ownerId,
      targetUserId: requesterId,
      operationId,
    });

    await assertNoConflictingSocialOperationInTx(tx, {
      callerId: ownerId,
      targetUserId: requesterId,
      operationId,
      allowedOperations: ["reject_request"],
      requestedDedupKey: dedupKey,
    });

    if (dedupKey) {
      const existing = await findExistingSocialOutboxEventOrThrowConflict(tx, {
        eventType: "follow_request_rejected",
        actorId: ownerId,
        targetUserId: requesterId,
        dedupKey,
        payload: {},
      });
      if (existing) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          requesterId,
          ownerId,
        );
        return {
          outboxEventId: existing.id,
          replayed: true,
          currentState,
        };
      }
    }

    const deleted = await tx<{ requesterId: string }>`
      DELETE FROM "user_follow_request"
      WHERE "requesterId" = ${requesterId}
        AND "targetId" = ${ownerId}
        AND "status" = 'pending'
      RETURNING "requesterId"
    `;
    if (deleted.length === 0) {
      throw new SocialNotFoundError("Solicitação pendente não encontrada.");
    }
    const outbox = await recordSocialOutboxEvent(tx, {
      eventType: "follow_request_rejected",
      actorId: ownerId,
      targetUserId: requesterId,
      dedupKey,
    });
    return {
      outboxEventId: outbox.id,
      replayed: false,
      currentState: { isFollowing: false, hasPendingRequest: false },
    };
  }, params.socialSqlOverride);

  if (txResult.outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(txResult.outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  if (!txResult.replayed) {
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
  }

  if (txResult.replayed) {
    const { isFollowing, hasPendingRequest } = txResult.currentState;
    const stillRejected = !isFollowing && !hasPendingRequest;
    return {
      success: stillRejected,
      replayed: true,
      following: isFollowing,
      hasPendingRequest,
      message: stillRejected
        ? "Solicitação recusada."
        : "Solicitação já processada anteriormente; o estado atual foi preservado.",
    };
  }

  return {
    success: true,
    replayed: false,
    following: false,
    hasPendingRequest: false,
    message: "Solicitação recusada.",
  };
}

/**
 * Remove follower from own follower list in SOCIAL atomically.
 */
export async function socialRemoveFollower(params: {
  ownerId: string;
  followerId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<{
  success: boolean;
  removed: boolean;
  message: string;
  replayed?: boolean;
  following?: boolean;
}> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(params.operationId, "operationId");

  const ownerId = params.ownerId.trim();
  const followerId = params.followerId.trim();

  if (!ownerId || !followerId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (ownerId === followerId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const txResult = await withSocialTransaction(async (tx) => {
    await acquireSocialOperationAdvisoryLock(tx, ownerId, operationId);

    const dedupKey = buildSocialOperationDedupKey({
      operation: "remove_follower",
      actorId: ownerId,
      targetUserId: followerId,
      operationId,
    });

    await assertNoConflictingSocialOperationInTx(tx, {
      callerId: ownerId,
      targetUserId: followerId,
      operationId,
      allowedOperations: ["remove_follower"],
      requestedDedupKey: dedupKey,
    });

    if (dedupKey) {
      const existing = await findExistingSocialOutboxEventOrThrowConflict(tx, {
        eventType: "unfollow",
        actorId: followerId,
        targetUserId: ownerId,
        dedupKey,
        payload: {},
      });
      if (existing) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          followerId,
          ownerId,
        );
        return {
          outboxEventId: existing.id,
          replayed: true,
          removed: !currentState.isFollowing,
          isFollowingNow: currentState.isFollowing,
        };
      }
    }

    const deleted = await tx<{ followerId: string }>`
      DELETE FROM "user_follow"
      WHERE "followerId" = ${followerId} AND "followingId" = ${ownerId}
      RETURNING "followerId"
    `;
    const removed = deleted.length > 0;
    if (removed) {
      const outbox = await recordSocialOutboxEvent(tx, {
        eventType: "unfollow",
        actorId: followerId,
        targetUserId: ownerId,
        dedupKey,
      });
      return {
        outboxEventId: outbox.id,
        replayed: false,
        removed: true,
        isFollowingNow: false,
      };
    }
    return {
      outboxEventId: null,
      replayed: false,
      removed: false,
      isFollowingNow: false,
    };
  }, params.socialSqlOverride);

  if (txResult.outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(txResult.outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  if (!txResult.replayed) {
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
  }

  if (txResult.replayed) {
    return {
      success: txResult.removed,
      removed: txResult.removed,
      following: txResult.isFollowingNow,
      replayed: true,
      message: txResult.isFollowingNow
        ? "Remoção anterior já processada; seguidor possui vínculo mais recente ativo."
        : "Seguidor removido com sucesso.",
    };
  }

  return {
    success: true,
    removed: txResult.removed,
    following: false,
    replayed: false,
    message: "Seguidor removido com sucesso.",
  };
}

/**
 * Remove pending follow requests in both directions when blocking a user,
 * executing inside `withSocialTransaction` and recording exact outbox events
 * (`cancel_request` for blocker -> target; `follow_request_rejected` for target -> blocker).
 * Never suppresses errors and never writes phantom events when nothing was deleted.
 */
export async function socialClearFollowRequestsOnBlock(params: {
  blockerId: string;
  targetUserId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<BlockFollowRequestCleanupResult> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(params.operationId, "operationId");

  const blockerId = params.blockerId.trim();
  const targetId = params.targetUserId.trim();

  if (!blockerId || !targetId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (blockerId === targetId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getSql());
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const result = await withSocialTransaction(async (tx) => {
    await acquireSocialOperationAdvisoryLock(tx, blockerId, operationId);

    const outgoingDedupKey = buildSocialOperationDedupKey({
      operation: "block_cancel_request",
      actorId: blockerId,
      targetUserId: targetId,
      operationId,
    });

    await assertNoConflictingSocialOperationInTx(tx, {
      callerId: blockerId,
      targetUserId: targetId,
      operationId,
      allowedOperations: ["block_cancel_request", "block_reject_request"],
      requestedDedupKey: outgoingDedupKey,
    });

    const outboxEventIds: string[] = [];
    let outgoingCancelled = false;
    let incomingRejected = false;
    let replayed = false;

    const existingOutgoing = outgoingDedupKey
      ? await findExistingSocialOutboxEventOrThrowConflict(tx, {
          eventType: "cancel_request",
          actorId: blockerId,
          targetUserId: targetId,
          dedupKey: outgoingDedupKey,
          payload: {},
        })
      : null;

    if (existingOutgoing) {
      replayed = true;
      const currentOutgoing = await readCurrentRelationshipStateInTx(
        tx,
        blockerId,
        targetId,
      );
      outgoingCancelled = !currentOutgoing.hasPendingRequest;
      outboxEventIds.push(existingOutgoing.id);
    } else {
      const deletedOutgoing = await tx<{ requesterId: string }>`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${blockerId}
          AND "targetId" = ${targetId}
          AND "status" = 'pending'
        RETURNING "requesterId"
      `;
      if (deletedOutgoing.length > 0) {
        outgoingCancelled = true;
        const outbox = await recordSocialOutboxEvent(tx, {
          eventType: "cancel_request",
          actorId: blockerId,
          targetUserId: targetId,
          dedupKey: outgoingDedupKey,
        });
        outboxEventIds.push(outbox.id);
      }
    }

    const incomingDedupKey = buildSocialOperationDedupKey({
      operation: "block_reject_request",
      actorId: blockerId,
      targetUserId: targetId,
      operationId,
    });
    const existingIncoming = incomingDedupKey
      ? await findExistingSocialOutboxEventOrThrowConflict(tx, {
          eventType: "follow_request_rejected",
          actorId: blockerId,
          targetUserId: targetId,
          dedupKey: incomingDedupKey,
          payload: {},
        })
      : null;

    if (existingIncoming) {
      replayed = true;
      const currentIncoming = await readCurrentRelationshipStateInTx(
        tx,
        targetId,
        blockerId,
      );
      incomingRejected = !currentIncoming.hasPendingRequest;
      outboxEventIds.push(existingIncoming.id);
    } else {
      const deletedIncoming = await tx<{ requesterId: string }>`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${targetId}
          AND "targetId" = ${blockerId}
          AND "status" = 'pending'
        RETURNING "requesterId"
      `;
      if (deletedIncoming.length > 0) {
        incomingRejected = true;
        const outbox = await recordSocialOutboxEvent(tx, {
          eventType: "follow_request_rejected",
          actorId: blockerId,
          targetUserId: targetId,
          dedupKey: incomingDedupKey,
        });
        outboxEventIds.push(outbox.id);
      }
    }

    return {
      outgoingCancelled,
      incomingRejected,
      outboxEventIds,
      replayed,
    };
  }, params.socialSqlOverride);

  for (const outboxEventId of result.outboxEventIds) {
    try {
      await dispatchSocialOutboxEventImmediately(outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal: cron/outbox worker will retry notification cleanup
    }
  }

  return result;
}

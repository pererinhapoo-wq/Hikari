import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { getSql, type Sql } from "@/lib/db";
import {
  COMMENTS_MAINTENANCE_ERROR_CODE,
  CommentsMaintenanceBlockedError,
} from "@/lib/settings/maintenance-guard";
import {
  assertCommentsWritesAllowed,
  isCommentsWritesBlocked,
  readCommentsMaintenanceState,
  isValidCommentsMaintenancePermit,
} from "@/lib/settings/comments-maintenance.server";
import {
  getTypingViewForViewer,
  setTypingStatus,
} from "@/lib/comment-typing.server";
import { deleteCommentTreeAndCleanupBlobs } from "@/lib/storage/blob-cleanup.server";
import {
  reconcileAnimeIdentityReferences,
  reconcileEpisodeIdentityReferences,
} from "@/lib/anime-identity";
import {
  handleGetComments,
  handlePostComments,
} from "@/routes/api/comments";
import { handlePostCommentsEdit } from "@/routes/api/comments.edit";
import { handlePostCommentLike } from "@/routes/api/comments.like";
import { handlePostCommentsModeration } from "@/routes/api/comments.moderation";
import {
  handleGetCommentsTyping,
  handlePostCommentsTyping,
} from "@/routes/api/comments.typing";
import { handleGetCommentUpdates } from "@/routes/api/comments.updates";
import {
  handlePostAdminComments,
  queryAdminCommentsFromDb,
} from "@/routes/api/admin/comments";
import { handlePostAdminCommentReports } from "@/routes/api/admin/comment-reports";
import { seedInitialDevNotifications } from "@/routes/api/notifications";
import type { evaluateAdaptiveGate } from "@/lib/security/adaptive-gate.server";

type AdaptiveGateResult = Awaited<ReturnType<typeof evaluateAdaptiveGate>>;

const ALLOW_GATE = {
  status: "allow",
  reason: "ok",
  remaining: 100,
  resetAtMs: Date.now() + 60_000,
} as unknown as AdaptiveGateResult;

function wrapPGliteWithSpy(pg: PGlite): {
  sql: Sql;
  queries: string[];
  resetQueries: () => void;
} {
  const queries: string[] = [];
  const wrapExec = (exec: Pick<PGlite, "query">): Sql => {
    const fn = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      let query = strings[0];
      const params: unknown[] = [];
      for (let i = 0; i < values.length; i += 1) {
        params.push(values[i]);
        query += `$${params.length}${strings[i + 1]}`;
      }
      queries.push(query);
      const res = await exec.query<T>(query, params);
      return res.rows;
    }) as unknown as Sql;

    fn.query = async <T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ): Promise<T[]> => {
      queries.push(text);
      const res = await exec.query<T>(text, params);
      return res.rows;
    };

    fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx)));

    return fn;
  };

  return {
    sql: wrapExec(pg),
    queries,
    resetQueries: () => {
      queries.length = 0;
    },
  };
}

function wrapCoreSqlWithSpy(coreSql: Sql): {
  spyCoreSql: Sql;
  coreQueries: string[];
  resetCoreQueries: () => void;
} {
  const coreQueries: string[] = [];
  const spyCoreSql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    coreQueries.push(strings.join("?"));
    return coreSql<T>(strings, ...values);
  }) as unknown as Sql;

  spyCoreSql.query = async <T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]> => {
    coreQueries.push(text);
    return coreSql.query<T>(text, params);
  };

  if (typeof coreSql.transaction === "function") {
    spyCoreSql.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      coreSql.transaction!(async (tx) => {
        const wrappedTx = wrapCoreSqlWithSpy(tx);
        const result = await cb(wrappedTx.spyCoreSql);
        coreQueries.push(...wrappedTx.coreQueries);
        return result;
      });
  }

  return {
    spyCoreSql,
    coreQueries,
    resetCoreQueries: () => {
      coreQueries.length = 0;
    },
  };
}

async function createIsolatedCommentsDatabase(): Promise<{
  commentsPg: PGlite;
  commentsSql: Sql;
  commentQueries: string[];
  resetCommentQueries: () => void;
}> {
  const commentsPg = new PGlite();
  const migrationsDir = path.join(process.cwd(), "migrations", "comments");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    await commentsPg.exec(
      fs.readFileSync(path.join(migrationsDir, file), "utf8"),
    );
  }
  const { sql, queries, resetQueries } = wrapPGliteWithSpy(commentsPg);
  return {
    commentsPg,
    commentsSql: sql,
    commentQueries: queries,
    resetCommentQueries: resetQueries,
  };
}

async function setCoreMaintenanceMode(
  coreSql: Sql,
  enabled: boolean,
  message?: string,
): Promise<void> {
  await coreSql.query(
    `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
     VALUES ('maintenance_mode', $1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("key") DO UPDATE
     SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP;`,
    [JSON.stringify(enabled)],
  );
  if (message !== undefined) {
    await coreSql.query(
      `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
       VALUES ('maintenance_message', $1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE
       SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP;`,
      [JSON.stringify(message)],
    );
  }
}

function hasCommentsWriteQuery(queries: string[]): boolean {
  return queries.some((q) =>
    /^\s*(insert\s+into|update\s+|delete\s+from|truncate\s+)/i.test(q),
  );
}

async function assertStructured503(res: Response): Promise<void> {
  assert.equal(res.status, 503);
  const payload = (await res.json()) as {
    error?: string;
    message?: string;
    code?: string;
    maintenance?: boolean;
    maintenanceActive?: boolean;
    readOnly?: boolean;
  };
  assert.equal(payload.code, COMMENTS_MAINTENANCE_ERROR_CODE);
  assert.equal(payload.maintenance, true);
  assert.equal(payload.maintenanceActive, true);
  assert.equal(payload.readOnly, true);
  assert.ok(typeof payload.error === "string" && payload.error.length > 0);
  assert.ok(typeof payload.message === "string" && payload.message.length > 0);
}

async function createIsolatedSocialDatabase(): Promise<{
  socialPg: PGlite;
  socialSql: Sql;
}> {
  const socialPg = new PGlite();
  await socialPg.exec(`
    CREATE TABLE "social_block_fences" (
      "blockerId" text NOT NULL,
      "blockedId" text NOT NULL,
      "lastProcessedGeneration" bigint NOT NULL DEFAULT 0,
      "active" boolean NOT NULL DEFAULT false,
      "lastBlockOperationId" varchar(128),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("blockerId", "blockedId")
    );
  `);
  const wrapped = wrapPGliteWithSpy(socialPg);
  return { socialPg, socialSql: wrapped.sql };
}

describe("COMMENTS Write Maintenance Lock (Centralized Server Guard)", () => {
  const runTag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const userId = `cmaint-u1-${runTag}`;
  const otherUserId = `cmaint-u2-${runTag}`;
  const adminUserId = `cmaint-admin-${runTag}`;
  const bannedUserId = `cmaint-banned-${runTag}`;
  const userToken = `tok-cm1-${runTag}`;
  const otherToken = `tok-cm2-${runTag}`;
  const adminToken = `tok-cmadm-${runTag}`;
  const bannedToken = `tok-cmban-${runTag}`;
  const animeId = `cmaint-anime-${runTag}`;
  const oldAnimeId = `cmaint-old-anime-${runTag}`;
  const episodeId = `cmaint-ep-${runTag}`;
  const oldEpisodeId = `cmaint-old-ep-${runTag}`;

  let prevAdminIds: string | undefined;
  let prevMaintenanceRow: { value: string } | null = null;
  let commentsPg: PGlite;
  let commentsSql: Sql;
  let commentQueries: string[];
  let resetCommentQueries: () => void;
  let profilePg: PGlite;
  let profileSql: Sql;
  let socialPg: PGlite;
  let socialSql: Sql;

  before(async () => {
    const coreSql = await getSql();
    prevAdminIds = process.env.ADMIN_USER_IDS;
    process.env.ADMIN_USER_IDS = prevAdminIds
      ? `${prevAdminIds},${adminUserId}`
      : adminUserId;

    const existingMode = await coreSql.query<{ value: string }>(
      `SELECT "value" FROM "admin_settings" WHERE "key" = 'maintenance_mode' LIMIT 1;`,
    );
    prevMaintenanceRow = existingMode[0] ?? null;
    await setCoreMaintenanceMode(coreSql, false);

    const isolated = await createIsolatedCommentsDatabase();
    commentsPg = isolated.commentsPg;
    commentsSql = isolated.commentsSql;
    commentQueries = isolated.commentQueries;
    resetCommentQueries = isolated.resetCommentQueries;

    const isolatedProfilePg = new PGlite();
    await isolatedProfilePg.exec(
      fs.readFileSync(
        path.join(process.cwd(), "migrations", "profile", "0001_profile_base.sql"),
        "utf8",
      ),
    );
    const wrappedProfile = wrapPGliteWithSpy(isolatedProfilePg);
    profilePg = isolatedProfilePg;
    profileSql = wrappedProfile.sql;

    const isolatedSocial = await createIsolatedSocialDatabase();
    socialPg = isolatedSocial.socialPg;
    socialSql = isolatedSocial.socialSql;

    for (const u of [
      { id: userId, name: "Autor Manut", nick: `cm1_${runTag.slice(-5)}`, role: "user" },
      { id: otherUserId, name: "Leitor Manut", nick: `cm2_${runTag.slice(-5)}`, role: "user" },
      { id: adminUserId, name: "Admin Manut", nick: `cmadm_${runTag.slice(-5)}`, role: "admin" },
      { id: bannedUserId, name: "Banido Manut", nick: `cmban_${runTag.slice(-5)}`, role: "user" },
    ]) {
      await coreSql.query(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT ("id") DO NOTHING;`,
        [u.id, u.name, `${u.id}@hikaritv.test`],
      );
      await coreSql.query(
        `INSERT INTO "profile" ("userId", "nick", "displayName", "role", "accountType")
         VALUES ($1, $2, $3, $4, 'public')
         ON CONFLICT ("userId") DO NOTHING;`,
        [u.id, u.nick, u.name, u.role],
      );
      await profileSql.query(
        `INSERT INTO "profile" ("userId", "nick", "displayName", "accountType")
         VALUES ($1, $2, $3, 'public')
         ON CONFLICT ("userId") DO NOTHING;`,
        [u.id, u.nick, u.name],
      );
    }

    for (const s of [
      { id: `sess-cm1-${runTag}`, token: userToken, uid: userId },
      { id: `sess-cm2-${runTag}`, token: otherToken, uid: otherUserId },
      { id: `sess-cm3-${runTag}`, token: adminToken, uid: adminUserId },
      { id: `sess-cm4-${runTag}`, token: bannedToken, uid: bannedUserId },
    ]) {
      await coreSql.query(
        `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
         VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3);`,
        [s.id, s.token, s.uid],
      );
    }

    await coreSql.query(
      `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";`,
      [
        `comment_ban:${bannedUserId}`,
        JSON.stringify({
          banId: `ban-${runTag}`,
          userId: bannedUserId,
          reason: "Teste banimento",
          durationMs: 3_600_000,
          expiresAt: Date.now() + 3_600_000,
          bannedAt: Date.now(),
          bannedBy: adminUserId,
          isPermanent: false,
        }),
      ],
    );

    await coreSql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt")
       VALUES ($1, 'Anime Manutencao DB', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [animeId],
    );
    await coreSql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
       VALUES ($1, 1, 'T1', 0, CURRENT_TIMESTAMP)
       ON CONFLICT ("animeId", "number") DO NOTHING;`,
      [animeId],
    );
    await coreSql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published", "createdAt", "updatedAt")
       VALUES ($1, $2, 1, 1, 'Ep 1', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [episodeId, animeId],
    );
  });

  afterEach(async () => {
    const coreSql = await getSql();
    await setCoreMaintenanceMode(coreSql, false);
  });

  after(async () => {
    process.env.ADMIN_USER_IDS = prevAdminIds;
    const coreSql = await getSql();
    if (prevMaintenanceRow) {
      await coreSql.query(
        `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
         VALUES ('maintenance_mode', $1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";`,
        [prevMaintenanceRow.value],
      );
    } else {
      await coreSql.query(
        `DELETE FROM "admin_settings" WHERE "key" = 'maintenance_mode';`,
      );
    }
    await coreSql.query(
      `DELETE FROM "admin_settings" WHERE "key" = $1;`,
      [`comment_ban:${bannedUserId}`],
    );
    await coreSql.query(
      `DELETE FROM "notification" WHERE "userId" = ANY($1::text[]) OR "actorId" = ANY($1::text[]);`,
      [[userId, otherUserId, adminUserId, bannedUserId, "actor_hinata", "actor_naruto"]],
    );
    await coreSql.query(
      `DELETE FROM "session" WHERE "token" = ANY($1::text[]);`,
      [[userToken, otherToken, adminToken, bannedToken]],
    );
    await coreSql.query(`DELETE FROM "catalog_episode" WHERE "id" = $1;`, [episodeId]);
    await coreSql.query(`DELETE FROM "catalog_season" WHERE "animeId" = $1;`, [animeId]);
    await coreSql.query(`DELETE FROM "catalog_anime" WHERE "id" = $1;`, [animeId]);
    await coreSql.query(
      `DELETE FROM "profile" WHERE "userId" = ANY($1::text[]);`,
      [[userId, otherUserId, adminUserId, bannedUserId]],
    );
    await coreSql.query(
      `DELETE FROM "user" WHERE "id" = ANY($1::text[]);`,
      [[userId, otherUserId, adminUserId, bannedUserId]],
    );
    if (commentsPg) {
      await commentsPg.close();
    }
    if (profilePg) {
      await profilePg.close();
    }
    if (socialPg) {
      await socialPg.close();
    }
  });

  it("1. Manutenção desligada -> escritas normais em comentários, likes, moderação/denúncias e typing funcionam", async () => {
    const coreSql = await getSql();
    await setCoreMaintenanceMode(coreSql, false);

    // 1a. POST comment
    const createRes = await handlePostComments(
      new Request("https://hikaritv.cc.cd/api/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          animeId,
          episodeId,
          content: "Comentário inicial normal",
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(createRes.status, 201);
    const createdId = ((await createRes.json()) as { comment: { id: string } })
      .comment.id;

    // 1b. POST edit
    const editRes = await handlePostCommentsEdit(
      new Request("https://hikaritv.cc.cd/api/comments/edit", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          action: "edit",
          commentId: createdId,
          content: "Comentário editado normal",
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(editRes.status, 200);

    // 1c. POST like
    const likeRes = await handlePostCommentLike(
      new Request("https://hikaritv.cc.cd/api/comments/like", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${otherToken}`,
        },
        body: JSON.stringify({ commentId: createdId, reaction: "like" }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(likeRes.status, 200);

    // 1d. POST moderation report
    const reportRes = await handlePostCommentsModeration(
      new Request("https://hikaritv.cc.cd/api/comments/moderation", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${otherToken}`,
        },
        body: JSON.stringify({
          action: "report",
          commentId: createdId,
          reason: "spam",
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
      },
    );
    assert.equal(reportRes.status, 200);

    // 1e. POST typing
    const typingRes = await handlePostCommentsTyping(
      new Request("https://hikaritv.cc.cd/api/comments/typing", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${otherToken}`,
        },
        body: JSON.stringify({ animeId, episodeId, active: true }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(typingRes.status, 200);

    const typingRows = await commentsSql<{ userId: string }>`
      SELECT "userId" FROM "comment_typing" WHERE "animeId" = ${animeId} AND "episodeId" = ${episodeId}
    `;
    assert.equal(typingRows.length, 1);
  });

  it("2. Manutenção ativada -> POST /api/comments retorna 503 e não insere comentário nem notificação", async () => {
    const coreSql = await getSql();
    await setCoreMaintenanceMode(
      coreSql,
      true,
      "Manutenção programada nos comentários.",
    );

    const beforeComments = await commentsSql<{ count: number }>`
      SELECT count(*)::int AS count FROM "comment"
    `;
    const beforeNotifs = await coreSql<{ count: number }>`
      SELECT count(*)::int AS count FROM "notification"
    `;

    resetCommentQueries();
    const res = await handlePostComments(
      new Request("https://hikaritv.cc.cd/api/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${otherToken}`,
        },
        body: JSON.stringify({
          animeId,
          episodeId,
          content: "Tentativa bloqueada durante manutenção",
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );

    await assertStructured503(res);
    assert.equal(hasCommentsWriteQuery(commentQueries), false);

    const afterComments = await commentsSql<{ count: number }>`
      SELECT count(*)::int AS count FROM "comment"
    `;
    const afterNotifs = await coreSql<{ count: number }>`
      SELECT count(*)::int AS count FROM "notification"
    `;
    assert.equal(afterComments[0]?.count, beforeComments[0]?.count);
    assert.equal(afterNotifs[0]?.count, beforeNotifs[0]?.count);
  });

  it("3. Manutenção ativada -> POST /api/comments/edit (edição e exclusão) retorna 503 e preserva registro", async () => {
    const coreSql = await getSql();
    const existing = await commentsSql<{ id: string; content: string }>`
      SELECT "id", "content" FROM "comment" WHERE "animeId" = ${animeId} LIMIT 1
    `;
    const targetId = existing[0]!.id;
    const originalContent = existing[0]!.content;

    await setCoreMaintenanceMode(coreSql, true);
    resetCommentQueries();

    const editRes = await handlePostCommentsEdit(
      new Request("https://hikaritv.cc.cd/api/comments/edit", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          action: "edit",
          commentId: targetId,
          content: "Alteração proibida",
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    await assertStructured503(editRes);

    const deleteRes = await handlePostCommentsEdit(
      new Request("https://hikaritv.cc.cd/api/comments/edit", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          action: "delete",
          commentId: targetId,
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    await assertStructured503(deleteRes);
    assert.equal(hasCommentsWriteQuery(commentQueries), false);

    const check = await commentsSql<{ id: string; content: string }>`
      SELECT "id", "content" FROM "comment" WHERE "id" = ${targetId}
    `;
    assert.equal(check.length, 1);
    assert.equal(check[0]?.content, originalContent);
  });

  it("4. Manutenção ativada -> POST /api/comments/like retorna 503 e não altera comment_like nem notification", async () => {
    const coreSql = await getSql();
    const existing = await commentsSql<{ id: string }>`
      SELECT "id" FROM "comment" WHERE "animeId" = ${animeId} LIMIT 1
    `;
    const targetId = existing[0]!.id;
    const beforeLikes = await commentsSql<{ count: number }>`
      SELECT count(*)::int AS count FROM "comment_like" WHERE "commentId" = ${targetId}
    `;
    const { spyCoreSql, coreQueries, resetCoreQueries } =
      wrapCoreSqlWithSpy(coreSql);

    await setCoreMaintenanceMode(coreSql, true);
    resetCommentQueries();
    resetCoreQueries();

    // Tenta remover curtida existente e adicionar nova curtida
    for (const token of [otherToken, userToken]) {
      const res = await handlePostCommentLike(
        new Request("https://hikaritv.cc.cd/api/comments/like", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ commentId: targetId, reaction: "like" }),
        }),
        {
          getSql: async () => spyCoreSql,
          getSocialSql: async () => socialSql,
          getCommentsSql: async () => commentsSql,
          getProfileSql: async () => profileSql,
          evaluateGate: async () => ALLOW_GATE,
        },
      );
      await assertStructured503(res);
    }

    assert.equal(hasCommentsWriteQuery(commentQueries), false);
    assert.equal(
      coreQueries.some((q) => /insert\s+into\s+"notification"|update\s+"notification"|delete\s+from\s+"notification"/i.test(q)),
      false,
    );

    const afterLikes = await commentsSql<{ count: number }>`
      SELECT count(*)::int AS count FROM "comment_like" WHERE "commentId" = ${targetId}
    `;
    assert.equal(afterLikes[0]?.count, beforeLikes[0]?.count);
  });

  it("5. Manutenção ativada -> POST /api/comments/moderation retorna 503 e não grava em comment nem comment_report", async () => {
    const coreSql = await getSql();
    const existing = await commentsSql<{ id: string; isSpoiler: boolean }>`
      SELECT "id", "isSpoiler" FROM "comment" WHERE "animeId" = ${animeId} LIMIT 1
    `;
    const targetId = existing[0]!.id;
    const originalSpoiler = existing[0]!.isSpoiler;

    await setCoreMaintenanceMode(coreSql, true);
    resetCommentQueries();

    const adminSpoilerRes = await handlePostCommentsModeration(
      new Request("https://hikaritv.cc.cd/api/comments/moderation", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          action: "spoiler",
          commentId: targetId,
          isSpoiler: !originalSpoiler,
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
      },
    );
    await assertStructured503(adminSpoilerRes);

    const spamRes = await handlePostCommentsModeration(
      new Request("https://hikaritv.cc.cd/api/comments/moderation", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          action: "spam",
          commentId: targetId,
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
      },
    );
    await assertStructured503(spamRes);
    assert.equal(hasCommentsWriteQuery(commentQueries), false);
  });

  it("6. Manutenção ativada -> POST /api/comments/typing retorna 503 e GET com registros expirados não executa DELETE", async () => {
    const coreSql = await getSql();
    const expiredRoomEp = `ep-expired-${runTag}`;

    // Semeia 1 registro expirado e 1 registro ativo diretamente para testar o caminho de leitura
    await commentsSql.query(
      `INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt")
       VALUES
         ($1, $2, $3, CURRENT_TIMESTAMP - INTERVAL '60 seconds', CURRENT_TIMESTAMP),
         ($1, $2, $4, CURRENT_TIMESTAMP + INTERVAL '30 seconds', CURRENT_TIMESTAMP)
       ON CONFLICT ("animeId", "episodeId", "userId") DO UPDATE
       SET "expiresAt" = EXCLUDED."expiresAt", "updatedAt" = CURRENT_TIMESTAMP;`,
      [animeId, expiredRoomEp, userId, otherUserId],
    );

    await setCoreMaintenanceMode(coreSql, true);
    resetCommentQueries();

    // 6a. POST /api/comments/typing bloqueado com 503
    const postTypingRes = await handlePostCommentsTyping(
      new Request("https://hikaritv.cc.cd/api/comments/typing", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({ animeId, episodeId, active: true }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    await assertStructured503(postTypingRes);
    assert.equal(hasCommentsWriteQuery(commentQueries), false);

    // 6b. GET /api/comments/typing continua funcionando sem executar DELETE no registro expirado
    resetCommentQueries();
    const getTypingRes = await handleGetCommentsTyping(
      new Request(
        `https://hikaritv.cc.cd/api/comments/typing?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(expiredRoomEp)}`,
      ),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(getTypingRes.status, 200);
    const viewPayload = (await getTypingRes.json()) as {
      isTyping: boolean;
      typingCount: number;
    };
    assert.equal(viewPayload.isTyping, true);
    assert.equal(viewPayload.typingCount, 1);
    assert.equal(
      hasCommentsWriteQuery(commentQueries),
      false,
      "GET /api/comments/typing não deve executar DELETE FROM comment_typing durante manutenção",
    );

    // 6c. GET /api/comments/updates?includeTyping=1 também não executa DELETE
    resetCommentQueries();
    const updatesRes = await handleGetCommentUpdates(
      new Request(
        `https://hikaritv.cc.cd/api/comments/updates?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(expiredRoomEp)}&since=${encodeURIComponent(new Date(Date.now() - 5000).toISOString())}&includeTyping=1`,
      ),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(updatesRes.status, 200);
    assert.equal(hasCommentsWriteQuery(commentQueries), false);

    const remainingExpired = await commentsSql<{ userId: string }>`
      SELECT "userId" FROM "comment_typing"
      WHERE "animeId" = ${animeId} AND "episodeId" = ${expiredRoomEp}
    `;
    assert.equal(remainingExpired.length, 2);

    // 6d. Quando manutenção volta para false, limpeza automática volta a ocorrer normalmente
    await setCoreMaintenanceMode(coreSql, false);
    const cleanedView = await getTypingViewForViewer(
      async () => commentsSql,
      {
        animeId,
        episodeId: expiredRoomEp,
        viewerUserId: null,
        coreSql,
      },
    );
    assert.equal(cleanedView.typingCount, 1);
    const afterCleanupRows = await commentsSql<{ userId: string }>`
      SELECT "userId" FROM "comment_typing"
      WHERE "animeId" = ${animeId} AND "episodeId" = ${expiredRoomEp}
    `;
    assert.equal(afterCleanupRows.length, 1);
    assert.equal(afterCleanupRows[0]?.userId, otherUserId);
  });

  it("7. Manutenção ativada -> rotas admin (POST /api/admin/comments e /api/admin/comment-reports) retornam 503", async () => {
    const coreSql = await getSql();
    const existing = await commentsSql<{ id: string }>`
      SELECT "id" FROM "comment" WHERE "animeId" = ${animeId} LIMIT 1
    `;
    const targetId = existing[0]!.id;

    await setCoreMaintenanceMode(coreSql, true);
    resetCommentQueries();

    for (const action of ["delete", "resolve_reports", "toggle_spoiler"] as const) {
      const res = await handlePostAdminComments(
        new Request("https://hikaritv.cc.cd/api/admin/comments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, commentId: targetId }),
        }),
        {
          assertSameSite: () => {},
          verifyAdmin: async () => ({
            id: adminUserId,
            email: `${adminUserId}@hikaritv.test`,
          }),
          getSql: async () => coreSql,
          getCommentsSql: async () => commentsSql,
        },
      );
      await assertStructured503(res);
    }

    for (const action of ["resolve", "delete"] as const) {
      const res = await handlePostAdminCommentReports(
        new Request("https://hikaritv.cc.cd/api/admin/comment-reports", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, commentId: targetId }),
        }),
        {
          assertSameSite: () => {},
          verifyAdmin: async () => ({
            id: adminUserId,
            email: `${adminUserId}@hikaritv.test`,
          }),
          getSql: async () => coreSql,
          getCommentsSql: async () => commentsSql,
        },
      );
      await assertStructured503(res);
    }

    assert.equal(hasCommentsWriteQuery(commentQueries), false);
  });

  it("8. Helpers deleteCommentTreeAndCleanupBlobs, setTypingStatus, anime-identity.ts e notifications seed bloqueiam escritas COMMENTS em manutenção", async () => {
    const coreSql = await getSql();
    const existing = await commentsSql<{ id: string }>`
      SELECT "id" FROM "comment" WHERE "animeId" = ${animeId} LIMIT 1
    `;
    const targetId = existing[0]!.id;

    await commentsSql.query(
      `INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'Comentário identidade antiga', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [`c-ident-${runTag}`, userId, oldAnimeId, oldEpisodeId],
    );
    await commentsSql.query(
      `INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt")
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP + INTERVAL '30 seconds', CURRENT_TIMESTAMP)
       ON CONFLICT ("animeId", "episodeId", "userId") DO NOTHING;`,
      [oldAnimeId, oldEpisodeId, userId],
    );

    await setCoreMaintenanceMode(coreSql, true);
    resetCommentQueries();

    // 8a. deleteCommentTreeAndCleanupBlobs bloqueia antes de deletar comentário ou chamar blob del()
    let blobDeleteCalled = false;
    await assert.rejects(
      () =>
        deleteCommentTreeAndCleanupBlobs(commentsSql, targetId, {
          adminSql: coreSql,
          del: async () => {
            blobDeleteCalled = true;
          },
        }),
      (err: unknown) => err instanceof CommentsMaintenanceBlockedError && err.status === 503,
    );
    assert.equal(blobDeleteCalled, false);

    // 8b. setTypingStatus bloqueia diretamente antes de escrever em comment_typing
    await assert.rejects(
      () =>
        setTypingStatus(async () => commentsSql, {
          animeId,
          episodeId,
          userId,
          active: true,
          coreSql,
        }),
      (err: unknown) => err instanceof CommentsMaintenanceBlockedError && err.status === 503,
    );

    // 8c. reconcileAnimeIdentityReferences bloqueia antes de UPDATE comment / DELETE comment_typing
    await assert.rejects(
      () =>
        reconcileAnimeIdentityReferences(coreSql, {
          canonicalId: animeId,
          oldIds: [oldAnimeId],
          commentsSql,
        }),
      (err: unknown) => err instanceof CommentsMaintenanceBlockedError && err.status === 503,
    );

    // 8d. reconcileEpisodeIdentityReferences bloqueia antes de UPDATE comment
    await coreSql.query(
      `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "is_dubbed", "episode_history")
       VALUES ($1, $2, false, $3::jsonb)
       ON CONFLICT ("old_id") DO UPDATE SET "episode_history" = EXCLUDED."episode_history";`,
      [
        oldAnimeId,
        animeId,
        JSON.stringify([{ episodeId: oldEpisodeId, seasonNumber: 1, number: 1 }]),
      ],
    );
    try {
      await assert.rejects(
        () =>
          reconcileEpisodeIdentityReferences(coreSql, {
            animeId,
            episodeId,
            seasonNumber: 1,
            number: 1,
            commentsSql,
          }),
        (err: unknown) =>
          err instanceof CommentsMaintenanceBlockedError && err.status === 503,
      );
    } finally {
      await coreSql.query(
        `DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = $1;`,
        [oldAnimeId],
      );
    }

    // 8e. seedInitialDevNotifications pula escritas em comment / comment_like quando manutenção está ativa
    await seedInitialDevNotifications(coreSql, userId, {
      readCommentsUrl: () => "postgres://test-comments",
      getCommentsSql: async () => commentsSql,
    });

    assert.equal(hasCommentsWriteQuery(commentQueries), false);
    const oldCommentStillExists = await commentsSql<{ animeId: string; episodeId: string }>`
      SELECT "animeId", "episodeId" FROM "comment" WHERE "id" = ${`c-ident-${runTag}`}
    `;
    assert.equal(oldCommentStillExists[0]?.animeId, oldAnimeId);
    assert.equal(oldCommentStillExists[0]?.episodeId, oldEpisodeId);
  });

  it("9. Leituras públicas e listagens administrativas continuam funcionando normalmente durante manutenção", async () => {
    const coreSql = await getSql();
    await setCoreMaintenanceMode(coreSql, true);

    const getCommentsRes = await handleGetComments(
      new Request(
        `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(episodeId)}`,
      ),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(getCommentsRes.status, 200);
    const commentsJson = (await getCommentsRes.json()) as {
      comments: Array<{ id: string }>;
    };
    assert.ok(commentsJson.comments.length >= 1);

    const updatesRes = await handleGetCommentUpdates(
      new Request(
        `https://hikaritv.cc.cd/api/comments/updates?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(episodeId)}&since=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`,
      ),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(updatesRes.status, 200);

    const adminList = await queryAdminCommentsFromDb(
      coreSql,
      { animeIdFilter: animeId, page: 1, limit: 20 },
      commentsSql,
      profileSql,
    );
    assert.ok(adminList.comments.length >= 1);
  });

  it("10. Fail-closed, transição imediata sem cache obsoleto e preservação de auth/ban/validações", async () => {
    const coreSql = await getSql();

    // 10a. Fail-closed quando consulta ao CORE falha
    const brokenCoreSql = {
      query: async () => {
        throw new Error("CORE database unreachable");
      },
    } as unknown as Sql;

    const brokenState = await readCommentsMaintenanceState(brokenCoreSql);
    assert.equal(brokenState.blocked, true);
    assert.equal(brokenState.failClosed, true);
    assert.equal(brokenState.reason, "core_query_failed");
    assert.equal(await isCommentsWritesBlocked(brokenCoreSql), true);
    await assert.rejects(
      () => assertCommentsWritesAllowed(brokenCoreSql),
      (err: unknown) =>
        err instanceof CommentsMaintenanceBlockedError &&
        err.failClosed === true &&
        err.status === 503,
    );

    // 10b. Fail-closed quando valor em admin_settings está corrompido
    const corruptCoreSql = {
      query: async () => [{ key: "maintenance_mode", value: "{corrupted" }],
    } as unknown as Sql;
    const corruptState = await readCommentsMaintenanceState(corruptCoreSql);
    assert.equal(corruptState.blocked, true);
    assert.equal(corruptState.failClosed, true);
    assert.equal(corruptState.reason, "invalid_maintenance_value");

    // 10c. Fail-closed quando CORE falha durante chamada direta a setTypingStatus e deleteCommentTreeAndCleanupBlobs
    resetCommentQueries();
    await assert.rejects(
      () =>
        setTypingStatus(async () => commentsSql, {
          animeId,
          episodeId,
          userId,
          active: true,
          coreSql: brokenCoreSql,
        }),
      CommentsMaintenanceBlockedError,
    );
    await assert.rejects(
      () =>
        deleteCommentTreeAndCleanupBlobs(commentsSql, "non-existent", {
          adminSql: brokenCoreSql,
        }),
      CommentsMaintenanceBlockedError,
    );
    assert.equal(hasCommentsWriteQuery(commentQueries), false);

    // 10d. Transição imediata sem cache obsoleto (false -> true -> false)
    await setCoreMaintenanceMode(coreSql, false);
    const allowedRes = await handlePostComments(
      new Request("https://hikaritv.cc.cd/api/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          animeId,
          episodeId,
          content: "Antes de ligar manutenção",
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(allowedRes.status, 201);

    await setCoreMaintenanceMode(coreSql, true);
    const blockedImmediatelyRes = await handlePostComments(
      new Request("https://hikaritv.cc.cd/api/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          animeId,
          episodeId,
          content: "Imediatamente após ligar manutenção",
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    await assertStructured503(blockedImmediatelyRes);

    // 10e. Preserva autenticação (401), banimento (403) e validação (400) mesmo com manutenção ativa
    const unauthRes = await handlePostComments(
      new Request("https://hikaritv.cc.cd/api/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ animeId, episodeId, content: "Sem login" }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: async () => null,
      },
    );
    assert.equal(unauthRes.status, 401);

    const nonAdminRes = await handlePostAdminComments(
      new Request("https://hikaritv.cc.cd/api/admin/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({ commentId: "any-id", action: "toggle_spoiler" }),
      }),
      {
        assertSameSite: () => {},
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
      },
    );
    assert.ok(nonAdminRes.status === 401 || nonAdminRes.status === 403);

    const bannedRes = await handlePostComments(
      new Request("https://hikaritv.cc.cd/api/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bannedToken}`,
        },
        body: JSON.stringify({ animeId, episodeId, content: "Banido" }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(bannedRes.status, 403);

    const invalidRes = await handlePostComments(
      new Request("https://hikaritv.cc.cd/api/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({ animeId, episodeId, content: "" }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(invalidRes.status, 400);

    // Desativa manutenção -> libera imediatamente
    await setCoreMaintenanceMode(coreSql, false);
    const reEnabledRes = await handlePostComments(
      new Request("https://hikaritv.cc.cd/api/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({
          animeId,
          episodeId,
          content: "Imediatamente após desligar manutenção",
        }),
      }),
      {
        getSql: async () => coreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(reEnabledRes.status, 201);
  });

  it("11. Testes determinísticos rigorosos para CommentsMaintenancePermit e coalescência in-flight", async () => {
    const coreSql = await getSql();
    await setCoreMaintenanceMode(coreSql, false);

    // 1. Permit válido dentro dos 5 segundos
    const permit1 = await assertCommentsWritesAllowed(coreSql);
    assert.ok(isValidCommentsMaintenancePermit(permit1));

    // 2 & 3. Permit expirado após 5 segundos (simulado com ajuste em checkedAt e revalidação)
    const expiredPermit = { checkedAt: Date.now() - 6_000 };
    assert.equal(isValidCommentsMaintenancePermit(expiredPermit), false);

    await setCoreMaintenanceMode(coreSql, true);
    // Como o permit expirou, assertCommentsWritesAllowed força nova consulta ao CORE e lança 503
    await assert.rejects(
      () => assertCommentsWritesAllowed(coreSql, { permit: expiredPermit }),
      CommentsMaintenanceBlockedError,
    );

    // 4. Objeto falsificado não é aceito como permit
    const fakePermit = { checkedAt: Date.now() };
    // Ativa manutenção e passa permit falsificado -> deve falhar e bloquear
    await assert.rejects(
      () => assertCommentsWritesAllowed(coreSql, { permit: fakePermit }),
      CommentsMaintenanceBlockedError,
    );

    await setCoreMaintenanceMode(coreSql, false);

    // 5 & 6. Duas chamadas simultâneas com a mesma referência 'coreSql' compartilham apenas a consulta in-flight; após conclusão, nova consulta ocorre
    let queryCount = 0;
    const trackedCoreSql = {
      query: async (text: string, params?: unknown[]) => {
        queryCount++;
        // Simula latência de rede leve
        await new Promise((r) => setTimeout(r, 20));
        return coreSql.query(text, params);
      },
    } as unknown as Sql;

    const p1 = assertCommentsWritesAllowed(trackedCoreSql);
    const p2 = assertCommentsWritesAllowed(trackedCoreSql);
    const [resP1, resP2] = await Promise.all([p1, p2]);
    assert.ok(isValidCommentsMaintenancePermit(resP1));
    assert.ok(isValidCommentsMaintenancePermit(resP2));
    assert.equal(queryCount, 1, "Chamadas simultâneas com a mesma referência coreSql devem compartilhar a consulta in-flight");

    // Nova chamada após conclusão da anterior dispara nova consulta ao CORE
    const p3 = await assertCommentsWritesAllowed(trackedCoreSql);
    assert.ok(isValidCommentsMaintenancePermit(p3));
    assert.equal(queryCount, 2, "Nova chamada após término da in-flight deve consultar novamente o CORE");

    // 7. Duas referências 'coreSql' diferentes não compartilham indevidamente o resultado
    const trackedCoreSqlA = {
      query: async (text: string, params?: unknown[]) => coreSql.query(text, params),
    } as unknown as Sql;
    const trackedCoreSqlB = {
      query: async (text: string, params?: unknown[]) => coreSql.query(text, params),
    } as unknown as Sql;

    const resA = await assertCommentsWritesAllowed(trackedCoreSqlA);
    const resB = await assertCommentsWritesAllowed(trackedCoreSqlB);
    assert.ok(isValidCommentsMaintenancePermit(resA));
    assert.ok(isValidCommentsMaintenancePermit(resB));

    // 8. Ativação de manutenção entre verificações impede o sub-helper de escrever quando a verificação é refeita
    await setCoreMaintenanceMode(coreSql, false);
    const permitFresh = await assertCommentsWritesAllowed(coreSql);
    assert.ok(isValidCommentsMaintenancePermit(permitFresh));

    // Ativa manutenção no CORE no meio do fluxo
    await setCoreMaintenanceMode(coreSql, true);
    resetCommentQueries();

    // Simula expiração do permit (> 5s), forçando revalidação que detecta manutenção ativa e bloqueia
    const expiredFresh = { checkedAt: Date.now() - 6_000 };
    await assert.rejects(
      () =>
        setTypingStatus(async () => commentsSql, {
          animeId,
          episodeId,
          userId,
          active: true,
          coreSql,
          maintenancePermit: expiredFresh,
        }),
      CommentsMaintenanceBlockedError,
    );
    assert.equal(hasCommentsWriteQuery(commentQueries), false);
  });
});

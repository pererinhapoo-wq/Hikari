import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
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
import type { evaluateAdaptiveGate } from "@/lib/security/adaptive-gate.server";
import type {
  getRedisRoomSyncState,
  RedisEvalClient,
} from "@/lib/redis";

type AdaptiveGateResult = Awaited<ReturnType<typeof evaluateAdaptiveGate>>;

const ALLOW_GATE = {
  status: "allow",
  trustStatus: "trusted",
  shouldRenewTrust: false,
  redisAvailable: true,
} as unknown as AdaptiveGateResult;

const MOCK_REDIS_DISABLED: RedisEvalClient = {
  eval: async <TData = unknown>() => null as TData,
  del: async () => 0,
};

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

async function applySqlFiles(pg: PGlite, relativeDir: string, files: string[]) {
  for (const file of files) {
    const sqlText = fs.readFileSync(
      path.join(process.cwd(), relativeDir, file),
      "utf8",
    );
    await pg.exec(sqlText);
  }
}

describe("comments independence when CORE is unavailable", () => {
  let commentsPg: PGlite;
  let core2Pg: PGlite;
  let profilePg: PGlite;
  let operationsPg: PGlite;

  let commentsSql: Sql;
  let core2Sql: Sql;
  let profileSql: Sql;
  let operationsSql: Sql;

  let commentsQueries: string[];
  let core2Queries: string[];
  let profileQueries: string[];
  let operationsQueries: string[];

  let resetCommentsQueries: () => void;
  let resetOperationsQueries: () => void;

  let coreSqlCalls = 0;
  const unavailableCoreGetSql = async (): Promise<Sql> => {
    coreSqlCalls += 1;
    throw new Error("Simulated CORE database unavailable");
  };

  const originalEnv: Record<string, string | undefined> = {};
  const trackedKeys = [
    "ADMIN_USER_IDS",
    "DATABASE_URL",
    "DATABASE_URL_COMMENTS",
    "DATABASE_URL_CORE_2",
    "DATABASE_URL_PROFILE",
    "DATABASE_URL_OPERATIONS",
    "HIKARI_CATALOG_READ_SOURCE",
    "TURSO_DATABASE_URL",
    "TURSO_AUTH_TOKEN",
  ];

  const userA = {
    id: "user-a-core2",
    name: "Alice Core2",
    email: "alice@example.com",
    image: "https://cdn.example.com/alice-core2.png",
  };
  const userB = {
    id: "user-b-core2",
    name: "Bob Core2",
    email: "bob@example.com",
    image: "https://cdn.example.com/bob-core2.png",
  };
  const adminUser = {
    id: "admin-core2",
    name: "Mod Admin",
    email: "mod@example.com",
    image: null,
  };

  let rootCommentId = "";
  let replyCommentId = "";

  interface TestAuthUser {
    id: string;
    name: string;
    email: string | null;
    image: string | null;
  }

  const makeResolveUser =
    (user: TestAuthUser | null) => async (_request: Request) =>
      user;

  const noSyncState = (async () => null) as unknown as typeof getRedisRoomSyncState;

  before(async () => {
    for (const k of trackedKeys) {
      originalEnv[k] = process.env[k];
    }
    process.env.ADMIN_USER_IDS = adminUser.id;
    process.env.HIKARI_CATALOG_READ_SOURCE = "turso";

    commentsPg = new PGlite();
    core2Pg = new PGlite();
    profilePg = new PGlite();
    operationsPg = new PGlite();

    await applySqlFiles(commentsPg, "migrations/comments", [
      "0001_comments_base.sql",
      "0002_comment_likes_dislikes.sql",
      "0003_comment_reports.sql",
      "0004_comment_typing.sql",
      "0005_comment_pinned.sql",
    ]);
    await applySqlFiles(core2Pg, "migrations/core2", ["0001_auth.sql"]);
    await applySqlFiles(profilePg, "migrations/profile", [
      "0001_profile_base.sql",
    ]);

    // Estrutura de produção do banco Hikari OPERATIONS
    await operationsPg.exec(`
      CREATE TABLE IF NOT EXISTS "admin_settings" (
        "key" text PRIMARY KEY,
        "value" text NOT NULL,
        "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
        "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      INSERT INTO "admin_settings" ("key", "value")
      VALUES
        ('maintenance_mode', 'false'),
        ('maintenance_message', 'Manutenção em andamento.'),
        ('maintenance_allow_admin_bypass', 'true')
      ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";
    `);

    const wrappedComments = wrapPGliteWithSpy(commentsPg);
    const wrappedCore2 = wrapPGliteWithSpy(core2Pg);
    const wrappedProfile = wrapPGliteWithSpy(profilePg);
    const wrappedOperations = wrapPGliteWithSpy(operationsPg);

    commentsSql = wrappedComments.sql;
    core2Sql = wrappedCore2.sql;
    profileSql = wrappedProfile.sql;
    operationsSql = wrappedOperations.sql;

    commentsQueries = wrappedComments.queries;
    core2Queries = wrappedCore2.queries;
    profileQueries = wrappedProfile.queries;
    operationsQueries = wrappedOperations.queries;

    resetCommentsQueries = wrappedComments.resetQueries;
    resetOperationsQueries = wrappedOperations.resetQueries;

    await core2Sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "image")
       VALUES
         ($1, $2, $3, true, $4),
         ($5, $6, $7, true, $8),
         ($9, $10, $11, true, $12)`,
      [
        userA.id,
        userA.name,
        userA.email,
        userA.image,
        userB.id,
        userB.name,
        userB.email,
        userB.image,
        adminUser.id,
        adminUser.name,
        adminUser.email,
        adminUser.image,
      ],
    );

    await profileSql.query(
      `INSERT INTO "profile" ("userId", "nick", "avatarUrl")
       VALUES
         ($1, 'alice_nick', 'https://cdn.example.com/alice-avatar.webp'),
         ($2, 'bob_nick', 'https://cdn.example.com/bob-avatar.webp'),
         ($3, 'admin_nick', NULL)`,
      [userA.id, userB.id, adminUser.id],
    );

    wrappedComments.resetQueries();
    wrappedCore2.resetQueries();
    wrappedProfile.resetQueries();
    wrappedOperations.resetQueries();
  });

  after(async () => {
    for (const k of trackedKeys) {
      if (originalEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = originalEnv[k];
      }
    }
    await Promise.all([
      commentsPg?.close(),
      core2Pg?.close(),
      profilePg?.close(),
      operationsPg?.close(),
    ]);
  });

  it("1. Criação de comentário e resposta persiste em COMMENTS mesmo com CORE indisponível", async () => {
    coreSqlCalls = 0;
    resetCommentsQueries();

    const createRes = await handlePostComments(
      new Request("https://hikari.local/api/comments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          animeId: "anime-core-off-1",
          episodeId: "ep-1",
          content: "Comentário principal sem CORE",
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "turso",
        resolveAnimeCandidates: async (id) => ({
          canonicalId: id,
          candidateIds: [id],
        }),
        resolveEquivalentEpisodeIds: async (_ids, epId) => ({
          canonicalEpisodeId: epId,
          candidateEpisodeIds: [epId],
        }),
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(userA),
        getRedisClient: (() => null) as unknown as typeof import("@/lib/redis").getRedisInternalClient,
      },
    );

    assert.equal(createRes.status, 201);
    const createBody = (await createRes.json()) as {
      comment: { id: string; content: string; userNick: string | null };
    };
    rootCommentId = createBody.comment.id;
    assert.ok(rootCommentId);
    assert.equal(createBody.comment.content, "Comentário principal sem CORE");
    assert.equal(createBody.comment.userNick, "alice_nick");
    assert.equal(coreSqlCalls, 0);

    // Resposta de userB ao comentário de userA (tenta checar user_block e notificação no CORE; degrada sem falhar)
    const replyRes = await handlePostComments(
      new Request("https://hikari.local/api/comments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          animeId: "anime-core-off-1",
          episodeId: "ep-1",
          content: "Resposta sem CORE disponível",
          parentId: rootCommentId,
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "turso",
        resolveAnimeCandidates: async (id) => ({
          canonicalId: id,
          candidateIds: [id],
        }),
        resolveEquivalentEpisodeIds: async (_ids, epId) => ({
          canonicalEpisodeId: epId,
          candidateEpisodeIds: [epId],
        }),
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(userB),
        getRedisClient: (() => null) as unknown as typeof import("@/lib/redis").getRedisInternalClient,
      },
    );

    assert.equal(replyRes.status, 201);
    const replyBody = (await replyRes.json()) as {
      comment: { id: string; parentId: string | null; userNick: string | null };
    };
    replyCommentId = replyBody.comment.id;
    assert.equal(replyBody.comment.parentId, rootCommentId);
    assert.equal(replyBody.comment.userNick, "bob_nick");

    assert.ok(
      commentsQueries.some((q) => /insert\s+into\s+"comment"/i.test(q)),
      "inserções de comentário e resposta devem ir para COMMENTS",
    );
  });

  it("2. Listagem de comentários em modo turso e neon funciona com CORE indisponível e hidrata CORE2 + PROFILE", async () => {
    coreSqlCalls = 0;
    resetCommentsQueries();

    const tursoListRes = await handleGetComments(
      new Request(
        "https://hikari.local/api/comments?animeId=anime-core-off-1&episodeId=ep-1",
      ),
      {
        getSql: unavailableCoreGetSql,
        getAuthSql: async () => core2Sql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "turso",
        resolveAnimeCandidates: async (id) => ({
          canonicalId: id,
          candidateIds: [id],
        }),
        resolveEquivalentEpisodeIds: async (_ids, epId) => ({
          canonicalEpisodeId: epId,
          candidateEpisodeIds: [epId],
        }),
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(userA),
        redisOverride: MOCK_REDIS_DISABLED,
      },
    );

    assert.equal(tursoListRes.status, 200);
    assert.equal(coreSqlCalls, 0);
    const tursoList = (await tursoListRes.json()) as {
      comments: Array<{ id: string; userName: string; userNick: string | null }>;
      totalCount: number;
    };
    assert.equal(tursoList.totalCount, 2);
    assert.ok(
      tursoList.comments.some(
        (c) => c.id === rootCommentId && c.userNick === "alice_nick",
      ),
    );
    assert.ok(
      tursoList.comments.some(
        (c) => c.id === replyCommentId && c.userNick === "bob_nick",
      ),
    );

    // Também garante degradação graciosa em modo neon quando catálogo CORE está indisponível
    const neonListRes = await handleGetComments(
      new Request(
        "https://hikari.local/api/comments?animeId=anime-core-off-1&episodeId=ep-1",
      ),
      {
        getSql: unavailableCoreGetSql,
        getAuthSql: async () => core2Sql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "neon",
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(null),
        redisOverride: MOCK_REDIS_DISABLED,
      },
    );

    assert.equal(neonListRes.status, 200);
    const neonList = (await neonListRes.json()) as { totalCount: number };
    assert.equal(neonList.totalCount, 2);
    assert.ok(
      core2Queries.some((q) => /from\s+"user"/i.test(q)),
      "autores devem ser resolvidos no CORE2",
    );
    assert.ok(
      profileQueries.some((q) => /from\s+"profile"/i.test(q)),
      "perfis devem ser resolvidos no PROFILE",
    );
  });

  it("3. Curtidas e dislikes persistem em COMMENTS comment_like com CORE indisponível", async () => {
    coreSqlCalls = 0;
    resetCommentsQueries();

    const likeRes = await handlePostCommentLike(
      new Request("https://hikari.local/api/comments/like", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ commentId: rootCommentId, reaction: "like" }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getAuthSql: async () => core2Sql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        getOperationsSql: async () => operationsSql,
        resolveUser: makeResolveUser(userB),
        evaluateGate: async () => ALLOW_GATE,
      },
    );

    assert.equal(likeRes.status, 200);
    const likeBody = (await likeRes.json()) as {
      liked: boolean;
      disliked: boolean;
      likes: number;
      dislikes: number;
      userReaction: string | null;
    };
    assert.equal(likeBody.liked, true);
    assert.equal(likeBody.disliked, false);
    assert.equal(likeBody.likes, 1);
    assert.equal(likeBody.userReaction, "like");

    const dislikeRes = await handlePostCommentLike(
      new Request("https://hikari.local/api/comments/like", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ commentId: rootCommentId, reaction: "dislike" }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getAuthSql: async () => core2Sql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        getOperationsSql: async () => operationsSql,
        resolveUser: makeResolveUser(userB),
        evaluateGate: async () => ALLOW_GATE,
      },
    );

    assert.equal(dislikeRes.status, 200);
    const dislikeBody = (await dislikeRes.json()) as {
      liked: boolean;
      disliked: boolean;
      likes: number;
      dislikes: number;
      userReaction: string | null;
    };
    assert.equal(dislikeBody.liked, false);
    assert.equal(dislikeBody.disliked, true);
    assert.equal(dislikeBody.likes, 0);
    assert.equal(dislikeBody.dislikes, 1);
    assert.equal(dislikeBody.userReaction, "dislike");

    assert.ok(
      commentsQueries.some((q) => /"comment_like"/i.test(q)),
      "curtidas e dislikes devem usar comment_like no COMMENTS",
    );
  });

  it("4. Denúncias, marcação de spoiler e fixar/desafixar persistem em COMMENTS sem depender de CORE", async () => {
    coreSqlCalls = 0;
    resetCommentsQueries();

    const reportRes = await handlePostCommentsModeration(
      new Request("https://hikari.local/api/comments/moderation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: rootCommentId,
          action: "report",
          reason: "spam",
          details: "teste sem CORE",
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "turso",
        resolveAnimeCandidates: async (id) => ({
          canonicalId: id,
          candidateIds: [id],
        }),
        resolveEquivalentEpisodeIds: async (_ids, epId) => ({
          canonicalEpisodeId: epId,
          candidateEpisodeIds: [epId],
        }),
        resolveUser: makeResolveUser(userB),
        isAdmin: async () => false,
      },
    );
    assert.equal(reportRes.status, 200);

    const spoilerRes = await handlePostCommentsModeration(
      new Request("https://hikari.local/api/comments/moderation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: rootCommentId,
          action: "spoiler",
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "turso",
        resolveAnimeCandidates: async (id) => ({
          canonicalId: id,
          candidateIds: [id],
        }),
        resolveEquivalentEpisodeIds: async (_ids, epId) => ({
          canonicalEpisodeId: epId,
          candidateEpisodeIds: [epId],
        }),
        resolveUser: makeResolveUser(adminUser),
        isAdmin: async () => true,
      },
    );
    assert.equal(spoilerRes.status, 200);
    const spoilerBody = (await spoilerRes.json()) as {
      success: boolean;
      action: string;
      isSpoiler: boolean;
    };
    assert.equal(spoilerBody.success, true);
    assert.equal(spoilerBody.isSpoiler, true);

    const pinRes = await handlePostCommentsModeration(
      new Request("https://hikari.local/api/comments/moderation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: rootCommentId,
          action: "pin",
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "turso",
        resolveAnimeCandidates: async (id) => ({
          canonicalId: id,
          candidateIds: [id],
        }),
        resolveEquivalentEpisodeIds: async (_ids, epId) => ({
          canonicalEpisodeId: epId,
          candidateEpisodeIds: [epId],
        }),
        resolveUser: makeResolveUser(adminUser),
        isAdmin: async () => true,
      },
    );
    assert.equal(pinRes.status, 200);
    const pinBody = (await pinRes.json()) as { success: boolean; action: string };
    assert.equal(pinBody.success, true);
    assert.equal(pinBody.action, "pin");

    const pinnedRows = await commentsSql.query<{ commentId: string }>(
      `SELECT "commentId" FROM "comment_pinned" WHERE "commentId" = $1`,
      [rootCommentId],
    );
    assert.equal(pinnedRows.length, 1);

    const unpinRes = await handlePostCommentsModeration(
      new Request("https://hikari.local/api/comments/moderation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: rootCommentId,
          action: "unpin",
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "turso",
        resolveAnimeCandidates: async (id) => ({
          canonicalId: id,
          candidateIds: [id],
        }),
        resolveEquivalentEpisodeIds: async (_ids, epId) => ({
          canonicalEpisodeId: epId,
          candidateEpisodeIds: [epId],
        }),
        resolveUser: makeResolveUser(adminUser),
        isAdmin: async () => true,
      },
    );
    assert.equal(unpinRes.status, 200);
    const unpinBody = (await unpinRes.json()) as { success: boolean; action: string };
    assert.equal(unpinBody.success, true);
    assert.equal(unpinBody.action, "unpin");

    const unpinnedRows = await commentsSql.query<{ commentId: string }>(
      `SELECT "commentId" FROM "comment_pinned" WHERE "commentId" = $1`,
      [rootCommentId],
    );
    assert.equal(unpinnedRows.length, 0);

    assert.equal(coreSqlCalls, 0);
    assert.ok(commentsQueries.some((q) => /"comment_report"/i.test(q)));
    assert.ok(commentsQueries.some((q) => /"comment_pinned"/i.test(q)));
  });

  it("5. Edição e exclusão operam exclusivamente em COMMENTS com CORE indisponível", async () => {
    coreSqlCalls = 0;
    resetCommentsQueries();

    const editRes = await handlePostCommentsEdit(
      new Request("https://hikari.local/api/comments/edit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: replyCommentId,
          action: "edit",
          content: "Resposta editada sem CORE",
          isSpoiler: true,
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getOperationsSql: async () => operationsSql,
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(userB),
        isAdmin: async () => false,
      },
    );
    assert.equal(editRes.status, 200);
    const editBody = (await editRes.json()) as {
      comment: { content: string; isSpoiler: boolean };
    };
    assert.equal(editBody.comment.content, "Resposta editada sem CORE");
    assert.equal(editBody.comment.isSpoiler, true);

    const deleteRes = await handlePostCommentsEdit(
      new Request("https://hikari.local/api/comments/edit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: replyCommentId,
          action: "delete",
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getOperationsSql: async () => operationsSql,
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(userB),
        isAdmin: async () => false,
      },
    );
    assert.equal(deleteRes.status, 200);

    const remaining = await commentsSql.query<{ id: string }>(
      `SELECT "id" FROM "comment" WHERE "id" = $1`,
      [replyCommentId],
    );
    assert.equal(remaining.length, 0);
    assert.equal(coreSqlCalls, 0);
  });

  it("6. Digitação e updates roteiam manutenção para OPERATIONS e persistem comment_typing em COMMENTS", async () => {
    coreSqlCalls = 0;
    resetCommentsQueries();
    resetOperationsQueries();

    const typingPostRes = await handlePostCommentsTyping(
      new Request("https://hikari.local/api/comments/typing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          animeId: "anime-core-off-1",
          episodeId: "ep-1",
          active: true,
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getOperationsSql: async () => operationsSql,
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(userA),
      },
    );
    assert.equal(typingPostRes.status, 200);
    assert.equal(coreSqlCalls, 0);

    const typingGetRes = await handleGetCommentsTyping(
      new Request(
        "https://hikari.local/api/comments/typing?animeId=anime-core-off-1&episodeId=ep-1",
      ),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getOperationsSql: async () => operationsSql,
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(null),
      },
    );
    assert.equal(typingGetRes.status, 200);
    const typingView = (await typingGetRes.json()) as {
      isTyping: boolean;
      typingCount: number;
    };
    assert.equal(typingView.isTyping, true);
    assert.equal(typingView.typingCount, 1);

    // Insere registro expirado de digitação para acionar limpeza no GET /api/comments/updates
    await commentsSql.query(
      `INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt")
       VALUES ('anime-core-off-1', 'ep-1', 'expired-user-1', CURRENT_TIMESTAMP - INTERVAL '5 minutes', CURRENT_TIMESTAMP)
       ON CONFLICT ("animeId", "episodeId", "userId")
       DO UPDATE SET "expiresAt" = CURRENT_TIMESTAMP - INTERVAL '5 minutes'`,
    );

    resetOperationsQueries();
    const updatesRes = await handleGetCommentUpdates(
      new Request(
        "https://hikari.local/api/comments/updates?animeId=anime-core-off-1&episodeId=ep-1&since=1970-01-01T00:00:00.000Z&includeTyping=1&includeComments=1",
      ),
      {
        getSql: unavailableCoreGetSql,
        getAuthSql: async () => core2Sql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "turso",
        resolveAnimeCandidates: async (id) => ({
          canonicalId: id,
          candidateIds: [id],
        }),
        resolveEquivalentEpisodeIds: async (_ids, epId) => ({
          canonicalEpisodeId: epId,
          candidateEpisodeIds: [epId],
        }),
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(null),
        redisOverride: MOCK_REDIS_DISABLED,
        getSyncState: noSyncState,
      },
    );

    assert.equal(updatesRes.status, 200);
    assert.equal(coreSqlCalls, 0);
    const updatesBody = (await updatesRes.json()) as {
      items: unknown[];
      totalCount: number;
      typing: { isTyping: boolean; typingCount: number };
    };
    assert.ok(Array.isArray(updatesBody.items));
    assert.equal(updatesBody.totalCount, 1);
    assert.equal(updatesBody.typing.isTyping, true);
    assert.equal(updatesBody.typing.typingCount, 1);

    assert.ok(
      operationsQueries.some((q) => /"admin_settings"/i.test(q)),
      "comments.updates deve validar manutenção da limpeza de digitação em OPERATIONS",
    );
    assert.ok(
      commentsQueries.some((q) => /"comment_typing"/i.test(q)),
      "comment_typing deve operar exclusivamente no banco COMMENTS",
    );
  });

  it("7. Manutenção e banimentos (incluindo expiração automática) usam OPERATIONS mesmo com CORE indisponível", async () => {
    coreSqlCalls = 0;

    // 7a. Manutenção ativada no OPERATIONS bloqueia escrita em comentários
    await operationsSql.query(
      `UPDATE "admin_settings" SET "value" = 'true' WHERE "key" = 'maintenance_mode'`,
    );

    const blockedPostRes = await handlePostComments(
      new Request("https://hikari.local/api/comments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          animeId: "anime-core-off-1",
          episodeId: "ep-1",
          content: "Bloqueado por manutenção",
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "turso",
        resolveAnimeCandidates: async (id) => ({
          canonicalId: id,
          candidateIds: [id],
        }),
        resolveEquivalentEpisodeIds: async (_ids, epId) => ({
          canonicalEpisodeId: epId,
          candidateEpisodeIds: [epId],
        }),
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(userA),
        getRedisClient: (() => null) as unknown as typeof import("@/lib/redis").getRedisInternalClient,
      },
    );
    assert.equal(blockedPostRes.status, 503);

    await operationsSql.query(
      `UPDATE "admin_settings" SET "value" = 'false' WHERE "key" = 'maintenance_mode'`,
    );

    // 7b. Banimento ativo no OPERATIONS bloqueia escrita e aparece no GET autenticado sem depender do CORE
    const futureExpiry = Date.now() + 3_600_000;
    await operationsSql.query(
      `INSERT INTO "admin_settings" ("key", "value")
       VALUES ($1, $2)
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`,
      [
        `comment_ban:${userA.id}`,
        JSON.stringify({
          status: "active",
          banId: "ban-active-1",
          userId: userA.id,
          reason: "Spam recorrente",
          durationPreset: "24h",
          durationLabel: "24 horas",
          durationMs: 86_400_000,
          isPermanent: false,
          bannedAt: Date.now() - 10_000,
          expiresAt: futureExpiry,
          bannedBy: adminUser.id,
          bannedByName: adminUser.name,
          updatedAt: Date.now() - 10_000,
        }),
      ],
    );

    const bannedGetRes = await handleGetComments(
      new Request(
        "https://hikari.local/api/comments?animeId=anime-core-off-1&episodeId=ep-1",
        { headers: { cookie: "better-auth.session_token=valid-token" } },
      ),
      {
        getSql: unavailableCoreGetSql,
        getAuthSql: async () => core2Sql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        getOperationsSql: async () => operationsSql,
        catalogReadSourceOverride: "turso",
        resolveAnimeCandidates: async (id) => ({
          canonicalId: id,
          candidateIds: [id],
        }),
        resolveEquivalentEpisodeIds: async (_ids, epId) => ({
          canonicalEpisodeId: epId,
          candidateEpisodeIds: [epId],
        }),
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(userA),
        redisOverride: MOCK_REDIS_DISABLED,
      },
    );
    assert.equal(bannedGetRes.status, 200);
    const bannedGetBody = (await bannedGetRes.json()) as {
      currentUserBan: { reason: string } | null;
    };
    assert.equal(bannedGetBody.currentUserBan?.reason, "Spam recorrente");

    const bannedTypingRes = await handlePostCommentsTyping(
      new Request("https://hikari.local/api/comments/typing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          animeId: "anime-core-off-1",
          episodeId: "ep-1",
          active: true,
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getOperationsSql: async () => operationsSql,
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(userA),
      },
    );
    assert.equal(bannedTypingRes.status, 403);

    // 7c. Banimento temporário expirado no OPERATIONS gera tombstone e libera o usuário mesmo sem CORE
    await operationsSql.query(
      `UPDATE "admin_settings"
       SET "value" = $2
       WHERE "key" = $1`,
      [
        `comment_ban:${userA.id}`,
        JSON.stringify({
          status: "active",
          banId: "ban-expired-1",
          userId: userA.id,
          reason: "Banimento expirado",
          durationPreset: "1h",
          durationLabel: "1 hora",
          durationMs: 3_600_000,
          isPermanent: false,
          bannedAt: Date.now() - 7_200_000,
          expiresAt: Date.now() - 60_000,
          bannedBy: adminUser.id,
          bannedByName: adminUser.name,
          updatedAt: Date.now() - 7_200_000,
        }),
      ],
    );

    const unbannedTypingRes = await handlePostCommentsTyping(
      new Request("https://hikari.local/api/comments/typing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          animeId: "anime-core-off-1",
          episodeId: "ep-1",
          active: false,
        }),
      }),
      {
        getSql: unavailableCoreGetSql,
        getCommentsSql: async () => commentsSql,
        getOperationsSql: async () => operationsSql,
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: makeResolveUser(userA),
      },
    );
    assert.equal(unbannedTypingRes.status, 200);

    const banAfterRows = await operationsSql.query<{ value: string }>(
      `SELECT "value" FROM "admin_settings" WHERE "key" = $1`,
      [`comment_ban:${userA.id}`],
    );
    const parsedBanAfter = JSON.parse(banAfterRows[0].value) as {
      status: string;
      tombstone?: boolean;
    };
    assert.equal(parsedBanAfter.status, "expired");
    assert.equal(parsedBanAfter.tombstone, true);
    assert.equal(coreSqlCalls, 0);
  });
});

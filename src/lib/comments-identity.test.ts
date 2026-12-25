import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import {
  resolveCommentAnimeCandidateIds,
  resolveCommentAuthUserSql,
  resolveCommentEquivalentEpisodeIds,
} from "@/lib/comments-identity.server";
import {
  handleGetComments,
  handlePostComments,
} from "@/routes/api/comments";
import { handleGetCommentUpdates } from "@/routes/api/comments.updates";
import { handlePostCommentsModeration } from "@/routes/api/comments.moderation";
import type { evaluateAdaptiveGate } from "@/lib/security/adaptive-gate.server";

type AdaptiveGateResult = Awaited<ReturnType<typeof evaluateAdaptiveGate>>;

const ALLOW_GATE = {
  status: "allow",
  trustStatus: "trusted",
  shouldRenewTrust: false,
  redisAvailable: true,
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

async function applySqlFiles(pg: PGlite, relativeDir: string, files: string[]) {
  for (const file of files) {
    const sqlText = fs.readFileSync(
      path.join(process.cwd(), relativeDir, file),
      "utf8",
    );
    await pg.exec(sqlText);
  }
}

describe("comments-identity & isolation from legacy CORE", () => {
  let commentsPg: PGlite;
  let core2Pg: PGlite;
  let profilePg: PGlite;
  let corePg: PGlite;

  let commentsSql: Sql;
  let core2Sql: Sql;
  let profileSql: Sql;
  let coreSql: Sql;
  let coreQueries: string[];
  let resetCoreQueries: () => void;

  const originalEnv: Record<string, string | undefined> = {};
  const trackedKeys = [
    "DATABASE_URL_CORE_2",
    "HIKARI_CATALOG_READ_SOURCE",
    "TURSO_DATABASE_URL",
    "TURSO_AUTH_TOKEN",
    "TURSO_SPLIT_MODE",
    "TURSO_CATALOG_DATABASE_URL",
    "TURSO_CATALOG_AUTH_TOKEN",
    "TURSO_EPISODES_DATABASE_URL",
    "TURSO_EPISODES_AUTH_TOKEN",
    "TURSO_PUBLIC_READ_DATABASE_URL",
    "TURSO_PUBLIC_READ_AUTH_TOKEN",
    "VITE_AUTH_ENABLED",
    "HIKARI_ADMIN_EMAILS",
  ];

  before(async () => {
    for (const k of trackedKeys) {
      originalEnv[k] = process.env[k];
    }

    commentsPg = new PGlite();
    core2Pg = new PGlite();
    profilePg = new PGlite();
    corePg = new PGlite();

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

    // Minimal CORE tables needed ONLY for write-side ban/maintenance guards
    await corePg.exec(`
      create table if not exists "admin_settings" (
        "key" text primary key,
        "value" text not null,
        "updatedAt" timestamptz default CURRENT_TIMESTAMP not null
      );
      create table if not exists "user_block" (
        "blockerId" text not null,
        "blockedId" text not null,
        primary key ("blockerId", "blockedId")
      );
      create table if not exists "catalog_anime" (
        "id" text primary key,
        "anilistId" integer,
        "malId" integer,
        "kitsuId" integer,
        "duplicate_of_id" text,
        "archived_at" timestamptz
      );
      create table if not exists "catalog_anime_alias" (
        "alias_id" text primary key,
        "canonical_anime_id" text not null
      );
      create table if not exists "catalog_episode" (
        "id" text primary key,
        "animeId" text not null,
        "seasonNumber" integer default 1 not null,
        "number" integer not null,
        "published" boolean default true not null
      );
    `);

    const wrappedComments = wrapPGliteWithSpy(commentsPg);
    const wrappedCore2 = wrapPGliteWithSpy(core2Pg);
    const wrappedProfile = wrapPGliteWithSpy(profilePg);
    const wrappedCore = wrapPGliteWithSpy(corePg);

    commentsSql = wrappedComments.sql;
    core2Sql = wrappedCore2.sql;
    profileSql = wrappedProfile.sql;
    coreSql = wrappedCore.sql;
    coreQueries = wrappedCore.queries;
    resetCoreQueries = wrappedCore.resetQueries;

    // Seed author in CORE 2 + profile in PROFILE
    await core2Pg.query(
      `insert into "user" ("id", "name", "email", "emailVerified", "image")
       values ($1, $2, $3, true, $4)`,
      ["user-alice", "Alice Core2", "alice@example.com", "https://img.example/core2-alice.png"],
    );
    await profilePg.query(
      `insert into "profile" ("userId", "nick", "avatarUrl")
       values ($1, $2, $3)`,
      ["user-alice", "AliceNick", "https://img.example/profile-alice.png"],
    );

    // Seed comment + like in COMMENTS DB (matching alias anime/episode IDs)
    await commentsPg.query(
      `insert into "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6::timestamptz, $6::timestamptz)`,
      [
        "cmt-1",
        "user-alice",
        "anime-alias-1",
        "ep-alias-1",
        "Comentário salvo no COMMENTS DB!",
        "2026-12-24T12:00:00.000Z",
      ],
    );
    await commentsPg.query(
      `insert into "comment_like" ("id", "commentId", "userId", "type")
       values ($1, $2, $3, 'like')`,
      ["like-1", "cmt-1", "user-bob"],
    );
  });

  afterEach(() => {
    for (const k of trackedKeys) {
      if (originalEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = originalEnv[k];
      }
    }
    resetCoreQueries();
  });

  after(async () => {
    await Promise.all([
      commentsPg?.close(),
      core2Pg?.close(),
      profilePg?.close(),
      corePg?.close(),
    ]);
  });

  it("GET /api/comments works in turso mode with legacy CORE unavailable (0 CORE calls)", async () => {
    let legacyCoreCalls = 0;
    const req = new Request(
      "https://hikaritv.cc.cd/api/comments?animeId=anime-canon-1&episodeId=ep-canon-1",
    );

    const res = await handleGetComments(req, {
      getSql: async () => {
        legacyCoreCalls += 1;
        throw new Error("Legacy CORE exceeded quota (504)");
      },
      getAuthSql: async () => core2Sql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      catalogReadSourceOverride: "turso",
      resolveAnimeCandidates: async (id) => ({
        canonicalId: id,
        candidateIds: ["anime-canon-1", "anime-alias-1"],
      }),
      resolveEquivalentEpisodeIds: async (_animeIds, epId) => ({
        canonicalEpisodeId: epId,
        candidateEpisodeIds: ["ep-canon-1", "ep-alias-1"],
      }),
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: null,
    });

    assert.equal(res.status, 200);
    assert.equal(legacyCoreCalls, 0, "GET /api/comments não deve tocar no CORE legado");

    const body = (await res.json()) as {
      comments: Array<{
        id: string;
        content: string;
        userName: string;
        userNick: string | null;
        userImage: string | null;
        likes: number;
      }>;
      totalCount: number;
    };

    assert.equal(body.totalCount, 1);
    assert.equal(body.comments.length, 1);
    assert.equal(body.comments[0]?.id, "cmt-1");
    assert.equal(body.comments[0]?.content, "Comentário salvo no COMMENTS DB!");
    assert.equal(body.comments[0]?.userName, "AliceNick");
    assert.equal(body.comments[0]?.userNick, "AliceNick");
    assert.equal(
      body.comments[0]?.userImage,
      "https://img.example/profile-alice.png",
    );
    assert.equal(body.comments[0]?.likes, 1);
  });

  it("GET /api/comments empty room makes 0 calls to legacy CORE and 0 calls to auth DB", async () => {
    let legacyCoreCalls = 0;
    let authSqlCalls = 0;

    const req = new Request(
      "https://hikaritv.cc.cd/api/comments?animeId=anime-empty&episodeId=anime",
    );

    const res = await handleGetComments(req, {
      getSql: async () => {
        legacyCoreCalls += 1;
        throw new Error("Legacy CORE should not be called");
      },
      getAuthSql: async () => {
        authSqlCalls += 1;
        return core2Sql;
      },
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      catalogReadSourceOverride: "turso",
      resolveAnimeCandidates: async (id) => ({
        canonicalId: id,
        candidateIds: [id],
      }),
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: null,
    });

    assert.equal(res.status, 200);
    assert.equal(legacyCoreCalls, 0);
    assert.equal(authSqlCalls, 0);

    const body = (await res.json()) as { comments: unknown[]; totalCount: number };
    assert.equal(body.totalCount, 0);
    assert.deepEqual(body.comments, []);
  });

  it("GET /api/comments/updates (includeComments=1) works in turso mode with 0 legacy CORE calls", async () => {
    let legacyCoreCalls = 0;
    const req = new Request(
      "https://hikaritv.cc.cd/api/comments/updates?animeId=anime-canon-1&episodeId=ep-canon-1&since=2026-12-24T11:00:00.000Z&includeComments=1",
    );

    const res = await handleGetCommentUpdates(req, {
      getSql: async () => {
        legacyCoreCalls += 1;
        throw new Error("Legacy CORE exceeded quota (504)");
      },
      getAuthSql: async () => core2Sql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      catalogReadSourceOverride: "turso",
      resolveAnimeCandidates: async (id) => ({
        canonicalId: id,
        candidateIds: ["anime-canon-1", "anime-alias-1"],
      }),
      resolveEquivalentEpisodeIds: async (_animeIds, epId) => ({
        canonicalEpisodeId: epId,
        candidateEpisodeIds: ["ep-canon-1", "ep-alias-1"],
      }),
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: null,
    });

    assert.equal(res.status, 200);
    assert.equal(
      legacyCoreCalls,
      0,
      "GET /api/comments/updates não deve tocar no CORE legado",
    );

    const body = (await res.json()) as {
      items: Array<{ id: string }>;
      comments: Array<{ id: string; userName: string }>;
      totalCount: number;
    };

    assert.equal(body.totalCount, 1);
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0]?.id, "cmt-1");
    assert.equal(body.comments[0]?.userName, "AliceNick");
  });

  it("POST /api/comments in turso mode persists on COMMENTS DB without querying catalog tables on CORE", async () => {
    const req = new Request("https://hikaritv.cc.cd/api/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        animeId: "anime-canon-1",
        episodeId: "ep-canon-1",
        content: "Novo comentário sem consultar catálogo no CORE",
      }),
    });

    const res = await handlePostComments(req, {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      catalogReadSourceOverride: "turso",
      resolveAnimeCandidates: async () => ({
        canonicalId: "anime-canon-1",
        candidateIds: ["anime-canon-1", "anime-alias-1"],
      }),
      resolveEquivalentEpisodeIds: async () => ({
        canonicalEpisodeId: "ep-canon-1",
        candidateEpisodeIds: ["ep-canon-1", "ep-alias-1"],
      }),
      resolveUser: async () => ({
        id: "user-alice",
        name: "Alice Core2",
        email: "alice@example.com",
        image: "https://img.example/core2-alice.png",
      }),
      evaluateGate: async () => ALLOW_GATE,
    });

    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      comment: { id: string; animeId: string; episodeId: string; content: string };
    };
    assert.equal(body.comment.animeId, "anime-canon-1");
    assert.equal(body.comment.episodeId, "ep-canon-1");
    assert.equal(
      body.comment.content,
      "Novo comentário sem consultar catálogo no CORE",
    );

    const touchedCatalogOnCore = coreQueries.some((q) =>
      /catalog_anime|catalog_episode/i.test(q),
    );
    assert.equal(
      touchedCatalogOnCore,
      false,
      `POST /api/comments não deve consultar catálogo no CORE. Queries: ${coreQueries.join(" | ")}`,
    );

    // Verify row persisted in COMMENTS DB
    const check = await commentsPg.query<{ content: string }>(
      `select "content" from "comment" where "id" = $1`,
      [body.comment.id],
    );
    assert.equal(
      check.rows[0]?.content,
      "Novo comentário sem consultar catálogo no CORE",
    );
  });

  it("resolveCommentEquivalentEpisodeIds short-circuits episodeId='anime' with 0 DB calls", async () => {
    let coreCalls = 0;
    const res = await resolveCommentEquivalentEpisodeIds(
      "anime-1",
      ["anime-1"],
      "anime",
      {
        ensureCoreSql: async () => {
          coreCalls += 1;
          throw new Error("Should not call CORE");
        },
        catalogReadSourceOverride: "turso",
      },
    );
    assert.deepEqual(res, {
      canonicalEpisodeId: "anime",
      candidateEpisodeIds: ["anime"],
    });
    assert.equal(coreCalls, 0);
  });

  it("resolveCommentAnimeCandidateIds propagates Turso error without silent fallback to CORE", async () => {
    let coreCalls = 0;
    delete process.env.TURSO_DATABASE_URL;
    delete process.env.TURSO_CATALOG_DATABASE_URL;
    delete process.env.TURSO_PUBLIC_READ_DATABASE_URL;
    delete process.env.TURSO_SPLIT_MODE;

    await assert.rejects(
      () =>
        resolveCommentAnimeCandidateIds("anime-1", {
          ensureCoreSql: async () => {
            coreCalls += 1;
            return coreSql;
          },
          catalogReadSourceOverride: "turso",
        }),
    );
    assert.equal(
      coreCalls,
      0,
      "Em modo turso, falha do Turso nunca deve fazer fallback silencioso para CORE",
    );
  });

  it("resolveCommentAuthUserSql respects precedence: getAuthSql > explicit CORE override > CORE 2 > CORE", async () => {
    // 1. Explicit getAuthSql always wins
    const pickedExplicit = await resolveCommentAuthUserSql({
      getAuthSql: async () => core2Sql,
      hasExplicitCoreSqlOverride: true,
      ensureCoreSql: async () => coreSql,
    });
    assert.equal(pickedExplicit, core2Sql);

    // 2. Explicit CORE override skips CORE 2 even when DATABASE_URL_CORE_2 is configured
    process.env.DATABASE_URL_CORE_2 = "postgresql://user:pass@localhost:5432/core2";
    const pickedCoreOverride = await resolveCommentAuthUserSql({
      hasExplicitCoreSqlOverride: true,
      ensureCoreSql: async () => coreSql,
    });
    assert.equal(pickedCoreOverride, coreSql);

    // 3. When DATABASE_URL_CORE_2 is absent and no overrides are set, falls back to ensureCoreSql
    delete process.env.DATABASE_URL_CORE_2;
    const pickedCoreFallback = await resolveCommentAuthUserSql({
      hasExplicitCoreSqlOverride: false,
      ensureCoreSql: async () => coreSql,
    });
    assert.equal(pickedCoreFallback, coreSql);

    // 4. When DATABASE_URL_CORE_2 is set and no explicit CORE override exists, picks CORE 2 SQL (not ensureCoreSql)
    process.env.DATABASE_URL_CORE_2 = "postgresql://user:pass@localhost:5432/core2";
    let ensureCoreCalled = 0;
    const pickedCore2 = await resolveCommentAuthUserSql({
      hasExplicitCoreSqlOverride: false,
      ensureCoreSql: async () => {
        ensureCoreCalled += 1;
        return coreSql;
      },
    });
    assert.notEqual(pickedCore2, coreSql);
    assert.equal(ensureCoreCalled, 0);
  });

  it("POST /api/comments/moderation (pin) in turso mode resolves identity without querying CORE catalog tables", async () => {
    // Make user-alice an admin in admin_settings or env or request headers / auth mock
    process.env.ADMIN_USER_IDS = "user-alice";
    process.env.HIKARI_ADMIN_EMAILS = "alice@example.com";

    const req = new Request("https://hikaritv.cc.cd/api/comments/moderation", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer dev-user",
      },
      body: JSON.stringify({
        action: "pin",
        commentId: "cmt-1",
      }),
    });

    const res = await handlePostCommentsModeration(req, {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      catalogReadSourceOverride: "turso",
      resolveUser: async () => ({
        id: "user-alice",
        name: "Alice",
        email: "alice@example.com",
        image: null,
      }),
      isAdmin: async () => true,
      resolveAnimeCandidates: async () => ({
        canonicalId: "anime-canon-1",
        candidateIds: ["anime-canon-1", "anime-alias-1"],
      }),
      resolveEquivalentEpisodeIds: async () => ({
        canonicalEpisodeId: "ep-canon-1",
        candidateEpisodeIds: ["ep-canon-1", "ep-alias-1"],
      }),
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as { success: boolean; action: string };
    assert.equal(body.success, true);
    assert.equal(body.action, "pin");

    const touchedCatalogOnCore = coreQueries.some((q) =>
      /catalog_anime|catalog_episode/i.test(q),
    );
    assert.equal(
      touchedCatalogOnCore,
      false,
      `POST /api/comments/moderation (pin) não deve tocar em catalog_anime/catalog_episode no CORE. Queries: ${coreQueries.join(" | ")}`,
    );
    delete process.env.ADMIN_USER_IDS;
  });
});

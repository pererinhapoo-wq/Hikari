import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { DatabaseConfigurationError, getSql, type Sql } from "@/lib/db";
import {
  COMMENTS_DATABASE_SPEC,
  CORE_DATABASE_SPEC,
  SOCIAL_DATABASE_SPEC,
  getDatabaseIdForModule,
  getDatabaseSpec,
  registerDatabaseSpec,
  registerModuleDatabase,
  unregisterCustomDatabaseSpec,
  verifyAllDatabasesIntegrity,
  verifyDatabaseIntegrity,
} from "@/lib/db-registry";
import {
  assertTransactionalCommentsOverride,
  readCommentsDatabaseUrl,
} from "@/lib/comments-db";
import { handleCleanupProgressRequest } from "@/routes/api/cron.cleanup-progress";
import { recordSocialOutboxEvent } from "@/lib/social-outbox";
import {
  handleGetComments,
  handlePostComments,
} from "@/routes/api/comments";
import { handlePostCommentLike } from "@/routes/api/comments.like";
import { handlePostCommentsEdit } from "@/routes/api/comments.edit";
import { handlePostCommentsModeration } from "@/routes/api/comments.moderation";
import { handleGetCommentUpdates } from "@/routes/api/comments.updates";
import { executeGetComments as executeGetProfileComments } from "@/lib/profile.functions";
import { handlePostAdminComments } from "@/routes/api/admin/comments";
import { handlePostAdminCommentReports } from "@/routes/api/admin/comment-reports";
import { collectTableCountsWithDiagnostics } from "@/routes/api/admin/health";
import type { AdaptiveGateResult } from "@/lib/security/adaptive-gate.server";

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
    const text = strings.join("?");
    coreQueries.push(text);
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
    await commentsPg.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }
  await commentsPg.exec(`
    CREATE TABLE IF NOT EXISTS "_comments_migrations" (
      "name" text PRIMARY KEY,
      "applied_at" timestamptz NOT NULL DEFAULT now()
    );
  `);
  for (const file of files) {
    await commentsPg.query(
      `INSERT INTO "_comments_migrations" ("name") VALUES ($1) ON CONFLICT DO NOTHING;`,
      [file],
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

async function createIsolatedProfileDatabase(): Promise<{
  profilePg: PGlite;
  profileSql: Sql;
}> {
  const profilePg = new PGlite();
  const migrationsDir = path.join(process.cwd(), "migrations", "profile");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of migrationFiles) {
    await profilePg.exec(
      fs.readFileSync(path.join(migrationsDir, file), "utf8"),
    );
  }
  const { sql } = wrapPGliteWithSpy(profilePg);
  return { profilePg, profileSql: sql };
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

const ALLOW_GATE: AdaptiveGateResult = {
  status: "allow",
  reason: "ok",
  remaining: 100,
  resetAtMs: Date.now() + 60_000,
};

describe("Multi-DB Registry, COMMENTS Separation, and CORE CU Reduction", () => {
  const runTag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const userId = `dbsep-u1-${runTag}`;
  const otherUserId = `dbsep-u2-${runTag}`;
  const adminUserId = `dbsep-admin-${runTag}`;
  const userToken = `tok-u1-${runTag}`;
  const otherToken = `tok-u2-${runTag}`;
  const adminToken = `tok-admin-${runTag}`;
  const animeId = `dbsep-anime-${runTag}`;
  const episodeId = `dbsep-ep-${runTag}`;
  let prevAdminIds: string | undefined;

  let commentsPg: PGlite;
  let commentsSql: Sql;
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

    const isolated = await createIsolatedCommentsDatabase();
    commentsPg = isolated.commentsPg;
    commentsSql = isolated.commentsSql;
    resetCommentQueries = isolated.resetCommentQueries;

    const isolatedProfile = await createIsolatedProfileDatabase();
    profilePg = isolatedProfile.profilePg;
    profileSql = isolatedProfile.profileSql;

    const isolatedSocial = await createIsolatedSocialDatabase();
    socialPg = isolatedSocial.socialPg;
    socialSql = isolatedSocial.socialSql;

    for (const u of [
      { id: userId, name: "Autor Separação", nick: `sep1_${runTag.slice(-5)}`, role: "user" },
      { id: otherUserId, name: "Leitor Separação", nick: `sep2_${runTag.slice(-5)}`, role: "user" },
      { id: adminUserId, name: "Admin Separação", nick: `sepadm_${runTag.slice(-5)}`, role: "admin" },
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
      { id: `sess-1-${runTag}`, token: userToken, uid: userId },
      { id: `sess-2-${runTag}`, token: otherToken, uid: otherUserId },
      { id: `sess-3-${runTag}`, token: adminToken, uid: adminUserId },
    ]) {
      await coreSql.query(
        `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
         VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3);`,
        [s.id, s.token, s.uid],
      );
    }

    await coreSql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt")
       VALUES ($1, 'Anime Separação DB', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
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

  after(async () => {
    process.env.ADMIN_USER_IDS = prevAdminIds;
    unregisterCustomDatabaseSpec("analytics");
    if (commentsPg) {
      await commentsPg.close();
    }
    if (profilePg) {
      await profilePg.close();
    }
    if (socialPg) {
      await socialPg.close();
    }
    const coreSql = await getSql();
    await coreSql.query(`DELETE FROM "notification" WHERE "userId" = ANY($1::text[]);`, [
      [userId, otherUserId, adminUserId],
    ]);
    await coreSql.query(`DELETE FROM "session" WHERE "token" = ANY($1::text[]);`, [
      [userToken, otherToken, adminToken],
    ]);
    await coreSql.query(`DELETE FROM "catalog_episode" WHERE "id" = $1;`, [episodeId]);
    await coreSql.query(`DELETE FROM "catalog_season" WHERE "animeId" = $1;`, [animeId]);
    await coreSql.query(`DELETE FROM "catalog_anime" WHERE "id" = $1;`, [animeId]);
    await coreSql.query(`DELETE FROM "profile" WHERE "userId" = ANY($1::text[]);`, [
      [userId, otherUserId, adminUserId],
    ]);
    await coreSql.query(`DELETE FROM "user" WHERE "id" = ANY($1::text[]);`, [
      [userId, otherUserId, adminUserId],
    ]);
  });

  it("1. db-registry enforces independent specs, module selection, extensibility, and zero silent fallback", async () => {
    assert.equal(CORE_DATABASE_SPEC.envVar, "DATABASE_URL");
    assert.equal(SOCIAL_DATABASE_SPEC.envVar, "DATABASE_URL_SOCIAL");
    assert.equal(SOCIAL_DATABASE_SPEC.allowPgliteFallbackInDev, false);
    assert.deepEqual(SOCIAL_DATABASE_SPEC.requiredTables, [
      "user_follow",
      "user_follow_request",
      "social_outbox_events",
      "social_ledger_events",
      "social_checkpoints",
      "social_block_fences",
    ]);
    assert.equal(COMMENTS_DATABASE_SPEC.envVar, "DATABASE_URL_COMMENTS");
    assert.equal(COMMENTS_DATABASE_SPEC.allowPgliteFallbackInDev, false);

    assert.equal(getDatabaseIdForModule("auth"), "core");
    assert.equal(getDatabaseIdForModule("profile"), "profile");
    assert.equal(getDatabaseIdForModule("blocks"), "social");
    assert.equal(getDatabaseIdForModule("notifications"), "operations");
    assert.equal(getDatabaseIdForModule("social"), "social");
    assert.equal(getDatabaseIdForModule("comments"), "comments");

    assert.throws(
      () => getDatabaseIdForModule("unknown_future_module"),
      DatabaseConfigurationError,
    );

    assert.throws(
      () =>
        registerDatabaseSpec({
          id: "bad_core_reuse",
          label: "Bad",
          envVar: "DATABASE_URL",
          allowPgliteFallbackInDev: false,
          migrationsDir: "migrations/bad",
          migrationsTable: "_bad_migrations",
          advisoryLockId: "884192038479",
          requiredTables: ["t1"],
        }),
      /própria variável de ambiente/,
    );

    registerDatabaseSpec({
      id: "analytics",
      label: "Hikari ANALYTICS",
      envVar: "DATABASE_URL_ANALYTICS",
      allowPgliteFallbackInDev: true, // forcibly normalized to false
      migrationsDir: "migrations/analytics",
      migrationsTable: "_analytics_migrations",
      advisoryLockId: "884192038474",
      requiredTables: ["watch_event"],
    });
    assert.equal(getDatabaseSpec("analytics").allowPgliteFallbackInDev, false);

    registerModuleDatabase("analytics_events", "analytics");
    assert.equal(getDatabaseIdForModule("analytics_events"), "analytics");

    assert.equal(
      readCommentsDatabaseUrl({
        DATABASE_URL: "postgres://core/only",
        DATABASE_URL_COMMENTS: "",
      }),
      undefined,
    );
    assert.throws(
      () => assertTransactionalCommentsOverride({ query: async () => [] } as unknown as Sql),
      /\.transaction\(\)/,
    );

    // Zero fallback when DATABASE_URL_COMMENTS is missing in integrity check
    const unconfiguredComments = await verifyDatabaseIntegrity("comments", {
      envObj: { DATABASE_URL: "postgres://core/only", DATABASE_URL_COMMENTS: "" },
    });
    assert.equal(unconfiguredComments.configured, false);
    assert.equal(unconfiguredComments.backend, "unconfigured");
    assert.equal(unconfiguredComments.status, "error");
    assert.ok(unconfiguredComments.error?.includes("DATABASE_URL_COMMENTS"));

    const coreSql = await getSql();
    const report = await verifyAllDatabasesIntegrity({
      ids: ["core", "comments"],
      overrides: {
        core: coreSql,
        comments: commentsSql,
      },
      envObj: {
        DATABASE_URL_COMMENTS: "postgres://u:p@comments.neon.tech/comments",
      },
    });
    assert.equal(report.ok, true);
    assert.equal(report.databases.core?.status, "ok");
    assert.equal(report.databases.comments?.status, "ok");
    assert.equal(report.databases.comments?.appliedMigrationsCount, 5);

    unregisterCustomDatabaseSpec("analytics");
  });

  it("2. Comments CRUD, likes, moderation, profile listing, updates short-circuit, and admin routes execute ZERO comment SQL on CORE", async () => {
    const coreSql = await getSql();
    const { spyCoreSql, coreQueries, resetCoreQueries } = wrapCoreSqlWithSpy(coreSql);
    resetCommentQueries();

    // 2a. POST comment -> writes to COMMENTS only, reads auth/ban/notification from CORE only
    const postReq = new Request("https://hikaritv.cc.cd/api/comments", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({
        animeId,
        episodeId,
        content: "Comentário separado no banco COMMENTS!",
      }),
    });
    const postRes = await handlePostComments(postReq, {
      getSql: async () => spyCoreSql,
      getSocialSql: async () => socialSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
    });
    assert.equal(postRes.status, 201);
    const createdPayload = (await postRes.json()) as {
      comment: { id: string; userName: string; content: string };
    };
    const createdCommentId = createdPayload.comment.id;
    assert.equal(createdPayload.comment.content, "Comentário separado no banco COMMENTS!");
    assert.ok(createdPayload.comment.userName.length > 0);
    assert.equal(
      coreQueries.some((q) => /"comment"|"comment_like"|"comment_report"|"comment_typing"/i.test(q)),
      false,
      "POST /api/comments não deve tocar tabelas COMMENTS no CORE",
    );

    // 2b. GET comments -> queries COMMENTS DB and hydrates author from CORE
    resetCoreQueries();
    const getReq = new Request(
      `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(episodeId)}`,
    );
    const getRes = await handleGetComments(getReq, {
      getSql: async () => spyCoreSql,
      getSocialSql: async () => socialSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
    });
    assert.equal(getRes.status, 200);
    const listPayload = (await getRes.json()) as {
      comments: Array<{ id: string; userName: string; content: string }>;
    };
    assert.equal(listPayload.comments.length, 1);
    assert.equal(listPayload.comments[0]?.id, createdCommentId);
    assert.equal(
      coreQueries.some((q) => /"comment"|"comment_like"|"comment_report"/i.test(q)),
      false,
    );

    // 2c. POST like -> writes comment_like to COMMENTS DB and creates notification on CORE
    resetCoreQueries();
    const likeReq = new Request("https://hikaritv.cc.cd/api/comments/like", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${otherToken}`,
      },
      body: JSON.stringify({ commentId: createdCommentId, reaction: "like" }),
    });
    const likeRes = await handlePostCommentLike(likeReq, {
      getSql: async () => spyCoreSql,
      getSocialSql: async () => socialSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
    });
    assert.equal(likeRes.status, 200);
    const likePayload = (await likeRes.json()) as {
      likes: number;
      liked: boolean;
    };
    assert.equal(likePayload.likes, 1);
    assert.equal(likePayload.liked, true);
    assert.equal(
      coreQueries.some((q) => /"comment"|"comment_like"/i.test(q)),
      false,
    );

    // 2d. POST report -> inserts comment_report in COMMENTS DB only
    resetCoreQueries();
    const reportReq = new Request("https://hikaritv.cc.cd/api/comments/moderation", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${otherToken}`,
      },
      body: JSON.stringify({
        action: "report",
        commentId: createdCommentId,
        reason: "spam",
      }),
    });
    const reportRes = await handlePostCommentsModeration(reportReq, {
      getSql: async () => spyCoreSql,
      getSocialSql: async () => socialSql,
      getCommentsSql: async () => commentsSql,
      evaluateGate: async () => ALLOW_GATE,
    });
    assert.equal(reportRes.status, 200);
    assert.equal(
      coreQueries.some((q) => /"comment"|"comment_report"/i.test(q)),
      false,
    );

    // 2e. Profile recent comments -> queries COMMENTS DB and hydrates anime title from CORE
    resetCoreQueries();
    const profRes = await executeGetProfileComments(
      spyCoreSql,
      userId,
      userId,
      true,
      1,
      10,
      commentsSql,
      profileSql,
      spyCoreSql,
    );
    assert.equal(profRes.items.length, 1);
    assert.equal(profRes.items[0]?.animeTitle, "Anime Separação DB");
    assert.equal(
      coreQueries.some((q) => /"comment"|"comment_like"/i.test(q)),
      false,
    );

    // 2f. comments.updates short-circuit with warm Redis state -> ZERO queries on CORE and COMMENTS
    resetCoreQueries();
    resetCommentQueries();
    const nowMs = Date.now();
    const updRes = await handleGetCommentUpdates(
      new Request(
        `https://hikaritv.cc.cd/api/comments/updates?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(episodeId)}&since=${encodeURIComponent(new Date(nowMs - 5000).toISOString())}`,
      ),
      {
        getSql: async () => {
          throw new Error("CORE SQL não deve ser aberto em short-circuit Redis!");
        },
        getCommentsSql: async () => {
          throw new Error("COMMENTS SQL não deve ser aberto em short-circuit Redis!");
        },
        evaluateGate: async () => ALLOW_GATE,
        getSyncState: async () => ({
          roomts: nowMs - 10_000,
          cacheSyncedAt: nowMs - 1000,
        }),
      },
    );
    assert.equal(updRes.status, 200);
    assert.equal(coreQueries.length, 0);

    // 2g. Admin resolve report & toggle spoiler on COMMENTS DB
    resetCoreQueries();
    const adminModRes = await handlePostCommentsModeration(
      new Request("https://hikaritv.cc.cd/api/comments/moderation", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          action: "spoiler",
          commentId: createdCommentId,
          isSpoiler: true,
        }),
      }),
      {
        getSql: async () => spyCoreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
      },
    );
    assert.equal(adminModRes.status, 200);

    const resolveReportRes = await handlePostAdminCommentReports(
      new Request("https://hikaritv.cc.cd/api/admin/comment-reports", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          action: "resolve",
          commentId: createdCommentId,
        }),
      }),
      {
        assertSameSite: () => {},
        verifyAdmin: async () => ({
          id: adminUserId,
          email: `${adminUserId}@hikaritv.test`,
        }),
        getSql: async () => spyCoreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
      },
    );
    assert.equal(resolveReportRes.status, 200);

    const adminDeleteRes = await handlePostAdminComments(
      new Request("https://hikaritv.cc.cd/api/admin/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          action: "delete",
          commentId: createdCommentId,
        }),
      }),
      {
        assertSameSite: () => {},
        verifyAdmin: async () => ({
          id: adminUserId,
          email: `${adminUserId}@hikaritv.test`,
        }),
        getSql: async () => spyCoreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
      },
    );
    assert.equal(adminDeleteRes.status, 200);
    assert.equal(
      coreQueries.some((q) => /"comment"|"comment_like"|"comment_report"/i.test(q)),
      false,
    );

    // 2h. DELETE via comments.edit (also verify remaining check after re-insert)
    const rePostRes = await handlePostComments(
      new Request("https://hikaritv.cc.cd/api/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({ animeId, episodeId, content: "Segundo comentário" }),
      }),
      {
        getSql: async () => spyCoreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    const secondId = ((await rePostRes.json()) as { comment: { id: string } }).comment.id;
    const delRes = await handlePostCommentsEdit(
      new Request("https://hikaritv.cc.cd/api/comments/edit", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${userToken}`,
        },
        body: JSON.stringify({ action: "delete", commentId: secondId }),
      }),
      {
        getSql: async () => spyCoreSql,
        getSocialSql: async () => socialSql,
        getCommentsSql: async () => commentsSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(delRes.status, 200);
    const remaining = await commentsSql<{ id: string }>`
      SELECT "id" FROM "comment" WHERE "animeId" = ${animeId}
    `;
    assert.equal(remaining.length, 0);
  });

  it("3. Health diagnostics marks comment/comment_report as error without falling back to CORE", async () => {
    const coreSql = await getSql();
    const { spyCoreSql, coreQueries } = wrapCoreSqlWithSpy(coreSql);

    const prevCommentsUrl = process.env.DATABASE_URL_COMMENTS;
    const prevProfileUrl = process.env.DATABASE_URL_PROFILE;
    process.env.DATABASE_URL_COMMENTS = "";
    process.env.DATABASE_URL_PROFILE = "";
    try {
      const counts = await collectTableCountsWithDiagnostics(spyCoreSql, null, null);
      const commentRow = counts.find((c) => c.name === "comment");
      const reportRow = counts.find((c) => c.name === "comment_report");
      const profileRow = counts.find((c) => c.name === "profile");
      const userRow = counts.find((c) => c.name === "user");

      assert.equal(userRow?.status, "ok");
      assert.equal(commentRow?.status, "error");
      assert.equal(reportRow?.status, "error");
      assert.equal(profileRow?.status, "error");
      assert.ok(commentRow?.error);
      assert.ok(profileRow?.error);
      assert.equal(
        coreQueries.some((q) => /"comment"|"comment_report"|"profile"/i.test(q)),
        false,
        "health.ts nunca deve consultar comment/comment_report/profile no CORE",
      );
    } finally {
      if (prevCommentsUrl === undefined) {
        delete process.env.DATABASE_URL_COMMENTS;
      } else {
        process.env.DATABASE_URL_COMMENTS = prevCommentsUrl;
      }
      if (prevProfileUrl === undefined) {
        delete process.env.DATABASE_URL_PROFILE;
      } else {
        process.env.DATABASE_URL_PROFILE = prevProfileUrl;
      }
    }
  });

  it("4. CORE CU reductions: cleanup-progress skips heavy scan on empty probe & social-outbox avoids in-tx wakeups", async () => {
    // 4a. cleanup-progress skips heavy DISTINCT ON + DELETE scan when probe is false
    const cronQueries: string[] = [];
    const mockCronSql = {
      async query(sqlText: string) {
        cronQueries.push(sqlText);
        if (sqlText.includes("SELECT EXISTS")) {
          return [{ hasExpired: false }];
        }
        throw new Error("Heavy DELETE scan should not run when probe returns false!");
      },
    } as unknown as Sql;

    const cronRes = await handleCleanupProgressRequest(
      new Request("https://hikaritv.cc.cd/api/cron/cleanup-progress"),
      {
        verifyCronSecret: () => true,
        getSql: async () => mockCronSql,
      },
    );
    assert.equal(cronRes.status, 200);
    const cronJson = (await cronRes.json()) as {
      success: boolean;
      deleted: number;
      skippedHeavyScan: boolean;
    };
    assert.equal(cronJson.success, true);
    assert.equal(cronJson.deleted, 0);
    assert.equal(cronJson.skippedHeavyScan, true);
    assert.equal(cronQueries.length, 1);

    // 4b. recordSocialOutboxEvent executes strictly within caller tx without background CORE/SOCIAL wakeups
    const txQueries: string[] = [];
    const outboxRow = {
      id: "evt-1",
      eventType: "new_follower",
      actorId: "u1",
      targetUserId: "u2",
      dedupKey: "new_follower:u1:u2",
      payload: {},
      status: "pending",
      attempts: 0,
      lastError: null,
      createdAt: new Date().toISOString(),
      processedAt: null,
      nextAttemptAt: null,
      lockedAt: null,
    };
    const mockTxFn = (async (strings: TemplateStringsArray) => {
      txQueries.push(strings.join("?"));
      return [outboxRow];
    }) as unknown as Sql;
    mockTxFn.query = async (text: string) => {
      txQueries.push(text);
      return [outboxRow];
    };

    const outboxRes = await recordSocialOutboxEvent(mockTxFn, {
      eventType: "new_follower",
      actorId: "u1",
      targetUserId: "u2",
    });
    assert.equal(outboxRes.id, "evt-1");
    assert.equal(txQueries.length, 1, "Deve executar apenas o INSERT na tx aberta");

    // 4c. db.ts createSql() does not trigger ensureMissingProfilesProvisioned on cold start
    const dbSourceText = fs.readFileSync(
      path.join(process.cwd(), "src", "lib", "db.ts"),
      "utf8",
    );
    assert.equal(
      dbSourceText.includes("ensureMissingProfilesProvisioned"),
      false,
      "createSql() não deve disparar ensureMissingProfilesProvisioned em background no cold start",
    );
  });
});

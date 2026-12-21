import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import {
  Core2MigrationError,
  DEFAULT_EXCLUDED_SEPARATED_TABLES,
  runCoreToCore2Migration,
  validateConnectionsFromEnv,
} from "./migrate-core-to-core2.mjs";

function formatRawPgValue(val, dataTypeID) {
  if (val === null || val === undefined) return null;
  if (dataTypeID === 3802 || dataTypeID === 114) {
    return typeof val === "string" ? val : JSON.stringify(val);
  }
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) {
    const escaped = val.map((item) =>
      `"${String(item).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
    );
    return `{${escaped.join(",")}}`;
  }
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function mapRawRows(res) {
  const typeByCol = new Map((res.fields ?? []).map((f) => [f.name, f.dataTypeID]));
  return res.rows.map((r) => {
    const out = {};
    for (const [k, v] of Object.entries(r)) {
      out[k] = formatRawPgValue(v, typeByCol.get(k));
    }
    return out;
  });
}

function wrapPgliteAsPool(pglite, fakeAddr) {
  let txChain = Promise.resolve();

  const makeClient = () => ({
    async query(sqlOrConfig, params = []) {
      const text = typeof sqlOrConfig === "string" ? sqlOrConfig : sqlOrConfig.text;
      const rawTypes = typeof sqlOrConfig === "object" && sqlOrConfig !== null && Boolean(sqlOrConfig.types);

      if (/SELECT pg_try_advisory_lock\(/i.test(text)) {
        return { rows: [{ acquired: true }] };
      }
      if (/SELECT pg_advisory_unlock\(/i.test(text)) {
        return { rows: [{ unlocked: true }] };
      }

      // PGLite rejects BEGIN READ ONLY / ISOLATION LEVEL syntax in single-conn mode or supports standard BEGIN
      const normalizedSql = text
        .replace(/BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ/i, "BEGIN")
        .replace(/inet_server_addr\(\)::text/gi, `'${fakeAddr}'::text`)
        .replace(/inet_server_port\(\)/gi, "5432");

      if (normalizedSql.trim().startsWith("BEGIN") || normalizedSql.trim() === "COMMIT" || normalizedSql.trim() === "ROLLBACK") {
        await pglite.exec(normalizedSql);
        return { rows: [] };
      }

      if (params && params.length > 0) {
        const res = await pglite.query(normalizedSql, params);
        return rawTypes ? { rows: mapRawRows(res) } : { rows: res.rows };
      }

      // Multi-statement migration SQL uses exec; single SELECT returns rows.
      if (/^\s*select\b/i.test(normalizedSql) && !normalizedSql.includes(";")) {
        const res = await pglite.query(normalizedSql);
        return rawTypes ? { rows: mapRawRows(res) } : { rows: res.rows };
      }

      // Use query if single statement returning rows (like SELECT ...; with trailing semicolon)
      if (/^\s*select\b/i.test(normalizedSql) && normalizedSql.split(";").filter((s) => s.trim()).length === 1) {
        const res = await pglite.query(normalizedSql);
        return rawTypes ? { rows: mapRawRows(res) } : { rows: res.rows };
      }

      await pglite.exec(normalizedSql);
      return { rows: [] };
    },
    release() {},
  });

  return {
    async connect() {
      await txChain;
      return makeClient();
    },
    async end() {},
  };
}

async function seedSourceCoreDatabase(srcDb) {
  const files = readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort();
  await srcDb.exec(`
    CREATE TABLE IF NOT EXISTS public."_migrations" (
      "name" text PRIMARY KEY,
      "applied_at" timestamptz NOT NULL DEFAULT now()
    )
  `);
  for (const f of files) {
    await srcDb.exec(readFileSync(join("migrations", f), "utf8"));
    await srcDb.query(`INSERT INTO public."_migrations" ("name") VALUES ($1)`, [f]);
  }

  await srcDb.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified", "image") VALUES ($1, $2, $3, $4, $5)`,
    ["usr_real_1", "Hikari Member", "member@hikari.test", true, "https://cdn.example/avatar.png"],
  );
  await srcDb.query(
    `INSERT INTO "session" ("id", "expiresAt", "token", "updatedAt", "ipAddress", "userAgent", "userId")
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    ["sess_1", "2027-01-01T00:00:00.000Z", "tok_secret_123", "2026-12-20T10:00:00.000Z", "127.0.0.1", "Mozilla/5.0", "usr_real_1"],
  );
  await srcDb.query(
    `INSERT INTO "account" ("id", "accountId", "providerId", "userId", "accessToken", "refreshToken", "password", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    ["acc_1", "member@hikari.test", "credential", "usr_real_1", "enc_oauth_access", "enc_oauth_refresh", "scrypt$hash$value", "2026-12-20T10:00:00.000Z"],
  );
  await srcDb.query(
    `INSERT INTO "verification" ("id", "identifier", "value", "expiresAt")
     VALUES ($1, $2, $3, $4)`,
    ["ver_1", "member@hikari.test", "code_999", "2027-01-01T00:00:00.000Z"],
  );
  await srcDb.query(
    `INSERT INTO "profile" ("userId", "nick", "displayName", "role", "accountType", "isVerified", "verifiedBlue")
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    ["usr_real_1", "hikarimember", "Hikari Member", "admin", "public", true, true],
  );
  await srcDb.query(
    `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "genres", "manual_fields", "episode_history", "show_in_recent")
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    ["anime-1", "Frieren", 154587, ["Adventure", "Fantasy"], ["title"], JSON.stringify([{ number: 1 }]), true],
  );
  await srcDb.query(
    `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ($1, $2, $3, $4)`,
    ["anime-1", 1, "Temporada 1", 0],
  );
  await srcDb.query(
    `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5", "hikari_player_episode_id", "audio", "published")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      "ep-1",
      "anime-1",
      1,
      1,
      "O Fim da Jornada",
      "https://video.example/1.m3u8",
      "https://video.example/2.m3u8",
      "https://video.example/3.m3u8",
      "https://video.example/4.m3u8",
      "https://video.example/5.m3u8",
      "hp_ep_999",
      "dub",
      true,
    ],
  );
  await srcDb.query(
    `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "page_url", "direct_url", "external_id", "lang", "url_path")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    ["00000000-0000-4000-8000-000000000001", "ep-1", "anitube22", "https://src.example/p", "https://cdn.example/stream.m3u8", "ext_1", "dub", "/v/1"],
  );
  await srcDb.query(
    `INSERT INTO "catalog_airing_schedule" ("id", "anilistId", "animeId", "episode", "airingAt")
     VALUES ($1, $2, $3, $4, $5)`,
    ["sched-1", 154587, "anime-1", 2, "2026-12-21T18:00:00.000Z"],
  );
  await srcDb.query(
    `INSERT INTO "catalog_weekly_recurrence" ("id", "animeId", "dayOfWeek", "timezone", "active")
     VALUES ($1, $2, $3, $4, $5)`,
    ["rec-1", "anime-1", 1, "America/Sao_Paulo", true],
  );
  await srcDb.query(
    `INSERT INTO "feedback" ("id", "user_id", "category", "title", "description")
     VALUES (42, $1, $2, $3, $4)`,
    ["usr_real_1", "suggestion", "Feedback real", "Preservar sequence"],
  );
  // Seed legacy separated comment row in source to verify exclusion by default
  await srcDb.query(
    `INSERT INTO "comment" ("id", "animeId", "episodeId", "userId", "content") VALUES ($1, $2, $3, $4, $5)`,
    ["c-legacy-1", "anime-1", "ep-1", "usr_real_1", "Legacy comment in CORE"],
  );
}

test("blocks collision between DATABASE_URL and DATABASE_URL_CORE_2 or isolated DBs", () => {
  assert.throws(
    () =>
      validateConnectionsFromEnv({
        DATABASE_URL: "postgresql://u:p@ep-old-1-pooler.us-east-2.aws.neon.tech/neondb",
        DATABASE_URL_CORE_2: "postgresql://u2:p2@ep-old-1.us-east-2.aws.neon.tech/neondb",
      }),
    Core2MigrationError,
  );
});

test("end-to-end preflight, snapshot export, atomic migration, and full parity checks on PGLite", async () => {
  const srcDb = new PGlite({ extensions: { pg_trgm } });
  const dstDb = new PGlite({ extensions: { pg_trgm } });
  await Promise.all([srcDb.waitReady, dstDb.waitReady]);

  await seedSourceCoreDatabase(srcDb);

  const envObj = {
    DATABASE_URL: "postgresql://u:secret_src@ep-core-old-pooler.us-east-2.aws.neon.tech/hikari_core",
    DATABASE_URL_CORE_2: "postgresql://u:secret_dst@ep-core-new-pooler.us-east-2.aws.neon.tech/hikari_core_2",
    BETTER_AUTH_SECRET: "test-better-auth-secret",
  };

  const pools = {
    source: wrapPgliteAsPool(srcDb, "10.0.0.1"),
    target: wrapPgliteAsPool(dstDb, "10.0.0.2"),
  };

  const logs = [];
  const logger = {
    log: (...args) => logs.push(args.join(" ")),
    error: (...args) => logs.push(args.join(" ")),
  };

  const exportDir = mkdtempSync(join(tmpdir(), "hikari-core2-test-"));
  try {
    // 1. Preflight + export (must leave destination completely empty)
    const preflight = await runCoreToCore2Migration({
      argv: ["--preflight", "--export-dir", exportDir],
      envObj,
      logger,
      createPool: (_url, role) => pools[role],
    });
    assert.equal(preflight.mode, "preflight");
    assert.equal(preflight.srcCounts.user, "2"); // usr_real_1 + pererinha_id
    assert.equal(preflight.srcCounts.episode_sources, "1");
    assert.deepEqual(preflight.skippedTables.sort(), [...DEFAULT_EXCLUDED_SEPARATED_TABLES].sort());

    const dstTablesBefore = await dstDb.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    assert.equal(dstTablesBefore.rows.length, 0);

    // 2. Execute migration
    const execResult = await runCoreToCore2Migration({
      argv: ["--execute", "--confirm-target=DATABASE_URL_CORE_2"],
      envObj,
      logger,
      createPool: (_url, role) => pools[role],
    });

    assert.equal(execResult.mode, "execute");
    assert.equal(execResult.verification.countMismatches.length, 0);
    assert.equal(execResult.verification.colMismatches.length, 0);
    assert.equal(execResult.verification.orphanIssues.length, 0);
    assert.equal(execResult.verification.pgTrgmInstalled, true);
    assert.equal(execResult.verification.aliasCycleTriggerInstalled, true);
    assert.equal(execResult.verification.searchTrgmIndexInstalled, true);
    assert.equal(execResult.sequenceSync.value, "42");
    assert.equal(execResult.verification.smoke.auth_session_user_join, "ok");
    assert.equal(execResult.verification.smoke.recent_episodes_query, "ok");
    assert.equal(execResult.verification.smoke.today_schedule_query, "ok");

    // Verify exact preservation of auth, profile.role, episode videoUrl..5, hikari_player_episode_id, episode_sources
    const acc = (await dstDb.query(`SELECT "password", "accessToken", "refreshToken" FROM "account" WHERE id = 'acc_1'`)).rows[0];
    assert.equal(acc.password, "scrypt$hash$value");
    assert.equal(acc.accessToken, "enc_oauth_access");
    assert.equal(acc.refreshToken, "enc_oauth_refresh");

    const prof = (await dstDb.query(`SELECT "role", "verifiedBlue" FROM "profile" WHERE "userId" = 'usr_real_1'`)).rows[0];
    assert.equal(prof.role, "admin");
    assert.equal(prof.verifiedBlue, true);

    const ep = (await dstDb.query(`SELECT "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5", "hikari_player_episode_id" FROM "catalog_episode" WHERE id = 'ep-1'`)).rows[0];
    assert.equal(ep.videoUrl, "https://video.example/1.m3u8");
    assert.equal(ep.videoUrl5, "https://video.example/5.m3u8");
    assert.equal(ep.hikari_player_episode_id, "hp_ep_999");

    const epSrc = (await dstDb.query(`SELECT "direct_url", "url_path" FROM "episode_sources" WHERE episode_id = 'ep-1'`)).rows[0];
    assert.equal(epSrc.direct_url, "https://cdn.example/stream.m3u8");
    assert.equal(epSrc.url_path, "/v/1");

    // Verify legacy separated comment data was NOT copied
    const commentsInDst = (await dstDb.query(`SELECT count(*)::int AS c FROM "comment"`)).rows[0].c;
    assert.equal(commentsInDst, 0);

    // Verify no secret leaked in logs
    const joinedLogs = logs.join("\n");
    assert.equal(joinedLogs.includes("secret_src"), false);
    assert.equal(joinedLogs.includes("secret_dst"), false);
    assert.equal(joinedLogs.includes("test-better-auth-secret"), false);

    // 3. Re-running on non-empty destination must block
    await assert.rejects(
      () =>
        runCoreToCore2Migration({
          argv: ["--preflight"],
          envObj,
          logger,
          createPool: (_url, role) => pools[role],
        }),
      /NÃO está vazio/,
    );
  } finally {
    rmSync(exportDir, { recursive: true, force: true });
    await Promise.allSettled([srcDb.close(), dstDb.close()]);
  }
});

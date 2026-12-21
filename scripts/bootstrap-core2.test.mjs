import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import {
  parseBootstrapCore2Args,
  validateCore2TargetEnv,
  runBootstrapCore2,
} from "./bootstrap-core2.mjs";

function createPgClientAdapter(pglite) {
  return {
    async query(text, params = []) {
      const normalized = text.trim();
      if (/^SELECT pg_try_advisory_lock/i.test(normalized)) {
        return { rows: [{ acquired: true }] };
      }
      if (/^SELECT pg_advisory_unlock/i.test(normalized)) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      if (/^BEGIN$/i.test(normalized)) {
        await pglite.exec("BEGIN");
        return { rows: [] };
      }
      if (/^COMMIT$/i.test(normalized)) {
        await pglite.exec("COMMIT");
        return { rows: [] };
      }
      if (/^ROLLBACK$/i.test(normalized)) {
        await pglite.exec("ROLLBACK");
        return { rows: [] };
      }
      if (params.length === 0) {
        const results = await pglite.exec(text);
        const last = results[results.length - 1];
        return { rows: last?.rows ?? [] };
      }
      const res = await pglite.query(text, params);
      return { rows: res.rows ?? [] };
    },
    release() {},
  };
}

const noopLogger = { log() {}, warn() {}, error() {} };

test("parseBootstrapCore2Args enforces explicit confirmation for --apply", () => {
  assert.throws(
    () => parseBootstrapCore2Args(["--apply"]),
    /BLOQUEIO.*--confirm-target=DATABASE_URL_CORE_2/,
  );
  assert.deepEqual(
    parseBootstrapCore2Args(["--check"]).mode,
    "check",
  );
  assert.deepEqual(
    parseBootstrapCore2Args(["--apply", "--confirm-target=DATABASE_URL_CORE_2"]).mode,
    "apply",
  );
});

test("validateCore2TargetEnv blocks collision with legacy DATABASE_URL or isolated DBs", () => {
  assert.throws(
    () =>
      validateCore2TargetEnv({
        DATABASE_URL_CORE_2:
          "postgresql://u:p@ep-old-1.us-east-2.aws.neon.tech/neondb",
        DATABASE_URL:
          "postgresql://u2:p2@ep-old-1-pooler.us-east-2.aws.neon.tech/neondb",
      }),
    /BLOQUEIO DE ISOLAMENTO.*DATABASE_URL/,
  );

  assert.throws(
    () =>
      validateCore2TargetEnv({
        DATABASE_URL_CORE_2:
          "postgresql://u:p@ep-prof-1.us-east-2.aws.neon.tech/hikari_profile",
        DATABASE_URL_PROFILE:
          "postgresql://u2:p2@ep-prof-1-pooler.us-east-2.aws.neon.tech/hikari_profile",
      }),
    /BLOQUEIO DE ISOLAMENTO.*DATABASE_URL_PROFILE/,
  );

  const ok = validateCore2TargetEnv({
    DATABASE_URL_CORE_2:
      "postgresql://u:p@ep-core2.us-east-2.aws.neon.tech/hikari_core_2",
    DATABASE_URL:
      "postgresql://u:p@ep-core1.us-east-2.aws.neon.tech/hikari_core",
  });
  assert.equal(ok.databaseName, "hikari_core_2");
});

test("check + additive apply + idempotency + seed skip on PGlite", async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  try {
    const client = createPgClientAdapter(pg);

    const checkBefore = await runBootstrapCore2({
      argv: ["--check"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.equal(checkBefore.existingTableCount, 0);
    assert.ok(checkBefore.missingByGroup.auth.includes("user"));
    assert.ok(checkBefore.missingByGroup.calendar.includes("catalog_airing_schedule"));
    assert.ok(checkBefore.skippedSeeds.includes("0025_seed_pererinha.sql"));

    const applyFirst = await runBootstrapCore2({
      argv: ["--apply", "--confirm-target=DATABASE_URL_CORE_2"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.deepEqual(applyFirst.missingByGroup, {});
    assert.equal(applyFirst.counts.user, "0");
    assert.equal(applyFirst.counts.session, "0");
    assert.equal(applyFirst.counts.catalog_airing_schedule, "0");
    assert.equal(applyFirst.counts.catalog_weekly_recurrence, "0");
    assert.ok(!applyFirst.appliedNow.includes("0025_seed_pererinha.sql"));

    // Re-running --apply must be idempotent and preserve inserted data
    await pg.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified") VALUES ($1, $2, $3, $4)`,
      ["u1", "Test User", "test@example.com", true],
    );
    const applySecond = await runBootstrapCore2({
      argv: ["--apply", "--confirm-target=DATABASE_URL_CORE_2"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.equal(applySecond.appliedNow.length, 0);
    assert.equal(applySecond.counts.user, "1");
  } finally {
    await pg.close();
  }
});

test("skips destructive DELETE migration when target table already has rows", async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  try {
    const client = createPgClientAdapter(pg);

    // Prepare minimal pre-existing notification table with duplicate-looking rows
    await pg.exec(`
      CREATE TABLE "user" (
        "id" text PRIMARY KEY,
        "name" text NOT NULL,
        "email" text NOT NULL UNIQUE,
        "emailVerified" boolean NOT NULL
      );
      INSERT INTO "user" VALUES ('u1', 'Existing', 'existing@example.com', true);
      CREATE TABLE "notification" (
        "id" text PRIMARY KEY,
        "userId" text NOT NULL,
        "actorId" text,
        "type" text NOT NULL,
        "commentId" text,
        "read" boolean NOT NULL DEFAULT false,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      );
      INSERT INTO "notification" ("id", "userId", "actorId", "type") VALUES ('n1', 'u1', 'u2', 'new_follower');
      INSERT INTO "notification" ("id", "userId", "actorId", "type") VALUES ('n2', 'u1', 'u2', 'new_follower');
      CREATE TABLE "_migrations" ("name" text PRIMARY KEY, "applied_at" timestamptz NOT NULL DEFAULT now());
      INSERT INTO "_migrations" ("name") VALUES
        ('0001_auth.sql'),
        ('0009_notification.sql'),
        ('0010_notification_fix.sql'),
        ('0011_notification_recreate.sql'),
        ('0012_notification_target.sql');
    `);

    const res = await runBootstrapCore2({
      argv: ["--apply", "--confirm-target=DATABASE_URL_CORE_2"],
      clientOverride: client,
      logger: noopLogger,
    });

    assert.ok(
      res.skippedDueToExistingData.some(
        (s) => s.migration === "0023_notification_dedup_key.sql",
      ),
    );
    assert.equal(res.counts.notification, "2");
  } finally {
    await pg.close();
  }
});

test("skips destructive 0038 migration when episode_sources already has rows", async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  try {
    const client = createPgClientAdapter(pg);

    await pg.exec(`
      CREATE TABLE "episode_sources" (
        "id" text PRIMARY KEY,
        "episode_id" text NOT NULL,
        "provider" text NOT NULL,
        "page_url" text,
        "direct_url" text,
        "priority" int NOT NULL DEFAULT 1,
        "created_at" timestamptz NOT NULL DEFAULT now()
      );
      INSERT INTO "episode_sources" ("id", "episode_id", "provider", "page_url")
      VALUES ('s1', 'e1', 'custom', 'https://example.com/ep1');
      CREATE TABLE "catalog_episode" (
        "id" text PRIMARY KEY,
        "videoUrl" text
      );
      INSERT INTO "catalog_episode" ("id", "videoUrl")
      VALUES ('e1', 'https://example.com/video.mp4');
      CREATE TABLE "_migrations" ("name" text PRIMARY KEY, "applied_at" timestamptz NOT NULL DEFAULT now());
    `);

    const entries = (await import("node:fs/promises")).readdir("migrations");
    const files = (await entries)
      .filter((f) => f.endsWith(".sql") && f !== "0038_episode_sources_durable.sql")
      .sort();
    for (const name of files) {
      await pg.query(`INSERT INTO "_migrations" ("name") VALUES ($1)`, [name]);
    }

    const res = await runBootstrapCore2({
      argv: ["--apply", "--confirm-target=DATABASE_URL_CORE_2"],
      clientOverride: client,
      logger: noopLogger,
    });

    assert.ok(
      res.skippedDueToExistingData.some(
        (s) => s.migration === "0038_episode_sources_durable.sql",
      ),
    );
    const epSources = await pg.query(`SELECT count(*)::bigint AS total FROM "episode_sources"`);
    assert.equal(String(epSources.rows[0].total), "1");
    const catEp = await pg.query(`SELECT "videoUrl" FROM "catalog_episode" WHERE "id" = 'e1'`);
    assert.equal(catEp.rows[0].videoUrl, "https://example.com/video.mp4");
  } finally {
    await pg.close();
  }
});

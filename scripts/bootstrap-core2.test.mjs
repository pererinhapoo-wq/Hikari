import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import {
  parseBootstrapCore2Args,
  validateCore2TargetEnv,
  runBootstrapCore2,
} from "./bootstrap-core2.mjs";
import { CORE2_MIGRATIONS_TABLE } from "./migration-plan.mjs";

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
  assert.throws(
    () => parseBootstrapCore2Args(["--apply", "--confirm-target=DATABASE_URL"]),
    /BLOQUEIO.*--confirm-target=DATABASE_URL_CORE_2/,
  );
  assert.throws(
    () => parseBootstrapCore2Args(["--apply", "--confirm-target=database_url_core_2"]),
    /BLOQUEIO.*--confirm-target=DATABASE_URL_CORE_2/,
  );
  assert.throws(
    () => parseBootstrapCore2Args(["--apply", "--confirm-target="]),
    /BLOQUEIO.*--confirm-target=DATABASE_URL_CORE_2/,
  );
  assert.throws(
    () => parseBootstrapCore2Args(["--unknown"]),
    /Argumento desconhecido/,
  );
  assert.equal(parseBootstrapCore2Args(["--check"]).mode, "check");
  assert.equal(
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

test("default bootstrap applies only selective migrations/core2 without catalog_anime and is idempotent", async () => {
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
    assert.deepEqual(checkBefore.pendingMigrations, [
      "0001_auth.sql",
      "0002_calendar_schedule.sql",
      "0003_recent_episodes_minimal.sql",
    ]);
    assert.ok(checkBefore.missingByGroup.auth.includes("user"));
    assert.ok(checkBefore.missingByGroup.calendar.includes("catalog_airing_schedule"));
    assert.ok(checkBefore.missingByGroup.calendar.includes("catalog_weekly_recurrence"));
    assert.ok(checkBefore.missingByGroup.calendar.includes("admin_settings"));
    assert.ok(checkBefore.missingByGroup.recent_episodes.includes("catalog_episode"));

    const applyFirst = await runBootstrapCore2({
      argv: ["--apply", "--confirm-target=DATABASE_URL_CORE_2"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.deepEqual(applyFirst.missingByGroup, {});
    assert.deepEqual(applyFirst.appliedNow, [
      "0001_auth.sql",
      "0002_calendar_schedule.sql",
      "0003_recent_episodes_minimal.sql",
    ]);
    assert.equal(applyFirst.counts.user, "0");
    assert.equal(applyFirst.counts.catalog_airing_schedule, "0");
    assert.equal(applyFirst.counts.catalog_weekly_recurrence, "0");
    assert.equal(applyFirst.counts.admin_settings, "0");
    assert.equal(applyFirst.counts.catalog_episode, "0");

    // Ensure catalog_anime and legacy tables are NOT created in CORE 2
    const tables = await pg.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;`,
    );
    const names = new Set(tables.rows.map((r) => r.table_name));
    assert.equal(names.has("catalog_anime"), false);
    assert.equal(names.has("catalog_season"), false);
    assert.equal(names.has("episode_sources"), false);
    assert.equal(names.has("profile"), false);
    assert.equal(names.has(CORE2_MIGRATIONS_TABLE), true);

    // Re-running --apply must be idempotent and preserve existing rows
    await pg.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified") VALUES ($1, $2, $3, $4)`,
      ["u1", "Admin User", "admin@example.com", true],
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

test("legacy --migrations-dir skips seed and guards destructive 0023/0038 migrations", async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  try {
    const client = createPgClientAdapter(pg);

    await pg.exec(`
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
      INSERT INTO "catalog_episode" ("id", "videoUrl") VALUES ('e1', 'https://example.com/video.mp4');
      CREATE TABLE "${CORE2_MIGRATIONS_TABLE}" ("name" text PRIMARY KEY, "applied_at" timestamptz NOT NULL DEFAULT now());
    `);

    const files = (await readdir("migrations"))
      .filter(
        (f) =>
          f.endsWith(".sql") &&
          f !== "0023_notification_dedup_key.sql" &&
          f !== "0025_seed_pererinha.sql" &&
          f !== "0038_episode_sources_durable.sql",
      )
      .sort();
    for (const name of files) {
      await pg.query(
        `INSERT INTO "${CORE2_MIGRATIONS_TABLE}" ("name") VALUES ($1)`,
        [name],
      );
    }

    const res = await runBootstrapCore2({
      argv: [
        "--apply",
        "--confirm-target=DATABASE_URL_CORE_2",
        "--migrations-dir",
        "migrations",
      ],
      clientOverride: client,
      logger: noopLogger,
    });

    assert.ok(res.skippedSeeds.includes("0025_seed_pererinha.sql"));
    assert.ok(
      res.skippedDueToExistingData.some(
        (s) => s.migration === "0023_notification_dedup_key.sql",
      ),
    );
    assert.ok(
      res.skippedDueToExistingData.some(
        (s) => s.migration === "0038_episode_sources_durable.sql",
      ),
    );
    const notifCount = await pg.query(`SELECT count(*)::bigint AS total FROM "notification"`);
    assert.equal(String(notifCount.rows[0].total), "1");
    const epCount = await pg.query(`SELECT count(*)::bigint AS total FROM "episode_sources"`);
    assert.equal(String(epCount.rows[0].total), "1");
  } finally {
    await pg.close();
  }
});

test("validate-core2.yml workflow enforces read-only default, double confirmation, and strict isolation", async () => {
  const workflowPath = new URL("../.github/workflows/validate-core2.yml", import.meta.url);
  const content = await readFile(workflowPath, "utf8");

  // Default read-only mode and explicit second confirmation
  assert.match(content, /default:\s*check/);
  assert.match(content, /confirm_apply:/);
  assert.match(content, /permissions:\s*\n\s*contents:\s*read/);
  assert.match(content, /node --test scripts\/bootstrap-core2\.test\.mjs/);
  assert.match(content, /npm ci/);
  assert.match(content, /node scripts\/bootstrap-core2\.mjs --check/);
  assert.match(
    content,
    /node scripts\/bootstrap-core2\.mjs --apply --confirm-target=DATABASE_URL_CORE_2/,
  );
  assert.match(content, /"\$WORKFLOW_MODE"\s*!=\s*"apply"/);
  assert.match(content, /"\$CONFIRM_APPLY"\s*!=\s*"true"/);
  assert.match(
    content,
    /if:\s*needs\.validate-and-test\.result == 'success' && inputs\.mode == 'check'/,
  );
  assert.match(
    content,
    /if:\s*needs\.validate-and-test\.result == 'success' && inputs\.mode == 'apply' && inputs\.confirm_apply == 'true'/,
  );

  // Only DATABASE_URL_CORE_2 secret may be referenced, and validate-and-test never receives it
  const secretRefs = [...content.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  assert.ok(secretRefs.length > 0);
  assert.ok(
    secretRefs.every((name) => name === "DATABASE_URL_CORE_2"),
    `Unexpected secrets referenced: ${secretRefs.join(", ")}`,
  );
  const validateJobSection = content.split("\n  check:")[0];
  assert.equal(validateJobSection.includes("secrets."), false);

  // Forbidden scripts, flags, and services must never appear
  assert.equal(content.includes("migrate-core-to-core2"), false);
  assert.equal(content.includes("import-recent-episodes-to-core2"), false);
  assert.equal(content.includes("anilist-sync"), false);
  assert.equal(/CORE2_[A-Z_]*ENABLED/.test(content), false);
  assert.equal(/UPSTASH_REDIS|TURSO_|DATABASE_URL_PROFILE|DATABASE_URL_SOCIAL|DATABASE_URL_COMMENTS|HIKARI_EPISODE_DATABASE_URL/.test(content), false);

  // Prevent GitHub Actions expression injection inside shell run blocks
  const runBlocks = [...content.matchAll(/run:\s*\|([\s\S]*?)(?=\n\s{6}-|\n\s{2}[a-z]|\s*$)/g)].map(
    (m) => m[1],
  );
  for (const block of runBlocks) {
    assert.equal(block.includes("${{"), false, "GitHub expression found directly in run block");
  }
});

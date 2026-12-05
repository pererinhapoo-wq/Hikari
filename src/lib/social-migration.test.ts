import test from "node:test";
import assert from "node:assert";
import { runSocialMigrations } from "../../scripts/migrate-social.mjs";
import { join } from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

test("Fase 2.1 — Social Migrator: throws when DATABASE_URL_SOCIAL is missing", async () => {
  try {
    await runSocialMigrations({
      databaseUrl: "",
      migrationsDir: join(process.cwd(), "migrations", "social"),
      logger: { log: () => {}, error: () => {} } as unknown as Console,
    });
    assert.fail("Should have thrown error for missing DATABASE_URL_SOCIAL");
  } catch (err) {
    assert.match((err as Error).message, /DATABASE_URL_SOCIAL is required/);
  }
});

test("Marco 1 — Outbox Schema: migration 0002_social_outbox.sql exists and applies cleanly", async () => {
  const migrationsDir = join(process.cwd(), "migrations", "social");
  const files = readdirSync(migrationsDir).sort();
  assert.ok(files.includes("0001_social_follow.sql"), "0001 must exist");
  assert.ok(files.includes("0002_social_outbox.sql"), "0002 must exist");

  const pglite = new PGlite();
  for (const file of files) {
    if (file.endsWith(".sql")) {
      const sql = readFileSync(join(migrationsDir, file), "utf8");
      await pglite.exec(sql);
    }
  }

  // Verify social_outbox_events columns
  const cols = await pglite.query<{ column_name: string; data_type: string }>(
    "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'social_outbox_events' ORDER BY ordinal_position",
  );
  const colMap = new Map(cols.rows.map((r) => [r.column_name, r.data_type]));

  const requiredCols = [
    "id",
    "eventType",
    "actorId",
    "targetUserId",
    "dedupKey",
    "payload",
    "status",
    "attempts",
    "lastError",
    "createdAt",
    "processedAt",
    "nextAttemptAt",
    "lockedAt",
  ];
  for (const c of requiredCols) {
    assert.ok(colMap.has(c), `Column ${c} must exist in social_outbox_events`);
  }

  // Test insertion with valid event types and check constraint
  await pglite.query(
    `INSERT INTO social_outbox_events ("eventType", "actorId", "targetUserId", "dedupKey", "payload")
     VALUES ('new_follower', 'user-1', 'user-2', 'dedup-1', '{"test": true}'::jsonb)`,
  );

  // Test unique constraint on dedupKey
  await assert.rejects(
    async () => {
      await pglite.query(
        `INSERT INTO social_outbox_events ("eventType", "actorId", "targetUserId", "dedupKey")
         VALUES ('new_follower', 'user-1', 'user-2', 'dedup-1')`,
      );
    },
    /duplicate key value|unique/i,
  );

  // Test check constraint on eventType
  await assert.rejects(
    async () => {
      await pglite.query(
        `INSERT INTO social_outbox_events ("eventType", "actorId", "targetUserId", "dedupKey")
         VALUES ('invalid_event_type', 'user-1', 'user-2', 'dedup-invalid')`,
      );
    },
    /check constraint/i,
  );
});


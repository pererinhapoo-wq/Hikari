import test from "node:test";
import assert from "node:assert";
import { runSocialMigrations } from "../../scripts/migrate-social.mjs";
import { join } from "node:path";

test("Fase 2.1 — Social Migrator: throws when DATABASE_URL_SOCIAL is missing", async () => {
  try {
    await runSocialMigrations({
      databaseUrl: "",
      migrationsDir: join(process.cwd(), "migrations", "social"),
      logger: { log: () => {}, error: () => {} },
    });
    assert.fail("Should have thrown error for missing DATABASE_URL_SOCIAL");
  } catch (err) {
    assert.match((err as Error).message, /DATABASE_URL_SOCIAL is required/);
  }
});

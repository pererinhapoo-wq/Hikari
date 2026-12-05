import test from "node:test";
import assert from "node:assert";
import {
  getSocialSql,
  readSocialDatabaseUrl,
  withSocialTransaction,
} from "./social-db";
import { DatabaseConfigurationError } from "./db";

test("Fase 1 — Social DB: readSocialDatabaseUrl respects DATABASE_URL_SOCIAL without fallback to DATABASE_URL", () => {
  const urlSocial = readSocialDatabaseUrl({
    DATABASE_URL_SOCIAL: "postgresql://user:pass@host-social/db",
    DATABASE_URL: "postgresql://user:pass@host-core/db",
  });
  assert.strictEqual(urlSocial, "postgresql://user:pass@host-social/db");

  const missingSocial = readSocialDatabaseUrl({
    DATABASE_URL: "postgresql://user:pass@host-core/db",
  });
  assert.strictEqual(missingSocial, undefined);
});

test("Fase 1 — Social DB: getSocialSql throws DatabaseConfigurationError when DATABASE_URL_SOCIAL is missing", async () => {
  const orig = process.env.DATABASE_URL_SOCIAL;
  delete process.env.DATABASE_URL_SOCIAL;
  try {
    await getSocialSql();
    assert.fail("Should have thrown DatabaseConfigurationError");
  } catch (err) {
    assert.ok(err instanceof DatabaseConfigurationError);
    assert.match((err as Error).message, /DATABASE_URL_SOCIAL/);
  } finally {
    if (orig !== undefined) {
      process.env.DATABASE_URL_SOCIAL = orig;
    }
  }
});

test("Fase 1 — Social DB: server-only guard throws on browser context", async () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {};
  try {
    await getSocialSql();
    assert.fail("Should have thrown server-only error");
  } catch (err) {
    assert.match((err as Error).message, /server-only/);
  } finally {
    (globalThis as Record<string, unknown>).window = origWindow;
  }
});

test("Fase 1 — Social DB: Connectivity test SELECT 1 (if DATABASE_URL_SOCIAL is configured)", async () => {
  const url = process.env.DATABASE_URL_SOCIAL;
  if (!url || !url.trim()) {
    console.log("[social-db.test] DATABASE_URL_SOCIAL not set in local environment; skipping live SELECT 1 test.");
    assert.ok(true);
    return;
  }

  try {
    const sql = await getSocialSql();
    const rows = await sql`SELECT 1 as val`;
    assert.strictEqual(Array.isArray(rows), true);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(Number((rows[0] as Record<string, unknown>).val), 1);
    console.log("[social-db.test] Live SELECT 1 connectivity test against Neon Social passed successfully.");
  } catch (err) {
    console.error("[social-db.test] Live connectivity test failed:", err);
    throw err;
  }
});

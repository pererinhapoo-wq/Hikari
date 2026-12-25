import assert from "node:assert/strict";
import test from "node:test";
import {
  LegacyCoreDisabledError,
  getPglite,
  getSql,
  isLegacyCoreDisabled,
  readDatabaseUrl,
  resolveDbBackend,
  withTransaction,
} from "./db";
import { resolveAuthDatabaseBackend } from "./auth/database-config.server";
import { isAuthDatabaseConfigured } from "./auth/verify.server";
import {
  getDatabaseSql,
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
  verifyDatabaseIntegrity,
  withDatabaseTransaction,
} from "./db-registry";

test("resolveDbBackend returns disabled in production even when DATABASE_URL is set", () => {
  const withoutUrl = resolveDbBackend({ NODE_ENV: "production" });
  assert.equal(withoutUrl.source, "disabled");
  assert.equal(withoutUrl.isProduction, true);
  assert.equal(withoutUrl.databaseUrl, undefined);

  const withUrl = resolveDbBackend({
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://old-core.example.com/hikari",
  });
  assert.equal(withUrl.source, "disabled");
  assert.equal(withUrl.isProduction, true);
  assert.equal(withUrl.databaseUrl, undefined);

  const vercelProd = resolveDbBackend({
    VERCEL_ENV: "production",
    DATABASE_URL: "postgresql://old-core.example.com/hikari",
  });
  assert.equal(vercelProd.source, "disabled");
  assert.equal(vercelProd.isProduction, true);
});

test("resolveDbBackend never returns neon in dev/test even when DATABASE_URL is set", () => {
  const devWithUrl = resolveDbBackend({
    NODE_ENV: "development",
    DATABASE_URL: "postgresql://old-core.example.com/hikari",
  });
  assert.equal(devWithUrl.source, "pglite");
  assert.equal(devWithUrl.databaseUrl, undefined);
  assert.equal(isLegacyCoreDisabled({ NODE_ENV: "production" }), true);
  assert.equal(isLegacyCoreDisabled({ NODE_ENV: "test" }), false);
});

test("readDatabaseUrl always ignores legacy DATABASE_URL", () => {
  assert.equal(
    readDatabaseUrl({ DATABASE_URL: "postgresql://old-core.example.com/hikari" }),
    undefined,
  );
});

test("getSql, getPglite and withTransaction throw LegacyCoreDisabledError in production", async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevDatabaseUrl = process.env.DATABASE_URL;
  process.env.NODE_ENV = "production";
  process.env.DATABASE_URL = "postgresql://old-core.example.com/hikari";
  try {
    await assert.rejects(() => getSql(), LegacyCoreDisabledError);
    await assert.rejects(() => getPglite(), LegacyCoreDisabledError);
    await assert.rejects(
      () => withTransaction(async () => "ok"),
      LegacyCoreDisabledError,
    );
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDatabaseUrl;
  }
});

test("auth database config uses only DATABASE_URL_CORE_2 and ignores legacy DATABASE_URL", () => {
  assert.equal(
    isAuthDatabaseConfigured({
      DATABASE_URL: "postgresql://old-core.example.com/hikari",
    }),
    false,
  );
  assert.equal(
    isAuthDatabaseConfigured({
      DATABASE_URL_CORE_2: "postgresql://core2.example.com/hikari",
      CORE2_AUTH_ENABLED: "true",
    }),
    true,
  );

  const devBackend = resolveAuthDatabaseBackend({
    NODE_ENV: "development",
    DATABASE_URL: "postgresql://old-core.example.com/hikari",
  });
  assert.equal(devBackend.source, "pglite");

  const core2Backend = resolveAuthDatabaseBackend({
    NODE_ENV: "production",
    DATABASE_URL_CORE_2: "postgresql://core2.example.com/hikari",
  });
  assert.equal(core2Backend.source, "postgres");
});

test("verifyDatabaseIntegrity reports core as disabled in production without connecting", async () => {
  const report = await verifyDatabaseIntegrity("core", {
    envObj: {
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://old-core.example.com/hikari",
    },
  });
  assert.equal(report.backend, "disabled");
  assert.equal(report.connected, false);
  assert.equal(report.configured, false);
});

test("db-registry never reads legacy DATABASE_URL or connects to old CORE in production", async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevDatabaseUrl = process.env.DATABASE_URL;
  process.env.NODE_ENV = "production";
  process.env.DATABASE_URL = "postgresql://old-core.example.com/hikari";
  try {
    assert.equal(
      readDatabaseEnvUrl("core", {
        DATABASE_URL: "postgresql://old-core.example.com/hikari",
      }),
      undefined,
    );
    await assert.rejects(() => getNeonDatabaseSql("core"), /DATABASE_URL/);
    await assert.rejects(() => getDatabaseSql("core"), LegacyCoreDisabledError);
    await assert.rejects(
      () => withDatabaseTransaction("core", async () => "ok"),
      LegacyCoreDisabledError,
    );
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDatabaseUrl;
  }
});

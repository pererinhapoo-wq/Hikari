import assert from "node:assert/strict";
import test from "node:test";
import type { Sql } from "@/lib/db";
import { createHikariAdminHttpSql } from "@/lib/hikari-admin-http.server";
import {
  getHikariAdminSql,
  resolveHikariAdminDatabaseUrl,
  setHikariAdminDatabaseTestAdapter,
  withHikariAdminTransaction,
} from "@/lib/hikari-admin-db.server";

test("HIKARI ADMIN requires its own enabled flag and URL", () => {
  const coreOnlyEnv = { DATABASE_URL: "postgres://core.example/db" };
  assert.throws(
    () => resolveHikariAdminDatabaseUrl(coreOnlyEnv),
    /HIKARI_ADMIN_DB_ENABLED/,
  );
  const enabledCoreOnlyEnv = {
    HIKARI_ADMIN_DB_ENABLED: "true",
    DATABASE_URL: "postgres://core.example/db",
  };
  assert.throws(
    () => resolveHikariAdminDatabaseUrl(enabledCoreOnlyEnv),
    /HIKARI_ADMIN_DATABASE_URL/,
  );
  assert.equal(
    resolveHikariAdminDatabaseUrl({
      HIKARI_ADMIN_DB_ENABLED: "true",
      HIKARI_ADMIN_DATABASE_URL: " postgres://admin.example/db ",
    }),
    "postgres://admin.example/db",
  );
});

test("HIKARI ADMIN prefers CORE 1 Hyperdrive when enabled", () => {
  assert.equal(
    resolveHikariAdminDatabaseUrl({
      HIKARI_ADMIN_DB_ENABLED: "true",
      HYPERDRIVE: { connectionString: "postgres://core1.hyperdrive/db" },
      HIKARI_ADMIN_DATABASE_URL: "postgres://legacy-admin/db",
    }),
    "postgres://core1.hyperdrive/db",
  );
});

test("HIKARI ADMIN HTTP export never falls back to DATABASE_URL", () => {
  assert.throws(
    () => createHikariAdminHttpSql({
      HIKARI_ADMIN_DB_ENABLED: "true",
      DATABASE_URL: "postgres://core.example/db",
    }),
    /HIKARI_ADMIN_DATABASE_URL/,
  );
});

test("HIKARI ADMIN test adapter routes reads and transactions without CORE", async () => {
  const calls: string[] = [];
  const sql = (async () => []) as unknown as Sql;
  sql.query = async (text) => {
    calls.push(text);
    return [];
  };
  setHikariAdminDatabaseTestAdapter({
    getSql: async () => sql,
    withTransaction: async (fn) => fn(sql),
  });

  try {
    assert.equal(await getHikariAdminSql(), sql);
    await withHikariAdminTransaction((tx) => tx.query("ADMIN_WRITE"));
    assert.deepEqual(calls, ["ADMIN_WRITE"]);
  } finally {
    setHikariAdminDatabaseTestAdapter(undefined);
  }
});

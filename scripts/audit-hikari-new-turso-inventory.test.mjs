import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { assertReadOnlySql } from "./audit-hikari-new-turso-inventory.mjs";

test("inventory permits only SELECT and read-only table_info introspection", () => {
  assert.equal(assertReadOnlySql("SELECT 1"), "SELECT 1");
  assert.equal(
    assertReadOnlySql('PRAGMA table_info("catalog_anime")'),
    'PRAGMA table_info("catalog_anime")',
  );

  for (const sql of [
    "INSERT INTO t VALUES (1)",
    "UPDATE t SET value = 1",
    "DELETE FROM t",
    "CREATE TABLE t (id INTEGER)",
    "DROP TABLE t",
    "SELECT 1; DELETE FROM t",
    "PRAGMA user_version = 2",
  ]) {
    assert.throws(() => assertReadOnlySql(sql), /Blocked non-read-only SQL/);
  }
});

test("inventory scope contains only the four new Turso database bindings", async () => {
  const source = await readFile(
    new URL("./audit-hikari-new-turso-inventory.mjs", import.meta.url),
    "utf8",
  );
  for (const binding of [
    "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    "TURSO_ENTITIES_DATABASE_URL",
    "TURSO_EPISODES_DATABASE_URL",
    "TURSO_PUBLIC_READ_DATABASE_URL",
  ]) {
    assert.match(source, new RegExp(binding));
  }
  for (const forbidden of [
    "HIKARI_ADMIN_DATABASE_URL",
    "DATABASE_URL_CORE_2",
    "TURSO_CATALOG_DATABASE_URL",
    "DATABASE_URL",
  ]) {
    assert.doesNotMatch(source, new RegExp(forbidden));
  }
});

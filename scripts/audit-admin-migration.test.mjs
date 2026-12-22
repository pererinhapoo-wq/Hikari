import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  ADMIN_TABLES,
  assertReadOnlyQuery,
  compareMediaRows,
  isAuditComplete,
} from "./audit-admin-migration.mjs";

const workflow = await readFile(
  new URL("../.github/workflows/audit-admin-migration.yml", import.meta.url),
  "utf8",
);
const source = await readFile(new URL("./audit-admin-migration.mjs", import.meta.url), "utf8");

test("audit uses exactly the seven confirmed administrative tables", () => {
  assert.deepEqual(
    ADMIN_TABLES.map(({ name }) => name),
    [
      "admin_settings",
      "feedback",
      "profile_report",
      "episode_report",
      "catalog_airing_schedule",
      "catalog_weekly_recurrence",
      "catalog_anime_id_alias",
    ],
  );
});

test("read-only SQL guard accepts SELECT and blocks writes, DDL and multi-statements", () => {
  assert.equal(assertReadOnlyQuery("SELECT 1"), "SELECT 1");
  for (const sql of [
    "INSERT INTO audit_log VALUES (1)",
    "UPDATE admin_settings SET value = 'x'",
    "DELETE FROM feedback",
    "TRUNCATE feedback",
    "CREATE TABLE audit_log (id int)",
    "ALTER TABLE feedback ADD COLUMN x int",
    "DROP TABLE feedback",
    "SELECT 1; DELETE FROM feedback",
    "WITH rows AS (SELECT 1) DELETE FROM feedback",
  ]) {
    assert.throws(() => assertReadOnlyQuery(sql), /Blocked/);
  }
});

test("media parity compares ID coverage and media values without emitting row data", () => {
  const left = new Map([
    ["common", { cover: "a", banner: "b" }],
    ["left-only", { cover: "c", banner: "d" }],
  ]);
  const right = new Map([
    ["common", { cover: "changed", banner: "b" }],
    ["right-only", { cover: "e", banner: "f" }],
  ]);
  assert.deepEqual(compareMediaRows(left, right, ["cover", "banner"]), {
    leftOnly: 1,
    rightOnly: 1,
    mediaDifferences: 1,
  });
});

test("final audit status fails when metadata/report queries fail without table results", () => {
  assert.equal(
    isAuditComplete({
      connectionFailures: 0,
      incompleteTables: 0,
      reportErrors: 1,
    }),
    false,
  );
  assert.equal(
    isAuditComplete({
      connectionFailures: 0,
      incompleteTables: 0,
      reportErrors: 0,
    }),
    true,
  );
});

test("workflow is manual-only, read-only scoped, and maps the exact database secrets", () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /permissions:\s*\n\s+contents:\s+read/);
  for (const name of [
    "DATABASE_URL",
    "HIKARI_ADMIN_DATABASE_URL",
    "HIKARI_EPISODE_DATABASE_URL",
    "TURSO_CATALOG_DATABASE_URL",
    "TURSO_CATALOG_AUTH_TOKEN",
  ]) {
    assert.match(workflow, new RegExp(`${name}: \\$\\{\\{ secrets\\.${name} \\}\\}`));
  }
  assert.match(workflow, /node scripts\/audit-admin-migration\.mjs/);
  assert.doesNotMatch(workflow, /HIKARI_ADMIN_DB_ENABLED|TURSO_CATALOG_SYNC_ENABLED/i);
  assert.doesNotMatch(workflow, /migrate|sync-turso-catalog|--apply-schema/i);
});

test("all database query calls pass through the SELECT-only guard", () => {
  assert.equal((source.match(/client\.query\(/g) ?? []).length, 1);
  assert.equal((source.match(/client\.execute\(/g) ?? []).length, 1);
  assert.match(source, /client\.query\(assertReadOnlyQuery\(sql\), params\)/);
  assert.match(source, /client\.execute\(\{ sql: assertReadOnlyQuery\(sql\), args \}\)/);
});

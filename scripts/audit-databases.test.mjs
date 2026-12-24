import assert from "node:assert/strict";
import test from "node:test";
import {
  assertReadOnlyQuery,
  DATABASE_AUDIT_TARGETS,
  runDatabaseAudit,
} from "./audit-admin-migration.mjs";

test("a auditoria não depende do DATABASE_URL legado", () => {
  assert.equal(
    DATABASE_AUDIT_TARGETS.some((target) => target.envVars.includes("DATABASE_URL")),
    false,
  );
  assert.deepEqual(
    DATABASE_AUDIT_TARGETS.map((target) => target.id),
    ["core2", "admin", "episodes", "social", "comments", "profile", "turso"],
  );
});

test("Social e Comments refletem os nomes reais das migrations", () => {
  const social = DATABASE_AUDIT_TARGETS.find((target) => target.id === "social");
  const comments = DATABASE_AUDIT_TARGETS.find((target) => target.id === "comments");
  assert.ok(social.requiredTables.includes("social_ledger_events"));
  assert.ok(social.requiredTables.includes("social_checkpoints"));
  assert.equal(social.requiredTables.includes("social_ledger"), false);
  assert.equal(social.requiredTables.includes("social_ledger_checkpoints"), false);
  assert.ok(comments.requiredTables.includes("comment_pinned"));
});

test("o guard aceita SELECT e rejeita comandos de escrita/DDL", () => {
  assert.equal(assertReadOnlyQuery("SELECT 1"), "SELECT 1");
  for (const sql of [
    "INSERT INTO t VALUES (1)",
    "UPDATE t SET x = 1",
    "DELETE FROM t",
    "CREATE TABLE t (id int)",
    "SELECT 1; DROP TABLE t",
    "PRAGMA table_info(t)",
  ]) {
    assert.throws(() => assertReadOnlyQuery(sql), /Blocked/);
  }
});

test("o relatório usa apenas clientes simulados e cobre os sete destinos", async () => {
  const calls = [];
  const logger = { log: (line) => calls.push(String(line)) };
  const result = await runDatabaseAudit({
    envObj: {},
    auditPostgres: async (target) => ({
      database: target.label,
      connectivity: "conectado (read-only; test)",
      missingTables: [],
      migrations: target.migrationsTable ? "tabela de controle presente" : "não aplicável",
      migrationCount: target.migrationsTable ? 0 : null,
      errors: [],
    }),
    auditTurso: async (target) => ({
      database: target.label,
      connectivity: "conectado",
      missingTables: [],
      migrations: "não aplicável",
      migrationCount: null,
      errors: [],
    }),
    logger,
  });
  assert.equal(result.ok, true);
  assert.equal(result.reports.length, 7);
  assert.match(calls.join("\n"), /Nenhuma migration, escrita, cópia/);
});

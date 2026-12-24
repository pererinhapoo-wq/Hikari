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
    ["core2", "admin", "episodes", "social", "comments", "profile", "turso", "turso-catalog-split", "turso-episodes-split", "turso-public-read-split"],
  );
});


test("os três bancos Turso separados são auditados com suas tabelas e secrets exclusivos", () => {
  const catalog = DATABASE_AUDIT_TARGETS.find((target) => target.id === "turso-catalog-split");
  const episodes = DATABASE_AUDIT_TARGETS.find((target) => target.id === "turso-episodes-split");
  const publicRead = DATABASE_AUDIT_TARGETS.find((target) => target.id === "turso-public-read-split");

  assert.deepEqual(catalog.envVars, [
    "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
  ]);
  assert.ok(catalog.requiredTables.includes("catalog_anime"));
  assert.ok(catalog.requiredTables.includes("catalog_anime_fts"));
  assert.ok(catalog.countTables.includes("catalog_anime"));

  assert.deepEqual(episodes.envVars, [
    "TURSO_EPISODES_DATABASE_URL",
    "TURSO_EPISODES_AUTH_TOKEN",
  ]);
  assert.deepEqual(episodes.countTables, [
    "catalog_season",
    "catalog_episode",
    "episode_sources",
    "turso_sync_state",
  ]);

  assert.deepEqual(publicRead.envVars, [
    "TURSO_PUBLIC_READ_DATABASE_URL",
    "TURSO_PUBLIC_READ_AUTH_TOKEN",
  ]);
  assert.deepEqual(publicRead.countTables, [
    "public_anime_projection",
    "public_episode_projection",
    "public_anime_alias_projection",
  ]);
  assert.equal(catalog.migrationsTable, "_turso_migrations");
  assert.equal(episodes.migrationsTable, "_turso_migrations");
  assert.equal(publicRead.migrationsTable, "_turso_migrations");
});

test("o diagnóstico preserva a separação das fontes HIKARI ADMIN e EPISODE", () => {
  const admin = DATABASE_AUDIT_TARGETS.find((target) => target.id === "admin");
  const episodes = DATABASE_AUDIT_TARGETS.find((target) => target.id === "episodes");

  assert.deepEqual(admin.countTables, [
    "catalog_anime",
    "catalog_season",
    "catalog_episode",
    "episode_sources",
    "catalog_anime_id_alias",
    "anime_alias",
  ]);
  assert.deepEqual(episodes.countTables, ["catalog_anime", "catalog_episode"]);
  assert.equal(admin.envVars[0], "HIKARI_ADMIN_DATABASE_URL");
  assert.equal(episodes.envVars[0], "HIKARI_EPISODE_DATABASE_URL");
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
  assert.equal(result.reports.length, 10);
  assert.match(calls.join("\n"), /Nenhuma migration, escrita, cópia/);
});

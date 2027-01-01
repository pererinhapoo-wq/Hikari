import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  EXPECTED_PROFILE_COLUMNS,
  EXPECTED_PROFILE_DATA_TABLES,
  assertReadOnlySql,
  extractSafeDatabaseIdentity,
  readRequiredProfileDatabaseUrl,
  runReadOnlyProfileValidation,
  sanitizeConnectionError,
  verifyPreApplyProfileState,
} from "./validate-profile-db.mjs";

function createPgliteReadOnlyPoolFactory(pg) {
  return () => ({
    connect: async () => ({
      query: async (sqlText, params = []) => {
        // PGlite supports BEGIN / COMMIT / ROLLBACK; translate BEGIN READ ONLY cleanly while still enforcing assertReadOnlySql
        if (/^\s*BEGIN\s+READ\s+ONLY\s*$/i.test(sqlText)) {
          await pg.query("BEGIN");
          await pg.query("SET TRANSACTION READ ONLY");
          return { rows: [] };
        }
        return pg.query(sqlText, params);
      },
      release: () => {},
    }),
    end: async () => {},
  });
}

describe("Etapa 2B — Workflow e script read-only de validação PROFILE", () => {
  it("aceita PROFILE existente com 0001 aplicada e exige somente 0002 pendente", () => {
    const metadata = {
      profileTableExists: true,
      migrationsTableExists: true,
      appliedMigrations: [{ name: "0001_profile_base.sql" }],
      publicTables: ["_profile_migrations", "profile"],
      columnCount: EXPECTED_PROFILE_COLUMNS.length,
      missingExpectedColumns: [],
      hasForbiddenRoleColumn: false,
      primaryKeyColumns: ["userId"],
      nickUniqueIndexExists: true,
      nickUniqueIndexValid: true,
      accountTypeCheckValid: true,
      missingPrivacyChecks: [],
      foreignKeyCount: 0,
      forbiddenTablesFound: [],
      unexpectedTables: [],
    };
    const result = verifyPreApplyProfileState({
      identity: { isNeonHost: true, hostname: "ep-profile.neon.tech", databaseName: "neondb" },
      metadata,
      localMigrationFiles: ["0001_profile_base.sql", "0002_profile_user_data.sql"],
    });
    assert.deepEqual(result, { ok: true, pendingMigrations: ["0002_profile_user_data.sql"] });
  });

  it("recusa PROFILE com migration 0002 já aplicada ou schema base divergente", () => {
    const base = {
      profileTableExists: true,
      migrationsTableExists: true,
      appliedMigrations: [{ name: "0001_profile_base.sql" }, { name: "0002_profile_user_data.sql" }],
      publicTables: ["_profile_migrations", "profile"],
      columnCount: EXPECTED_PROFILE_COLUMNS.length,
      missingExpectedColumns: [],
      hasForbiddenRoleColumn: false,
      primaryKeyColumns: ["userId"],
      nickUniqueIndexExists: true,
      nickUniqueIndexValid: true,
      accountTypeCheckValid: true,
      missingPrivacyChecks: [],
      foreignKeyCount: 0,
      forbiddenTablesFound: [],
      unexpectedTables: [],
    };
    const args = {
      identity: { isNeonHost: true, hostname: "ep-profile.neon.tech", databaseName: "neondb" },
      localMigrationFiles: ["0001_profile_base.sql", "0002_profile_user_data.sql"],
    };
    assert.throws(() => verifyPreApplyProfileState({ ...args, metadata: base }), /only PROFILE migration/);
    assert.throws(() => verifyPreApplyProfileState({
      ...args,
      metadata: { ...base, appliedMigrations: [{ name: "0001_profile_base.sql" }], columnCount: 20 },
    }), /Expected 21 columns/);
  });

  it("1. validate-profile-db.yml usa somente workflow_dispatch, contents: read, secrets.DATABASE_URL_PROFILE isolado e zero comandos de escrita/--apply", () => {
    const workflowPath = path.join(
      process.cwd(),
      ".github",
      "workflows",
      "validate-profile-db.yml",
    );
    const yaml = fs.readFileSync(workflowPath, "utf8");

    // Gatilho exclusivamente manual
    assert.match(yaml, /^on:\s*\n\s+workflow_dispatch:/m);
    assert.equal(/^\s+(push|pull_request|schedule|workflow_call):/m.test(yaml), false);

    // Permissões mínimas
    assert.match(yaml, /permissions:\s*\n\s+contents:\s*read/);
    assert.equal(/\b(contents|actions|packages|deployments|id-token):\s*write/i.test(yaml), false);

    // Secret DATABASE_URL_PROFILE disponibilizado apenas ao passo de validação
    const secretMatches = yaml.match(/secrets\.DATABASE_URL_PROFILE/g) ?? [];
    assert.equal(secretMatches.length, 1);

    // Nenhuma referência a outros bancos/secrets como fallback ou Vercel
    assert.equal(/secrets\.DATABASE_URL\b/.test(yaml), false);
    assert.equal(/DATABASE_URL_SOCIAL/i.test(yaml), false);
    assert.equal(/DATABASE_URL_COMMENTS/i.test(yaml), false);
    assert.equal(/\bVERCEL_/i.test(yaml), false);

    // Não imprime conteúdo da variável/secret
    assert.equal(/echo[^\n]*\$DATABASE_URL_PROFILE/i.test(yaml), false);
    assert.equal(/printf[^\n]*\$DATABASE_URL_PROFILE/i.test(yaml), false);

    // Ordem exigida dos comandos no passo de validação
    const idxSecretCheck = yaml.indexOf("-z \"${DATABASE_URL_PROFILE:-}\"");
    const idxIdentity = yaml.indexOf("node scripts/validate-profile-db.mjs --identity-only");
    const idxStatus = yaml.indexOf("node scripts/migrate-db.mjs --target profile --status");
    const idxCheck = yaml.indexOf("node scripts/migrate-db.mjs --target profile --check");
    const idxMetadata = yaml.indexOf("node scripts/validate-profile-db.mjs --metadata-only");

    assert.ok(idxSecretCheck !== -1);
    assert.ok(idxIdentity > idxSecretCheck);
    assert.ok(idxStatus > idxIdentity);
    assert.ok(idxCheck > idxStatus);
    assert.ok(idxMetadata > idxCheck);

    // Zero comandos de aplicação de migration ou escrita
    assert.equal(/--apply\b/i.test(yaml), false);
    assert.equal(/db:migrate(?!:)/i.test(yaml), false);
    assert.equal(/\b(db:migrate:social|db:migrate:comments|db:migrate:target)\b/i.test(yaml), false);
    assert.equal(/\b(INSERT|UPDATE|DELETE|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/i.test(yaml), false);
  });

  it("2. readRequiredProfileDatabaseUrl e extractSafeDatabaseIdentity não usam fallback e nunca expõem credenciais", () => {
    assert.throws(
      () =>
        readRequiredProfileDatabaseUrl({
          DATABASE_URL: "postgres://core-user:core-pass@core.neon.tech/core",
          DATABASE_URL_SOCIAL: "postgres://soc:pass@soc.neon.tech/social",
          DATABASE_URL_COMMENTS: "postgres://com:pass@com.neon.tech/comments",
          DATABASE_URL_PROFILE: "",
        }),
      /DATABASE_URL_PROFILE/,
    );

    const safe = extractSafeDatabaseIdentity(
      "postgresql://supersecretuser:supersecretpass@ep-profile-123.us-east-2.aws.neon.tech/hikari_profile?sslmode=require",
    );
    const serialized = JSON.stringify(safe);
    assert.equal(serialized.includes("supersecretuser"), false);
    assert.equal(serialized.includes("supersecretpass"), false);
    assert.equal(safe.hostname, "ep-profile-123.us-east-2.aws.neon.tech");
    assert.equal(safe.neonEndpointId, "ep-profile-123");
    assert.equal(safe.isNeonHost, true);
    assert.equal(safe.pathDatabase, "hikari_profile");
    assert.equal(safe.urlHash.length, 12);

    const sanitizedErr = sanitizeConnectionError(
      new Error("connect failed postgres://myuser:mypassword@ep-1.neon.tech/db"),
    );
    assert.equal(sanitizedErr.includes("mypassword"), false);
    assert.equal(sanitizedErr.includes("myuser"), false);
  });

  it("3. Guard somente leitura bloqueia qualquer comando de escrita SQL", () => {
    assert.doesNotThrow(() => assertReadOnlySql("BEGIN READ ONLY"));
    assert.doesNotThrow(() => assertReadOnlySql("SELECT current_database()"));
    assert.doesNotThrow(() => assertReadOnlySql("COMMIT"));

    for (const mutating of [
      "INSERT INTO profile VALUES ('1')",
      "UPDATE profile SET bio = 'x'",
      "DELETE FROM profile",
      "CREATE TABLE foo (id text)",
      "ALTER TABLE profile ADD COLUMN x text",
      "DROP TABLE profile",
    ]) {
      assert.throws(() => assertReadOnlySql(mutating), /Read-only guard/);
    }
  });

  it("4. runReadOnlyProfileValidation inspeciona banco vazio e banco migrado em PGlite sem gravar nada", async () => {
    const emptyPg = new PGlite();
    try {
      const emptyRes = await runReadOnlyProfileValidation({
        databaseUrl: "postgresql://u:secretpass@ep-empty-1.us-east-2.aws.neon.tech/profile",
        createPool: createPgliteReadOnlyPoolFactory(emptyPg),
        logger: { log: () => {}, error: () => {} },
      });
      assert.equal(emptyRes.ok, true);
      assert.equal(emptyRes.identity.neonEndpointId, "ep-empty-1");
      assert.equal(emptyRes.metadata.profileTableExists, false);
      assert.equal(emptyRes.metadata.migrationsTableExists, false);
      assert.equal(emptyRes.metadata.foreignKeyCount, 0);
      assert.equal(emptyRes.metadata.nickUniqueIndexExists, false);

      const tablesAfterEmpty = await emptyPg.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public';`,
      );
      assert.equal(tablesAfterEmpty.rows.length, 0);
    } finally {
      await emptyPg.close();
    }

    const migratedPg = new PGlite();
    try {
      for (const migration of [
        "0001_profile_base.sql",
        "0002_profile_user_data.sql",
      ]) {
        const migrationSql = fs.readFileSync(
          path.join(process.cwd(), "migrations", "profile", migration),
          "utf8",
        );
        await migratedPg.exec(migrationSql);
      }
      await migratedPg.exec(`
        CREATE TABLE "_profile_migrations" (
          "name" text PRIMARY KEY,
          "applied_at" timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO "_profile_migrations" ("name")
        VALUES ('0001_profile_base.sql'), ('0002_profile_user_data.sql');
      `);

      const res = await runReadOnlyProfileValidation({
        databaseUrl: "postgresql://u:secretpass@ep-ready-1.us-east-2.aws.neon.tech/profile",
        createPool: createPgliteReadOnlyPoolFactory(migratedPg),
        logger: { log: () => {}, error: () => {} },
      });

      assert.equal(res.ok, true);
      assert.equal(res.metadata.profileTableExists, true);
      assert.equal(res.metadata.migrationsTableExists, true);
      assert.deepEqual(
        res.metadata.appliedMigrations.map((m) => m.name),
        ["0001_profile_base.sql", "0002_profile_user_data.sql"],
      );
      assert.deepEqual(res.metadata.missingExpectedColumns, []);
      assert.equal(res.metadata.columnCount, EXPECTED_PROFILE_COLUMNS.length);
      assert.equal(res.metadata.hasForbiddenRoleColumn, false);
      assert.equal(res.metadata.hasCoreTables, false);
      for (const table of EXPECTED_PROFILE_DATA_TABLES) {
        assert.ok(res.metadata.publicTables.includes(table), `Expected PROFILE table ${table}`);
      }
      assert.deepEqual(res.metadata.unexpectedTables, []);
      assert.deepEqual(res.metadata.forbiddenTablesFound, []);
      assert.deepEqual(res.metadata.primaryKeyColumns, ["userId"]);
      assert.equal(res.metadata.foreignKeyCount, 0);
      assert.equal(res.metadata.nickUniqueIndexExists, true);
      assert.equal(res.metadata.nickUniqueIndexValid, true);
    } finally {
      await migratedPg.close();
    }
  });
});

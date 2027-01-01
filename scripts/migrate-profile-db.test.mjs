import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { parseMigrateDbArgs, runMigrateDbCli } from "./migrate-db.mjs";
import {
  EXPECTED_PROFILE_COLUMNS,
  runReadOnlyProfileValidation,
} from "./validate-profile-db.mjs";

function createPgliteCombinedPoolFactory(pg) {
  let activeLock = false;
  return () => ({
    connect: async () => ({
      query: async (sqlText, params = []) => {
        if (typeof sqlText === "string" && /^\s*BEGIN\s+READ\s+ONLY\s*$/i.test(sqlText)) {
          await pg.query("BEGIN");
          await pg.query("SET TRANSACTION READ ONLY");
          return { rows: [] };
        }
        if (
          typeof sqlText === "string" &&
          sqlText.includes("current_database()")
        ) {
          return {
            rows: [
              {
                database_name: "neondb",
                schema_name: "public",
                postgres_version: "PostgreSQL 17.2",
                is_replica: false,
              },
            ],
          };
        }
        if (typeof sqlText === "string" && sqlText.includes("pg_try_advisory_lock")) {
          if (activeLock) {
            return { rows: [{ acquired: false }] };
          }
          activeLock = true;
          return { rows: [{ acquired: true }] };
        }
        if (typeof sqlText === "string" && sqlText.includes("pg_advisory_unlock")) {
          activeLock = false;
          return { rows: [] };
        }
        if (params && params.length > 0) {
          return pg.query(sqlText, params);
        }
        if (
          typeof sqlText === "string" &&
          /^(BEGIN|COMMIT|ROLLBACK)$/i.test(sqlText.trim())
        ) {
          return pg.query(sqlText);
        }
        if (
          typeof sqlText === "string" &&
          sqlText.includes(";") &&
          !sqlText.trim().toUpperCase().startsWith("SELECT")
        ) {
          await pg.exec(sqlText);
          return { rows: [] };
        }
        return pg.query(sqlText);
      },
      release: () => {},
    }),
    end: async () => {},
  });
}

const noopLogger = { log: () => {}, error: () => {} };

describe("Etapa 3 — Workflow controlado e validação pré/pós-aplicação PROFILE", () => {
  it("1. migrate-profile-db.yml segue todas as regras de segurança, isolamento, confirmação e ordem", () => {
    const workflowPath = path.join(
      process.cwd(),
      ".github",
      "workflows",
      "migrate-profile-db.yml",
    );
    const yaml = fs.readFileSync(workflowPath, "utf8");

    // Trigger exclusivamente manual com input confirm_profile_migration
    assert.match(yaml, /^on:\s*\n\s+workflow_dispatch:/m);
    assert.equal(
      /^\s+(push|pull_request|schedule|workflow_call):/m.test(yaml),
      false,
    );
    assert.match(yaml, /confirm_profile_migration:/);
    assert.match(yaml, /required:\s*true/);
    assert.match(yaml, /APPLY_PROFILE_0001/);

    // Permissões mínimas
    assert.match(yaml, /permissions:\s*\n\s+contents:\s*read/);
    assert.equal(
      /\b(contents|actions|packages|deployments|id-token):\s*write/i.test(yaml),
      false,
    );

    // Isolamento exclusivo de DATABASE_URL_PROFILE
    const profileSecrets = yaml.match(/secrets\.DATABASE_URL_PROFILE/g) ?? [];
    assert.ok(profileSecrets.length >= 3);
    assert.equal(/secrets\.DATABASE_URL\b/.test(yaml), false);
    assert.equal(/DATABASE_URL_SOCIAL/i.test(yaml), false);
    assert.equal(/DATABASE_URL_COMMENTS/i.test(yaml), false);
    assert.equal(/\bVERCEL_/i.test(yaml), false);

    // Nunca imprime o valor do secret
    assert.equal(/echo[^\n]*\$DATABASE_URL_PROFILE/i.test(yaml), false);
    assert.equal(/printf[^\n]*\$DATABASE_URL_PROFILE/i.test(yaml), false);

    // Não usa executor paralelo
    assert.equal(/\bpsql\b/i.test(yaml), false);

    // Ordem obrigatória dos comandos
    const idxConfirm = yaml.indexOf("CONFIRM_PROFILE_MIGRATION");
    const idxSecretCheck = yaml.indexOf('-z "${DATABASE_URL_PROFILE:-}"');
    const idxPreCheck = yaml.indexOf(
      "node scripts/validate-profile-db.mjs --pre-apply-check",
    );
    const idxPreStatus = yaml.indexOf(
      "node scripts/migrate-db.mjs --target profile --status",
    );
    const idxApply = yaml.indexOf(
      "node scripts/migrate-db.mjs --target profile --apply",
    );
    const idxPostStatus = yaml.lastIndexOf(
      "node scripts/migrate-db.mjs --target profile --status",
    );
    const idxPostCheck = yaml.indexOf(
      "node scripts/migrate-db.mjs --target profile --check",
    );
    const idxPostValidate = yaml.indexOf(
      "node scripts/validate-profile-db.mjs --post-apply-check",
    );

    assert.ok(idxConfirm !== -1);
    assert.ok(idxSecretCheck > idxConfirm);
    assert.ok(idxPreCheck > idxSecretCheck);
    assert.ok(idxPreStatus > idxPreCheck);
    assert.ok(idxApply > idxPreStatus);
    assert.ok(idxPostStatus > idxApply);
    assert.ok(idxPostCheck > idxPostStatus);
    assert.ok(idxPostValidate > idxPostCheck);
  });

  it("2. Validação da confirmação manual recusa qualquer valor diferente de APPLY_PROFILE_0001", () => {
    const workflowPath = path.join(
      process.cwd(),
      ".github",
      "workflows",
      "migrate-profile-db.yml",
    );
    const yaml = fs.readFileSync(workflowPath, "utf8");
    const gateMatch = yaml.match(
      /if \[\[ "\$\{CONFIRM_PROFILE_MIGRATION:-\}" != "APPLY_PROFILE_0001" \]\]; then[\s\S]*?\n\s+fi/,
    );
    assert.ok(gateMatch, "Confirmation gate bash block must exist in workflow");

    const script = `set -euo pipefail\n${gateMatch[0]}`;

    for (const invalidValue of [
      "",
      "apply_profile_0001",
      " APPLY_PROFILE_0001",
      "APPLY_PROFILE_0001 ",
      "APPLY_PROFILE_0002",
      "true",
    ]) {
      const res = spawnSync("bash", ["-c", script], {
        env: { ...process.env, CONFIRM_PROFILE_MIGRATION: invalidValue },
        encoding: "utf8",
      });
      assert.equal(
        res.status,
        1,
        `Expected exit code 1 for confirmation value "${invalidValue}", got ${res.status}: ${res.stderr}`,
      );
      assert.match(res.stdout, /APPLY_PROFILE_0001/);
    }

    const okRes = spawnSync("bash", ["-c", script], {
      env: { ...process.env, CONFIRM_PROFILE_MIGRATION: "APPLY_PROFILE_0001" },
      encoding: "utf8",
    });
    assert.equal(okRes.status, 0, `Expected exit 0, got ${okRes.status}: ${okRes.stderr}`);
  });

  it("3. parseMigrateDbArgs aceita --target profile --apply e rejeita flags conflitantes", () => {
    assert.deepEqual(parseMigrateDbArgs(["--target", "profile", "--apply"]), {
      target: "profile",
      mode: "apply",
    });
    assert.throws(
      () => parseMigrateDbArgs(["--target", "profile", "--apply", "--check"]),
      /Cannot combine multiple mode flags/,
    );
    assert.throws(
      () => parseMigrateDbArgs(["--target", "profile", "--status", "--apply"]),
      /Cannot combine multiple mode flags/,
    );
  });

  it("4. Fluxo completo pré-validação -> --apply -> pós-validação funciona no PGlite e bloqueia divergências", async () => {
    const pg = new PGlite();
    const profileUrl =
      "postgresql://profile_user:secret@ep-profile-sa-east-1.sa-east-1.aws.neon.tech/neondb?sslmode=require";

    try {
      const createPool = createPgliteCombinedPoolFactory(pg);

      // Pré-validação deve falhar se host não for Neon ou banco não for neondb
      await assert.rejects(
        runReadOnlyProfileValidation({
          databaseUrl: "postgresql://u:p@localhost:5432/neondb",
          mode: "pre-apply",
          createPool,
          logger: noopLogger,
        }),
        /not a Neon endpoint/,
      );

      await assert.rejects(
        runReadOnlyProfileValidation({
          databaseUrl: profileUrl,
          mode: "pre-apply",
          expectedDatabaseName: "otherdb",
          createPool,
          logger: noopLogger,
        }),
        /Target database must be "otherdb", got "neondb"/,
      );

      // Pré-validação em banco vazio neondb deve passar
      const preRes = await runReadOnlyProfileValidation({
        databaseUrl: profileUrl,
        mode: "pre-apply",
        createPool,
        logger: noopLogger,
      });
      assert.equal(preRes.ok, true);
      assert.equal(preRes.metadata.profileTableExists, false);
      assert.equal(preRes.metadata.appliedMigrations.length, 0);

      // Aplicação via migrate-db CLI (--target profile --apply)
      const [applyRes] = await runMigrateDbCli({
        argv: ["--target", "profile", "--apply"],
        envObj: { DATABASE_URL_PROFILE: profileUrl },
        createPool,
        logger: noopLogger,
      });
      assert.equal(applyRes.target, "profile");
      assert.equal(applyRes.mode, "apply");
      assert.equal(applyRes.appliedCount, 2);
      assert.deepEqual(applyRes.pending, [
        "0001_profile_base.sql",
        "0002_profile_user_data.sql",
      ]);

      // Se tentar rodar pré-validação novamente após aplicar, deve bloquear!
      await assert.rejects(
        runReadOnlyProfileValidation({
          databaseUrl: profileUrl,
          mode: "pre-apply",
          createPool,
          logger: noopLogger,
        }),
        /Pre-apply validation failed/,
      );

      // --status e --check após aplicação
      const [statusRes] = await runMigrateDbCli({
        argv: ["--target", "profile", "--status"],
        envObj: { DATABASE_URL_PROFILE: profileUrl },
        createPool,
        logger: noopLogger,
      });
      assert.deepEqual(statusRes.applied, [
        "0001_profile_base.sql",
        "0002_profile_user_data.sql",
      ]);
      assert.deepEqual(statusRes.pending, []);

      const [checkRes] = await runMigrateDbCli({
        argv: ["--target", "profile", "--check"],
        envObj: { DATABASE_URL_PROFILE: profileUrl },
        createPool,
        logger: noopLogger,
      });
      assert.deepEqual(checkRes.pending, []);

      // Pós-validação completa deve passar (21 colunas, PK userId, índice parcial, 6 CHECKs, 0 FKs, 0 tabelas proibidas)
      const postRes = await runReadOnlyProfileValidation({
        databaseUrl: profileUrl,
        mode: "post-apply",
        createPool,
        logger: noopLogger,
      });
      assert.equal(postRes.ok, true);
      assert.equal(postRes.metadata.columnCount, EXPECTED_PROFILE_COLUMNS.length);
      assert.equal(postRes.metadata.columnCount, 21);
      assert.deepEqual(postRes.metadata.primaryKeyColumns, ["userId"]);
      assert.equal(postRes.metadata.nickUniqueIndexExists, true);
      assert.equal(postRes.metadata.nickUniqueIndexValid, true);
      assert.equal(postRes.metadata.accountTypeCheckValid, true);
      assert.deepEqual(postRes.metadata.missingPrivacyChecks, []);
      assert.equal(postRes.metadata.foreignKeyCount, 0);
      assert.deepEqual(postRes.metadata.forbiddenTablesFound, []);
      for (const table of [
        "user_favorite",
        "user_anime_tracking",
        "user_custom_list",
        "user_custom_list_item",
        "user_episode_progress",
        "user_watched_episode",
      ]) {
        assert.ok(postRes.metadata.publicTables.includes(table), `Expected PROFILE table ${table}`);
      }
      assert.deepEqual(postRes.metadata.unexpectedTables, []);

      // Pós-validação deve falhar se existir tabela de auth/comments/social/catalog
      await pg.exec(`CREATE TABLE "user" ("id" text PRIMARY KEY);`);
      await assert.rejects(
        runReadOnlyProfileValidation({
          databaseUrl: profileUrl,
          mode: "post-apply",
          createPool,
          logger: noopLogger,
        }),
        /Forbidden auth\/comments\/social\/catalog\/CORE tables detected: user/,
      );
    } finally {
      await pg.close();
    }
  });
});

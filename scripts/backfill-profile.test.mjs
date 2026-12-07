import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  PROFILE_COLUMNS,
  ProfileBackfillConfigurationError,
  ProfileBackfillError,
  analyzeProfileTransferPlan,
  parseProfileBackfillCliArgs,
  runProfileBackfill,
  sanitizeErrorMessage,
  validateProfileBackfillConnections,
} from "./backfill-profile.mjs";

const CORE_URL =
  "postgresql://core_user:core_secret@ep-core-123.sa-east-1.aws.neon.tech/neondb?sslmode=require";
const PROFILE_URL =
  "postgresql://profile_user:profile_secret@ep-profile-456.sa-east-1.aws.neon.tech/neondb?sslmode=require";

function createDualPglitePoolFactory({ corePg, profilePg }) {
  let profileLockHeld = false;
  return (url, role) => {
    const targetPg = role === "core" || url === CORE_URL ? corePg : profilePg;
    return {
      connect: async () => ({
        query: async (sqlText, params = []) => {
          if (
            typeof sqlText === "string" &&
            /^\s*BEGIN\s+READ\s+ONLY\s*$/i.test(sqlText)
          ) {
            await targetPg.query("BEGIN");
            await targetPg.query("SET TRANSACTION READ ONLY");
            return { rows: [] };
          }
          if (typeof sqlText === "string" && sqlText.includes("pg_try_advisory_lock")) {
            if (profileLockHeld) {
              return { rows: [{ acquired: false }] };
            }
            profileLockHeld = true;
            return { rows: [{ acquired: true }] };
          }
          if (typeof sqlText === "string" && sqlText.includes("pg_advisory_unlock")) {
            profileLockHeld = false;
            return { rows: [] };
          }
          return targetPg.query(sqlText, params);
        },
        release: () => {},
      }),
      end: async () => {},
    };
  };
}

async function initSimulatedCoreDb(pg) {
  await pg.exec(`
    CREATE TABLE "user" (
      "id" text PRIMARY KEY,
      "name" text
    );
    CREATE TABLE "profile" (
      "userId" text NOT NULL PRIMARY KEY REFERENCES "user"("id") ON DELETE CASCADE,
      "nick" text,
      "displayName" text,
      "bio" text,
      "favorites" text,
      "avatarUrl" text,
      "bannerUrl" text,
      "accountType" text NOT NULL DEFAULT 'public' CHECK ("accountType" IN ('public', 'private')),
      "allowFollowers" boolean NOT NULL DEFAULT true,
      "privacyLists" text NOT NULL DEFAULT 'public' CHECK ("privacyLists" IN ('public', 'followers', 'private')),
      "privacyFavorites" text NOT NULL DEFAULT 'public' CHECK ("privacyFavorites" IN ('public', 'followers', 'private')),
      "privacyHistory" text NOT NULL DEFAULT 'public' CHECK ("privacyHistory" IN ('public', 'followers', 'private')),
      "privacyComments" text NOT NULL DEFAULT 'public' CHECK ("privacyComments" IN ('public', 'followers', 'private')),
      "privacyFollowers" text NOT NULL DEFAULT 'public' CHECK ("privacyFollowers" IN ('public', 'followers', 'private')),
      "isVerified" boolean NOT NULL DEFAULT false,
      "role" text NOT NULL DEFAULT 'user',
      "badgeH" boolean NOT NULL DEFAULT false,
      "badgeAdmin" boolean NOT NULL DEFAULT false,
      "badgeNexus" boolean NOT NULL DEFAULT false,
      "verifiedBlue" boolean NOT NULL DEFAULT false,
      "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE "profile_report" (
      "id" text PRIMARY KEY,
      "reportedUserId" text NOT NULL
    );
    CREATE TABLE "user_favorite" (
      "userId" text NOT NULL,
      "animeId" text NOT NULL
    );
  `);
}

async function initSimulatedProfileDb(pg) {
  const migrationSql = fs.readFileSync(
    path.join(process.cwd(), "migrations", "profile", "0001_profile_base.sql"),
    "utf8",
  );
  await pg.exec(migrationSql);
  await pg.exec(`
    CREATE TABLE "_profile_migrations" (
      "name" text PRIMARY KEY,
      "applied_at" timestamptz NOT NULL DEFAULT now()
    );
    INSERT INTO "_profile_migrations" ("name") VALUES ('0001_profile_base.sql');
  `);
}

const noopLogger = { log: () => {}, warn: () => {}, error: () => {} };

describe("Etapa 4 — Preparação de transferência segura de Profile (CORE -> PROFILE)", () => {
  it("1. Workflow backfill-profile-db.yml segue isolamento, permissão mínima e gate BACKFILL_PROFILE", () => {
    const workflowPath = path.join(
      process.cwd(),
      ".github",
      "workflows",
      "backfill-profile-db.yml",
    );
    const yaml = fs.readFileSync(workflowPath, "utf8");

    assert.match(yaml, /^on:\s*\n\s+workflow_dispatch:/m);
    assert.equal(
      /^\s+(push|pull_request|schedule|workflow_call):/m.test(yaml),
      false,
    );
    assert.match(yaml, /confirm_backfill:/);
    assert.match(yaml, /BACKFILL_PROFILE/);
    assert.match(yaml, /permissions:\s*\n\s+contents:\s*read/);
    assert.equal(
      /\b(contents|actions|packages|deployments|id-token):\s*write/i.test(yaml),
      false,
    );

    assert.ok(yaml.includes("secrets.DATABASE_URL"));
    assert.ok(yaml.includes("secrets.DATABASE_URL_PROFILE"));
    assert.equal(/DATABASE_URL_SOCIAL/i.test(yaml), false);
    assert.equal(/DATABASE_URL_COMMENTS/i.test(yaml), false);
    assert.equal(/\bVERCEL_/i.test(yaml), false);
    assert.equal(/echo[^\n]*\$DATABASE_URL/i.test(yaml), false);
    assert.equal(/printf[^\n]*\$DATABASE_URL/i.test(yaml), false);

    // Gate de confirmação em bash
    const gateMatch = yaml.match(
      /if \[\[ "\$\{CONFIRM_BACKFILL:-\}" != "BACKFILL_PROFILE" \]\]; then[\s\S]*?\n\s+fi/,
    );
    assert.ok(gateMatch);
    const script = `set -euo pipefail\n${gateMatch[0]}`;

    for (const invalid of ["", "backfill_profile", " BACKFILL_PROFILE", "WRONG"]) {
      const res = spawnSync("bash", ["-c", script], {
        env: {
          ...process.env,
          CONFIRM_BACKFILL: invalid,
          EXECUTION_MODE: "dry-run",
        },
        encoding: "utf8",
      });
      assert.equal(res.status, 1);
    }

    const okRes = spawnSync("bash", ["-c", script], {
      env: {
        ...process.env,
        CONFIRM_BACKFILL: "BACKFILL_PROFILE",
        EXECUTION_MODE: "dry-run",
      },
      encoding: "utf8",
    });
    assert.equal(okRes.status, 0);
  });

  it("2. Valida isolamento de conexões, CLI args e sanitização de credenciais", () => {
    assert.throws(
      () => validateProfileBackfillConnections({ coreUrl: "", profileUrl: PROFILE_URL }),
      ProfileBackfillConfigurationError,
    );
    assert.throws(
      () => validateProfileBackfillConnections({ coreUrl: CORE_URL, profileUrl: "" }),
      ProfileBackfillConfigurationError,
    );
    assert.throws(
      () =>
        validateProfileBackfillConnections({
          coreUrl: CORE_URL,
          profileUrl: CORE_URL,
        }),
      /BLOQUEIO DE ISOLAMENTO/,
    );
    assert.throws(
      () =>
        validateProfileBackfillConnections({
          coreUrl: "postgresql://u1:p1@ep-same.neon.tech/neondb",
          profileUrl: "postgresql://u2:p2@ep-same.neon.tech/neondb",
        }),
      /mesmo host, porta e banco/,
    );

    assert.deepEqual(parseProfileBackfillCliArgs([]), { mode: "dry-run" });
    assert.deepEqual(parseProfileBackfillCliArgs(["--dry-run"]), {
      mode: "dry-run",
    });
    assert.deepEqual(parseProfileBackfillCliArgs(["--apply"]), {
      mode: "apply",
    });
    assert.throws(
      () => parseProfileBackfillCliArgs(["--dry-run", "--apply"]),
      ProfileBackfillConfigurationError,
    );

    const sanitized = sanitizeErrorMessage(
      `Falha ao conectar em ${CORE_URL} e ${PROFILE_URL}`,
      [CORE_URL, PROFILE_URL],
    );
    assert.equal(sanitized.includes("core_secret"), false);
    assert.equal(sanitized.includes("profile_secret"), false);
  });

  it("3. Dry-run e Apply preservam nulos, defaults, datas em microssegundos, nicks e badges; ignoram role e tabelas CORE; e são idempotentes", async () => {
    const corePg = new PGlite();
    const profilePg = new PGlite();

    try {
      await initSimulatedCoreDb(corePg);
      await initSimulatedProfileDb(profilePg);

      await corePg.query(
        `INSERT INTO "user" ("id", "name") VALUES ('pererinha_id', 'Matheus'), ('u_nulls', 'Anon'), ('u_private', 'Private');`,
      );
      await corePg.query(
        `INSERT INTO "profile" (
           "userId", "nick", "displayName", "bio", "favorites", "avatarUrl", "bannerUrl",
           "accountType", "allowFollowers",
           "privacyLists", "privacyFavorites", "privacyHistory", "privacyComments", "privacyFollowers",
           "isVerified", "role", "badgeH", "badgeAdmin", "badgeNexus", "verifiedBlue",
           "createdAt", "updatedAt"
         ) VALUES
         (
           'pererinha_id', 'Pererinha', 'Matheus Pererinha', 'Criador do Hikari.', '["1"]', 'https://cdn/av.webp', 'https://cdn/bn.webp',
           'public', true,
           'public', 'followers', 'private', 'public', 'followers',
           true, 'admin', true, true, true, true,
           '2025-01-15T10:20:30.123456Z', '2025-06-01T18:00:00.654321-03:00'
         ),
         (
           'u_nulls', NULL, NULL, NULL, NULL, NULL, NULL,
           'public', true,
           'public', 'public', 'public', 'public', 'public',
           false, 'user', false, false, false, false,
           '2025-02-01T00:00:00.000001Z', '2025-02-01T00:00:00.000002Z'
         ),
         (
           'u_private', 'Kuro_Chan', 'Kuro', '', NULL, NULL, 'https://cdn/kuro.png',
           'private', false,
           'private', 'private', 'private', 'followers', 'private',
           false, 'moderator', false, false, true, false,
           '2025-03-05T12:00:00.500000Z', '2025-03-06T12:00:00.000000Z'
         );`,
      );
      await corePg.exec(
        `INSERT INTO "profile_report" ("id", "reportedUserId") VALUES ('rep1', 'u_nulls');
         INSERT INTO "user_favorite" ("userId", "animeId") VALUES ('pererinha_id', 'anime_1');`,
      );

      const poolFactory = createDualPglitePoolFactory({ corePg, profilePg });

      // A. Dry-run não grava nada no PROFILE
      const dryRunReport = await runProfileBackfill({
        coreUrl: CORE_URL,
        profileUrl: PROFILE_URL,
        mode: "dry-run",
        poolFactory,
        logger: noopLogger,
      });
      assert.equal(dryRunReport.success, true);
      assert.equal(dryRunReport.readOnly, true);
      assert.equal(dryRunReport.counts.sourceCount, 3);
      assert.equal(dryRunReport.counts.destCountBefore, 0);
      assert.equal(dryRunReport.counts.transferableCount, 3);
      assert.equal(dryRunReport.counts.projectedDestCountAfter, 3);

      const beforeApplyCount = await profilePg.query(`SELECT count(*)::int AS c FROM "profile";`);
      assert.equal(beforeApplyCount.rows[0].c, 0);

      // B. Apply transfere os 3 perfis preservando todas as 21 colunas
      const applyReport = await runProfileBackfill({
        coreUrl: CORE_URL,
        profileUrl: PROFILE_URL,
        mode: "apply",
        poolFactory,
        logger: noopLogger,
      });
      assert.equal(applyReport.success, true);
      assert.equal(applyReport.counts.sourceCount, 3);
      assert.equal(applyReport.counts.destCountBefore, 0);
      assert.equal(applyReport.counts.transferableCount, 3);
      assert.equal(applyReport.counts.insertedCount, 3);
      assert.equal(applyReport.counts.destCountAfter, 3);
      assert.equal(applyReport.validation.countsMatch, true);
      assert.equal(applyReport.validation.preCommitVerified, true);

      // Conferir valores exatos gravados no PROFILE
      const destRows = await profilePg.query(
        `SELECT ${PROFILE_COLUMNS.map((c) =>
          c === "createdAt" || c === "updatedAt"
            ? `to_char("${c}" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "${c}"`
            : `"${c}"`,
        ).join(", ")} FROM "profile" ORDER BY "userId" ASC;`,
      );
      assert.equal(destRows.rows.length, 3);

      const pererinha = destRows.rows.find((r) => r.userId === "pererinha_id");
      assert.equal(pererinha.nick, "Pererinha");
      assert.equal(pererinha.isVerified, true);
      assert.equal(pererinha.verifiedBlue, true);
      assert.equal(pererinha.badgeH, true);
      assert.equal(pererinha.badgeAdmin, true);
      assert.equal(pererinha.badgeNexus, true);
      assert.equal(pererinha.privacyFavorites, "followers");
      assert.equal(pererinha.privacyHistory, "private");
      assert.equal(pererinha.createdAt, "2025-01-15T10:20:30.123456Z");
      assert.equal(pererinha.updatedAt, "2025-06-01T21:00:00.654321Z");
      assert.equal("role" in pererinha, false);

      const nullsUser = destRows.rows.find((r) => r.userId === "u_nulls");
      assert.equal(nullsUser.nick, null);
      assert.equal(nullsUser.displayName, null);
      assert.equal(nullsUser.bio, null);
      assert.equal(nullsUser.favorites, null);
      assert.equal(nullsUser.avatarUrl, null);
      assert.equal(nullsUser.bannerUrl, null);

      const kuro = destRows.rows.find((r) => r.userId === "u_private");
      assert.equal(kuro.nick, "Kuro_Chan");
      assert.equal(kuro.bio, "");
      assert.equal(kuro.accountType, "private");
      assert.equal(kuro.allowFollowers, false);
      assert.equal(kuro.badgeNexus, true);

      // Confirmar que tabelas CORE não existem no PROFILE
      const profileTablesRes = await profilePg.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;`,
      );
      assert.deepEqual(
        profileTablesRes.rows.map((r) => r.table_name),
        ["_profile_migrations", "profile"],
      );

      // C. Idempotência: segunda execução não insere nem falha
      const secondRun = await runProfileBackfill({
        coreUrl: CORE_URL,
        profileUrl: PROFILE_URL,
        mode: "apply",
        poolFactory,
        logger: noopLogger,
      });
      assert.equal(secondRun.success, true);
      assert.equal(secondRun.counts.transferableCount, 0);
      assert.equal(secondRun.counts.alreadyPresentCount, 3);
      assert.equal(secondRun.counts.insertedCount, 0);
      assert.equal(secondRun.counts.destCountAfter, 3);
    } finally {
      await corePg.close();
      await profilePg.close();
    }
  });

  it("4. Bloqueia e reporta conflitos de nick (case-insensitive), IDs duplicados e registros divergentes sem sobrescrever ou apagar dados", async () => {
    // A. Análise pura de plano: nick case-insensitive duplicado na origem e IDs duplicados
    const baseRow = {
      userId: "u1",
      nick: "Hikari",
      displayName: null,
      bio: null,
      favorites: null,
      avatarUrl: null,
      bannerUrl: null,
      accountType: "public",
      allowFollowers: true,
      privacyLists: "public",
      privacyFavorites: "public",
      privacyHistory: "public",
      privacyComments: "public",
      privacyFollowers: "public",
      isVerified: false,
      verifiedBlue: false,
      badgeH: false,
      badgeAdmin: false,
      badgeNexus: false,
      createdAt: "2025-01-01T00:00:00.000000Z",
      updatedAt: "2025-01-01T00:00:00.000000Z",
    };

    const dupPlan = analyzeProfileTransferPlan({
      sourceRows: [
        baseRow,
        { ...baseRow, userId: "u2", nick: "hikari" },
        baseRow,
      ],
      destRows: [],
    });
    assert.equal(dupPlan.hasDivergences, true);
    assert.deepEqual(dupPlan.divergences.duplicateSourceIds, ["u1"]);
    assert.equal(dupPlan.divergences.nickConflicts.length, 1);
    assert.equal(dupPlan.divergences.nickConflicts[0].normalizedNick, "hikari");

    // B. Divergência de registro já existente no PROFILE e conflito de nick com outro userId:
    // deve falhar com relatório detalhado e preservar os dados existentes no PROFILE
    const corePg = new PGlite();
    const profilePg = new PGlite();

    try {
      await initSimulatedCoreDb(corePg);
      await initSimulatedProfileDb(profilePg);

      await corePg.query(
        `INSERT INTO "user" ("id", "name") VALUES ('u1', 'U1'), ('u2', 'U2');`,
      );
      await corePg.query(
        `INSERT INTO "profile" ("userId", "nick", "bio", "badgeAdmin", "createdAt", "updatedAt")
         VALUES
           ('u1', 'Alpha', 'Bio do CORE', true, '2025-01-01T00:00:00.000000Z', '2025-01-01T00:00:00.000000Z'),
           ('u2', 'Beta', 'Novo', false, '2025-01-01T00:00:00.000000Z', '2025-01-01T00:00:00.000000Z');`,
      );

      // PROFILE já tem 'u1' com bio diferente e 'u3' ocupando 'beta'
      await profilePg.query(
        `INSERT INTO "profile" ("userId", "nick", "bio", "badgeAdmin", "createdAt", "updatedAt")
         VALUES
           ('u1', 'Alpha', 'Bio já alterada no PROFILE', false, '2025-01-01T00:00:00.000000Z', '2025-01-01T00:00:00.000000Z'),
           ('u3', 'beta', 'Perfil extra no destino', false, '2025-01-01T00:00:00.000000Z', '2025-01-01T00:00:00.000000Z');`,
      );

      const poolFactory = createDualPglitePoolFactory({ corePg, profilePg });

      let capturedErr = null;
      try {
        await runProfileBackfill({
          coreUrl: CORE_URL,
          profileUrl: PROFILE_URL,
          mode: "apply",
          poolFactory,
          logger: noopLogger,
        });
      } catch (err) {
        capturedErr = err;
      }

      assert.ok(capturedErr instanceof ProfileBackfillError);
      assert.ok(capturedErr.report);
      assert.equal(capturedErr.report.success, false);
      assert.deepEqual(capturedErr.report.divergences.divergentExistingRecords, [
        { userId: "u1", differingFields: ["bio", "badgeAdmin"] },
      ]);
      assert.equal(capturedErr.report.divergences.nickConflicts.length, 1);
      assert.equal(
        capturedErr.report.divergences.nickConflicts[0].type,
        "target_nick_conflict",
      );
      assert.deepEqual(capturedErr.report.divergences.extraDestUserIds, ["u3"]);

      // Confirmar que nada foi sobrescrito ou apagado no PROFILE
      const afterCheck = await profilePg.query(
        `SELECT "userId", "bio", "badgeAdmin" FROM "profile" ORDER BY "userId" ASC;`,
      );
      assert.deepEqual(afterCheck.rows, [
        { userId: "u1", bio: "Bio já alterada no PROFILE", badgeAdmin: false },
        { userId: "u3", bio: "Perfil extra no destino", badgeAdmin: false },
      ]);
    } finally {
      await corePg.close();
      await profilePg.close();
    }
  });
});

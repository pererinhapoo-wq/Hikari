import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client, InStatement, ResultSet } from "@libsql/client/web";
import { resetTursoCatalogReadinessCacheForTests } from "@/lib/turso-catalog-config";
import {
  TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY,
  ensureTursoCatalogSchema,
} from "@/lib/turso-schema.server";
import {
  getTursoStagingConfigStatus,
  maskTursoHostname,
  readTursoStagingConfig,
  resetTursoStagingClientForTests,
  sanitizeTursoStagingErrorMessage,
  validateTursoStagingExpectedHost,
} from "@/lib/turso-staging.server";
import {
  compareBidirectionalParity,
  runTursoStagingFts5Validation,
} from "../../scripts/validate-turso-staging-fts5";
import type { SlimAnime } from "@/lib/types";

const openClients: Client[] = [];

function createMemoryClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openClients.push(client);
  return client;
}

function wrapSpyClient(inner: Client): {
  client: Client;
  executedSqls: string[];
} {
  const executedSqls: string[] = [];
  const client: Client = {
    protocol: "file",
    closed: false,
    execute: async (stmt: InStatement): Promise<ResultSet> => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      executedSqls.push(sql);
      return inner.execute(stmt);
    },
    batch: async (stmts: InStatement[]): Promise<ResultSet[]> => {
      for (const s of stmts) {
        executedSqls.push(typeof s === "string" ? s : s.sql);
      }
      return inner.batch(stmts);
    },
    close: () => inner.close(),
  } as unknown as Client;
  return { client, executedSqls };
}

function makeDummyAnime(id: string, romaji = id): SlimAnime {
  return {
    id,
    titles: { romaji, english: "", native: "" },
    cover: "",
    banner: "",
    synopsis: "",
    score: null,
    genres: ["Action"],
    format: "TV",
    status: "FINISHED",
    episodesCount: null,
    season: null,
    year: null,
    trailerId: null,
    source: "local",
    hasEpisode: false,
    isDubbed: false,
  };
}

beforeEach(() => {
  resetTursoStagingClientForTests();
  resetTursoCatalogReadinessCacheForTests();
});

afterEach(() => {
  resetTursoStagingClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  while (openClients.length > 0) {
    const c = openClients.pop();
    try {
      c?.close();
    } catch {
      // ignore cleanup close error
    }
  }
});

test("1. GitHub Actions Staging Validator & Guards: Missing Secrets", () => {
  const cfg = readTursoStagingConfig({});
  assert.equal(cfg.configured, false);
  assert.equal(cfg.reason, "missing_both");
  const status = getTursoStagingConfigStatus({});
  assert.equal(status.configured, false);
});

test("2. GitHub Actions Staging Validator & Guards: Strict Hostname Safety Guard", () => {
  const unsafeUrl = "https://production-catalog.turso.io";
  assert.equal(maskTursoHostname(unsafeUrl), "prod***rso.io");

  const prodCheck = validateTursoStagingExpectedHost(
    unsafeUrl,
    "hikari-staging-org.turso.io",
  );
  assert.equal(prodCheck.ok, false);
  assert.equal(prodCheck.reason, "production_host_forbidden");

  // Substrings permissivas ("staging", "dev", "preview", "stg") não autorizam por si sós
  const genericStaging = validateTursoStagingExpectedHost(
    "libsql://staging-other.turso.io",
    "hikari-staging-org.turso.io",
  );
  assert.equal(genericStaging.ok, false);
  assert.equal(genericStaging.reason, "host_mismatch");

  const missingExpected = validateTursoStagingExpectedHost(
    "libsql://hikari-staging-org.turso.io",
    "",
  );
  assert.equal(missingExpected.ok, false);
  assert.equal(missingExpected.reason, "missing_expected_host");

  const exactMatch = validateTursoStagingExpectedHost(
    "libsql://hikari-staging-org.turso.io",
    "hikari-staging-org.turso.io",
    { forbiddenUrls: ["https://prod-catalog.turso.io"] },
  );
  assert.equal(exactMatch.ok, true);
});

test("3. GitHub Actions Staging Validator & Guards: Log Sanitization", () => {
  const secretUrl = "https://hikari-staging.aws-us-east-1.turso.io";
  const secretToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.supersecretstagingtoken";
  const rawMsg = `Connection failed to ${secretUrl} with token ${secretToken}`;
  const sanitized = sanitizeTursoStagingErrorMessage(new Error(rawMsg), {
    url: secretUrl,
    authToken: secretToken,
  });
  assert.ok(!sanitized.errorMessage.includes(secretUrl));
  assert.ok(!sanitized.errorMessage.includes(secretToken));
  assert.ok(sanitized.errorMessage.includes("[REDACTED]"));
});

test("4. Workflow FTS5 & Script Contrato: exige TURSO_STAGING_EXPECTED_HOST, sem process.exit em finally nem backfill global", () => {
  const workflowSrc = readFileSync(
    join(process.cwd(), ".github", "workflows", "test-turso-staging-fts5.yml"),
    "utf8",
  );
  assert.match(workflowSrc, /TURSO_STAGING_EXPECTED_HOST/);
  assert.match(workflowSrc, /npx tsx scripts\/validate-turso-staging-fts5\.ts/);
  assert.match(workflowSrc, /CONFIRM_STAGING_FTS5_TESTS/);

  const scriptSrc = readFileSync(
    join(process.cwd(), "scripts", "validate-turso-staging-fts5.ts"),
    "utf8",
  );
  assert.ok(!scriptSrc.includes("backfillTursoCatalogSearchFts5"));
  assert.ok(!/process\.exit\s*\(/.test(scriptSrc));
});

test("5. runTursoStagingFts5Validation aborta ANTES de qualquer escrita quando TURSO_STAGING_EXPECTED_HOST falta ou diverge", async () => {
  const inner = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: inner });
  const { client, executedSqls } = wrapSpyClient(inner);

  const missingHostReport = await runTursoStagingFts5Validation({
    clientOverride: client,
    envOverride: {
      TURSO_DATABASE_URL_STAGING: "libsql://hikari-staging-org.turso.io",
      TURSO_AUTH_TOKEN_STAGING: "stg-token-unit",
    },
    logger: { log: () => {}, error: () => {} },
  });
  assert.equal(missingHostReport.ok, false);
  assert.equal(missingHostReport.outcome, "config_invalid");
  assert.equal(missingHostReport.hostValidation.reason, "missing_expected_host");
  assert.equal(executedSqls.length, 0);

  const mismatchReport = await runTursoStagingFts5Validation({
    clientOverride: client,
    envOverride: {
      TURSO_DATABASE_URL_STAGING: "libsql://staging-generic.turso.io",
      TURSO_AUTH_TOKEN_STAGING: "stg-token-unit",
      TURSO_STAGING_EXPECTED_HOST: "hikari-staging-org.turso.io",
    },
    logger: { log: () => {}, error: () => {} },
  });
  assert.equal(mismatchReport.ok, false);
  assert.equal(mismatchReport.outcome, "config_invalid");
  assert.equal(mismatchReport.hostValidation.reason, "host_mismatch");
  assert.equal(executedSqls.length, 0);

  const sameAsProdReport = await runTursoStagingFts5Validation({
    clientOverride: client,
    envOverride: {
      TURSO_DATABASE_URL_STAGING: "libsql://hikari-staging-org.turso.io",
      TURSO_AUTH_TOKEN_STAGING: "stg-token-unit",
      TURSO_STAGING_EXPECTED_HOST: "hikari-staging-org.turso.io",
      TURSO_CATALOG_DATABASE_URL: "https://hikari-staging-org.turso.io",
    },
    logger: { log: () => {}, error: () => {} },
  });
  assert.equal(sameAsProdReport.ok, false);
  assert.equal(sameAsProdReport.outcome, "config_invalid");
  assert.equal(sameAsProdReport.hostValidation.reason, "matches_production_env");
  assert.equal(executedSqls.length, 0);
});

test("6. runTursoStagingFts5Validation happy-path em :memory: verifica 6 triggers, paridade estrita, bypassCache, cleanup total e 0 mutação em turso_sync_state", async () => {
  const inner = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: inner });

  // Registro pré-existente não pode ser alterado ou removido
  await inner.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "titleRomaji", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES ('pre-existing-anime', 'Pre Existing Show', 'Pre Existing Show', 'pre existing show', 'pre existing show', 0, 'JP', '["Drama"]')`,
    args: [],
  });

  const { client } = wrapSpyClient(inner);
  const report = await runTursoStagingFts5Validation({
    clientOverride: client,
    runTagOverride: "fts5_test_happy_unit",
    envOverride: {
      TURSO_DATABASE_URL_STAGING: "libsql://hikari-staging-org.turso.io",
      TURSO_AUTH_TOKEN_STAGING: "stg-secret-token-happy",
      TURSO_STAGING_EXPECTED_HOST: "hikari-staging-org.turso.io",
      TURSO_CATALOG_DATABASE_URL: "https://hikari-prod-org.turso.io",
    },
    logger: { log: () => {}, error: () => {} },
  });

  assert.equal(report.ok, true, `Expected success, got ${report.outcome}: ${report.errorMessage}`);
  assert.equal(report.outcome, "success");
  assert.equal(report.hostValidation.ok, true);
  assert.equal(report.triggersVerified.length, 6);
  assert.ok(report.parityChecks.length >= 10);
  assert.ok(report.parityChecks.every((p) => p.ok));
  assert.equal(report.bypassCacheVerified, true);
  assert.equal(report.cleanup.ok, true);
  assert.deepEqual(report.cleanup.residualCounts, {
    catalog_anime: 0,
    anime_alias: 0,
    catalog_episode: 0,
    catalog_anime_fts: 0,
  });
  assert.equal(report.preIntegrity?.animeCount, 1);
  assert.equal(report.postIntegrity?.ok, true);
  assert.equal(report.postIntegrity?.animeCount, 1);
  assert.equal(report.postIntegrity?.ftsCount, 1);

  const syncRes = await inner.execute({
    sql: `SELECT COUNT(*) AS total FROM "turso_sync_state" WHERE "entity" = ?`,
    args: [TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY],
  });
  assert.equal(Number((syncRes.rows[0] as Record<string, unknown>).total), 0);

  const preRowRes = await inner.execute({
    sql: `SELECT "id" FROM "catalog_anime" WHERE "id" = 'pre-existing-anime'`,
    args: [],
  });
  assert.equal(preRowRes.rows.length, 1);
});

test("7. runTursoStagingFts5Validation limpa aliases e animes parciais mesmo após falha intermediária", async () => {
  const inner = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: inner });

  const report = await runTursoStagingFts5Validation({
    clientOverride: inner,
    runTagOverride: "fts5_test_partial_abort",
    envOverride: {
      TURSO_DATABASE_URL_STAGING: "libsql://hikari-staging-org.turso.io",
      TURSO_AUTH_TOKEN_STAGING: "stg-secret-token-partial",
      TURSO_STAGING_EXPECTED_HOST: "hikari-staging-org.turso.io",
    },
    onStageForTest: (stage) => {
      if (stage === "after_alias_insert") {
        throw new Error("Simulated mid-run abort after alias inserts");
      }
    },
    logger: { log: () => {}, error: () => {} },
  });

  assert.equal(report.ok, false);
  assert.equal(report.cleanup.attempted, true);
  assert.equal(report.cleanup.ok, true);
  assert.deepEqual(report.cleanup.residualCounts, {
    catalog_anime: 0,
    anime_alias: 0,
    catalog_episode: 0,
    catalog_anime_fts: 0,
  });
  assert.equal(report.postIntegrity?.ok, true);
  assert.equal(report.postIntegrity?.animeCount, 0);
  assert.equal(report.postIntegrity?.ftsCount, 0);
});

test("8. runTursoStagingFts5Validation aborta em colisão prévia de runTag sem remover registros pré-existentes", async () => {
  const inner = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: inner });

  await inner.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES ('fts5_test_collide_pre', 'Existing fts5_test_collide', 'existing', 'existing', 0, 'JP', '[]')`,
    args: [],
  });

  const report = await runTursoStagingFts5Validation({
    clientOverride: inner,
    runTagOverride: "fts5_test_collide",
    envOverride: {
      TURSO_DATABASE_URL_STAGING: "libsql://hikari-staging-org.turso.io",
      TURSO_AUTH_TOKEN_STAGING: "stg-secret-token-collide",
      TURSO_STAGING_EXPECTED_HOST: "hikari-staging-org.turso.io",
    },
    logger: { log: () => {}, error: () => {} },
  });

  assert.equal(report.ok, false);
  assert.equal(report.outcome, "integrity_failed");
  assert.equal(report.cleanup.attempted, false);

  const checkRes = await inner.execute({
    sql: `SELECT COUNT(*) AS total FROM "catalog_anime" WHERE "id" = 'fts5_test_collide_pre'`,
    args: [],
  });
  assert.equal(Number((checkRes.rows[0] as Record<string, unknown>).total), 1);
});

test("9. compareBidirectionalParity reprova IDs ausentes, IDs extras, ordem divergente e payload divergente", () => {
  const a1 = makeDummyAnime("a1", "Anime 1");
  const a2 = makeDummyAnime("a2", "Anime 2");
  const a3 = makeDummyAnime("a3", "Anime 3");

  const exact = compareBidirectionalParity("q", 12, [a1, a2], [a1, a2]);
  assert.equal(exact.ok, true);

  const extraInFts = compareBidirectionalParity("q", 12, [a1], [a1, a2]);
  assert.equal(extraInFts.ok, false);
  assert.deepEqual(extraInFts.extraInFts5, ["a2"]);
  assert.deepEqual(extraInFts.missingInFts5, []);

  const missingInFts = compareBidirectionalParity("q", 12, [a1, a2], [a1]);
  assert.equal(missingInFts.ok, false);
  assert.deepEqual(missingInFts.missingInFts5, ["a2"]);

  const wrongOrder = compareBidirectionalParity("q", 12, [a1, a2], [a2, a1]);
  assert.equal(wrongOrder.ok, false);
  assert.equal(wrongOrder.orderMatch, false);

  const payloadDiff = compareBidirectionalParity(
    "q",
    12,
    [a1],
    [{ ...a1, hasEpisode: true }],
  );
  assert.equal(payloadDiff.ok, false);
  assert.equal(payloadDiff.payloadMatch, false);

  void a3;
});


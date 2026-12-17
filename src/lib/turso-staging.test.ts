import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client, InStatement, ResultSet } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import {
  TursoError,
  getTursoCatalogClient,
  readTursoCatalogConfig,
  resetTursoCatalogClientForTests,
} from "@/lib/turso-catalog";
import {
  DEFAULT_TURSO_CONNECTION_PROFILE,
  assertTursoCatalogSchemaAndReady,
  resetTursoCatalogReadinessCacheForTests,
  resolveTursoConnectionProfile,
  verifyTursoCatalogReadiness,
} from "@/lib/turso-catalog-config";
import { searchTursoCatalogAnimes } from "@/lib/turso-catalog-read.server";
import {
  TURSO_LEGACY_MIN_SCHEMA_VERSION,
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
} from "@/lib/turso-schema.server";
import {
  executeTursoStagingQuery,
  getTursoStagingClient,
  getTursoStagingConfigStatus,
  isTursoStagingConfigured,
  maskTursoHostname,
  pingTursoStaging,
  readTursoStagingConfig,
  requireTursoStagingClient,
  resetTursoStagingClientForTests,
  sanitizeTursoStagingErrorMessage,
  validateTursoStagingExpectedHost,
} from "@/lib/turso-staging.server";
import { syncCatalogNeonToTurso } from "@/lib/turso-sync.server";

const openClients: Client[] = [];

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  VERCEL_ENV: process.env.VERCEL_ENV,
  HIKARI_TURSO_SEARCH_MODE: process.env.HIKARI_TURSO_SEARCH_MODE,
  HIKARI_CATALOG_READ_SOURCE: process.env.HIKARI_CATALOG_READ_SOURCE,
  TURSO_CATALOG_DATABASE_URL: process.env.TURSO_CATALOG_DATABASE_URL,
  TURSO_CATALOG_AUTH_TOKEN: process.env.TURSO_CATALOG_AUTH_TOKEN,
  TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
  TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
  TURSO_DATABASE_URL_STAGING: process.env.TURSO_DATABASE_URL_STAGING,
  TURSO_AUTH_TOKEN_STAGING: process.env.TURSO_AUTH_TOKEN_STAGING,
  TURSO_STAGING_EXPECTED_HOST: process.env.TURSO_STAGING_EXPECTED_HOST,
};

function restoreEnv(): void {
  const keys = Object.keys(ORIGINAL_ENV) as Array<keyof typeof ORIGINAL_ENV>;
  for (const key of keys) {
    const val = ORIGINAL_ENV[key];
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
}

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

function installGlobalProdCatalogMemoryClient(client: Client): void {
  process.env.TURSO_CATALOG_DATABASE_URL = "https://prod-catalog-unit.turso.io";
  process.env.TURSO_CATALOG_AUTH_TOKEN = "prod-token-unit-test";
  const placeholder = getTursoCatalogClient();
  assert.ok(placeholder);
  const ref = globalThis as unknown as {
    __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoCatalogClientEntry__);
  ref.__hikariTursoCatalogClientEntry__.client = client;
}

function installGlobalStagingMemoryClient(client: Client): void {
  process.env.TURSO_DATABASE_URL_STAGING = "libsql://hikari-staging-unit.turso.io";
  process.env.TURSO_AUTH_TOKEN_STAGING = "staging-token-unit-test";
  const placeholder = getTursoStagingClient({ connectionProfile: "staging" });
  assert.ok(placeholder);
  const ref = globalThis as unknown as {
    __hikariTursoStagingClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoStagingClientEntry__);
  ref.__hikariTursoStagingClientEntry__.client = client;
}

beforeEach(() => {
  restoreEnv();
  resetTursoCatalogClientForTests();
  resetTursoStagingClientForTests();
  resetTursoCatalogReadinessCacheForTests();
});

afterEach(() => {
  restoreEnv();
  resetTursoCatalogClientForTests();
  resetTursoStagingClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  while (openClients.length > 0) {
    const c = openClients.pop();
    try {
      c?.close();
    } catch {
      // ignore close cleanup
    }
  }
});

test("1. Variáveis STAGING presentes: configuração reconhecida com hostname mascarado e zero segredos expostos", () => {
  const env = {
    TURSO_DATABASE_URL_STAGING: "libsql://hikari-staging-org.turso.io",
    TURSO_AUTH_TOKEN_STAGING: "stg_secret_token_do_not_leak",
    NODE_ENV: "development",
    VERCEL_ENV: "preview",
  };

  const cfg = readTursoStagingConfig(env);
  assert.equal(cfg.configured, true);
  assert.equal(cfg.connectionProfile, "staging");
  assert.equal(cfg.reason, "ok");
  assert.equal(cfg.protocol, "libsql:");
  assert.ok(cfg.hostHash && cfg.hostHash.length === 12);
  assert.equal(cfg.maskedHostname, "hika***rso.io");

  assert.equal(isTursoStagingConfigured(env), true);

  const status = getTursoStagingConfigStatus(env);
  assert.equal(status.configured, true);
  assert.equal(status.connectionProfile, "staging");
  assert.equal(status.reason, "ok");
  assert.equal(status.maskedHostname, "hika***rso.io");
  assert.equal(status.runtimeEnv, "development");
  assert.equal(status.vercelEnv, "preview");

  const serializedStatus = JSON.stringify(status);
  assert.ok(!serializedStatus.includes("stg_secret_token_do_not_leak"));
  assert.ok(!serializedStatus.includes("hikari-staging-org.turso.io"));
  assert.equal(maskTursoHostname("https://hikari-staging.aws-us-east-1.turso.io"), "hika***rso.io");
});

test("2. Variáveis STAGING ausentes ou inválidas: retorna erro explícito e seguro", async () => {
  const missingBoth = readTursoStagingConfig({});
  assert.equal(missingBoth.configured, false);
  assert.equal(missingBoth.connectionProfile, "staging");
  assert.equal(missingBoth.reason, "missing_both");
  assert.equal(missingBoth.maskedHostname, null);

  assert.equal(
    readTursoStagingConfig({ TURSO_DATABASE_URL_STAGING: "libsql://stg.turso.io" }).reason,
    "missing_token",
  );
  assert.equal(
    readTursoStagingConfig({ TURSO_AUTH_TOKEN_STAGING: "tok" }).reason,
    "missing_url",
  );
  assert.equal(
    readTursoStagingConfig({
      TURSO_DATABASE_URL_STAGING: "not-a-valid-url",
      TURSO_AUTH_TOKEN_STAGING: "tok",
    }).reason,
    "invalid_url",
  );
  assert.equal(
    readTursoStagingConfig({
      TURSO_DATABASE_URL_STAGING: "postgres://stg.turso.io/db",
      TURSO_AUTH_TOKEN_STAGING: "tok",
    }).reason,
    "unsupported_protocol",
  );

  assert.throws(
    () => requireTursoStagingClient({ envOverride: {}, connectionProfile: "staging" }),
    (err: unknown) =>
      err instanceof TursoError &&
      err.code === "STAGING_NOT_CONFIGURED" &&
      err.detailCode === "STAGING_CONFIG_ERROR" &&
      err.statusCode === 503 &&
      err.message.includes("[turso:staging]"),
  );

  const readiness = await verifyTursoCatalogReadiness({
    envOverride: {},
    connectionProfile: "staging",
    bypassCache: true,
  });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.configured, false);
  assert.equal(readiness.connectionProfile, "staging");
  assert.equal(readiness.errorCode, "STAGING_NOT_CONFIGURED");

  await assert.rejects(
    () =>
      assertTursoCatalogSchemaAndReady({
        envOverride: {},
        connectionProfile: "staging",
        bypassCache: true,
      }),
    (err: unknown) =>
      err instanceof TursoError &&
      err.code === "STAGING_NOT_CONFIGURED" &&
      err.detailCode === "STAGING_NOT_CONFIGURED",
  );

  const pingMissing = await pingTursoStaging({ envOverride: {} });
  assert.equal(pingMissing.ok, false);
  assert.equal(pingMissing.connectionProfile, "staging");
  assert.equal(pingMissing.status, "unconfigured");

  const sanitized = sanitizeTursoStagingErrorMessage(
    new Error(
      "Request to libsql://hikari-staging-org.turso.io failed with Bearer stg-jwt-secret-value",
    ),
    {
      url: "libsql://hikari-staging-org.turso.io",
      authToken: "stg-jwt-secret-value",
    },
  );
  assert.ok(!sanitized.errorMessage.includes("hikari-staging-org.turso.io"));
  assert.ok(!sanitized.errorMessage.includes("stg-jwt-secret-value"));
});

test("3. STAGING não configurado: nenhuma tentativa de fallback para produção mesmo com produção configurada", async () => {
  const prodInner = createMemoryClient();
  await ensureTursoCatalogSchema({
    clientOverride: prodInner,
    maxVersion: TURSO_LEGACY_MIN_SCHEMA_VERSION,
  });
  const { client: prodSpyClient, executedSqls: prodSqls } = wrapSpyClient(prodInner);
  installGlobalProdCatalogMemoryClient(prodSpyClient);

  const prodPresentStagingAbsentEnv = {
    TURSO_CATALOG_DATABASE_URL: "https://prod-catalog-unit.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "prod-token-unit-test",
    TURSO_DATABASE_URL: "https://prod-legacy-unit.turso.io",
    TURSO_AUTH_TOKEN: "prod-legacy-token-unit-test",
    HIKARI_CATALOG_READ_SOURCE: "turso",
  };

  assert.equal(isTursoStagingConfigured(prodPresentStagingAbsentEnv), false);
  assert.equal(
    getTursoStagingClient({
      envOverride: prodPresentStagingAbsentEnv,
      connectionProfile: "staging",
    }),
    null,
  );

  await assert.rejects(
    () =>
      executeTursoStagingQuery("SELECT 1", [], {
        envOverride: prodPresentStagingAbsentEnv,
        connectionProfile: "staging",
      }),
    (err: unknown) =>
      err instanceof TursoError && err.code === "STAGING_NOT_CONFIGURED",
  );

  const stagingReadiness = await verifyTursoCatalogReadiness({
    envOverride: prodPresentStagingAbsentEnv,
    connectionProfile: "staging",
    bypassCache: true,
  });
  assert.equal(stagingReadiness.ready, false);
  assert.equal(stagingReadiness.configured, false);
  assert.equal(stagingReadiness.connectionProfile, "staging");
  assert.equal(stagingReadiness.errorCode, "STAGING_NOT_CONFIGURED");

  await assert.rejects(
    () =>
      inspectTursoCatalogSchema({
        envOverride: prodPresentStagingAbsentEnv,
        connectionProfile: "staging",
      }),
    (err: unknown) =>
      err instanceof TursoError && err.code === "STAGING_NOT_CONFIGURED",
  );

  await assert.rejects(
    () =>
      searchTursoCatalogAnimes("frieren", 12, {
        envOverride: prodPresentStagingAbsentEnv,
        connectionProfile: "staging",
      }),
    (err: unknown) =>
      err instanceof TursoError && err.code === "STAGING_NOT_CONFIGURED",
  );

  assert.equal(
    prodSqls.length,
    0,
    "Production client must receive ZERO SQL calls when staging fails or is unconfigured",
  );
});

test("4. Cliente STAGING utiliza somente as variáveis STAGING e respeita invariantes estáticos de isolamento", () => {
  const capturedConfigs: Array<{ url: string; authToken: string }> = [];
  const fakeClient = {
    execute: async () => ({ rows: [{ ok: 1 }], columns: ["ok"] }),
    batch: async () => [],
    close: () => {},
  } as unknown as Client;

  const client = getTursoStagingClient({
    connectionProfile: "staging",
    envOverride: {
      TURSO_CATALOG_DATABASE_URL: "libsql://prod-catalog-never-use.turso.io",
      TURSO_CATALOG_AUTH_TOKEN: "prod-catalog-token-never-use",
      TURSO_DATABASE_URL: "libsql://prod-general-never-use.turso.io",
      TURSO_AUTH_TOKEN: "prod-general-token-never-use",
      TURSO_DATABASE_URL_STAGING: "libsql://hikari-staging-only.turso.io",
      TURSO_AUTH_TOKEN_STAGING: "staging-only-token-xyz",
    },
    createClientOverride: (cfg) => {
      capturedConfigs.push(cfg);
      return fakeClient;
    },
  });

  assert.equal(client, fakeClient);
  assert.equal(capturedConfigs.length, 1);
  assert.deepEqual(capturedConfigs[0], {
    url: "https://hikari-staging-only.turso.io",
    authToken: "staging-only-token-xyz",
  });

  const stagingSrc = readFileSync(
    join(process.cwd(), "src", "lib", "turso-staging.server.ts"),
    "utf8",
  );
  assert.ok(!/\bTURSO_CATALOG_DATABASE_URL\b/.test(stagingSrc));
  assert.ok(!/\bTURSO_CATALOG_AUTH_TOKEN\b/.test(stagingSrc));
  assert.ok(!/\bTURSO_DATABASE_URL\b/.test(stagingSrc));
  assert.ok(!/\bTURSO_AUTH_TOKEN\b/.test(stagingSrc));
  assert.ok(!/\bDATABASE_URL\b/.test(stagingSrc));
  assert.ok(!stagingSrc.includes("@/lib/db"));
});

test("5. Cliente de produção continua utilizando exclusivamente as variáveis atuais mesmo com STAGING definido", () => {
  const mixedEnv = {
    TURSO_CATALOG_DATABASE_URL: "libsql://prod-catalog-actual.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "prod-catalog-actual-token",
    TURSO_DATABASE_URL_STAGING: "libsql://hikari-staging-ignored.turso.io",
    TURSO_AUTH_TOKEN_STAGING: "staging-token-ignored",
  };

  const prodCfg = readTursoCatalogConfig(mixedEnv);
  assert.equal(prodCfg.configured, true);
  assert.equal(prodCfg.url, "libsql://prod-catalog-actual.turso.io");
  assert.equal(prodCfg.authToken, "prod-catalog-actual-token");

  const stgCfg = readTursoStagingConfig(mixedEnv);
  assert.equal(stgCfg.configured, true);
  assert.equal(stgCfg.url, "libsql://hikari-staging-ignored.turso.io");
  assert.equal(stgCfg.authToken, "staging-token-ignored");
});

test("6. Clientes e caches dos dois perfis (produção vs staging) são completamente independentes", async () => {
  // Banco produção em memória (v3, título "Prod Only Anime")
  const prodInner = createMemoryClient();
  await ensureTursoCatalogSchema({
    clientOverride: prodInner,
    maxVersion: TURSO_LEGACY_MIN_SCHEMA_VERSION,
  });
  await prodInner.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "titleRomaji", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES ('a-prod', 'Prod Only Anime', 'Prod Only Anime', 'prod only anime', 'prod only anime', 0, 'JP', '[]')`,
    args: [],
  });
  const { client: prodClient } = wrapSpyClient(prodInner);

  // Banco staging em memória (v4, título "Staging Only Anime")
  const stagingInner = createMemoryClient();
  await ensureTursoCatalogSchema({
    clientOverride: stagingInner,
  });
  await stagingInner.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "titleRomaji", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES ('a-stg', 'Staging Only Anime', 'Staging Only Anime', 'staging only anime', 'staging only anime', 0, 'JP', '[]')`,
    args: [],
  });
  const { client: stagingClient } = wrapSpyClient(stagingInner);

  installGlobalProdCatalogMemoryClient(prodClient);
  installGlobalStagingMemoryClient(stagingClient);

  const globalRef = globalThis as unknown as {
    __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
    __hikariTursoStagingClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.notEqual(
    globalRef.__hikariTursoCatalogClientEntry__?.client,
    globalRef.__hikariTursoStagingClientEntry__?.client,
  );
  assert.notEqual(
    globalRef.__hikariTursoCatalogClientEntry__?.fingerprint,
    globalRef.__hikariTursoStagingClientEntry__?.fingerprint,
  );

  // Caches de readiness isolados: produção em v3 + fts5_hybrid => false; staging em v4 + fts5_hybrid => true
  process.env.HIKARI_TURSO_SEARCH_MODE = "fts5_hybrid";
  const prodReadiness = await verifyTursoCatalogReadiness();
  assert.equal(prodReadiness.connectionProfile, "production");
  assert.equal(prodReadiness.ready, false);
  assert.equal(prodReadiness.currentVersion, 3);

  const stagingReadiness = await verifyTursoCatalogReadiness({
    connectionProfile: "staging",
  });
  assert.equal(stagingReadiness.connectionProfile, "staging");
  assert.equal(stagingReadiness.ready, true);
  assert.equal(stagingReadiness.currentVersion, 7);
  assert.equal(stagingReadiness.maskedHostname, "hika***rso.io");

  // Reconsulta em produção não sofre contaminação do cache staging
  const prodReadinessCached = await verifyTursoCatalogReadiness();
  assert.equal(prodReadinessCached.connectionProfile, "production");
  assert.equal(prodReadinessCached.ready, false);

  // Busca explícita em cada perfil atinge apenas o respectivo banco
  process.env.HIKARI_TURSO_SEARCH_MODE = "legacy";
  const prodSearch = await searchTursoCatalogAnimes("Only Anime", 12);
  assert.deepEqual(
    prodSearch.map((a) => a.id),
    ["a-prod"],
  );

  const stagingSearch = await searchTursoCatalogAnimes("Only Anime", 12, {
    connectionProfile: "staging",
  });
  assert.deepEqual(
    stagingSearch.map((a) => a.id),
    ["a-stg"],
  );

  // Resetar cliente staging não destrói cliente de produção
  resetTursoStagingClientForTests();
  assert.ok(globalRef.__hikariTursoCatalogClientEntry__);
  assert.equal(globalRef.__hikariTursoStagingClientEntry__, undefined);
});

test("7. Seleção STAGING exige opção explícita e nunca é ativada automaticamente em produção/preview", () => {
  assert.equal(DEFAULT_TURSO_CONNECTION_PROFILE, "production");
  assert.equal(resolveTursoConnectionProfile(undefined), "production");
  assert.equal(resolveTursoConnectionProfile("production"), "production");
  assert.equal(resolveTursoConnectionProfile("staging"), "staging");

  assert.throws(
    () => resolveTursoConnectionProfile("invalid" as "production"),
    (err: unknown) =>
      err instanceof TursoError && err.detailCode === "INVALID_CONNECTION_PROFILE",
  );

  assert.throws(
    () =>
      getTursoStagingClient({
        connectionProfile: "production",
        envOverride: {
          TURSO_DATABASE_URL_STAGING: "libsql://hikari-staging.turso.io",
          TURSO_AUTH_TOKEN_STAGING: "stg-tok",
        },
      }),
    (err: unknown) => err instanceof TursoError && err.detailCode === "PROFILE_MISMATCH",
  );
});

test("8. Execução normal continua selecionando produção e syncCatalogNeonToTurso bloqueia STAGING", async () => {
  const prodInner = createMemoryClient();
  await ensureTursoCatalogSchema({
    clientOverride: prodInner,
    maxVersion: TURSO_LEGACY_MIN_SCHEMA_VERSION,
  });
  installGlobalProdCatalogMemoryClient(prodInner);

  // Mesmo com VERCEL_ENV=production e vars STAGING presentes, chamada padrão usa produção
  process.env.VERCEL_ENV = "production";
  process.env.TURSO_DATABASE_URL_STAGING = "libsql://hikari-staging-never-auto.turso.io";
  process.env.TURSO_AUTH_TOKEN_STAGING = "stg-tok-never-auto";

  const normalInspect = await inspectTursoCatalogSchema();
  assert.equal(normalInspect.connectionProfile, "production");
  assert.equal(normalInspect.currentVersion, 3);

  const blockedSync = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    neonSql: (async () => []) as unknown as Sql,
    // Simula tentativa acidental em runtime de apontar sync normal para staging
    ...({ connectionProfile: "staging" } as Record<string, unknown>),
  });
  assert.equal(blockedSync.ok, false);
  assert.equal(blockedSync.blocked, true);
  assert.equal(blockedSync.reason, "staging_profile_forbidden");
});

test("9 & 10. Nenhuma migration nem backfill é executada durante inicialização, status, ping, readiness ou inspeção", async () => {
  const stagingInner = createMemoryClient();
  await ensureTursoCatalogSchema({
    clientOverride: stagingInner,
    maxVersion: TURSO_LEGACY_MIN_SCHEMA_VERSION,
  });
  const { client: spyClient, executedSqls } = wrapSpyClient(stagingInner);

  // Status & client init sem executar queries
  const status = getTursoStagingConfigStatus({
    TURSO_DATABASE_URL_STAGING: "libsql://hikari-staging-init.turso.io",
    TURSO_AUTH_TOKEN_STAGING: "stg-init-token",
  });
  assert.equal(status.configured, true);

  const selected = getTursoStagingClient({
    clientOverride: spyClient,
    connectionProfile: "staging",
  });
  assert.equal(selected, spyClient);
  assert.equal(executedSqls.length, 0);

  // Ping, readiness e inspect executam apenas leituras (ZERO migrations/backfill)
  const ping = await pingTursoStaging({
    clientOverride: spyClient,
    connectionProfile: "staging",
  });
  assert.equal(ping.ok, true);
  assert.equal(ping.connectionProfile, "staging");

  const readiness = await verifyTursoCatalogReadiness({
    clientOverride: spyClient,
    connectionProfile: "staging",
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "legacy" },
    bypassCache: true,
  });
  assert.equal(readiness.ready, true);
  assert.equal(readiness.currentVersion, 3);

  const inspect = await inspectTursoCatalogSchema({
    clientOverride: spyClient,
    connectionProfile: "staging",
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "legacy" },
  });
  assert.equal(inspect.connectionProfile, "staging");
  assert.equal(inspect.currentVersion, 3);
  assert.deepEqual(inspect.pendingMigrations, [
    { version: 4, name: "0004_turso_catalog_search_fts5" },
    { version: 5, name: "0005_turso_catalog_fts5_trigger_repair" },
    { version: 6, name: "0006_turso_catalog_show_in_recent" },
    { version: 7, name: "0007_turso_catalog_metadata" },
  ]);

  const forbiddenWriteOrMigrationPatterns = [
    /\bCREATE\s+(?:VIRTUAL\s+)?TABLE\b/i,
    /\bCREATE\s+TRIGGER\b/i,
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i,
    /\bINSERT\s+.*\b_turso_migrations\b/i,
    /\bINSERT\s+.*\bcatalog_anime_fts\b/i,
    /\bDELETE\s+FROM\s+"?catalog_anime_fts"?/i,
    /\bINSERT\s+.*\bturso_sync_state\b/i,
    /\bUPDATE\s+"?turso_sync_state"?/i,
  ];

  for (const sql of executedSqls) {
    for (const pattern of forbiddenWriteOrMigrationPatterns) {
      assert.ok(
        !pattern.test(sql),
        `Initialization/inspection executed unexpected migration or backfill SQL: ${sql}`,
      );
    }
  }
});

test("11. Proteção server-only: bloqueia exposição ao frontend quando window está definido", () => {
  const globalAny = globalThis as unknown as { window?: unknown };
  const hadWindow = "window" in globalAny;
  const previousWindow = globalAny.window;
  globalAny.window = {};
  try {
    const browserCfg = readTursoStagingConfig();
    assert.equal(browserCfg.configured, false);
    assert.equal(browserCfg.reason, "browser_env");

    assert.throws(
      () => getTursoStagingClient({ connectionProfile: "staging" }),
      (err: unknown) =>
        err instanceof TursoError &&
        err.code === "SERVER_ONLY" &&
        err.statusCode === 403,
    );
    assert.throws(
      () => requireTursoStagingClient({ connectionProfile: "staging" }),
      (err: unknown) =>
        err instanceof TursoError &&
        err.code === "SERVER_ONLY" &&
        err.statusCode === 403,
    );
  } finally {
    if (hadWindow) {
      globalAny.window = previousWindow;
    } else {
      delete globalAny.window;
    }
  }
});

test("12. validateTursoStagingExpectedHost exige correspondência exata e bloqueia wildcards, prefixos, prod e matches_production_env", () => {
  const exactOk = validateTursoStagingExpectedHost(
    "libsql://hikari-staging-org.turso.io",
    "hikari-staging-org.turso.io",
  );
  assert.equal(exactOk.ok, true);
  assert.equal(exactOk.reason, "ok");

  assert.equal(
    validateTursoStagingExpectedHost("", "hikari-staging-org.turso.io").reason,
    "missing_url",
  );
  assert.equal(
    validateTursoStagingExpectedHost("not-url", "hikari-staging-org.turso.io").reason,
    "invalid_url",
  );
  assert.equal(
    validateTursoStagingExpectedHost(
      "http://hikari-staging-org.turso.io",
      "hikari-staging-org.turso.io",
    ).reason,
    "unsupported_protocol",
  );
  assert.equal(
    validateTursoStagingExpectedHost("libsql://hikari-staging-org.turso.io", "").reason,
    "missing_expected_host",
  );
  assert.equal(
    validateTursoStagingExpectedHost(
      "libsql://hikari-staging-org.turso.io",
      "*.turso.io",
    ).reason,
    "invalid_expected_host",
  );
  assert.equal(
    validateTursoStagingExpectedHost(
      "libsql://hikari-staging-org.turso.io",
      "https://hikari-staging-org.turso.io",
    ).reason,
    "invalid_expected_host",
  );
  assert.equal(
    validateTursoStagingExpectedHost(
      "libsql://hikari-staging-org.turso.io",
      "staging",
    ).reason,
    "invalid_expected_host",
  );

  // Substrings / prefixos parecidos NÃO podem passar
  assert.equal(
    validateTursoStagingExpectedHost(
      "libsql://hikari-staging-org-2.turso.io",
      "hikari-staging-org.turso.io",
    ).reason,
    "host_mismatch",
  );
  assert.equal(
    validateTursoStagingExpectedHost(
      "libsql://staging.turso.io",
      "hikari-staging-org.turso.io",
    ).reason,
    "host_mismatch",
  );

  // Marcadores de produção são sempre rejeitados
  assert.equal(
    validateTursoStagingExpectedHost(
      "libsql://hikari-prod-replica.turso.io",
      "hikari-prod-replica.turso.io",
    ).reason,
    "production_host_forbidden",
  );
  assert.equal(
    validateTursoStagingExpectedHost(
      "libsql://hikari-staging-org.turso.io",
      "hikari-production.turso.io",
    ).reason,
    "production_host_forbidden",
  );

  // Coincidência com URL de produção configurada é rejeitada
  const sameAsProd = validateTursoStagingExpectedHost(
    "libsql://hikari-shared-db.turso.io",
    "hikari-shared-db.turso.io",
    { forbiddenUrls: ["https://hikari-shared-db.turso.io"] },
  );
  assert.equal(sameAsProd.ok, false);
  assert.equal(sameAsProd.reason, "matches_production_env");
});

test("13. Rotação de token STAGING cria novo cliente via hash SHA-256, fecha o anterior e rejeita http:", () => {
  assert.equal(
    readTursoStagingConfig({
      TURSO_DATABASE_URL_STAGING: "http://hikari-staging-insecure.turso.io",
      TURSO_AUTH_TOKEN_STAGING: "tok",
    }).reason,
    "unsupported_protocol",
  );

  process.env.TURSO_DATABASE_URL_STAGING = "libsql://hikari-staging-rot.turso.io";
  process.env.TURSO_AUTH_TOKEN_STAGING = "token-secret-alpha-1";

  const c1 = getTursoStagingClient({ connectionProfile: "staging" });
  assert.ok(c1);

  const globalRef = globalThis as unknown as {
    __hikariTursoStagingClientEntry__?: { fingerprint: string; client: Client };
  };
  const fp1 = globalRef.__hikariTursoStagingClientEntry__?.fingerprint;
  assert.ok(fp1);

  let closedCount = 0;
  const origClose = c1.close.bind(c1);
  c1.close = () => {
    closedCount += 1;
    origClose();
  };

  // Mesmo token + URL -> reutiliza cache
  const c1Again = getTursoStagingClient({ connectionProfile: "staging" });
  assert.equal(c1Again, c1);
  assert.equal(closedCount, 0);

  // Troca token -> rotaciona, gera novo fingerprint e chama close() no antigo
  process.env.TURSO_AUTH_TOKEN_STAGING = "token-secret-beta-2";
  const c2 = getTursoStagingClient({ connectionProfile: "staging" });
  assert.ok(c2);
  assert.notEqual(c2, c1);
  assert.equal(closedCount, 1);

  const fp2 = globalRef.__hikariTursoStagingClientEntry__?.fingerprint;
  assert.ok(fp2);
  assert.notEqual(fp2, fp1);
  assert.ok(!fp2.includes("token-secret-beta-2"));
});

test("14. sanitizeTursoStagingErrorMessage redige URLs, tokens e expectedHost em cadeias .cause aninhadas", () => {
  const url = "libsql://hikari-staging-secret.aws-us-east-1.turso.io";
  const expectedHost = "hikari-staging-secret.aws-us-east-1.turso.io";
  const token = "eyJhbGciOiJFZERTQSJ9.payloadsecret.sigsecret";

  const rootErr = new Error(
    `fetch failed for ${url} auth=${token} expected=${expectedHost}`,
  );
  const midErr = Object.assign(
    new Error(`upstream rejected Bearer ${token}`),
    { cause: rootErr, statusCode: 401 },
  );
  const topErr = Object.assign(
    new Error(`Hrana error at ${expectedHost}`),
    { cause: midErr, code: "HRANA_AUTH" },
  );

  const sanitized = sanitizeTursoStagingErrorMessage(topErr, {
    url,
    authToken: token,
    expectedHost,
  });
  assert.equal(sanitized.status, 401);
  assert.equal(sanitized.code, "HRANA_AUTH");
  assert.ok(!sanitized.errorMessage.includes(url));
  assert.ok(!sanitized.errorMessage.includes(expectedHost));
  assert.ok(!sanitized.errorMessage.includes(token));
  assert.ok(sanitized.errorMessage.includes("[REDACTED]"));

  const aggErr = new AggregateError(
    [
      new Error(`connect ETIMEDOUT ${url} token=${token}`),
      new Error(`fallback host ${expectedHost} failed`),
    ],
    `All endpoints failed for ${url}`,
  );
  const sanitizedAgg = sanitizeTursoStagingErrorMessage(aggErr, {
    url,
    authToken: token,
    expectedHost,
  });
  assert.ok(!sanitizedAgg.errorMessage.includes(url));
  assert.ok(!sanitizedAgg.errorMessage.includes(expectedHost));
  assert.ok(!sanitizedAgg.errorMessage.includes(token));
  assert.ok(sanitizedAgg.errorMessage.includes("[REDACTED]"));
});

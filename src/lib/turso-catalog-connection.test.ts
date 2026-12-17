import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import { isTursoConfigured, readTursoConfig, resetTursoClientForTests } from "@/lib/turso";
import {
  TursoError,
  executeTursoCatalogBatch,
  executeTursoCatalogQuery,
  getTursoCatalogClient,
  getTursoCatalogConfigStatus,
  isTursoCatalogConfigured,
  pingTursoCatalog,
  readTursoCatalogConfig,
  requireTursoCatalogClient,
  resetTursoCatalogClientForTests,
  resolveTursoCatalogTimeoutMs,
  sanitizeTursoCatalogErrorMessage,
} from "@/lib/turso-catalog";
import {
  TURSO_CONTROL_TABLES,
  TURSO_EXPECTED_CATALOG_INDEXES,
  TURSO_PUBLIC_CATALOG_TABLES,
  assertTursoCatalogReadReady,
  getConfiguredCatalogReadSource,
  isTursoCatalogReadEnabled,
  isTursoCatalogSyncEnabled,
  resetTursoCatalogReadinessCacheForTests,
  verifyTursoCatalogReadiness,
} from "@/lib/turso-catalog-config";
import {
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
} from "@/lib/turso-schema.server";
import {
  getTursoCatalogDiagnostics,
  syncCatalogNeonToTurso,
  type TursoSyncRedisLike,
} from "@/lib/turso-sync.server";

const openClients: Client[] = [];

const ORIGINAL_ENV = {
  TURSO_CATALOG_DATABASE_URL: process.env.TURSO_CATALOG_DATABASE_URL,
  TURSO_CATALOG_AUTH_TOKEN: process.env.TURSO_CATALOG_AUTH_TOKEN,
  TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
  TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
  HIKARI_CATALOG_READ_SOURCE: process.env.HIKARI_CATALOG_READ_SOURCE,
  TURSO_CATALOG_SYNC_ENABLED: process.env.TURSO_CATALOG_SYNC_ENABLED,
};

function restoreEnv(): void {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function createMemoryClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openClients.push(client);
  return client;
}

function createNoopRedis(): TursoSyncRedisLike {
  const store = new Map<string, string>();
  return {
    async set(key, value) {
      if (store.has(key)) return null;
      store.set(key, value);
      return "OK";
    },
    async get(key) {
      return store.get(key) ?? null;
    },
    async del(key) {
      return store.delete(key) ? 1 : 0;
    },
    async eval<TArgs extends unknown[] = unknown[], TResult = unknown>(
      _script: string,
      _keys: string[],
      _args: TArgs,
    ): Promise<TResult> {
      return 1 as TResult;
    },
  };
}

function createNoopNeonSql(): Sql {
  const query = async () => [];
  const fn = (async () => []) as unknown as Sql;
  fn.query = query as Sql["query"];
  return fn;
}

afterEach(() => {
  restoreEnv();
  resetTursoCatalogClientForTests();
  resetTursoClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  while (openClients.length > 0) {
    const client = openClients.pop();
    try {
      client?.close();
    } catch {
      // ignore close errors in tests
    }
  }
});

test("1. Catalog Turso config validates TURSO_CATALOG_DATABASE_URL and TURSO_CATALOG_AUTH_TOKEN independently", () => {
  assert.deepEqual(readTursoCatalogConfig({}), {
    configured: false,
    reason: "missing_both",
  });
  assert.deepEqual(
    readTursoCatalogConfig({
      TURSO_CATALOG_DATABASE_URL: "libsql://hikari-catalog-org.turso.io",
    }),
    {
      configured: false,
      reason: "missing_token",
    },
  );
  assert.deepEqual(
    readTursoCatalogConfig({
      TURSO_CATALOG_AUTH_TOKEN: "catalog-token-value",
    }),
    {
      configured: false,
      reason: "missing_url",
    },
  );
  assert.deepEqual(
    readTursoCatalogConfig({
      TURSO_CATALOG_DATABASE_URL: "not-a-url",
      TURSO_CATALOG_AUTH_TOKEN: "catalog-token-value",
    }),
    {
      configured: false,
      reason: "invalid_url",
    },
  );
  assert.deepEqual(
    readTursoCatalogConfig({
      TURSO_CATALOG_DATABASE_URL: "file:/tmp/catalog.db",
      TURSO_CATALOG_AUTH_TOKEN: "catalog-token-value",
    }),
    {
      configured: false,
      reason: "unsupported_protocol",
      protocol: "file:",
    },
  );

  const libsqlCfg = readTursoCatalogConfig({
    TURSO_CATALOG_DATABASE_URL: "libsql://hikari-catalog-org.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "catalog-secret-token",
  });
  assert.equal(libsqlCfg.configured, true);
  assert.equal(libsqlCfg.reason, "ok");
  assert.equal(libsqlCfg.protocol, "libsql:");
  assert.ok(libsqlCfg.hostHash && libsqlCfg.hostHash.length === 12);

  const httpsStatus = getTursoCatalogConfigStatus({
    TURSO_CATALOG_DATABASE_URL: "https://hikari-catalog-org.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "catalog-secret-token",
  });
  assert.equal(httpsStatus.configured, true);
  assert.equal(httpsStatus.reason, "ok");
  assert.equal(httpsStatus.protocol, "https:");
  assert.equal("url" in httpsStatus, false);
  assert.equal("authToken" in httpsStatus, false);
});

test("2. Strict NO-FALLBACK guarantee between legacy Turso and dedicated catalog Turso", async () => {
  const legacyOnlyEnv = {
    TURSO_DATABASE_URL: "libsql://legacy-turso.turso.io",
    TURSO_AUTH_TOKEN: "legacy-token-123",
  };

  // Legacy credentials MUST NOT configure catalog Turso
  assert.equal(isTursoCatalogConfigured(legacyOnlyEnv), false);
  assert.deepEqual(readTursoCatalogConfig(legacyOnlyEnv), {
    configured: false,
    reason: "missing_both",
  });
  assert.equal(getTursoCatalogClient({ envOverride: legacyOnlyEnv }), null);
  assert.throws(
    () => requireTursoCatalogClient({ envOverride: legacyOnlyEnv }),
    (err: unknown) => err instanceof TursoError && err.code === "CONFIG_ERROR",
  );

  // Even with HIKARI_CATALOG_READ_SOURCE=turso, legacy credentials must fail closed
  assert.throws(
    () =>
      assertTursoCatalogReadReady({
        ...legacyOnlyEnv,
        HIKARI_CATALOG_READ_SOURCE: "turso",
      }),
    (err: unknown) => err instanceof TursoError && err.code === "CONFIG_ERROR",
  );

  const readiness = await verifyTursoCatalogReadiness({
    envOverride: {
      ...legacyOnlyEnv,
      HIKARI_CATALOG_READ_SOURCE: "turso",
    },
    bypassCache: true,
  });
  assert.equal(readiness.configured, false);
  assert.equal(readiness.ready, false);
  assert.equal(readiness.errorCode, "CONFIG_ERROR");

  // pingTursoCatalog and syncCatalogNeonToTurso must also report unconfigured
  const ping = await pingTursoCatalog({ envOverride: legacyOnlyEnv });
  assert.equal(ping.ok, false);
  assert.equal(ping.status, "unconfigured");
  assert.equal(ping.reason, "missing_both");

  const syncRes = await syncCatalogNeonToTurso({
    envOverride: {
      ...legacyOnlyEnv,
      TURSO_CATALOG_SYNC_ENABLED: "true",
    },
    neonSql: createNoopNeonSql(),
    redisClient: createNoopRedis(),
  });
  assert.equal(syncRes.ok, false);
  assert.equal(syncRes.blocked, true);
  assert.equal(syncRes.reason, "turso_unconfigured");

  const diag = await getTursoCatalogDiagnostics({
    envOverride: legacyOnlyEnv,
    redisClient: createNoopRedis(),
  });
  assert.equal(diag.tursoConfigured, false);
  assert.equal(diag.tursoConfigReason, "missing_both");
  assert.equal(diag.tursoStatus, "unconfigured");

  // Reverse direction: catalog credentials MUST NOT configure legacy Turso
  const catalogOnlyEnv = {
    TURSO_CATALOG_DATABASE_URL: "libsql://hikari-catalog-only.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "catalog-only-token",
  };
  assert.equal(isTursoConfigured(catalogOnlyEnv), false);
  assert.deepEqual(readTursoConfig(catalogOnlyEnv), {
    configured: false,
    reason: "missing_both",
  });
});

test("3. Separate global client singletons never collide between legacy and catalog Turso", () => {
  process.env.TURSO_DATABASE_URL = "https://legacy-db.turso.io";
  process.env.TURSO_AUTH_TOKEN = "legacy-token";
  process.env.TURSO_CATALOG_DATABASE_URL = "https://hikari-catalog.turso.io";
  process.env.TURSO_CATALOG_AUTH_TOKEN = "catalog-token";

  const catalogClient = getTursoCatalogClient();
  assert.ok(catalogClient);

  const g = globalThis as unknown as {
    __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
    __hikariTursoClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(g.__hikariTursoCatalogClientEntry__);
  assert.equal(g.__hikariTursoClientEntry__, undefined);
  assert.ok(
    g.__hikariTursoCatalogClientEntry__.fingerprint.includes(
      "https://hikari-catalog.turso.io",
    ),
  );
});

test("4. Error and log sanitization redacts catalog URL, auth tokens, JWTs, Bearer headers, and emails", async () => {
  const secretUrl = "libsql://hikari-catalog-secret.turso.io";
  const secretToken = "eyJhbGciOiJFZERTQSJ9.catalogpayload.catalogsig";

  const sanitized = sanitizeTursoCatalogErrorMessage(
    new Error(
      `Failed connecting to ${secretUrl} token=${secretToken} Authorization: Bearer ${secretToken} owner@hikaritv.cc.cd`,
    ),
    { url: secretUrl, authToken: secretToken },
  );
  assert.ok(!sanitized.errorMessage.includes("hikari-catalog-secret.turso.io"));
  assert.ok(!sanitized.errorMessage.includes(secretToken));
  assert.ok(!sanitized.errorMessage.includes("owner@hikaritv.cc.cd"));
  assert.ok(sanitized.errorMessage.includes("[REDACTED]"));

  const unauthorizedClient = {
    async execute() {
      throw new Error(`401 unauthorized for ${secretUrl} Bearer ${secretToken}`);
    },
  } as unknown as Client;

  const pingFail = await pingTursoCatalog({
    clientOverride: unauthorizedClient,
    envOverride: {
      TURSO_CATALOG_DATABASE_URL: secretUrl,
      TURSO_CATALOG_AUTH_TOKEN: secretToken,
    },
  });
  assert.equal(pingFail.ok, false);
  assert.equal(pingFail.status, "unauthorized");
  assert.ok(!pingFail.errorMessage?.includes("hikari-catalog-secret.turso.io"));
  assert.ok(!pingFail.errorMessage?.includes(secretToken));

  assert.equal(resolveTursoCatalogTimeoutMs(undefined), 10_000);
  assert.equal(resolveTursoCatalogTimeoutMs(99_999), 30_000);
  assert.equal(resolveTursoCatalogTimeoutMs(12_000), 12_000);
  assert.equal(
    resolveTursoCatalogTimeoutMs(undefined, { TURSO_CATALOG_TIMEOUT_MS: "15000" }),
    15_000,
  );
  assert.equal(
    resolveTursoCatalogTimeoutMs(undefined, { TURSO_CATALOG_TIMEOUT_MS: "99999" }),
    30_000,
  );
  assert.equal(
    resolveTursoCatalogTimeoutMs(undefined, { TURSO_CATALOG_TIMEOUT_MS: "invalid" }),
    10_000,
  );
});

test("5. Independent flags control read source and sync separately", async () => {
  const catalogCredsOnly = {
    TURSO_CATALOG_DATABASE_URL: "libsql://hikari-catalog.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "catalog-token",
  };
  assert.equal(getConfiguredCatalogReadSource(catalogCredsOnly), "neon");
  assert.equal(isTursoCatalogReadEnabled(catalogCredsOnly), false);
  assert.equal(isTursoCatalogSyncEnabled(catalogCredsOnly), false);

  const readTursoSyncDisabled = {
    ...catalogCredsOnly,
    HIKARI_CATALOG_READ_SOURCE: "turso",
  };
  assert.equal(getConfiguredCatalogReadSource(readTursoSyncDisabled), "turso");
  assert.equal(isTursoCatalogReadEnabled(readTursoSyncDisabled), true);
  assert.equal(isTursoCatalogSyncEnabled(readTursoSyncDisabled), false);

  const client = createMemoryClient();
  const syncBlocked = await syncCatalogNeonToTurso({
    envOverride: readTursoSyncDisabled,
    clientOverride: client,
    neonSql: createNoopNeonSql(),
    redisClient: createNoopRedis(),
  });
  assert.equal(syncBlocked.ok, false);
  assert.equal(syncBlocked.blocked, true);
  assert.equal(syncBlocked.reason, "sync_disabled");
});

test("6. LibSQL schema creation and catalog queries work on dedicated client with zero private tables/columns", async () => {
  const client = createMemoryClient();
  const ensureRes = await ensureTursoCatalogSchema({ clientOverride: client });
  assert.deepEqual(ensureRes.appliedVersions, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(ensureRes.currentVersion, 7);

  const inspection = await inspectTursoCatalogSchema({ clientOverride: client });
  assert.equal(inspection.schemaValid, true);
  assert.deepEqual(inspection.missingTables, []);
  assert.deepEqual(inspection.missingIndexes, []);
  assert.deepEqual(inspection.missingSearchTables, []);
  assert.deepEqual(inspection.missingTriggers, []);

  for (const tbl of [...TURSO_PUBLIC_CATALOG_TABLES, ...TURSO_CONTROL_TABLES]) {
    assert.ok(inspection.existingTables.includes(tbl), `Missing table ${tbl}`);
  }
  for (const idx of TURSO_EXPECTED_CATALOG_INDEXES) {
    assert.ok(inspection.existingIndexes.includes(idx), `Missing index ${idx}`);
  }

  // Write and query across public catalog tables
  await executeTursoCatalogBatch(
    [
      {
        sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "title_norm") VALUES (?, ?, ?, ?)`,
        args: ["anime-100", "Sousou no Frieren", 154587, "sousou no frieren"],
      },
      {
        sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES (?, ?, ?, ?)`,
        args: ["anime-100", 1, "Temporada 1", 1],
      },
      {
        sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published") VALUES (?, ?, ?, ?, ?, ?)`,
        args: ["ep-100", "anime-100", 1, 1, "Episódio 1", 1],
      },
      {
        sql: `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "url_path", "direct_url") VALUES (?, ?, ?, ?, ?, ?)`,
        args: [
          "src-100",
          "ep-100",
          "anitube22",
          "sub",
          "/frieren-ep-1.mp4",
          "https://cdn.example/frieren-1.mp4",
        ],
      },
      {
        sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id") VALUES (?, ?, ?)`,
        args: ["154587", "anime-100", 154587],
      },
      {
        sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
        args: ["anime-100", "Frieren", "frieren"],
      },
    ],
    { clientOverride: client },
  );

  const epRead = await executeTursoCatalogQuery(
    `SELECT e."id", a."title" AS "animeTitle"
     FROM "catalog_episode" e
     INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
     WHERE e."id" = ?`,
    ["ep-100"],
    { clientOverride: client },
  );
  assert.equal(epRead.rows.length, 1);
  assert.equal(
    (epRead.rows[0] as Record<string, unknown>).animeTitle,
    "Sousou no Frieren",
  );
});

test("7. Static source invariants confirm full decoupling between legacy Turso and catalog Turso", () => {
  const catalogFiles = [
    "src/lib/turso-catalog.ts",
    "src/lib/turso-catalog-config.ts",
    "src/lib/turso-schema.server.ts",
    "src/lib/turso-catalog-read.server.ts",
    "src/lib/turso-sync.server.ts",
    "src/lib/turso-integrity.server.ts",
  ];

  for (const relPath of catalogFiles) {
    const src = readFileSync(join(process.cwd(), relPath), "utf8");
    assert.ok(
      !src.includes(`"@/lib/turso"`),
      `${relPath} must not import legacy @/lib/turso`,
    );
    assert.ok(
      !src.includes(`"./turso"`),
      `${relPath} must not import legacy ./turso`,
    );
    assert.ok(
      !/\bTURSO_DATABASE_URL\b/.test(src),
      `${relPath} must not reference legacy TURSO_DATABASE_URL`,
    );
    assert.ok(
      !/\bTURSO_AUTH_TOKEN\b/.test(src),
      `${relPath} must not reference legacy TURSO_AUTH_TOKEN`,
    );
  }

  const legacySrc = readFileSync(
    join(process.cwd(), "src", "lib", "turso.ts"),
    "utf8",
  );
  assert.ok(!/\bTURSO_CATALOG_DATABASE_URL\b/.test(legacySrc));
  assert.ok(!/\bTURSO_CATALOG_AUTH_TOKEN\b/.test(legacySrc));
});

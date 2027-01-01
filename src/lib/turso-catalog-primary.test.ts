import assert from "node:assert/strict";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import {
  getTursoCatalogPrimaryClient,
  isTursoCatalogPrimaryConfigured,
  readTursoCatalogConfig,
  readTursoCatalogPrimaryConfig,
  resetTursoCatalogClientForTests,
  resetTursoCatalogPrimaryClientForTests,
  sanitizeTursoCatalogErrorMessage,
} from "@/lib/turso-catalog";
import {
  LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION,
  TURSO_CATALOG_PRIMARY_ENTITY_TABLES,
  TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES,
  TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS,
  TURSO_CATALOG_PRIMARY_MIGRATION_MANIFEST,
  TURSO_CATALOG_PRIMARY_REQUIRED_TABLES,
  TURSO_EXPECTED_FTS5_TABLE_SQL,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  resetTursoCatalogReadinessCacheForTests,
  verifyTursoCatalogPrimaryReadiness,
} from "@/lib/turso-catalog-config";
import { mapKitsuAnimeBundle } from "@/lib/kitsu-import/mapper";
import { resolveHikariAdminDatabaseUrl } from "@/lib/hikari-admin-db.server";
import {
  archiveTursoKitsuAnime,
  fetchTursoAdminAnimeDetail,
  saveKitsuAnimeMetadataToTurso,
  searchTursoAdminCatalog,
} from "@/lib/turso-catalog-admin.server";
import {
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
  verifyTursoCatalogSearchFts5Integrity,
} from "@/lib/turso-schema.server";
import {
  listTursoPublicCatalogAnimes,
  loadTursoCatalogIndexRows,
  queryTursoPublicVisibilityRows,
  resolveTursoAnimeCandidateIds,
  searchTursoCatalogAnimes,
} from "@/lib/turso-catalog-read.server";
import {
  syncCatalogNeonToTurso,
  sanitizeSyncError,
  type TursoSyncRedisLike,
} from "@/lib/turso-sync.server";

function createFakeRedis(): TursoSyncRedisLike {
  const store = new Map<string, string>();
  return {
    async set(key, value, opts) {
      if (opts?.nx && store.has(key)) return null;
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
      script: string,
      keys: string[],
      args: TArgs,
    ): Promise<TResult> {
      const key = keys[0]!;
      const token = String(args[0] ?? "");
      if (store.get(key) !== token) return 0 as TResult;
      if (script.includes("DEL")) {
        store.delete(key);
        return 1 as TResult;
      }
      if (script.includes("EXPIRE")) {
        return 1 as TResult;
      }
      return 0 as TResult;
    },
  };
}

/**
 * Provisiona um SQLite em memória fiel ao schema split de "hikari-catalog":
 * - migrations v1..v5 do catálogo (sem v6 de entidades)
 * - SEM a coluna show_in_recent e SEM tabelas de episódios ou entidades
 */
async function createPureHikariCatalogDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  const statements = [
    `CREATE TABLE "_turso_migrations" (
      "version" INTEGER NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE TABLE "catalog_anime" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "title" TEXT NOT NULL,
      "anilistId" INTEGER UNIQUE,
      "malId" INTEGER UNIQUE,
      "kitsuId" INTEGER UNIQUE,
      "titleRomaji" TEXT,
      "titleEnglish" TEXT,
      "titleNative" TEXT,
      "cover" TEXT,
      "banner" TEXT,
      "synopsis" TEXT,
      "format" TEXT,
      "status" TEXT,
      "episodesCount" INTEGER,
      "year" INTEGER,
      "season" TEXT,
      "genres" TEXT NOT NULL DEFAULT '[]',
      "trailerId" TEXT,
      "title_norm" TEXT,
      "search_blob" TEXT,
      "hidden" INTEGER NOT NULL DEFAULT 0 CHECK ("hidden" IN (0, 1)),
      "score" INTEGER,
      "popularity" INTEGER,
      "trending" INTEGER,
      "archived_at" TEXT,
      "episode_history" TEXT NOT NULL DEFAULT '[]',
      "country_of_origin" TEXT,
      "duplicate_of_id" TEXT,
      "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE TABLE "catalog_anime_id_alias" (
      "old_id" TEXT NOT NULL PRIMARY KEY CHECK (trim("old_id") <> ''),
      "current_id" TEXT CHECK ("current_id" IS NULL OR (trim("current_id") <> '' AND "current_id" <> "old_id")),
      "anilist_id" INTEGER,
      "mal_id" INTEGER,
      "kitsu_id" INTEGER,
      "title_norm" TEXT,
      "format" TEXT,
      "year" INTEGER,
      "is_dubbed" INTEGER NOT NULL DEFAULT 0 CHECK ("is_dubbed" IN (0, 1)),
      "episode_history" TEXT NOT NULL DEFAULT '[]',
      "archived_at" TEXT,
      "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE TABLE "anime_alias" (
      "anime_id" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
      "alias" TEXT NOT NULL,
      "alias_norm" TEXT NOT NULL,
      PRIMARY KEY ("anime_id", "alias_norm")
    )`,
    `CREATE TABLE "turso_sync_state" (
      "entity" TEXT NOT NULL PRIMARY KEY,
      "cursor_ts" TEXT,
      "cursor_id" TEXT,
      "status" TEXT NOT NULL DEFAULT 'idle',
      "last_run_started_at" TEXT,
      "last_run_finished_at" TEXT,
      "total_inserted" INTEGER NOT NULL DEFAULT 0,
      "total_updated" INTEGER NOT NULL DEFAULT 0,
      "total_skipped" INTEGER NOT NULL DEFAULT 0,
      "total_failed" INTEGER NOT NULL DEFAULT 0,
      "last_error" TEXT,
      "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE INDEX "catalog_anime_anilist_idx" ON "catalog_anime" ("anilistId") WHERE "anilistId" IS NOT NULL`,
    `CREATE INDEX "catalog_anime_mal_idx" ON "catalog_anime" ("malId") WHERE "malId" IS NOT NULL`,
    `CREATE INDEX "catalog_anime_kitsu_idx" ON "catalog_anime" ("kitsuId") WHERE "kitsuId" IS NOT NULL`,
    `CREATE INDEX "catalog_anime_title_norm_idx" ON "catalog_anime" ("title_norm")`,
    `CREATE INDEX "idx_catalog_anime_hidden" ON "catalog_anime" ("hidden")`,
    `CREATE INDEX "catalog_anime_active_idx" ON "catalog_anime" ("archived_at") WHERE "archived_at" IS NULL`,
    `CREATE INDEX "idx_catalog_anime_popularity" ON "catalog_anime" ("popularity" DESC)`,
    `CREATE INDEX "idx_catalog_anime_trending" ON "catalog_anime" ("trending" DESC)`,
    `CREATE INDEX "idx_catalog_anime_score" ON "catalog_anime" ("score" DESC)`,
    `CREATE INDEX "idx_catalog_anime_season_year" ON "catalog_anime" ("season", "year")`,
    `CREATE INDEX "catalog_anime_year_upper_season_active_idx" ON "catalog_anime" ("year", UPPER(TRIM("season"))) WHERE "archived_at" IS NULL AND COALESCE("hidden", 0) = 0`,
    `CREATE INDEX "catalog_anime_country_of_origin_idx" ON "catalog_anime" ("country_of_origin") WHERE "country_of_origin" IS NOT NULL`,
    `CREATE INDEX "catalog_anime_duplicate_of_id_idx" ON "catalog_anime" ("duplicate_of_id") WHERE "duplicate_of_id" IS NOT NULL`,
    `CREATE INDEX "catalog_anime_updated_id_idx" ON "catalog_anime" ("updatedAt", "id")`,
    `CREATE INDEX "idx_catalog_anime_id_alias_current_id" ON "catalog_anime_id_alias" ("current_id") WHERE "current_id" IS NOT NULL`,
    `CREATE INDEX "idx_catalog_anime_id_alias_anilist_dub" ON "catalog_anime_id_alias" ("anilist_id", "is_dubbed") WHERE "anilist_id" IS NOT NULL`,
    `CREATE INDEX "idx_catalog_anime_id_alias_mal_dub" ON "catalog_anime_id_alias" ("mal_id", "is_dubbed") WHERE "mal_id" IS NOT NULL`,
    `CREATE INDEX "idx_catalog_anime_id_alias_kitsu_dub" ON "catalog_anime_id_alias" ("kitsu_id", "is_dubbed") WHERE "kitsu_id" IS NOT NULL`,
    `CREATE INDEX "idx_catalog_anime_id_alias_identity_attr" ON "catalog_anime_id_alias" ("title_norm", "format", "year", "is_dubbed") WHERE "title_norm" IS NOT NULL`,
    `CREATE INDEX "anime_alias_norm_idx" ON "anime_alias" ("alias_norm")`,
    TURSO_EXPECTED_FTS5_TABLE_SQL,
    TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_ai,
    TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_au,
    TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_ad,
    TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_ai,
    TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_au,
    TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_ad,
  ];
  for (const sql of statements) {
    await db.execute(sql);
  }
  for (const [version, name] of [
    [1, "0001_turso_public_catalog_core"],
    [2, "0002_turso_public_catalog_indexes"],
    [3, "0003_turso_catalog_additional_indexes"],
    [4, "0004_turso_catalog_search_fts5"],
    [5, "0005_turso_catalog_fts5_trigger_repair"],
  ] as const) {
    await db.execute({
      sql: `INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)`,
      args: [version, name],
    });
  }
  await ensureTursoCatalogSchema({ clientOverride: db, catalogPrimary: true });
  return db;
}

async function createEpisodesOnlyDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  await db.execute(`CREATE TABLE "catalog_season" (
    "animeId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TEXT NOT NULL,
    PRIMARY KEY ("animeId", "number")
  )`);
  await db.execute(`CREATE TABLE "catalog_episode" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "animeId" TEXT NOT NULL,
    "seasonNumber" INTEGER NOT NULL DEFAULT 1,
    "number" INTEGER NOT NULL,
    "title" TEXT,
    "thumbnail" TEXT,
    "videoUrl" TEXT,
    "hikari_player_episode_id" TEXT,
    "audio" TEXT,
    "published" INTEGER NOT NULL DEFAULT 1,
    "publishedAt" TEXT,
    "createdAt" TEXT NOT NULL,
    "updatedAt" TEXT NOT NULL
  )`);
  await db.execute(`CREATE TABLE "episode_sources" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "episode_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "lang" TEXT NOT NULL DEFAULT 'sub',
    "status" TEXT NOT NULL DEFAULT 'active'
  )`);
  return db;
}

test("readiness do hikari-catalog reporta timeout sem declarar schema pronto", async () => {
  const slowClient = {
    execute: () => new Promise<never>(() => {}),
  } as unknown as Client;

  const result = await verifyTursoCatalogPrimaryReadiness({
    clientOverride: slowClient,
    searchModeOverride: "fts5_hybrid",
    bypassCache: true,
    timeoutMs: 1,
  });

  assert.equal(result.ready, false);
  assert.equal(result.reachable, false);
  assert.equal(result.errorCode, "timeout");
  assert.match(result.errorMessage ?? "", /timed out after 1ms/);
});

test("integridade FTS5 do hikari-catalog propaga timeout para bloquear a conclusão", async () => {
  const slowClient = {
    execute: () => new Promise<never>(() => {}),
  } as unknown as Client;

  await assert.rejects(
    () =>
      verifyTursoCatalogSearchFts5Integrity({
        clientOverride: slowClient,
        catalogPrimary: true,
        timeoutMs: 1,
      }),
    /timed out after 1ms/,
  );
});

test("schema primary aplica v1..v5 sem criar tabelas de entidades, episódios ou show_in_recent", async () => {
  const db = createClient({ url: ":memory:" });
  try {
    const result = await ensureTursoCatalogSchema({
      clientOverride: db,
      catalogPrimary: true,
    });
    assert.deepEqual(result.appliedVersions, [1, 2, 3, 4, 5]);
    assert.equal(result.currentVersion, 5);
    assert.equal(TURSO_CATALOG_PRIMARY_MIGRATION_MANIFEST.length, 5);
    assert.deepEqual(TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS, [
      { version: 6, name: "0006_turso_catalog_show_in_recent" },
      { version: 6, name: "0006_turso_catalog_entities" },
    ]);

    const tables = await db.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const names = new Set(tables.rows.map((row) => String(row.name)));
    for (const name of TURSO_CATALOG_PRIMARY_REQUIRED_TABLES) {
      assert.equal(names.has(name), true, `missing required table ${name}`);
    }
    for (const name of TURSO_CATALOG_PRIMARY_ENTITY_TABLES) {
      assert.equal(names.has(name), false, `entity table must not be created: ${name}`);
    }
    assert.equal(names.has("catalog_episode"), false);
    assert.equal(names.has("catalog_season"), false);
    assert.equal(names.has("episode_sources"), false);

    const columns = await db.execute('PRAGMA table_info("catalog_anime")');
    assert.equal(columns.rows.some((row) => String(row.name) === "show_in_recent"), false);

    const migrationRows = await db.execute(
      'SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version"',
    );
    assert.deepEqual(
      migrationRows.rows.map((row) => [Number(row.version), String(row.name)]),
      [
        [1, "0001_turso_public_catalog_core"],
        [2, "0002_turso_public_catalog_indexes"],
        [3, "0003_turso_catalog_additional_indexes"],
        [4, "0004_turso_catalog_search_fts5"],
        [5, "0005_turso_catalog_fts5_trigger_repair"],
      ],
    );
  } finally {
    db.close();
  }
});

test("schema primary aceita os dois nomes legados conhecidos da versão 6 e rejeita nomes inesperados", async () => {
  for (const legacyName of [
    "0006_turso_catalog_show_in_recent",
    "0006_turso_catalog_entities",
  ]) {
    const db = createClient({ url: ":memory:" });
    try {
      await db.execute("CREATE TABLE \"_turso_migrations\" (\"version\" INTEGER NOT NULL PRIMARY KEY, \"name\" TEXT NOT NULL, \"applied_at\" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))");
      await db.execute({
        sql: 'INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
        args: [6, legacyName],
      });

      const result = await ensureTursoCatalogSchema({ clientOverride: db, catalogPrimary: true });
      assert.deepEqual(result.appliedVersions, [1, 2, 3, 4, 5]);

      const readiness = await verifyTursoCatalogPrimaryReadiness({
        clientOverride: db,
        searchModeOverride: "legacy",
        bypassCache: true,
      });
      assert.equal(readiness.ready, true, legacyName + ": " + (readiness.errorMessage ?? "readiness not ready"));

      const recordedV6 = await db.execute('SELECT "name" FROM "_turso_migrations" WHERE "version" = 6');
      assert.equal(recordedV6.rows[0]?.name, legacyName, "legacy migration history must remain unchanged");
    } finally {
      db.close();
    }
  }

  const db = createClient({ url: ":memory:" });
  try {
    await db.execute("CREATE TABLE \"_turso_migrations\" (\"version\" INTEGER NOT NULL PRIMARY KEY, \"name\" TEXT NOT NULL, \"applied_at\" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))");
    await db.execute({
      sql: 'INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
      args: [6, "0006_unexpected_catalog_migration"],
    });
    await assert.rejects(
      () => ensureTursoCatalogSchema({ clientOverride: db, catalogPrimary: true }),
      /Conflito de migration Turso: versão 6/,
    );
    const readiness = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: db,
      searchModeOverride: "legacy",
      bypassCache: true,
    });
    assert.equal(readiness.ready, false);
    assert.match(readiness.errorMessage ?? "", /Legacy migration conflict on hikari-catalog/);
    assert.match(readiness.errorMessage ?? "", /0006_turso_catalog_show_in_recent/);
    assert.match(readiness.errorMessage ?? "", /0006_turso_catalog_entities/);
  } finally {
    db.close();
  }
});
test("histórico real [1, 2, 3, 6 legada] aplica apenas v4 e v5, preserva estruturas legadas, FTS5 e compatibilidade Kitsu", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const db = createClient({ url: ":memory:" });
  try {
    // 1. Cria exatamente o estado legado: v1, v2, v3 e v6 (0006_turso_catalog_show_in_recent),
    //    incluindo show_in_recent, tabelas de episódios e as 9 tabelas antigas de entidades.
    await db.execute(`CREATE TABLE "_turso_migrations" (
      "version" INTEGER NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`);
    await db.execute(`CREATE TABLE "catalog_anime" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "title" TEXT NOT NULL,
      "anilistId" INTEGER UNIQUE,
      "malId" INTEGER UNIQUE,
      "kitsuId" INTEGER UNIQUE,
      "titleRomaji" TEXT,
      "titleEnglish" TEXT,
      "titleNative" TEXT,
      "cover" TEXT,
      "banner" TEXT,
      "synopsis" TEXT,
      "format" TEXT,
      "status" TEXT,
      "episodesCount" INTEGER,
      "year" INTEGER,
      "season" TEXT,
      "genres" TEXT NOT NULL DEFAULT '[]',
      "trailerId" TEXT,
      "title_norm" TEXT,
      "search_blob" TEXT,
      "hidden" INTEGER NOT NULL DEFAULT 0 CHECK ("hidden" IN (0, 1)),
      "score" INTEGER,
      "popularity" INTEGER,
      "trending" INTEGER,
      "archived_at" TEXT,
      "episode_history" TEXT NOT NULL DEFAULT '[]',
      "country_of_origin" TEXT,
      "duplicate_of_id" TEXT,
      "show_in_recent" INTEGER NOT NULL DEFAULT 1 CHECK ("show_in_recent" IN (0, 1)),
      "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`);
    await db.execute(`CREATE TABLE "catalog_anime_id_alias" (
      "old_id" TEXT NOT NULL PRIMARY KEY CHECK (trim("old_id") <> ''),
      "current_id" TEXT CHECK ("current_id" IS NULL OR (trim("current_id") <> '' AND "current_id" <> "old_id")),
      "anilist_id" INTEGER,
      "mal_id" INTEGER,
      "kitsu_id" INTEGER,
      "title_norm" TEXT,
      "format" TEXT,
      "year" INTEGER,
      "is_dubbed" INTEGER NOT NULL DEFAULT 0 CHECK ("is_dubbed" IN (0, 1)),
      "episode_history" TEXT NOT NULL DEFAULT '[]',
      "archived_at" TEXT,
      "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`);
    await db.execute(`CREATE TABLE "anime_alias" (
      "anime_id" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
      "alias" TEXT NOT NULL,
      "alias_norm" TEXT NOT NULL,
      PRIMARY KEY ("anime_id", "alias_norm")
    )`);
    await db.execute(`CREATE TABLE "turso_sync_state" (
      "entity" TEXT NOT NULL PRIMARY KEY,
      "cursor_ts" TEXT,
      "cursor_id" TEXT,
      "status" TEXT NOT NULL DEFAULT 'idle',
      "last_run_started_at" TEXT,
      "last_run_finished_at" TEXT,
      "total_inserted" INTEGER NOT NULL DEFAULT 0,
      "total_updated" INTEGER NOT NULL DEFAULT 0,
      "total_skipped" INTEGER NOT NULL DEFAULT 0,
      "total_failed" INTEGER NOT NULL DEFAULT 0,
      "last_error" TEXT,
      "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`);
    for (const idxSql of [
      `CREATE INDEX "catalog_anime_anilist_idx" ON "catalog_anime" ("anilistId") WHERE "anilistId" IS NOT NULL`,
      `CREATE INDEX "catalog_anime_mal_idx" ON "catalog_anime" ("malId") WHERE "malId" IS NOT NULL`,
      `CREATE INDEX "catalog_anime_kitsu_idx" ON "catalog_anime" ("kitsuId") WHERE "kitsuId" IS NOT NULL`,
      `CREATE INDEX "catalog_anime_title_norm_idx" ON "catalog_anime" ("title_norm")`,
      `CREATE INDEX "idx_catalog_anime_hidden" ON "catalog_anime" ("hidden")`,
      `CREATE INDEX "catalog_anime_active_idx" ON "catalog_anime" ("archived_at") WHERE "archived_at" IS NULL`,
      `CREATE INDEX "idx_catalog_anime_popularity" ON "catalog_anime" ("popularity" DESC)`,
      `CREATE INDEX "idx_catalog_anime_trending" ON "catalog_anime" ("trending" DESC)`,
      `CREATE INDEX "idx_catalog_anime_score" ON "catalog_anime" ("score" DESC)`,
      `CREATE INDEX "idx_catalog_anime_season_year" ON "catalog_anime" ("season", "year")`,
      `CREATE INDEX "catalog_anime_year_upper_season_active_idx" ON "catalog_anime" ("year", UPPER(TRIM("season"))) WHERE "archived_at" IS NULL AND COALESCE("hidden", 0) = 0`,
      `CREATE INDEX "catalog_anime_country_of_origin_idx" ON "catalog_anime" ("country_of_origin") WHERE "country_of_origin" IS NOT NULL`,
      `CREATE INDEX "catalog_anime_duplicate_of_id_idx" ON "catalog_anime" ("duplicate_of_id") WHERE "duplicate_of_id" IS NOT NULL`,
      `CREATE INDEX "catalog_anime_updated_id_idx" ON "catalog_anime" ("updatedAt", "id")`,
      `CREATE INDEX "idx_catalog_anime_id_alias_current_id" ON "catalog_anime_id_alias" ("current_id") WHERE "current_id" IS NOT NULL`,
      `CREATE INDEX "idx_catalog_anime_id_alias_anilist_dub" ON "catalog_anime_id_alias" ("anilist_id", "is_dubbed") WHERE "anilist_id" IS NOT NULL`,
      `CREATE INDEX "idx_catalog_anime_id_alias_mal_dub" ON "catalog_anime_id_alias" ("mal_id", "is_dubbed") WHERE "mal_id" IS NOT NULL`,
      `CREATE INDEX "idx_catalog_anime_id_alias_kitsu_dub" ON "catalog_anime_id_alias" ("kitsu_id", "is_dubbed") WHERE "kitsu_id" IS NOT NULL`,
      `CREATE INDEX "idx_catalog_anime_id_alias_identity_attr" ON "catalog_anime_id_alias" ("title_norm", "format", "year", "is_dubbed") WHERE "title_norm" IS NOT NULL`,
      `CREATE INDEX "anime_alias_norm_idx" ON "anime_alias" ("alias_norm")`,
    ]) {
      await db.execute(idxSql);
    }

    // Estruturas legadas que devem ser preservadas intactas (sem DROP TABLE)
    for (const legacyTable of [
      "catalog_season",
      "catalog_episode",
      "episode_sources",
      ...TURSO_CATALOG_PRIMARY_ENTITY_TABLES,
    ]) {
      await db.execute(`CREATE TABLE "${legacyTable}" ("id" TEXT PRIMARY KEY)`);
    }

    for (const [version, name] of [
      [1, "0001_turso_public_catalog_core"],
      [2, "0002_turso_public_catalog_indexes"],
      [3, "0003_turso_catalog_additional_indexes"],
      [6, "0006_turso_catalog_show_in_recent"],
    ] as const) {
      await db.execute({
        sql: `INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)`,
        args: [version, name],
      });
    }

    // 2. Antes de aplicar v4 e v5, presença de v6 NÃO pode validar readiness!
    const beforeLegacy = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: db,
      searchModeOverride: "legacy",
      bypassCache: true,
    });
    assert.equal(beforeLegacy.ready, false);
    assert.equal(beforeLegacy.currentVersion, 6);
    assert.equal(beforeLegacy.expectedVersion, 5);
    assert.deepEqual(
      beforeLegacy.pendingMigrations.map((m) => m.version),
      [4, 5],
    );
    assert.deepEqual(beforeLegacy.missingTables, ["catalog_anime_fts"]);
    assert.equal(beforeLegacy.missingTriggers.length, 6);

    const beforeInspect = await inspectTursoCatalogSchema({
      clientOverride: db,
      catalogPrimary: true,
      searchModeOverride: "legacy",
    });
    assert.equal(beforeInspect.schemaValid, false);
    assert.deepEqual(
      beforeInspect.pendingMigrations.map((m) => m.version),
      [4, 5],
    );

    // 3. Aplica apenas v4 e v5, sem conflito e sem reexecutar show_in_recent
    const ensureRes = await ensureTursoCatalogSchema({
      clientOverride: db,
      catalogPrimary: true,
    });
    assert.deepEqual(ensureRes.appliedVersions, [4, 5]);
    assert.equal(ensureRes.currentVersion, 6);

    // Idempotente em segunda execução
    const secondRun = await ensureTursoCatalogSchema({
      clientOverride: db,
      catalogPrimary: true,
    });
    assert.deepEqual(secondRun.appliedVersions, []);
    assert.equal(secondRun.alreadyUpToDate, true);

    const migrationRows = await db.execute(
      'SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version"',
    );
    assert.deepEqual(
      migrationRows.rows.map((row) => [Number(row.version), String(row.name)]),
      [
        [1, "0001_turso_public_catalog_core"],
        [2, "0002_turso_public_catalog_indexes"],
        [3, "0003_turso_catalog_additional_indexes"],
        [4, "0004_turso_catalog_search_fts5"],
        [5, "0005_turso_catalog_fts5_trigger_repair"],
        [6, "0006_turso_catalog_show_in_recent"],
      ],
    );

    // 4. Todas as tabelas antigas e show_in_recent preservadas sem DROP TABLE
    const tablesRes = await db.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    );
    const tableNames = new Set(tablesRes.rows.map((r) => String(r.name)));
    for (const legacyTable of [
      "catalog_season",
      "catalog_episode",
      "episode_sources",
      ...TURSO_CATALOG_PRIMARY_ENTITY_TABLES,
    ]) {
      assert.equal(tableNames.has(legacyTable), true, `legacy table dropped: ${legacyTable}`);
    }
    const cols = await db.execute('PRAGMA table_info("catalog_anime")');
    assert.equal(cols.rows.some((r) => String(r.name) === "show_in_recent"), true);

    // 5. Readiness e inspect passam tanto em legacy quanto em fts5_hybrid
    const afterLegacy = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: db,
      searchModeOverride: "legacy",
      bypassCache: true,
    });
    assert.equal(afterLegacy.ready, true);
    assert.deepEqual(afterLegacy.missingTables, []);
    assert.deepEqual(afterLegacy.missingIndexes, []);
    assert.deepEqual(afterLegacy.missingTriggers, []);
    assert.deepEqual(afterLegacy.pendingMigrations, []);

    const afterFts = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: db,
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    assert.equal(afterFts.ready, true);

    const afterInspect = await inspectTursoCatalogSchema({
      clientOverride: db,
      catalogPrimary: true,
      searchModeOverride: "fts5_hybrid",
    });
    assert.equal(afterInspect.schemaValid, true);
    assert.deepEqual(afterInspect.pendingMigrations, []);

    // 6. Compatibilidade Kitsu + funcionamento dos 6 triggers FTS5 + zero escrita em entidades
    const bundle = mapKitsuAnimeBundle({
      anime: {
        id: "77",
        type: "anime",
        attributes: {
          canonicalTitle: "Bebop Legacy Test",
          titles: { en_jp: "Bebop Legacy", en: "Bebop EN", ja_jp: "ビバップ" },
          abbreviatedTitles: ["BLT"],
          subtype: "TV",
          status: "finished",
          episodeCount: 26,
          startDate: "1998-04-03",
        },
        relationships: {
          mappings: {
            data: [
              { type: "mappings", id: "m1" },
              { type: "mappings", id: "m2" },
            ],
          },
        },
      } as never,
      animeIncluded: [
        { id: "m1", type: "mappings", attributes: { externalSite: "myanimelist/anime", externalId: "1" } } as never,
        { id: "m2", type: "mappings", attributes: { externalSite: "anilist/anime", externalId: "1" } } as never,
      ],
    });
    await db.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "malId", "kitsuId", "title_norm", "search_blob")
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        bundle.anime.id,
        bundle.anime.title,
        bundle.anime.anilistId,
        bundle.anime.malId,
        bundle.anime.kitsuId,
        bundle.anime.title_norm,
        bundle.anime.search_blob,
      ],
    });
    for (const alias of bundle.aliases) {
      await db.execute({
        sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
        args: [alias.anime_id, alias.alias, alias.alias_norm],
      });
    }
    for (const idAlias of bundle.idAliases) {
      await db.execute({
        sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id", "mal_id", "kitsu_id")
              VALUES (?, ?, ?, ?, ?)`,
        args: [idAlias.old_id, idAlias.current_id, idAlias.anilist_id, idAlias.mal_id, idAlias.kitsu_id],
      });
    }

    // Trigger catalog_anime_fts_ai + anime_alias_fts_ai
    assert.equal(
      (await db.execute({ sql: `SELECT "anime_id" FROM "catalog_anime_fts" WHERE "catalog_anime_fts" MATCH ?`, args: [`"Bebop Legacy Test"`] })).rows.length,
      1,
    );
    // Trigger anime_alias_fts_au
    await db.execute({
      sql: `UPDATE "anime_alias" SET "alias" = ?, "alias_norm" = ? WHERE "anime_id" = ? AND "alias_norm" = ?`,
      args: ["Alias Atualizado", "alias atualizado", "kitsu-77", "blt"],
    });
    assert.equal(
      (await db.execute({ sql: `SELECT "anime_id" FROM "catalog_anime_fts" WHERE "catalog_anime_fts" MATCH ?`, args: [`"Alias Atualizado"`] })).rows.length,
      1,
    );
    // Trigger catalog_anime_fts_au
    await db.execute({
      sql: `UPDATE "catalog_anime" SET "search_blob" = ? WHERE "id" = ?`,
      args: ["bebop spike updated", "kitsu-77"],
    });
    assert.equal(
      (await db.execute({ sql: `SELECT "anime_id" FROM "catalog_anime_fts" WHERE "catalog_anime_fts" MATCH ?`, args: [`"spike updated"`] })).rows.length,
      1,
    );
    // Trigger anime_alias_fts_ad
    await db.execute({
      sql: `DELETE FROM "anime_alias" WHERE "anime_id" = ? AND "alias_norm" = ?`,
      args: ["kitsu-77", "alias atualizado"],
    });
    assert.equal(
      (await db.execute({ sql: `SELECT "anime_id" FROM "catalog_anime_fts" WHERE "catalog_anime_fts" MATCH ?`, args: [`"Alias Atualizado"`] })).rows.length,
      0,
    );

    const integrity = await verifyTursoCatalogSearchFts5Integrity({
      clientOverride: db,
      catalogPrimary: true,
    });
    assert.equal(integrity.ok, true);

    // Zero gravações nas 9 tabelas de entidades antigas
    for (const entityTable of TURSO_CATALOG_PRIMARY_ENTITY_TABLES) {
      const cnt = await db.execute(`SELECT COUNT(*) AS c FROM "${entityTable}"`);
      assert.equal(Number(cnt.rows[0]?.c), 0, `unexpected entity write in ${entityTable}`);
    }

    // Trigger catalog_anime_fts_ad
    await db.execute({ sql: `DELETE FROM "catalog_anime" WHERE "id" = ?`, args: ["kitsu-77"] });
    assert.equal(Number((await db.execute(`SELECT COUNT(*) AS c FROM "catalog_anime_fts"`)).rows[0]?.c), 0);

    // 7. Presença de v6 NÃO mascara ausência de trigger ou índice
    await db.execute(`DROP TRIGGER "anime_alias_fts_ad"`);
    const missingTriggerReadiness = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: db,
      searchModeOverride: "legacy",
      bypassCache: true,
    });
    assert.equal(missingTriggerReadiness.ready, false);
    assert.deepEqual(missingTriggerReadiness.missingTriggers, ["anime_alias_fts_ad"]);

    await db.execute(TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_ad);
    await db.execute(`DROP INDEX "anime_alias_norm_idx"`);
    const missingIndexReadiness = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: db,
      searchModeOverride: "legacy",
      bypassCache: true,
    });
    assert.equal(missingIndexReadiness.ready, false);
    assert.deepEqual(missingIndexReadiness.missingIndexes, ["anime_alias_norm_idx"]);
  } finally {
    db.close();
  }
});

test("readTursoCatalogPrimaryConfig exige exclusivamente TURSO_CATALOG_PRIMARY_* sem fallback", () => {
  const oldEnv = {
    TURSO_DATABASE_URL: "libsql://legacy.turso.io",
    TURSO_AUTH_TOKEN: "legacy-token",
    TURSO_CATALOG_DATABASE_URL: "libsql://old-catalog.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "old-catalog-token",
  };
  const missing = readTursoCatalogPrimaryConfig(oldEnv);
  assert.equal(missing.configured, false);
  assert.equal(missing.reason, "missing_both");
  assert.equal(isTursoCatalogPrimaryConfigured(oldEnv), false);

  const missingToken = readTursoCatalogPrimaryConfig({
    ...oldEnv,
    TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://hikari-catalog.turso.io",
  });
  assert.equal(missingToken.configured, false);
  assert.equal(missingToken.reason, "missing_token");

  const valid = readTursoCatalogPrimaryConfig({
    ...oldEnv,
    TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://hikari-catalog.turso.io",
    TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "primary-secret-token",
  });
  assert.equal(valid.configured, true);
  assert.equal(valid.url, "libsql://hikari-catalog.turso.io");
  assert.equal(valid.authToken, "primary-secret-token");

  // Legado continua independente e sem fallback para PRIMARY
  const legacyOnlyPrimaryEnv = readTursoCatalogConfig({
    TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://hikari-catalog.turso.io",
    TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "primary-secret-token",
  });
  assert.equal(legacyOnlyPrimaryEnv.configured, false);
  assert.equal(legacyOnlyPrimaryEnv.reason, "missing_both");
});

test("sanitizeTursoCatalogErrorMessage e sanitizeSyncError redigem credenciais de hikari-catalog", () => {
  const primaryUrl = "libsql://hikari-catalog-secret.turso.io";
  const primaryToken = "super-secret-primary-token-123";
  const err = new Error(`Failed connecting to ${primaryUrl} with ${primaryToken}`);

  const sanitized = sanitizeTursoCatalogErrorMessage(err, {
    url: primaryUrl,
    authToken: primaryToken,
  });
  assert.ok(!sanitized.errorMessage.includes("hikari-catalog-secret.turso.io"));
  assert.ok(!sanitized.errorMessage.includes(primaryToken));

  const syncSanitized = sanitizeSyncError(err, {
    TURSO_CATALOG_PRIMARY_DATABASE_URL: primaryUrl,
    TURSO_CATALOG_PRIMARY_AUTH_TOKEN: primaryToken,
  });
  assert.ok(!syncSanitized.includes("hikari-catalog-secret.turso.io"));
  assert.ok(!syncSanitized.includes(primaryToken));
});

test("singleton de hikari-catalog é isolado do cliente legado", () => {
  resetTursoCatalogClientForTests();
  resetTursoCatalogPrimaryClientForTests();
  const c1 = getTursoCatalogPrimaryClient({
    envOverride: {
      TURSO_CATALOG_PRIMARY_DATABASE_URL: "http://127.0.0.1:9999",
      TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "tok-primary",
    },
  });
  assert.ok(c1);
  assert.equal(
    (globalThis as Record<string, unknown>).__hikariTursoCatalogClientEntry__,
    undefined,
  );
  c1.close();
  resetTursoCatalogPrimaryClientForTests();
});

test("hikari-catalog split (v1..v5 sem entidades, sem show_in_recent e sem episódios) passa readiness, schema inspect e FTS5", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  try {
    await catalogDb.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "title_norm", "search_blob", "anilistId", "popularity", "updatedAt")
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "anime-1",
        "Frieren: Beyond Journey's End",
        "frieren beyond journeys end",
        "frieren sousou no frieren",
        154587,
        900,
        "2026-01-02T00:00:00.000Z",
      ],
    });
    await catalogDb.execute({
      sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
      args: ["anime-1", "Sousou no Frieren", "sousou no frieren"],
    });

    const readinessLegacy = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: catalogDb,
      searchModeOverride: "legacy",
      bypassCache: true,
    });
    assert.equal(readinessLegacy.ready, true);
    assert.equal(readinessLegacy.currentVersion, 5);
    assert.equal(readinessLegacy.latestVersion, LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION);
    assert.deepEqual(readinessLegacy.missingTables, []);
    assert.deepEqual(readinessLegacy.missingIndexes, []);
    assert.equal(TURSO_CATALOG_PRIMARY_REQUIRED_TABLES.length, 6);
    assert.equal(TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES.length, 20);

    const readinessFts = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: catalogDb,
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    assert.equal(readinessFts.ready, true);

    const inspection = await inspectTursoCatalogSchema({
      clientOverride: catalogDb,
      catalogPrimary: true,
      searchModeOverride: "fts5_hybrid",
    });
    assert.equal(inspection.schemaValid, true);
    assert.deepEqual(inspection.missingTables, []);
    assert.deepEqual(inspection.missingIndexes, []);
    assert.equal(inspection.existingTables.includes("catalog_character"), false);
    assert.equal(inspection.existingTables.includes("character_voice_actor"), false);
    assert.equal(inspection.existingTables.includes("catalog_episode"), false);
    assert.equal(inspection.existingTables.includes("catalog_season"), false);
    const animeColumns = await catalogDb.execute('PRAGMA table_info("catalog_anime")');
    assert.equal(animeColumns.rows.some((row) => String(row.name) === "show_in_recent"), false);
    assert.deepEqual(inspection.pendingMigrations, []);
    assert.equal(inspection.counts.catalog_anime, 1);
    assert.equal(inspection.counts.anime_alias, 1);
    assert.equal(inspection.counts.catalog_episode, 0);

    const ftsIntegrity = await verifyTursoCatalogSearchFts5Integrity({
      clientOverride: catalogDb,
      catalogPrimary: true,
    });
    assert.equal(ftsIntegrity.ok, true);
    assert.equal(ftsIntegrity.animeCount, 1);
    assert.equal(ftsIntegrity.ftsCount, 1);
  } finally {
    catalogDb.close();
  }
});

test("leituras de catálogo (visibilidade, aliases, índice, listagem onlyWithEpisodes, busca legacy e FTS5) funcionam em modo split", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createEpisodesOnlyDb();
  try {
    await catalogDb.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "title_norm", "search_blob", "anilistId", "popularity", "country_of_origin", "updatedAt")
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "anime-no-ep",
        "Frieren Nova Temporada",
        "frieren nova temporada",
        "frieren nova temporada",
        101,
        500,
        "JP",
        "2026-02-01T00:00:00.000Z",
      ],
    });
    await catalogDb.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "title_norm", "search_blob", "anilistId", "popularity", "country_of_origin", "updatedAt")
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "anime-with-ep",
        "Frieren Classico",
        "frieren classico",
        "frieren classico",
        102,
        800,
        "JP",
        "2026-01-01T00:00:00.000Z",
      ],
    });
    await catalogDb.execute({
      sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
      args: ["anime-with-ep", "Sousou no Frieren", "sousou no frieren"],
    });
    await catalogDb.execute({
      sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id") VALUES (?, ?, ?)`,
      args: ["old-frieren", "anime-with-ep", 102],
    });
    await episodesDb.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["ep-1", "anime-with-ep", 1, 1, "Ep 1", 1, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
    });

    const opts = {
      catalogClientOverride: catalogDb,
      clientOverride: episodesDb,
    };

    const vis = await queryTursoPublicVisibilityRows(opts);
    assert.equal(vis.catalogRows.length, 2);
    assert.equal(vis.aliasRows.length, 1);

    const aliasResolved = await resolveTursoAnimeCandidateIds("old-frieren", opts);
    assert.equal(aliasResolved.canonicalId, "anime-with-ep");

    const indexRows = await loadTursoCatalogIndexRows(opts);
    assert.equal(indexRows.length, 2);
    assert.equal(indexRows.find((r) => r.id === "anime-with-ep")?.hasEpisode, true);
    assert.equal(indexRows.find((r) => r.id === "anime-no-ep")?.hasEpisode, false);

    const listOnlyEp = await listTursoPublicCatalogAnimes({ onlyWithEpisodes: true }, opts);
    assert.equal(listOnlyEp.items.length, 1);
    assert.equal(listOnlyEp.items[0]?.id, "anime-with-ep");

    // Busca FTS5 por alias + ordenação determinística (hasEpisode DESC antes de updatedAt DESC)
    const ftsResults = await searchTursoCatalogAnimes("frieren", 10, {
      ...opts,
      searchModeOverride: "fts5_hybrid",
    });
    assert.equal(ftsResults.length, 2);
    assert.equal(ftsResults[0]?.id, "anime-with-ep");
    assert.equal(ftsResults[1]?.id, "anime-no-ep");

    const aliasResults = await searchTursoCatalogAnimes("sousou", 10, {
      ...opts,
      searchModeOverride: "fts5_hybrid",
    });
    assert.equal(aliasResults.length, 1);
    assert.equal(aliasResults[0]?.id, "anime-with-ep");

    const legacyResults = await searchTursoCatalogAnimes("frieren", 10, {
      ...opts,
      searchModeOverride: "legacy",
    });
    assert.equal(legacyResults.length, 2);
    assert.equal(legacyResults[0]?.id, "anime-with-ep");
  } finally {
    catalogDb.close();
    episodesDb.close();
  }
});

test("syncCatalogNeonToTurso grava catálogo em hikari-catalog sem show_in_recent e separa DELETEs de episódio", async () => {
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createEpisodesOnlyDb();
  try {
    // Registro órfão em hikari-catalog + episódio correspondente em episodesDb para testar delete split
    await catalogDb.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "updatedAt") VALUES (?, ?, ?)`,
      args: ["orphan-anime", "Orphan", "2026-01-01T00:00:00.000Z"],
    });
    await episodesDb.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
            VALUES (?, ?, ?, ?, ?)`,
      args: ["orphan-anime", 1, "S1", 0, "2026-01-01T00:00:00.000Z"],
    });
    await episodesDb.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "published", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: ["orphan-ep", "orphan-anime", 1, 1, 1, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
    });
    await episodesDb.execute({
      sql: `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "status")
            VALUES (?, ?, ?, ?, ?)`,
      args: ["orphan-src", "orphan-ep", "test", "sub", "active"],
    });

    const neonAnimeRow = {
      id: "new-anime",
      title: "Solo Leveling",
      anilistId: 151807,
      malId: 52299,
      kitsuId: null,
      titleRomaji: "Ore dake Level Up na Ken",
      titleEnglish: "Solo Leveling",
      titleNative: null,
      cover: null,
      banner: null,
      synopsis: null,
      format: "TV",
      status: "RELEASING",
      episodesCount: 12,
      year: 2024,
      season: "WINTER",
      genres: ["Action"],
      trailerId: null,
      title_norm: "solo leveling",
      search_blob: "solo leveling ore dake level up na ken",
      hidden: false,
      score: 85,
      popularity: 1000,
      trending: 500,
      archived_at: null,
      episode_history: [],
      country_of_origin: "JP",
      duplicate_of_id: null,
      show_in_recent: true,
      manual_fields: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      __cursor_updated_at: "2026-03-01T00:00:00.000000Z",
    };

    const fakeNeonSql = {
      async query<T>(sql: string): Promise<T[]> {
        if (sql.includes('FROM "catalog_anime"') && sql.includes("ANY($1::text[])")) {
          // reconcile delete check: only "new-anime" exists in Neon, "orphan-anime" is gone
          return [neonAnimeRow] as unknown as T[];
        }
        if (sql.includes('FROM "catalog_anime"')) {
          return [neonAnimeRow] as unknown as T[];
        }
        if (sql.includes('FROM "anime_alias"')) {
          return [{ anime_id: "new-anime", alias: "SL", alias_norm: "sl" }] as unknown as T[];
        }
        if (sql.includes('FROM "catalog_anime_id_alias"')) {
          return [{ old_id: "old-sl", current_id: "new-anime", anilist_id: 151807, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-03-01T00:00:00.000Z" }] as unknown as T[];
        }
        return [];
      },
    };

    const result = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      entities: ["catalog_anime", "catalog_anime_id_alias", "anime_alias"],
      reconcileDeletes: true,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      clientOverride: episodesDb,
      neonSql: fakeNeonSql as unknown as Parameters<typeof syncCatalogNeonToTurso>[0]["neonSql"],
      redisClient: createFakeRedis(),
      envOverride: { TURSO_CATALOG_SYNC_ENABLED: "true" },
    });

    assert.equal(result.ok, true, `sync failed: ${result.errors.join(" | ")}`);
    const catalogRows = await catalogDb.execute(`SELECT "id" FROM "catalog_anime" ORDER BY "id" ASC`);
    assert.deepEqual(
      catalogRows.rows.map((r) => String(r.id)),
      ["new-anime"],
    );
    const remainingEp = await episodesDb.execute(`SELECT "id" FROM "catalog_episode"`);
    assert.equal(remainingEp.rows.length, 0);
    const remainingSrc = await episodesDb.execute(`SELECT "id" FROM "episode_sources"`);
    assert.equal(remainingSrc.rows.length, 0);
    const remainingSeason = await episodesDb.execute(`SELECT "animeId" FROM "catalog_season"`);
    assert.equal(remainingSeason.rows.length, 0);
  } finally {
    catalogDb.close();
    episodesDb.close();
  }
});


test("novo anime Kitsu grava somente metadados em hikari-catalog e fica disponível no Admin", async () => {
  const catalogDb = await createPureHikariCatalogDb();
  try {
    const input = {
      id: "new",
      kitsuId: 55,
      anilistId: 12345,
      malId: 54321,
      titleRomaji: "Kuro no Teste",
      titleEnglish: "Black Test",
      titleNative: "黒のテスト",
      cover: "https://images.example.test/cover.jpg",
      banner: "https://images.example.test/banner.jpg",
      synopsis: "Sinopse de teste",
      format: "TV",
      status: "FINISHED" as const,
      episodesCount: 12,
      year: 2025,
      season: "WINTER",
      genres: ["Action", "Fantasy"],
      trailerId: "trailer123",
      hidden: false,
      score: 84,
    };

    const saved = await saveKitsuAnimeMetadataToTurso(input, {
      clientOverride: catalogDb,
    });
    assert.equal(saved.animeId, "kitsu-55");
    assert.equal(saved.reusedOriginalId, false);

    const row = await catalogDb.execute({
      sql: `SELECT "id", "title", "kitsuId", "cover", "banner", "synopsis", "genres"
            FROM "catalog_anime" WHERE "id" = ?`,
      args: ["kitsu-55"],
    });
    assert.equal(row.rows.length, 1);
    assert.equal(String(row.rows[0]?.title), "Kuro no Teste");
    assert.equal(Number(row.rows[0]?.kitsuId), 55);
    assert.equal(String(row.rows[0]?.cover), input.cover);
    assert.equal(String(row.rows[0]?.banner), input.banner);
    assert.equal(String(row.rows[0]?.synopsis), input.synopsis);
    assert.deepEqual(JSON.parse(String(row.rows[0]?.genres)), ["Action", "Fantasy"]);

    const aliasRows = await catalogDb.execute({
      sql: `SELECT "alias" FROM "anime_alias" WHERE "anime_id" = ? ORDER BY "alias"`,
      args: ["kitsu-55"],
    });
    assert.equal(aliasRows.rows.length, 3);
    const idAlias = await catalogDb.execute({
      sql: `SELECT "current_id" FROM "catalog_anime_id_alias" WHERE "old_id" = ?`,
      args: ["55"],
    });
    assert.equal(String(idAlias.rows[0]?.current_id), "kitsu-55");

    const search = await searchTursoAdminCatalog(
      { q: "black test" },
      { clientOverride: catalogDb },
    );
    assert.equal(search.length, 1);
    assert.equal(search[0]?.id, "kitsu-55");

    const detail = await fetchTursoAdminAnimeDetail("kitsu-55", {
      clientOverride: catalogDb,
    });
    assert.equal(detail?.id, "kitsu-55");
    assert.equal(detail?.seasons.length, 0);
    assert.deepEqual(detail?.studios, []);
    const detailByLegacyKitsuId = await fetchTursoAdminAnimeDetail("55", {
      clientOverride: catalogDb,
    });
    assert.equal(detailByLegacyKitsuId?.id, "kitsu-55");

    // A edição subsequente faz UPSERT na mesma linha, sem duplicar o anime.
    await saveKitsuAnimeMetadataToTurso(
      { ...input, id: "kitsu-55", titleRomaji: "Kuro no Teste Atualizado" },
      { clientOverride: catalogDb },
    );
    const count = await catalogDb.execute(
      `SELECT count(*) AS "total" FROM "catalog_anime" WHERE "kitsuId" = 55`,
    );
    assert.equal(Number(count.rows[0]?.total), 1);

    const tableRows = await catalogDb.execute(
      `SELECT name FROM sqlite_master WHERE type = 'table'`,
    );
    const tableNames = new Set(tableRows.rows.map((r) => String(r.name)));
    assert.equal(tableNames.has("catalog_episode"), false);
    assert.equal(tableNames.has("catalog_season"), false);
    assert.equal(tableNames.has("episode_sources"), false);
  } finally {
    catalogDb.close();
  }
});


test("exclusão de anime Kitsu-only arquiva no hikari-catalog e preserva aliases", async () => {
  const catalogDb = await createPureHikariCatalogDb();
  try {
    await saveKitsuAnimeMetadataToTurso(
      {
        id: "kitsu-77",
        kitsuId: 77,
        anilistId: 1777,
        malId: 2777,
        title: "Anime Kitsu para arquivar",
        titleRomaji: "Anime Kitsu para arquivar",
        format: "TV",
        year: 2026,
      },
      { clientOverride: catalogDb },
    );

    // A importação pode manter um ID local como identidade canônica no Turso.
    await catalogDb.execute({
      sql: `UPDATE "catalog_anime" SET "id" = ? WHERE "id" = ?`,
      args: ["local-ce341876-5d6e-4630-a6c8-e58e199c5333", "kitsu-77"],
    });
    await catalogDb.execute({
      sql: `UPDATE "catalog_anime_id_alias" SET "current_id" = ? WHERE "current_id" = ?`,
      args: ["local-ce341876-5d6e-4630-a6c8-e58e199c5333", "kitsu-77"],
    });

    const archived = await archiveTursoKitsuAnime(
      "local-ce341876-5d6e-4630-a6c8-e58e199c5333",
      { clientOverride: catalogDb },
    );
    assert.deepEqual(archived, {
      found: true,
      animeId: "local-ce341876-5d6e-4630-a6c8-e58e199c5333",
    });

    const row = await catalogDb.execute({
      sql: `SELECT "archived_at", "hidden", "anilistId", "malId", "kitsuId"
            FROM "catalog_anime" WHERE "id" = ?`,
      args: ["local-ce341876-5d6e-4630-a6c8-e58e199c5333"],
    });
    assert.equal(row.rows.length, 1);
    assert.ok(row.rows[0]?.archived_at);
    assert.equal(Number(row.rows[0]?.hidden), 1);
    assert.equal(row.rows[0]?.anilistId, null);
    assert.equal(row.rows[0]?.malId, null);
    assert.equal(row.rows[0]?.kitsuId, null);

    const aliases = await catalogDb.execute({
      sql: `SELECT "old_id", "current_id", "archived_at"
            FROM "catalog_anime_id_alias"
            WHERE "old_id" IN (?, ?, ?)`,
      args: ["local-ce341876-5d6e-4630-a6c8-e58e199c5333", "77", "kitsu-77"],
    });
    assert.ok(aliases.rows.length >= 2);
    assert.ok(aliases.rows.every((alias) => alias.current_id === null && alias.archived_at));

    const search = await searchTursoAdminCatalog(
      { q: "anime kitsu para arquivar" },
      { clientOverride: catalogDb },
    );
    assert.equal(search.length, 0);

    const secondDelete = await archiveTursoKitsuAnime("local-ce341876-5d6e-4630-a6c8-e58e199c5333", {
      clientOverride: catalogDb,
    });
    assert.deepEqual(secondDelete, {
      found: false,
      animeId: "local-ce341876-5d6e-4630-a6c8-e58e199c5333",
    });
  } finally {
    catalogDb.close();
  }
});


test("PostgreSQL do Admin ignora Hyperdrive/CORE 1 e exige sua URL dedicada", () => {
  const adminUrl = "postgresql://admin-database.example/neondb";
  const coreUrl = "postgresql://core1-database.example/neondb";
  assert.equal(
    resolveHikariAdminDatabaseUrl({
      HIKARI_ADMIN_DB_ENABLED: "true",
      HIKARI_ADMIN_DATABASE_URL: adminUrl,
      HYPERDRIVE: { connectionString: coreUrl },
    }),
    adminUrl,
  );
  assert.throws(
    () => resolveHikariAdminDatabaseUrl({
      HIKARI_ADMIN_DB_ENABLED: "true",
      HYPERDRIVE: { connectionString: coreUrl },
    }),
    /HIKARI_ADMIN_DATABASE_URL não está configurado/,
  );
});

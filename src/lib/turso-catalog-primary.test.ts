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
  TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES,
  TURSO_CATALOG_PRIMARY_REQUIRED_TABLES,
  TURSO_EXPECTED_FTS5_TABLE_SQL,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  resetTursoCatalogReadinessCacheForTests,
  verifyTursoCatalogPrimaryReadiness,
} from "@/lib/turso-catalog-config";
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
 * - migrations v1..v5 do catálogo + v6 exclusiva das entidades públicas
 * - SEM a coluna show_in_recent e SEM tabelas de episódios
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

test("schema primary aplica v1..v6 sem criar tabelas de episódios ou show_in_recent", async () => {
  const db = createClient({ url: ":memory:" });
  try {
    const result = await ensureTursoCatalogSchema({
      clientOverride: db,
      catalogPrimary: true,
    });
    assert.deepEqual(result.appliedVersions, [1, 2, 3, 4, 5, 6]);
    assert.equal(result.currentVersion, 6);

    const tables = await db.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const names = new Set(tables.rows.map((row) => String(row.name)));
    for (const name of [
      "catalog_character",
      "catalog_studio",
      "catalog_company",
      "catalog_person",
      "anime_character",
      "character_voice_actor",
      "anime_studio",
      "anime_company",
      "anime_staff",
    ]) {
      assert.equal(names.has(name), true, `missing ${name}`);
    }
    assert.equal(names.has("catalog_episode"), false);
    assert.equal(names.has("catalog_season"), false);
    assert.equal(names.has("episode_sources"), false);

    const columns = await db.execute('PRAGMA table_info("catalog_anime")');
    assert.equal(columns.rows.some((row) => String(row.name) === "show_in_recent"), false);

    const migrationRows = await db.execute(
      'SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version"',
    );
    assert.equal(
      String(migrationRows.rows[migrationRows.rows.length - 1]?.name),
      "0006_turso_catalog_entities",
    );
  } finally {
    db.close();
  }
});

test("schema primary rejeita conflito entre número e nome de migration", async () => {
  const db = createClient({ url: ":memory:" });
  try {
    await db.execute(`
      CREATE TABLE "_turso_migrations" (
        "version" INTEGER NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )
    `);
    await db.execute({
      sql: 'INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
      args: [6, "0006_turso_catalog_show_in_recent"],
    });
    await assert.rejects(
      () => ensureTursoCatalogSchema({ clientOverride: db, catalogPrimary: true }),
      /Conflito de migration Turso: versão 6/,
    );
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

test("hikari-catalog split (v1..v6 com entidades, sem show_in_recent e sem episódios) passa readiness, schema inspect e FTS5", async () => {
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
    assert.equal(readinessLegacy.currentVersion, 6);
    assert.equal(readinessLegacy.latestVersion, LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION);
    assert.deepEqual(readinessLegacy.missingTables, []);
    assert.deepEqual(readinessLegacy.missingIndexes, []);
    assert.equal(TURSO_CATALOG_PRIMARY_REQUIRED_TABLES.length, 14);
    assert.equal(TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES.length, 26);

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
    assert.equal(inspection.existingTables.includes("catalog_character"), true);
    assert.equal(inspection.existingTables.includes("character_voice_actor"), true);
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

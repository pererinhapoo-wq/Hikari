import assert from "node:assert/strict";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import {
  getTursoEpisodesClient,
  isTursoEpisodesConfigured,
  readTursoCatalogConfig,
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  resetTursoCatalogClientForTests,
  resetTursoCatalogPrimaryClientForTests,
  resetTursoEpisodesClientForTests,
  sanitizeTursoCatalogErrorMessage,
} from "@/lib/turso-catalog";
import {
  LATEST_TURSO_EPISODES_SCHEMA_VERSION,
  TURSO_EPISODES_EXPECTED_INDEXES,
  TURSO_EPISODES_REQUIRED_TABLES,
  TURSO_EXPECTED_FTS5_TABLE_SQL,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  resetTursoCatalogReadinessCacheForTests,
  verifyTursoEpisodesReadiness,
} from "@/lib/turso-catalog-config";
import { inspectTursoCatalogSchema } from "@/lib/turso-schema.server";
import { createOfflineFourDbSchemaPlan } from "@/lib/turso-four-db-migrations.server";
import {
  buildTursoLocalAnimeById,
  getTursoAnimeSeasons,
  getTursoHomeHeroCatalogCandidates,
  getTursoHomePublicEpisodes,
  getTursoHomeRecentlyAdded,
  getTursoHomeTrendingCatalogCandidates,
  getTursoHomeTrendingCatalogCandidatesByIds,
  getTursoPaginatedPublicEpisodes,
  getTursoPublicCatalogAnimeOptions,
  getTursoPublicCatalogEpisodes,
  getTursoPublishedEpisodes,
  listTursoEpisodeSources,
  listTursoPublicCatalogAnimes,
  loadTursoCatalogIndexRows,
  resolveTursoEpisodeSourceCandidate,
} from "@/lib/turso-catalog-read.server";
import {
  runTursoCatalogRecoverySync,
  sanitizeSyncError,
  syncCatalogNeonToTurso,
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
 * Schema fiel a "hikari-catalog" split: v1..v5, SEM show_in_recent e SEM tabelas de episódios.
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
  return db;
}

/**
 * Schema fiel a "hikari-episodes" split (conforme scripts/provision-turso-split.ts):
 * - migrations v1..v4 (5 tabelas: _turso_migrations, catalog_season, catalog_episode, episode_sources, turso_sync_state)
 * - 10 índices
 * - COM thumbnail; SEM hikari_player_episode_id
 * - SEM tabela catalog_anime, SEM FK para catalog_anime, SEM FTS5
 * - COM videoUrl..videoUrl5
 */
async function createPureHikariEpisodesDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  const statements = [
    `CREATE TABLE "_turso_migrations" (
      "version" INTEGER NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE TABLE "catalog_season" (
      "animeId" TEXT NOT NULL,
      "number" INTEGER NOT NULL,
      "title" TEXT,
      "position" INTEGER NOT NULL DEFAULT 0,
      "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY ("animeId", "number")
    )`,
    `CREATE TABLE "catalog_episode" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "animeId" TEXT NOT NULL,
      "seasonNumber" INTEGER NOT NULL DEFAULT 1,
      "number" INTEGER NOT NULL,
      "title" TEXT,
      "thumbnail" TEXT,
      "duration" TEXT,
      "synopsis" TEXT,
      "videoUrl" TEXT,
      "videoUrl2" TEXT,
      "videoUrl3" TEXT,
      "videoUrl4" TEXT,
      "videoUrl5" TEXT,
      "audio" TEXT CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub')),
      "opening_start_seconds" INTEGER,
      "opening_end_seconds" INTEGER,
      "badge_lancamento" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_lancamento" IN (0, 1)),
      "badge_novo" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_novo" IN (0, 1)),
      "badge_final" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_final" IN (0, 1)),
      "published" INTEGER NOT NULL DEFAULT 1 CHECK ("published" IN (0, 1)),
      "publishedAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE ("animeId", "seasonNumber", "number")
    )`,
    `CREATE TABLE "episode_sources" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "episode_id" TEXT NOT NULL,
      "provider" TEXT NOT NULL,
      "external_id" TEXT NOT NULL DEFAULT '',
      "lang" TEXT NOT NULL DEFAULT 'sub',
      "quality" TEXT,
      "priority" INTEGER NOT NULL DEFAULT 0,
      "status" TEXT NOT NULL DEFAULT 'active',
      "fail_count" INTEGER NOT NULL DEFAULT 0,
      "last_checked_at" TEXT,
      "name_path" TEXT,
      "url_path" TEXT,
      "img_url" TEXT,
      "page_url" TEXT,
      "direct_url" TEXT,
      "resolved_at" TEXT,
      "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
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
    `CREATE INDEX "catalog_season_anime_position_idx" ON "catalog_season" ("animeId", "position")`,
    `CREATE INDEX "catalog_episode_animeId_idx" ON "catalog_episode" ("animeId")`,
    `CREATE INDEX "catalog_episode_published_recent_idx" ON "catalog_episode" ("published", "publishedAt" DESC, "createdAt" DESC)`,
    `CREATE INDEX "catalog_episode_updated_id_idx" ON "catalog_episode" ("updatedAt", "id")`,
    `CREATE INDEX "catalog_episode_pub_anime_order_idx" ON "catalog_episode" ("published", "animeId", "seasonNumber", "number")`,
    `CREATE INDEX "catalog_episode_pub_jday_anime_idx" ON "catalog_episode" ("published", julianday(COALESCE("publishedAt", "createdAt")), "animeId")`,
    `CREATE INDEX "episode_sources_ep" ON "episode_sources" ("episode_id", "priority")`,
    `CREATE INDEX "episode_sources_ep_lang_prio_idx" ON "episode_sources" ("episode_id", "lang", "priority", "created_at")`,
    `CREATE UNIQUE INDEX "episode_sources_ep_prov_lang_url_uidx" ON "episode_sources" ("episode_id", "provider", "lang", "url_path") WHERE "url_path" IS NOT NULL AND "url_path" <> ''`,
    `CREATE INDEX "episode_sources_ep_lang_status_idx" ON "episode_sources" ("episode_id", "lang", "status")`,
  ];
  for (const sql of statements) {
    await db.execute(sql);
  }
  for (const [version, name] of [
    [1, "0001_turso_public_catalog_core"],
    [2, "0002_turso_public_catalog_indexes"],
    [3, "0003_turso_catalog_additional_indexes"],
    [4, "0004_turso_episodes_thumbnail"],
  ] as const) {
    await db.execute({
      sql: `INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)`,
      args: [version, name],
    });
  }
  return db;
}

async function seedSplitFixtures(catalogDb: Client, episodesDb: Client) {
  await catalogDb.execute({
    sql: `INSERT INTO "catalog_anime" (
            "id", "title", "anilistId", "titleRomaji", "titleEnglish", "format", "status",
            "episodesCount", "year", "season", "genres", "title_norm", "search_blob",
            "hidden", "score", "popularity", "trending", "country_of_origin", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "anime-1",
      "Frieren: Beyond Journey's End",
      154587,
      "Sousou no Frieren",
      "Frieren: Beyond Journey's End",
      "TV",
      "FINISHED",
      28,
      2023,
      "FALL",
      JSON.stringify(["Adventure", "Drama", "Fantasy"]),
      "frieren beyond journeys end",
      "frieren sousou no frieren",
      0,
      91,
      1200,
      950,
      "JP",
      "2026-01-01T00:00:00.000Z",
      "2026-02-01T00:00:00.000Z",
    ],
  });
  await catalogDb.execute({
    sql: `INSERT INTO "catalog_anime" (
            "id", "title", "anilistId", "format", "status", "year", "season", "genres",
            "title_norm", "search_blob", "hidden", "score", "popularity", "trending",
            "country_of_origin", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "anime-no-ep",
      "Sem Episodios",
      999999,
      "TV",
      "NOT_YET_RELEASED",
      2027,
      "WINTER",
      JSON.stringify(["Action"]),
      "sem episodios",
      "sem episodios",
      0,
      70,
      300,
      200,
      "JP",
      "2026-01-01T00:00:00.000Z",
      "2026-02-10T00:00:00.000Z",
    ],
  });
  await catalogDb.execute({
    sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
    args: ["anime-1", "Sousou no Frieren", "sousou no frieren"],
  });

  await episodesDb.execute({
    sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
          VALUES (?, ?, ?, ?, ?)`,
    args: ["anime-1", 1, "Temporada 1", 0, "2026-01-01T00:00:00.000Z"],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "catalog_episode" (
            "id", "animeId", "seasonNumber", "number", "title", "duration", "synopsis",
            "videoUrl", "videoUrl2", "audio", "badge_lancamento", "published", "publishedAt", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "ep-1",
      "anime-1",
      1,
      1,
      "The Journey's End",
      "24m",
      "Inicio da jornada",
      "https://cdn.example.com/frieren/ep1.m3u8",
      "https://backup.example.com/frieren/ep1.m3u8",
      "sub",
      1,
      1,
      "2026-02-05T12:00:00.000Z",
      "2026-02-05T12:00:00.000Z",
      "2026-02-05T12:00:00.000Z",
    ],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "catalog_episode" (
            "id", "animeId", "seasonNumber", "number", "title", "published", "publishedAt", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "ep-draft",
      "anime-1",
      1,
      2,
      "Rascunho sem fonte",
      0,
      null,
      "2026-02-06T12:00:00.000Z",
      "2026-02-06T12:00:00.000Z",
    ],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "episode_sources" (
            "id", "episode_id", "provider", "external_id", "lang", "quality", "priority",
            "status", "url_path", "page_url", "direct_url", "created_at"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "src-1",
      "ep-1",
      "provider_a",
      "ext-1",
      "sub",
      "1080p",
      10,
      "active",
      "/frieren/1",
      "https://provider.example.com/watch/1",
      "https://stream.example.com/frieren-1.m3u8",
      "2026-02-05T12:01:00.000Z",
    ],
  });
}

test("readTursoEpisodesConfig exige exclusivamente TURSO_EPISODES_* sem fallback", () => {
  const otherEnv = {
    TURSO_DATABASE_URL: "libsql://legacy.turso.io",
    TURSO_AUTH_TOKEN: "legacy-token",
    TURSO_CATALOG_DATABASE_URL: "libsql://old-catalog.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "old-catalog-token",
    TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://hikari-catalog.turso.io",
    TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "primary-token",
  };
  const missing = readTursoEpisodesConfig(otherEnv);
  assert.equal(missing.configured, false);
  assert.equal(missing.reason, "missing_both");
  assert.equal(isTursoEpisodesConfigured(otherEnv), false);

  const missingToken = readTursoEpisodesConfig({
    ...otherEnv,
    TURSO_EPISODES_DATABASE_URL: "libsql://hikari-episodes.turso.io",
  });
  assert.equal(missingToken.configured, false);
  assert.equal(missingToken.reason, "missing_token");

  const valid = readTursoEpisodesConfig({
    ...otherEnv,
    TURSO_EPISODES_DATABASE_URL: "libsql://hikari-episodes.turso.io",
    TURSO_EPISODES_AUTH_TOKEN: "episodes-secret-token",
  });
  assert.equal(valid.configured, true);
  assert.equal(valid.url, "libsql://hikari-episodes.turso.io");
  assert.equal(valid.authToken, "episodes-secret-token");

  // Legado e hikari-catalog nunca fazem fallback para TURSO_EPISODES_*
  const onlyEpisodesEnv = {
    TURSO_EPISODES_DATABASE_URL: "libsql://hikari-episodes.turso.io",
    TURSO_EPISODES_AUTH_TOKEN: "episodes-secret-token",
  };
  assert.equal(readTursoCatalogConfig(onlyEpisodesEnv).configured, false);
  assert.equal(readTursoCatalogPrimaryConfig(onlyEpisodesEnv).configured, false);
});

test("sanitizeTursoCatalogErrorMessage e sanitizeSyncError redigem credenciais de hikari-episodes", () => {
  const episodesUrl = "libsql://hikari-episodes-secret.turso.io";
  const episodesToken = "super-secret-episodes-token-456";
  const err = new Error(`Failed connecting to ${episodesUrl} with ${episodesToken}`);

  const sanitized = sanitizeTursoCatalogErrorMessage(err, {
    url: episodesUrl,
    authToken: episodesToken,
  });
  assert.ok(!sanitized.errorMessage.includes("hikari-episodes-secret.turso.io"));
  assert.ok(!sanitized.errorMessage.includes(episodesToken));

  const syncSanitized = sanitizeSyncError(err, {
    TURSO_EPISODES_DATABASE_URL: episodesUrl,
    TURSO_EPISODES_AUTH_TOKEN: episodesToken,
  });
  assert.ok(!syncSanitized.includes("hikari-episodes-secret.turso.io"));
  assert.ok(!syncSanitized.includes(episodesToken));
});

test("singleton de hikari-episodes é isolado do legado e do hikari-catalog", () => {
  resetTursoCatalogClientForTests();
  resetTursoCatalogPrimaryClientForTests();
  resetTursoEpisodesClientForTests();

  const prevUrl = process.env.TURSO_EPISODES_DATABASE_URL;
  const prevTok = process.env.TURSO_EPISODES_AUTH_TOKEN;
  process.env.TURSO_EPISODES_DATABASE_URL = "http://127.0.0.1:9998";
  process.env.TURSO_EPISODES_AUTH_TOKEN = "tok-episodes";
  try {
    const c1 = getTursoEpisodesClient();
    const c2 = getTursoEpisodesClient();
    assert.ok(c1);
    assert.strictEqual(c1, c2);
    assert.equal(
      (globalThis as Record<string, unknown>).__hikariTursoCatalogClientEntry__,
      undefined,
    );
    assert.equal(
      (globalThis as Record<string, unknown>).__hikariTursoCatalogPrimaryClientEntry__,
      undefined,
    );
    assert.ok(
      (globalThis as Record<string, unknown>).__hikariTursoEpisodesClientEntry__,
    );
    c1.close();
  } finally {
    resetTursoEpisodesClientForTests();
    if (prevUrl === undefined) delete process.env.TURSO_EPISODES_DATABASE_URL;
    else process.env.TURSO_EPISODES_DATABASE_URL = prevUrl;
    if (prevTok === undefined) delete process.env.TURSO_EPISODES_AUTH_TOKEN;
    else process.env.TURSO_EPISODES_AUTH_TOKEN = prevTok;
  }
});

test("plano offline aplica migration incremental da thumbnail somente em hikari-episodes", () => {
  const plan = createOfflineFourDbSchemaPlan();
  const thumbnailMigration = plan.episodes.find((migration) => migration.version === 4);
  assert.equal(thumbnailMigration?.name, "0004_turso_episodes_thumbnail");
  assert.deepEqual(thumbnailMigration?.statements, ['ALTER TABLE "catalog_episode" ADD COLUMN "thumbnail" TEXT']);
  assert.equal(plan.catalog.some((migration) => migration.name === "0004_turso_episodes_thumbnail"), false);
});
test("hikari-episodes split (v1..v4, com thumbnail e sem hikari_player_episode_id/catalog_anime/FTS5) passa readiness e schema inspect", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const episodesDb = await createPureHikariEpisodesDb();
  try {
    const readiness = await verifyTursoEpisodesReadiness({
      clientOverride: episodesDb,
      bypassCache: true,
    });
    assert.equal(readiness.ready, true);
    assert.equal(readiness.currentVersion, 4);
    assert.equal(readiness.latestVersion, LATEST_TURSO_EPISODES_SCHEMA_VERSION);
    assert.deepEqual(readiness.missingTables, []);
    assert.deepEqual(readiness.missingIndexes, []);
    assert.deepEqual(readiness.pendingMigrations, []);
    assert.equal(TURSO_EPISODES_REQUIRED_TABLES.length, 5);
    assert.equal(TURSO_EPISODES_EXPECTED_INDEXES.length, 10);

    const inspection = await inspectTursoCatalogSchema({
      clientOverride: episodesDb,
      episodesSplit: true,
    });
    assert.equal(inspection.schemaValid, true);
    assert.deepEqual(inspection.missingTables, []);
    assert.deepEqual(inspection.missingIndexes, []);
    assert.deepEqual(inspection.pendingMigrations, []);
    assert.equal(inspection.counts.catalog_anime, 0);
    assert.equal(inspection.counts.catalog_episode, 0);
  } finally {
    episodesDb.close();
  }
});

test("leituras de episódios e consultas anteriormente mistas funcionam em modo split sem JOIN entre bancos", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  try {
    await seedSplitFixtures(catalogDb, episodesDb);

    const opts = {
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
    };

    const indexRows = await loadTursoCatalogIndexRows(opts);
    assert.equal(indexRows.length, 2);
    assert.equal(indexRows.find((r) => r.id === "anime-1")?.hasEpisode, true);
    assert.equal(indexRows.find((r) => r.id === "anime-no-ep")?.hasEpisode, false);

    const onlyWithEp = await listTursoPublicCatalogAnimes({ onlyWithEpisodes: true }, opts);
    assert.equal(onlyWithEp.items.length, 1);
    assert.equal(onlyWithEp.items[0]?.id, "anime-1");

    const localAnime = await buildTursoLocalAnimeById("anime-1", opts);
    assert.ok(localAnime);
    assert.equal(localAnime.id, "anime-1");
    assert.equal(localAnime.seasons.length, 1);
    assert.equal(localAnime.seasons[0]?.episodes.length, 1);
    assert.equal(localAnime.seasons[0]?.episodes[0]?.id, "ep-1");
    assert.equal(
      localAnime.seasons[0]?.episodes[0]?.videoUrl,
      "https://cdn.example.com/frieren/ep1.m3u8",
    );
    assert.equal(localAnime.seasons[0]?.episodes[0]?.thumbnail, undefined);

    const seasons = await getTursoAnimeSeasons("anime-1", opts);
    assert.equal(seasons.length, 1);
    assert.equal(seasons[0]?.title, "Temporada 1");

    const published = await getTursoPublishedEpisodes("anime-1", opts);
    assert.equal(published.animeId, "anime-1");
    assert.equal(published.seasons.length, 1);
    assert.equal(published.episodes.length, 1);
    assert.equal(published.episodes[0]?.id, "ep-1");
    assert.equal(published.episodes[0]?.thumbnail, null);
    assert.equal(published.episodes[0]?.hikariPlayerEpisodeId, null);

    const publicCatalogEps = await getTursoPublicCatalogEpisodes({ limit: 10 }, opts);
    assert.equal(publicCatalogEps.status, "success");
    assert.equal(publicCatalogEps.episodes.length, 1);
    assert.equal(publicCatalogEps.episodes[0]?.seasonTitle, "Temporada 1");
    assert.equal(publicCatalogEps.episodes[0]?.thumbnail, null);
    assert.equal(publicCatalogEps.episodes[0]?.hikariPlayerEpisodeId, null);

    const paginatedByAlias = await getTursoPaginatedPublicEpisodes(
      { q: "sousou", page: 1, pageSize: 10 },
      opts,
    );
    assert.equal(paginatedByAlias.status, "success");
    assert.equal(paginatedByAlias.episodes.length, 1);
    assert.equal(paginatedByAlias.episodes[0]?.id, "ep-1");
    assert.equal(
      paginatedByAlias.episodes[0]?.animeTitle,
      "Frieren: Beyond Journey's End",
    );
    assert.equal(paginatedByAlias.episodes[0]?.hikariPlayerEpisodeId, null);

    const animeOptions = await getTursoPublicCatalogAnimeOptions(opts);
    assert.equal(animeOptions.length, 1);
    assert.equal(animeOptions[0]?.id, "anime-1");

    const recentlyAdded = await getTursoHomeRecentlyAdded(opts);
    assert.equal(recentlyAdded.status, "success");
    assert.equal(recentlyAdded.items.length, 1);
    assert.equal(recentlyAdded.items[0]?.id, "anime-1");

    const homeEps = await getTursoHomePublicEpisodes({ limit: 10 }, opts);
    assert.equal(homeEps.status, "success");
    assert.equal(homeEps.episodes.length, 1);
    assert.equal(homeEps.episodes[0]?.animeId, "anime-1");
    assert.equal(homeEps.episodes[0]?.hikariPlayerEpisodeId, null);

    const sources = await listTursoEpisodeSources("ep-1", { lang: "sub" }, opts);
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.provider, "provider_a");

    const resolvedSource = await resolveTursoEpisodeSourceCandidate("ep-1", opts);
    assert.equal(resolvedSource.eligible, true);
    assert.ok(resolvedSource.primary);
    assert.equal(resolvedSource.primary.id, "src-1");

    const trendingCandidates = await getTursoHomeTrendingCatalogCandidates(
      {
        currentSeason: "FALL",
        currentYear: 2023,
        nowMs: Date.parse("2026-02-06T00:00:00.000Z"),
      },
      opts,
    );
    assert.ok(trendingCandidates.some((c) => c.id === "anime-1"));

    const trendingByIds = await getTursoHomeTrendingCatalogCandidatesByIds(
      ["anime-1"],
      opts,
    );
    assert.equal(trendingByIds.length, 1);
    assert.equal(trendingByIds[0]?.id, "anime-1");

    const heroCandidates = await getTursoHomeHeroCatalogCandidates(
      { targetIds: ["anime-1"] },
      opts,
    );
    assert.equal(heroCandidates.length, 1);
    assert.equal(heroCandidates[0]?.id, "anime-1");
  } finally {
    catalogDb.close();
    episodesDb.close();
  }
});

test("syncCatalogNeonToTurso bloqueia sem fallback quando TURSO_EPISODES_* está ausente", async () => {
  const result = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    entities: ["catalog_episode"],
    redisClient: createFakeRedis(),
    envOverride: {
      TURSO_CATALOG_SYNC_ENABLED: "true",
      TURSO_EPISODES_SPLIT_ENABLED: "true",
      TURSO_CATALOG_DATABASE_URL: "libsql://old-legacy.turso.io",
      TURSO_CATALOG_AUTH_TOKEN: "old-legacy-token",
      TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://hikari-catalog.turso.io",
      TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "primary-token",
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.blocked, true);
  assert.equal(result.reason, "turso_unconfigured");
});

test("syncCatalogNeonToTurso grava season/episode/source em hikari-episodes com thumbnail nullable, preserva videoUrl..videoUrl5 e executa delete split e recovery", async () => {
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  try {
    // Pré-insere órfãos para testar reconcileDeletes split
    await episodesDb.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
            VALUES (?, ?, ?, ?, ?)`,
      args: ["orphan-anime", 1, "Orphan S1", 0, "2026-01-01T00:00:00.000Z"],
    });
    await episodesDb.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "published", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: ["orphan-ep", "orphan-anime", 1, 1, 1, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
    });
    await episodesDb.execute({
      sql: `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "status")
            VALUES (?, ?, ?, ?, ?)`,
      args: ["orphan-src", "orphan-ep", "old", "sub", "active"],
    });

    const neonAnimeRow = {
      id: "solo-1",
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
      search_blob: "solo leveling",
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
    const neonSeasonRow = {
      animeId: "solo-1",
      number: 1,
      title: "Season 1",
      position: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    let neonThumbnail = "https://neon-core.example.com/thumb-v1.jpg";
    let neonHikariId = "hikari-core-ep-v1";
    const makeNeonEpRow = () => ({
      id: "solo-ep-1",
      animeId: "solo-1",
      seasonNumber: 1,
      number: 1,
      title: "I'm Used to It",
      thumbnail: neonThumbnail,
      duration: "24m",
      synopsis: "Jinwoo entra na dungeon.",
      videoUrl: "https://cdn.example.com/solo/1.m3u8",
      videoUrl2: "https://cdn2.example.com/solo/1.m3u8",
      videoUrl3: "https://cdn3.example.com/solo/1.m3u8",
      videoUrl4: "https://cdn4.example.com/solo/1.m3u8",
      videoUrl5: "https://cdn5.example.com/solo/1.m3u8",
      hikari_player_episode_id: neonHikariId,
      audio: "sub",
      opening_start_seconds: 90,
      opening_end_seconds: 180,
      badge_lancamento: true,
      badge_novo: false,
      badge_final: false,
      published: true,
      publishedAt: "2026-03-01T10:00:00.000Z",
      createdAt: "2026-03-01T10:00:00.000Z",
      updatedAt: "2026-03-01T10:00:00.000Z",
    });
    const neonSourceRow = {
      id: "solo-src-1",
      episode_id: "solo-ep-1",
      provider: "provider_x",
      external_id: "px-1",
      lang: "sub",
      quality: "1080p",
      priority: 1,
      status: "active",
      fail_count: 0,
      last_checked_at: null,
      name_path: "solo",
      url_path: "/solo/1",
      img_url: null,
      page_url: "https://provider.example.com/solo/1",
      direct_url: "https://stream.example.com/solo/1.m3u8",
      resolved_at: "2026-03-01T10:00:00.000Z",
      created_at: "2026-03-01T10:00:00.000Z",
      __anime_id: "solo-1",
      sync_cursor_ts: "2026-03-01T10:00:00.000Z",
    };

    const fakeNeonSql = {
      async query<T>(sql: string): Promise<T[]> {
        if (sql.includes('FROM "catalog_anime"')) return [neonAnimeRow] as unknown as T[];
        if (sql.includes('FROM "catalog_season"')) return [neonSeasonRow] as unknown as T[];
        if (sql.includes('FROM "episode_sources"')) return [neonSourceRow] as unknown as T[];
        if (sql.includes('FROM "catalog_episode"')) return [makeNeonEpRow()] as unknown as T[];
        return [];
      },
    };

    const redis = createFakeRedis();
    const firstRun = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      entities: ["catalog_anime", "catalog_season", "catalog_episode", "episode_sources"],
      reconcileDeletes: true,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      neonSql: fakeNeonSql as unknown as Parameters<typeof syncCatalogNeonToTurso>[0]["neonSql"],
      redisClient: redis,
      envOverride: { TURSO_CATALOG_SYNC_ENABLED: "true" },
    });
    assert.equal(firstRun.ok, true, `first sync failed: ${firstRun.errors.join(" | ")}`);

    // Confirma que videoUrl..videoUrl5 foram gravados e órfãos removidos em hikari-episodes
    const epRows = await episodesDb.execute(`SELECT * FROM "catalog_episode" ORDER BY "id" ASC`);
    assert.equal(epRows.rows.length, 1);
    assert.equal(String(epRows.rows[0]?.id), "solo-ep-1");
    assert.equal(String(epRows.rows[0]?.videoUrl), "https://cdn.example.com/solo/1.m3u8");
    assert.equal(String(epRows.rows[0]?.videoUrl5), "https://cdn5.example.com/solo/1.m3u8");
    assert.equal("thumbnail" in (epRows.rows[0] as Record<string, unknown>), true);
    assert.equal(epRows.rows[0]?.thumbnail, null);
    assert.equal(
      "hikari_player_episode_id" in (epRows.rows[0] as Record<string, unknown>),
      false,
    );

    const srcRows = await episodesDb.execute(`SELECT "id" FROM "episode_sources" ORDER BY "id" ASC`);
    assert.deepEqual(
      srcRows.rows.map((r) => String(r.id)),
      ["solo-src-1"],
    );

    const seasonRows = await episodesDb.execute(`SELECT "animeId", "number" FROM "catalog_season"`);
    assert.equal(seasonRows.rows.length, 1);
    assert.equal(String(seasonRows.rows[0]?.animeId), "solo-1");

    // Alteração exclusiva em thumbnail / hikari_player_episode_id no Neon NÃO deve gerar update em hikari-episodes
    neonThumbnail = "https://neon-core.example.com/thumb-v2.jpg";
    neonHikariId = "hikari-core-ep-v2";
    const secondRun = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      entities: ["catalog_episode"],
      resetCursor: true,
      reconcileDeletes: false,
      reconcileUpdates: false,
      episodesClientOverride: episodesDb,
      neonSql: fakeNeonSql as unknown as Parameters<typeof syncCatalogNeonToTurso>[0]["neonSql"],
      redisClient: redis,
      envOverride: { TURSO_CATALOG_SYNC_ENABLED: "true" },
    });
    assert.equal(secondRun.ok, true, `second sync failed: ${secondRun.errors.join(" | ")}`);
    assert.equal(secondRun.entities.catalog_episode.inserted, 0);
    assert.equal(secondRun.entities.catalog_episode.updated, 0);
    assert.equal(secondRun.entities.catalog_episode.skipped, 1);

    // Recovery enxerga estado pendente gravado em hikari-episodes
    await episodesDb.execute({
      sql: `INSERT OR REPLACE INTO "turso_sync_state" ("entity", "status", "cursor_id", "updated_at")
            VALUES (?, ?, ?, ?)`,
      args: ["catalog_episode", "partial", "solo-ep-1", "2026-03-01T11:00:00.000Z"],
    });
    const recoveryCheck = await runTursoCatalogRecoverySync({
      syncOptions: {
        allowExecutionForTest: true,
        entities: ["catalog_episode"],
        catalogClientOverride: catalogDb,
        episodesClientOverride: episodesDb,
        neonSql: fakeNeonSql as unknown as Parameters<typeof syncCatalogNeonToTurso>[0]["neonSql"],
        redisClient: redis,
        envOverride: { TURSO_CATALOG_SYNC_ENABLED: "true" },
      },
    });
    assert.equal(recoveryCheck.triggered, true);
    assert.equal(recoveryCheck.ok, true);
  } finally {
    catalogDb.close();
    episodesDb.close();
  }
});

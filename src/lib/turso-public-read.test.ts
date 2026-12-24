import assert from "node:assert/strict";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import {
  getTursoCatalogClient,
  getTursoCatalogPrimaryClient,
  getTursoEpisodesClient,
  getTursoPublicReadClient,
  isTursoPublicReadConfigured,
  readTursoCatalogConfig,
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  readTursoPublicReadConfig,
  resetTursoCatalogClientForTests,
  resetTursoCatalogPrimaryClientForTests,
  resetTursoEpisodesClientForTests,
  resetTursoPublicReadClientForTests,
  sanitizeTursoCatalogErrorMessage,
} from "@/lib/turso-catalog";
import {
  LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION,
  TURSO_EXPECTED_FTS5_TABLE_SQL,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  TURSO_PUBLIC_READ_EXPECTED_INDEXES,
  TURSO_PUBLIC_READ_REQUIRED_TABLES,
  resetTursoCatalogReadinessCacheForTests,
  verifyTursoPublicReadReadiness,
} from "@/lib/turso-catalog-config";
import {
  PUBLIC_READ_FORBIDDEN_COLUMNS,
  findPublicAnimeAliasesByExternalId,
  getPublicAnimeProjectionById,
  getPublicAnimeProjectionsByIds,
  getPublicEpisodeProjectionById,
  getPublicEpisodeProjectionsByAnime,
  getPublicRecentEpisodesComposed,
  inspectTursoPublicReadSchema,
  listPublicAnimeProjections,
  listRecentPublicEpisodeProjections,
  reconcilePublicReadProjections,
  refreshPublicReadProjectionsForIds,
  resolvePublicAnimeAliasProjection,
  verifyPublicReadProjectionConsistency,
} from "@/lib/turso-public-read.server";
import {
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
 * Schema fiel a "hikari-episodes" split: v1..v3, SEM thumbnail/hikari_player_episode_id, COM videoUrl..videoUrl5.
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
  ] as const) {
    await db.execute({
      sql: `INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)`,
      args: [version, name],
    });
  }
  return db;
}

/**
 * Schema fiel a "hikari-public-read" split (conforme scripts/provision-turso-split.ts):
 * - migration v1 (0001_public_read_projection)
 * - 4 tabelas (_turso_migrations + 3 projeções), 11 índices
 * - SEM URLs de vídeo, SEM thumbnail, SEM hikari_player_episode_id, SEM show_in_recent
 * - SEM turso_sync_state e SEM tabelas proprietárias
 */
async function createPureHikariPublicReadDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  const statements = [
    `CREATE TABLE "_turso_migrations" (
      "version" INTEGER NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE TABLE "public_anime_projection" (
      "anime_id" TEXT NOT NULL PRIMARY KEY,
      "title" TEXT NOT NULL,
      "title_romaji" TEXT,
      "title_english" TEXT,
      "title_native" TEXT,
      "cover" TEXT,
      "banner" TEXT,
      "synopsis" TEXT,
      "format" TEXT,
      "status" TEXT,
      "episodes_count" INTEGER,
      "year" INTEGER,
      "season" TEXT,
      "genres" TEXT NOT NULL DEFAULT '[]',
      "score" REAL,
      "popularity" INTEGER,
      "trending" INTEGER,
      "hidden" INTEGER NOT NULL DEFAULT 0 CHECK ("hidden" IN (0, 1)),
      "archived_at" TEXT,
      "country_of_origin" TEXT,
      "duplicate_of_id" TEXT,
      "published_episode_count" INTEGER NOT NULL DEFAULT 0,
      "first_episode_published_at" TEXT,
      "latest_episode_published_at" TEXT,
      "updated_at" TEXT
    )`,
    `CREATE INDEX "public_anime_projection_popularity_idx"
      ON "public_anime_projection" ("hidden", "archived_at", "popularity" DESC)`,
    `CREATE INDEX "public_anime_projection_trending_idx"
      ON "public_anime_projection" ("hidden", "archived_at", "trending" DESC)`,
    `CREATE INDEX "public_anime_projection_season_year_idx"
      ON "public_anime_projection" ("season", "year")`,
    `CREATE INDEX "public_anime_projection_updated_idx"
      ON "public_anime_projection" ("updated_at" DESC)`,
    `CREATE TABLE "public_episode_projection" (
      "episode_id" TEXT NOT NULL PRIMARY KEY,
      "anime_id" TEXT NOT NULL,
      "season_number" INTEGER NOT NULL DEFAULT 1,
      "episode_number" INTEGER NOT NULL,
      "title" TEXT,
      "audio" TEXT CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub')),
      "published" INTEGER NOT NULL DEFAULT 1 CHECK ("published" IN (0, 1)),
      "published_at" TEXT,
      "badge_lancamento" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_lancamento" IN (0, 1)),
      "badge_novo" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_novo" IN (0, 1)),
      "badge_final" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_final" IN (0, 1)),
      "source_count" INTEGER NOT NULL DEFAULT 0,
      "has_playable_source" INTEGER NOT NULL DEFAULT 0 CHECK ("has_playable_source" IN (0, 1)),
      "updated_at" TEXT
    )`,
    `CREATE INDEX "public_episode_projection_anime_order_idx"
      ON "public_episode_projection" ("anime_id", "published", "season_number", "episode_number")`,
    `CREATE INDEX "public_episode_projection_recent_idx"
      ON "public_episode_projection" ("published", "published_at" DESC)`,
    `CREATE INDEX "public_episode_projection_playable_idx"
      ON "public_episode_projection" ("published", "has_playable_source", "published_at" DESC)`,
    `CREATE TABLE "public_anime_alias_projection" (
      "old_id" TEXT NOT NULL PRIMARY KEY,
      "current_id" TEXT,
      "anilist_id" INTEGER,
      "mal_id" INTEGER,
      "kitsu_id" INTEGER,
      "title_norm" TEXT,
      "format" TEXT,
      "year" INTEGER,
      "is_dubbed" INTEGER NOT NULL DEFAULT 0 CHECK ("is_dubbed" IN (0, 1))
    )`,
    `CREATE INDEX "public_anime_alias_projection_current_idx"
      ON "public_anime_alias_projection" ("current_id")`,
    `CREATE INDEX "public_anime_alias_projection_anilist_idx"
      ON "public_anime_alias_projection" ("anilist_id", "is_dubbed")`,
    `CREATE INDEX "public_anime_alias_projection_mal_idx"
      ON "public_anime_alias_projection" ("mal_id", "is_dubbed")`,
    `CREATE INDEX "public_anime_alias_projection_kitsu_idx"
      ON "public_anime_alias_projection" ("kitsu_id", "is_dubbed")`,
  ];
  for (const sql of statements) {
    await db.execute(sql);
  }
  await db.execute({
    sql: `INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)`,
    args: [1, "0001_public_read_projection"],
  });
  return db;
}

async function seedOwnerFixtures(catalogDb: Client, episodesDb: Client) {
  await catalogDb.execute({
    sql: `INSERT INTO "catalog_anime" (
            "id", "title", "anilistId", "malId", "titleRomaji", "titleEnglish", "format", "status",
            "episodesCount", "year", "season", "genres", "title_norm", "search_blob",
            "hidden", "score", "popularity", "trending", "country_of_origin", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "anime-1",
      "Frieren: Beyond Journey's End",
      154587,
      52991,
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
            "id", "title", "anilistId", "malId", "format", "status",
            "episodesCount", "year", "season", "genres", "title_norm", "search_blob",
            "hidden", "score", "popularity", "trending", "country_of_origin", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "anime-2",
      "DanDaDan",
      171018,
      57334,
      "TV",
      "RELEASING",
      12,
      2024,
      "FALL",
      JSON.stringify(["Action", "Supernatural"]),
      "dandadan",
      "dandadan",
      0,
      86,
      900,
      1100,
      "JP",
      "2026-01-05T00:00:00.000Z",
      "2026-02-10T00:00:00.000Z",
    ],
  });
  await catalogDb.execute({
    sql: `INSERT INTO "catalog_anime" (
            "id", "title", "format", "status", "year", "season", "genres",
            "hidden", "popularity", "trending", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "anime-hidden",
      "Hidden Anime",
      "OVA",
      "FINISHED",
      2022,
      "SPRING",
      JSON.stringify([]),
      1,
      50,
      10,
      "2026-01-02T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    ],
  });

  await catalogDb.execute({
    sql: `INSERT INTO "catalog_anime_id_alias" (
            "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm", "format", "year", "is_dubbed"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "old-frieren",
      "anime-1",
      154587,
      52991,
      46474,
      "frieren",
      "TV",
      2023,
      0,
    ],
  });

  // Episódios em hikari-episodes
  await episodesDb.execute({
    sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES (?, ?, ?, ?)`,
    args: ["anime-1", 1, "Season 1", 0],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "catalog_episode" (
            "id", "animeId", "seasonNumber", "number", "title", "audio",
            "videoUrl", "videoUrl2", "badge_lancamento", "badge_novo", "badge_final",
            "published", "publishedAt", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "ep-1",
      "anime-1",
      1,
      1,
      "The Journey's End",
      "sub",
      "https://cdn.example.com/frieren/1.m3u8",
      "https://cdn2.example.com/frieren/1.m3u8",
      1,
      0,
      0,
      1,
      "2026-02-01T10:00:00.000Z",
      "2026-02-01T09:00:00.000Z",
      "2026-02-01T10:00:00.000Z",
    ],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "catalog_episode" (
            "id", "animeId", "seasonNumber", "number", "title", "audio",
            "videoUrl", "badge_lancamento", "badge_novo", "badge_final",
            "published", "publishedAt", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "ep-2",
      "anime-1",
      1,
      2,
      "It Didn't Have to Be Magic",
      "dub",
      null, // reproduzível via episode_sources ativo abaixo
      0,
      1,
      0,
      1,
      "2026-02-08T10:00:00.000Z",
      "2026-02-08T09:00:00.000Z",
      "2026-02-08T10:00:00.000Z",
    ],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "catalog_episode" (
            "id", "animeId", "seasonNumber", "number", "title", "audio",
            "videoUrl", "published", "publishedAt", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "ep-draft",
      "anime-1",
      1,
      3,
      "Unpublished Draft",
      "sub",
      null,
      0,
      "2026-02-15T10:00:00.000Z",
      "2026-02-15T09:00:00.000Z",
      "2026-02-15T10:00:00.000Z",
    ],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "catalog_episode" (
            "id", "animeId", "seasonNumber", "number", "title", "audio",
            "videoUrl", "published", "publishedAt", "createdAt", "updatedAt"
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "ep-dandadan-unplayable",
      "anime-2",
      1,
      1,
      "That's How Love Starts",
      "sub",
      null,
      1,
      "2026-02-12T10:00:00.000Z",
      "2026-02-12T09:00:00.000Z",
      "2026-02-12T10:00:00.000Z",
    ],
  });

  // Fontes em hikari-episodes
  await episodesDb.execute({
    sql: `INSERT INTO "episode_sources" (
            "id", "episode_id", "provider", "lang", "status", "direct_url"
          ) VALUES (?, ?, ?, ?, ?, ?)`,
    args: [
      "src-ep2-active",
      "ep-2",
      "provider_a",
      "dub",
      "active",
      "https://stream.example.com/frieren/2.m3u8",
    ],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "episode_sources" (
            "id", "episode_id", "provider", "lang", "status", "direct_url"
          ) VALUES (?, ?, ?, ?, ?, ?)`,
    args: [
      "src-ep2-dead",
      "ep-2",
      "provider_b",
      "dub",
      "disabled",
      "https://dead.example.com/frieren/2.m3u8",
    ],
  });
}

test("readTursoPublicReadConfig usa exclusivamente TURSO_PUBLIC_READ_* sem fallback para legado, catalog ou episodes", () => {
  const onlyOthers = {
    TURSO_CATALOG_DATABASE_URL: "libsql://legacy.turso.io",
    TURSO_CATALOG_AUTH_TOKEN: "legacy-token",
    TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://primary.turso.io",
    TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "primary-token",
    TURSO_EPISODES_DATABASE_URL: "libsql://episodes.turso.io",
    TURSO_EPISODES_AUTH_TOKEN: "episodes-token",
  };
  const cfgMissing = readTursoPublicReadConfig(onlyOthers);
  assert.equal(cfgMissing.configured, false);
  assert.equal(cfgMissing.reason, "missing_both");
  assert.equal(isTursoPublicReadConfigured(onlyOthers), false);

  const onlyPublicRead = {
    TURSO_PUBLIC_READ_DATABASE_URL: "libsql://hikari-public-read.turso.io",
    TURSO_PUBLIC_READ_AUTH_TOKEN: "public-read-secret-token",
  };
  const cfgOk = readTursoPublicReadConfig(onlyPublicRead);
  assert.equal(cfgOk.configured, true);
  assert.equal(cfgOk.url, "libsql://hikari-public-read.turso.io");
  assert.equal(isTursoPublicReadConfigured(onlyPublicRead), true);

  // Os outros bancos não fazem fallback para TURSO_PUBLIC_READ_*
  assert.equal(readTursoCatalogConfig(onlyPublicRead).configured, false);
  assert.equal(readTursoCatalogPrimaryConfig(onlyPublicRead).configured, false);
  assert.equal(readTursoEpisodesConfig(onlyPublicRead).configured, false);

  const partialUrlOnly = readTursoPublicReadConfig({
    TURSO_PUBLIC_READ_DATABASE_URL: "libsql://hikari-public-read.turso.io",
  });
  assert.equal(partialUrlOnly.configured, false);
  assert.equal(partialUrlOnly.reason, "missing_token");
});

test("sanitizeTursoCatalogErrorMessage e sanitizeSyncError redigem credenciais TURSO_PUBLIC_READ_*", () => {
  const pubUrl = "libsql://secret-public-read-db.turso.io";
  const pubToken = "eyJ.secret.public-read.token";
  const rawErr = new Error(`Falha ao conectar em ${pubUrl} com bearer ${pubToken}`);

  const sanitizedCatalog = sanitizeTursoCatalogErrorMessage(rawErr, {
    url: pubUrl,
    authToken: pubToken,
  }).errorMessage;
  assert.equal(sanitizedCatalog.includes(pubUrl), false);
  assert.equal(sanitizedCatalog.includes(pubToken), false);

  const sanitizedSync = sanitizeSyncError(rawErr, {
    TURSO_PUBLIC_READ_DATABASE_URL: pubUrl,
    TURSO_PUBLIC_READ_AUTH_TOKEN: pubToken,
  });
  assert.equal(sanitizedSync.includes(pubUrl), false);
  assert.equal(sanitizedSync.includes(pubToken), false);
});

test("singleton de hikari-public-read é completamente isolado dos outros 3 singletons", () => {
  const keys = [
    "TURSO_CATALOG_DATABASE_URL",
    "TURSO_CATALOG_AUTH_TOKEN",
    "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
    "TURSO_EPISODES_DATABASE_URL",
    "TURSO_EPISODES_AUTH_TOKEN",
    "TURSO_PUBLIC_READ_DATABASE_URL",
    "TURSO_PUBLIC_READ_AUTH_TOKEN",
  ] as const;
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) saved[k] = process.env[k];

  try {
    resetTursoCatalogClientForTests();
    resetTursoCatalogPrimaryClientForTests();
    resetTursoEpisodesClientForTests();
    resetTursoPublicReadClientForTests();

    process.env.TURSO_CATALOG_DATABASE_URL = "https://legacy-iso.turso.io";
    process.env.TURSO_CATALOG_AUTH_TOKEN = "legacy-iso-tok";
    process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL = "https://primary-iso.turso.io";
    process.env.TURSO_CATALOG_PRIMARY_AUTH_TOKEN = "primary-iso-tok";
    process.env.TURSO_EPISODES_DATABASE_URL = "https://episodes-iso.turso.io";
    process.env.TURSO_EPISODES_AUTH_TOKEN = "episodes-iso-tok";
    process.env.TURSO_PUBLIC_READ_DATABASE_URL = "https://public-read-iso.turso.io";
    process.env.TURSO_PUBLIC_READ_AUTH_TOKEN = "public-read-iso-tok";

    const legacy = getTursoCatalogClient();
    const primary = getTursoCatalogPrimaryClient();
    const episodes = getTursoEpisodesClient();
    const publicRead = getTursoPublicReadClient();
    const publicReadAgain = getTursoPublicReadClient();

    assert.ok(publicRead);
    assert.equal(publicRead, publicReadAgain);
    assert.notEqual(publicRead, legacy);
    assert.notEqual(publicRead, primary);
    assert.notEqual(publicRead, episodes);

    resetTursoPublicReadClientForTests();
    assert.equal(getTursoCatalogClient(), legacy);
    assert.equal(getTursoCatalogPrimaryClient(), primary);
    assert.equal(getTursoEpisodesClient(), episodes);
    assert.notEqual(getTursoPublicReadClient(), publicRead);
  } finally {
    resetTursoCatalogClientForTests();
    resetTursoCatalogPrimaryClientForTests();
    resetTursoEpisodesClientForTests();
    resetTursoPublicReadClientForTests();
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("schema v1 puro de hikari-public-read passa readiness e não possui colunas proibidas nem tabelas proprietárias", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const publicReadDb = await createPureHikariPublicReadDb();
  try {
    const inspection = await inspectTursoPublicReadSchema({
      publicReadClientOverride: publicReadDb,
    });
    assert.equal(inspection.readiness.ready, true);
    assert.equal(
      inspection.readiness.schemaVersion,
      LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION,
    );
    assert.deepEqual(inspection.readiness.missingTables, []);
    assert.deepEqual(inspection.readiness.missingIndexes, []);
    assert.equal(TURSO_PUBLIC_READ_REQUIRED_TABLES.length, 4);
    assert.equal(TURSO_PUBLIC_READ_EXPECTED_INDEXES.length, 11);

    const tablesRes = await publicReadDb.execute(
      `SELECT "name" FROM sqlite_master WHERE "type" = 'table' ORDER BY "name" ASC`,
    );
    const tableNames = tablesRes.rows.map((r) => String(r.name));
    assert.deepEqual(tableNames, [
      "_turso_migrations",
      "public_anime_alias_projection",
      "public_anime_projection",
      "public_episode_projection",
    ]);
    assert.equal(tableNames.includes("turso_sync_state"), false);
    assert.equal(tableNames.includes("catalog_anime"), false);
    assert.equal(tableNames.includes("catalog_episode"), false);
    assert.equal(tableNames.includes("episode_sources"), false);

    // Nenhuma tabela de projeção pode ter colunas proibidas
    const forbiddenSet = new Set<string>(PUBLIC_READ_FORBIDDEN_COLUMNS);
    for (const table of [
      "public_anime_projection",
      "public_episode_projection",
      "public_anime_alias_projection",
    ]) {
      const colsRes = await publicReadDb.execute(`PRAGMA table_info("${table}")`);
      for (const row of colsRes.rows) {
        const colName = String(row.name);
        assert.equal(
          forbiddenSet.has(colName),
          false,
          `Coluna proibida "${colName}" encontrada em ${table}`,
        );
      }
    }
  } finally {
    publicReadDb.close();
  }
});

test("ausência estrita de fallback quando hikari-public-read está ausente ou incompleto", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const emptyPublicDb = createClient({ url: ":memory:" });
  try {
    await seedOwnerFixtures(catalogDb, episodesDb);

    // 1) Explicitamente desabilitado (null) mesmo com owner DBs configurados
    const disabledOpts = {
      publicReadClientOverride: null,
      envOverride: {
        TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://primary.turso.io",
        TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "primary-tok",
        TURSO_EPISODES_DATABASE_URL: "libsql://episodes.turso.io",
        TURSO_EPISODES_AUTH_TOKEN: "episodes-tok",
      },
    };
    await assert.rejects(
      () => getPublicAnimeProjectionById("anime-1", disabledOpts),
      /CONFIG_ERROR|disabled/i,
    );
    await assert.rejects(
      () => listPublicAnimeProjections({}, disabledOpts),
      /CONFIG_ERROR|disabled/i,
    );
    await assert.rejects(
      () => listRecentPublicEpisodeProjections({}, disabledOpts),
      /CONFIG_ERROR|disabled/i,
    );
    await assert.rejects(
      () => resolvePublicAnimeAliasProjection("old-frieren", disabledOpts),
      /CONFIG_ERROR|disabled/i,
    );
    await assert.rejects(
      () =>
        getPublicRecentEpisodesComposed(
          { includePlayableUrls: true },
          {
            ...disabledOpts,
            catalogClientOverride: catalogDb,
            episodesClientOverride: episodesDb,
          },
        ),
      /CONFIG_ERROR|disabled/i,
    );

    // 2) Sem TURSO_PUBLIC_READ_* no env (com owner DBs no env)
    const missingEnvOpts = {
      envOverride: {
        TURSO_CATALOG_DATABASE_URL: "libsql://legacy.turso.io",
        TURSO_CATALOG_AUTH_TOKEN: "legacy-tok",
        TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://primary.turso.io",
        TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "primary-tok",
        TURSO_EPISODES_DATABASE_URL: "libsql://episodes.turso.io",
        TURSO_EPISODES_AUTH_TOKEN: "episodes-tok",
      },
    };
    await assert.rejects(
      () => getPublicAnimeProjectionById("anime-1", missingEnvOpts),
      /not configured/i,
    );

    // 3) Schema incompleto em hikari-public-read
    const readiness = await verifyTursoPublicReadReadiness({
      clientOverride: emptyPublicDb,
      bypassCache: true,
    });
    assert.equal(readiness.ready, false);

    await assert.rejects(
      () =>
        getPublicAnimeProjectionById("anime-1", {
          publicReadClientOverride: emptyPublicDb,
          bypassReadinessCache: true,
        }),
      /SCHEMA_NOT_READY|not ready|missing/i,
    );
  } finally {
    catalogDb.close();
    episodesDb.close();
    emptyPublicDb.close();
  }
});

test("refreshPublicReadProjectionsForIds sincroniza projeções, é idempotente e leituras compõem URLs somente em JS", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const publicReadDb = await createPureHikariPublicReadDb();
  try {
    await seedOwnerFixtures(catalogDb, episodesDb);
    const syncOpts = {
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: publicReadDb,
      bypassReadinessCache: true,
    };

    const first = await refreshPublicReadProjectionsForIds(
      { animeIds: ["anime-1", "anime-2", "anime-hidden"] },
      syncOpts,
    );
    assert.equal(first.ok, true);
    assert.equal(first.animeInserted, 3);
    assert.equal(first.episodeInserted, 4);
    assert.equal(first.aliasInserted, 1);

    // Segunda execução idêntica não grava nada
    const second = await refreshPublicReadProjectionsForIds(
      { animeIds: ["anime-1", "anime-2", "anime-hidden"] },
      syncOpts,
    );
    assert.equal(second.animeInserted + second.animeUpdated + second.animeDeleted, 0);
    assert.equal(
      second.episodeInserted + second.episodeUpdated + second.episodeDeleted,
      0,
    );
    assert.equal(second.aliasInserted + second.aliasUpdated + second.aliasDeleted, 0);
    assert.equal(second.skippedUnchanged, 8);

    // Leituras de anime
    const frieren = await getPublicAnimeProjectionById("anime-1", syncOpts);
    assert.ok(frieren);
    assert.equal(frieren.publishedEpisodeCount, 2); // ep-draft não entra
    assert.equal(frieren.firstEpisodePublishedAt, "2026-02-01T10:00:00.000Z");
    assert.equal(frieren.latestEpisodePublishedAt, "2026-02-08T10:00:00.000Z");
    assert.deepEqual(frieren.genres, ["Adventure", "Drama", "Fantasy"]);

    const byIds = await getPublicAnimeProjectionsByIds(
      ["anime-1", "anime-2", "inexistente"],
      syncOpts,
    );
    assert.equal(byIds.size, 2);

    const listTrending = await listPublicAnimeProjections(
      { onlyWithEpisodes: true, sort: "trending", season: "fall", year: 2024 },
      syncOpts,
    );
    assert.equal(listTrending.total, 1);
    assert.equal(listTrending.items[0]?.animeId, "anime-2");

    const listDefault = await listPublicAnimeProjections({}, syncOpts);
    assert.equal(listDefault.total, 2); // anime-hidden excluído por padrão

    // Leituras de episódio
    const ep2 = await getPublicEpisodeProjectionById("ep-2", syncOpts);
    assert.ok(ep2);
    assert.equal(ep2.hasPlayableSource, true); // via episode_sources ativo
    assert.equal(ep2.sourceCount, 2); // 1 ativo + 1 disabled

    const ep1 = await getPublicEpisodeProjectionById("ep-1", syncOpts);
    assert.ok(ep1);
    assert.equal(ep1.hasPlayableSource, true); // via videoUrl
    assert.equal(ep1.sourceCount, 0);

    const anime1Playable = await getPublicEpisodeProjectionsByAnime("anime-1", {
      ...syncOpts,
      onlyPlayable: true,
    });
    assert.deepEqual(
      anime1Playable.map((e) => e.episodeId),
      ["ep-1", "ep-2"],
    );

    const anime1WithDraft = await getPublicEpisodeProjectionsByAnime("anime-1", {
      ...syncOpts,
      includeUnpublished: true,
    });
    assert.equal(anime1WithDraft.length, 3);

    const recent = await listRecentPublicEpisodeProjections(
      { onlyPlayable: true, includeAnimeSummary: true, limit: 10 },
      syncOpts,
    );
    assert.deepEqual(
      recent.map((e) => e.episodeId),
      ["ep-2", "ep-1"],
    );
    assert.equal(recent[0]?.anime?.animeId, "anime-1");

    // Alias lookup
    const alias = await resolvePublicAnimeAliasProjection("old-frieren", syncOpts);
    assert.ok(alias);
    assert.equal(alias.currentId, "anime-1");

    const byExt = await findPublicAnimeAliasesByExternalId(
      { anilistId: 154587, isDubbed: false },
      syncOpts,
    );
    assert.equal(byExt.length, 1);
    assert.equal(byExt[0]?.oldId, "old-frieren");

    // Composição em JS: videoUrl vem de hikari-episodes, nunca de hikari-public-read
    const composedWithoutUrls = await getPublicRecentEpisodesComposed(
      { onlyPlayable: true, includePlayableUrls: false },
      syncOpts,
    );
    assert.equal(composedWithoutUrls[0]?.videoUrl, null);

    const composedWithUrls = await getPublicRecentEpisodesComposed(
      { onlyPlayable: true, includePlayableUrls: true },
      syncOpts,
    );
    const compEp1 = composedWithUrls.find((i) => i.episodeId === "ep-1");
    assert.equal(compEp1?.videoUrl, "https://cdn.example.com/frieren/1.m3u8");
    assert.equal(compEp1?.videoUrl2, "https://cdn2.example.com/frieren/1.m3u8");

    // Confirma que nenhuma URL de vídeo vazou para hikari-public-read
    const rawEpProj = await publicReadDb.execute(
      `SELECT * FROM "public_episode_projection" WHERE "episode_id" = 'ep-1'`,
    );
    const rawValues = Object.values(rawEpProj.rows[0] as Record<string, unknown>).join(" ");
    assert.equal(rawValues.includes("https://"), false);
    assert.equal(rawValues.includes(".m3u8"), false);
  } finally {
    catalogDb.close();
    episodesDb.close();
    publicReadDb.close();
  }
});

test("verifyPublicReadProjectionConsistency e reconcilePublicReadProjections detectam e corrigem missing, stale e orphan", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const publicReadDb = await createPureHikariPublicReadDb();
  try {
    await seedOwnerFixtures(catalogDb, episodesDb);
    const syncOpts = {
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: publicReadDb,
      bypassReadinessCache: true,
    };

    await reconcilePublicReadProjections(syncOpts);
    const cleanReport = await verifyPublicReadProjectionConsistency(syncOpts);
    assert.equal(cleanReport.ok, true);

    // Simula mutações nos proprietários + órfãos/drift nas projeções
    await catalogDb.execute({
      sql: `UPDATE "catalog_anime" SET "title" = ? WHERE "id" = 'anime-1'`,
      args: ["Frieren Updated"],
    });
    await catalogDb.execute(`DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = 'old-frieren'`);
    await episodesDb.execute(`DELETE FROM "catalog_episode" WHERE "id" = 'ep-1'`);
    await episodesDb.execute(`DELETE FROM "catalog_episode" WHERE "id" = 'ep-draft'`);
    await episodesDb.execute({
      sql: `UPDATE "catalog_episode" SET "published" = 0 WHERE "id" = 'ep-2'`,
    });
    await catalogDb.execute(`DELETE FROM "catalog_anime" WHERE "id" = 'anime-hidden'`);

    // Injeta órfãos diretamente em hikari-public-read (simulando drift histórico)
    await publicReadDb.execute({
      sql: `INSERT INTO "public_anime_projection" ("anime_id", "title") VALUES (?, ?)`,
      args: ["orphan-anime", "Ghost Anime"],
    });
    await publicReadDb.execute({
      sql: `INSERT INTO "public_episode_projection" ("episode_id", "anime_id", "season_number", "episode_number") VALUES (?, ?, ?, ?)`,
      args: ["orphan-ep", "orphan-anime", 1, 1],
    });
    await publicReadDb.execute({
      sql: `INSERT INTO "public_anime_alias_projection" ("old_id", "current_id") VALUES (?, ?)`,
      args: ["orphan-alias", "orphan-anime"],
    });

    const driftReport = await verifyPublicReadProjectionConsistency(syncOpts);
    assert.equal(driftReport.ok, false);
    assert.ok(driftReport.staleAnimeIds.includes("anime-1"));
    assert.ok(driftReport.orphanAnimeIds.includes("anime-hidden"));
    assert.ok(driftReport.orphanAnimeIds.includes("orphan-anime"));
    assert.ok(driftReport.orphanEpisodeIds.includes("ep-1"));
    assert.ok(driftReport.orphanEpisodeIds.includes("ep-draft"));
    assert.ok(driftReport.orphanEpisodeIds.includes("orphan-ep"));
    assert.ok(driftReport.staleEpisodeIds.includes("ep-2"));
    assert.ok(driftReport.orphanAliasOldIds.includes("old-frieren"));
    assert.ok(driftReport.orphanAliasOldIds.includes("orphan-alias"));

    const repaired = await reconcilePublicReadProjections(syncOpts);
    assert.equal(repaired.ok, true);
    assert.equal(repaired.animeDeleted, 2);
    assert.equal(repaired.episodeDeleted, 3);
    assert.equal(repaired.aliasDeleted, 2);
    assert.equal(repaired.animeUpdated, 1);
    assert.equal(repaired.episodeUpdated, 1);

    const postRepair = await verifyPublicReadProjectionConsistency(syncOpts);
    assert.equal(postRepair.ok, true);

    const frierenAfter = await getPublicAnimeProjectionById("anime-1", syncOpts);
    assert.equal(frierenAfter?.title, "Frieren Updated");
    assert.equal(frierenAfter?.publishedEpisodeCount, 0);
    assert.equal(frierenAfter?.latestEpisodePublishedAt, null);
    assert.equal(
      await resolvePublicAnimeAliasProjection("old-frieren", syncOpts),
      null,
    );

    // Nova reconciliação não altera nada
    const noop = await reconcilePublicReadProjections(syncOpts);
    assert.equal(
      noop.animeInserted +
        noop.animeUpdated +
        noop.animeDeleted +
        noop.episodeInserted +
        noop.episodeUpdated +
        noop.episodeDeleted +
        noop.aliasInserted +
        noop.aliasUpdated +
        noop.aliasDeleted,
      0,
    );
  } finally {
    catalogDb.close();
    episodesDb.close();
    publicReadDb.close();
  }
});

test("syncCatalogNeonToTurso: hook opt-in atualiza hikari-public-read sem desviar gravações proprietárias e falha explicitamente sem config", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const publicReadDb = await createPureHikariPublicReadDb();
  try {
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
    const neonEpRow = {
      id: "solo-ep-1",
      animeId: "solo-1",
      seasonNumber: 1,
      number: 1,
      title: "I'm Used to It",
      thumbnail: "https://neon-core.example.com/thumb.jpg",
      duration: "24m",
      synopsis: "Jinwoo",
      videoUrl: "https://cdn.example.com/solo/1.m3u8",
      videoUrl2: null,
      videoUrl3: null,
      videoUrl4: null,
      videoUrl5: null,
      hikari_player_episode_id: "hikari-core-1",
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
    };
    const neonAliasRow = {
      old_id: "old-solo",
      current_id: "solo-1",
      anilist_id: 151807,
      mal_id: 52299,
      kitsu_id: null,
      title_norm: "solo leveling",
      format: "TV",
      year: 2024,
      is_dubbed: false,
      episode_history: [],
      archived_at: null,
      created_at: "2026-03-01T00:00:00.000Z",
      updated_at: "2026-03-01T00:00:00.000Z",
    };

    const fakeNeonSql = {
      async query<T>(sql: string): Promise<T[]> {
        if (sql.includes('FROM "catalog_anime_id_alias"')) return [neonAliasRow] as unknown as T[];
        if (sql.includes('FROM "catalog_anime"')) return [neonAnimeRow] as unknown as T[];
        if (sql.includes('FROM "catalog_season"')) return [neonSeasonRow] as unknown as T[];
        if (sql.includes('FROM "catalog_episode"')) return [neonEpRow] as unknown as T[];
        return [];
      },
    };

    // 1) Sem opt-in: hikari-public-read permanece vazio
    const withoutOptIn = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      entities: ["catalog_anime", "catalog_season", "catalog_episode"],
      reconcileDeletes: false,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      neonSql: fakeNeonSql as unknown as Parameters<typeof syncCatalogNeonToTurso>[0]["neonSql"],
      redisClient: createFakeRedis(),
      envOverride: { TURSO_CATALOG_SYNC_ENABLED: "true" },
    });
    assert.equal(withoutOptIn.ok, true, withoutOptIn.errors.join(" | "));
    assert.equal(
      await getPublicAnimeProjectionById("solo-1", {
        publicReadClientOverride: publicReadDb,
      }),
      null,
    );

    // 2) Com opt-in (syncPublicReadProjections: true) SEM config/override -> erro explícito (sem fallback)
    const missingPubCfg = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      resetCursor: true,
      entities: ["catalog_anime"],
      reconcileDeletes: false,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      syncPublicReadProjections: true,
      neonSql: fakeNeonSql as unknown as Parameters<typeof syncCatalogNeonToTurso>[0]["neonSql"],
      redisClient: createFakeRedis(),
      envOverride: { TURSO_CATALOG_SYNC_ENABLED: "true" },
    });
    assert.equal(missingPubCfg.ok, false);
    assert.ok(missingPubCfg.failed >= 1);
    assert.ok(
      missingPubCfg.errors.some((e) => e.includes("[hikari-public-read]")),
      `Esperava erro [hikari-public-read], recebeu: ${missingPubCfg.errors.join(" | ")}`,
    );

    // 3) Com publicReadClientOverride e alias alterado -> atualiza projeções via reconciliação
    const withOptIn = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      resetCursor: true,
      entities: ["catalog_anime", "catalog_episode", "catalog_anime_id_alias"],
      reconcileDeletes: false,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: publicReadDb,
      syncPublicReadProjections: true,
      neonSql: fakeNeonSql as unknown as Parameters<typeof syncCatalogNeonToTurso>[0]["neonSql"],
      redisClient: createFakeRedis(),
      envOverride: { TURSO_CATALOG_SYNC_ENABLED: "true" },
    });
    assert.equal(withOptIn.ok, true, withOptIn.errors.join(" | "));

    const soloProj = await getPublicAnimeProjectionById("solo-1", {
      publicReadClientOverride: publicReadDb,
    });
    assert.ok(soloProj);
    assert.equal(soloProj.title, "Solo Leveling");
    assert.equal(soloProj.publishedEpisodeCount, 1);

    const soloEpProj = await getPublicEpisodeProjectionById("solo-ep-1", {
      publicReadClientOverride: publicReadDb,
    });
    assert.ok(soloEpProj);
    assert.equal(soloEpProj.hasPlayableSource, true);

    const soloAliasProj = await resolvePublicAnimeAliasProjection("old-solo", {
      publicReadClientOverride: publicReadDb,
    });
    assert.ok(soloAliasProj);
    assert.equal(soloAliasProj.currentId, "solo-1");

    // Confirma que nenhuma tabela proprietária foi criada em hikari-public-read
    const tablesRes = await publicReadDb.execute(
      `SELECT "name" FROM sqlite_master WHERE "type" = 'table'`,
    );
    const names = new Set(tablesRes.rows.map((r) => String(r.name)));
    assert.equal(names.has("catalog_anime"), false);
    assert.equal(names.has("catalog_season"), false);
    assert.equal(names.has("catalog_episode"), false);
    assert.equal(names.has("episode_sources"), false);
    assert.equal(names.has("catalog_anime_id_alias"), false);
    assert.equal(names.has("anime_alias"), false);
    assert.equal(names.has("turso_sync_state"), false);
  } finally {
    catalogDb.close();
    episodesDb.close();
    publicReadDb.close();
  }
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import {
  TURSO_EXPECTED_FTS5_TABLE_SQL,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  getConfiguredTursoSplitMode,
  getTursoSplitActivationState,
  isTursoCatalogPrimarySplitEnabled,
  isTursoEpisodesSplitEnabled,
  isTursoPublicReadSplitEnabled,
  isTursoSplitValidationMode,
  resetTursoCatalogReadinessCacheForTests,
} from "@/lib/turso-catalog-config";
import {
  listTursoPublicCatalogAnimes,
} from "@/lib/turso-catalog-read.server";
import {
  runTursoSplitInitialLoad,
} from "@/lib/turso-split-initial-load.server";
import {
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
      if (script.includes("EXPIRE")) return 1 as TResult;
      return 0 as TResult;
    },
  };
}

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
  for (const sql of statements) await db.execute(sql);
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
  for (const sql of statements) await db.execute(sql);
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
  for (const sql of statements) await db.execute(sql);
  await db.execute({
    sql: `INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)`,
    args: [1, "0001_public_read_projection"],
  });
  return db;
}

function makeFakeNeonSource(overrides?: {
  animes?: Record<string, unknown>[];
  aliases?: Record<string, unknown>[];
  searchAliases?: Record<string, unknown>[];
  seasons?: Record<string, unknown>[];
  episodes?: Record<string, unknown>[];
  sources?: Record<string, unknown>[];
}) {
  const animes = overrides?.animes ?? [
    {
      id: "anime-1",
      title: "Frieren",
      anilistId: 154587,
      malId: 52991,
      kitsuId: null,
      titleRomaji: "Sousou no Frieren",
      titleEnglish: "Frieren",
      titleNative: null,
      cover: "https://cdn.example.com/frieren/cover.jpg",
      banner: null,
      synopsis: "Elf mage journey",
      format: "TV",
      status: "FINISHED",
      episodesCount: 28,
      year: 2023,
      season: "FALL",
      genres: ["Adventure", "Fantasy"],
      trailerId: null,
      title_norm: "frieren",
      search_blob: "frieren sousou no frieren",
      hidden: false,
      score: 91,
      popularity: 1000,
      trending: 900,
      archived_at: null,
      episode_history: [],
      country_of_origin: "JP",
      duplicate_of_id: null,
      show_in_recent: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-02-01T00:00:00.000Z",
    },
  ];
  const aliases = overrides?.aliases ?? [
    {
      old_id: "old-frieren",
      current_id: "anime-1",
      anilist_id: 154587,
      mal_id: 52991,
      kitsu_id: null,
      title_norm: "frieren",
      format: "TV",
      year: 2023,
      is_dubbed: false,
      episode_history: [],
      archived_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-02-01T00:00:00.000Z",
    },
  ];
  const searchAliases = overrides?.searchAliases ?? [
    {
      anime_id: "anime-1",
      alias: "Sousou no Frieren",
      alias_norm: "sousou no frieren",
    },
  ];
  const seasons = overrides?.seasons ?? [
    {
      animeId: "anime-1",
      number: 1,
      title: "Season 1",
      position: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const episodes = overrides?.episodes ?? [
    {
      id: "ep-1",
      animeId: "anime-1",
      seasonNumber: 1,
      number: 1,
      title: "Episode 1",
      thumbnail: "https://neon-storage.example.com/thumb-secret.jpg",
      hikari_player_episode_id: "hikari-secret-id",
      duration: "24m",
      synopsis: "Start",
      videoUrl: "https://video-secret.example.com/frieren/1.m3u8",
      videoUrl2: null,
      videoUrl3: null,
      videoUrl4: null,
      videoUrl5: null,
      audio: "sub",
      opening_start_seconds: 90,
      opening_end_seconds: 180,
      badge_lancamento: true,
      badge_novo: false,
      badge_final: false,
      published: true,
      publishedAt: "2026-02-01T10:00:00.000Z",
      createdAt: "2026-02-01T09:00:00.000Z",
      updatedAt: "2026-02-01T10:00:00.000Z",
    },
    {
      id: "ep-draft",
      animeId: "anime-1",
      seasonNumber: 1,
      number: 2,
      title: "Draft Episode",
      duration: "24m",
      synopsis: null,
      videoUrl: null,
      videoUrl2: null,
      videoUrl3: null,
      videoUrl4: null,
      videoUrl5: null,
      audio: "sub",
      opening_start_seconds: null,
      opening_end_seconds: null,
      badge_lancamento: false,
      badge_novo: false,
      badge_final: false,
      published: false,
      publishedAt: null,
      createdAt: "2026-02-02T09:00:00.000Z",
      updatedAt: "2026-02-02T09:00:00.000Z",
    },
  ];
  const sources = overrides?.sources ?? [
    {
      id: "src-1",
      episode_id: "ep-1",
      provider: "provider_x",
      external_id: "px-1",
      lang: "sub",
      quality: "1080p",
      priority: 1,
      status: "active",
      fail_count: 0,
      last_checked_at: null,
      name_path: "frieren",
      url_path: "/frieren/1",
      img_url: null,
      page_url: "https://provider-secret.example.com/frieren/1",
      direct_url: "https://direct-secret.example.com/frieren/1.m3u8",
      resolved_at: "2026-02-01T10:00:00.000Z",
      created_at: "2026-02-01T10:00:00.000Z",
    },
  ];

  return {
    animes,
    aliases,
    searchAliases,
    seasons,
    episodes,
    sources,
    sql: {
      async query<T>(sqlText: string): Promise<T[]> {
        if (sqlText.includes('FROM public."catalog_anime_id_alias"')) return aliases as unknown as T[];
        if (sqlText.includes('FROM public."catalog_anime"')) return animes as unknown as T[];
        if (sqlText.includes('FROM public."anime_alias"')) return searchAliases as unknown as T[];
        if (sqlText.includes('FROM public."catalog_season"')) return seasons as unknown as T[];
        if (sqlText.includes('FROM public."catalog_episode"')) return episodes as unknown as T[];
        if (sqlText.includes('FROM public."episode_sources"')) return sources as unknown as T[];
        return [];
      },
    } as unknown as Parameters<typeof runTursoSplitInitialLoad>[0] extends { neonSql?: infer S } ? S : never,
  };
}

test("flags de split: desabilitadas por padrão, modos legacy/validation/split separados e fail-closed", () => {
  // Padrão = legacy, tudo desligado
  assert.equal(getConfiguredTursoSplitMode({}), "legacy");
  assert.equal(isTursoSplitValidationMode({}), false);
  assert.equal(isTursoCatalogPrimarySplitEnabled({}), false);
  assert.equal(isTursoEpisodesSplitEnabled({}), false);
  assert.equal(isTursoPublicReadSplitEnabled({}), false);

  // Valor desconhecido falha fechado para legacy
  assert.equal(getConfiguredTursoSplitMode({ TURSO_SPLIT_MODE: "invalid" }), "legacy");
  assert.equal(
    isTursoCatalogPrimarySplitEnabled({
      TURSO_SPLIT_MODE: "invalid",
      TURSO_CATALOG_PRIMARY_SPLIT_ENABLED: "yes_maybe",
    }),
    false,
  );

  // Modo validation nunca redireciona tráfego de produção mesmo com flags individuais
  const validationEnv = {
    TURSO_SPLIT_MODE: "validation",
    TURSO_CATALOG_PRIMARY_SPLIT_ENABLED: "true",
    TURSO_EPISODES_SPLIT_ENABLED: "true",
    TURSO_PUBLIC_READ_SPLIT_ENABLED: "true",
  };
  assert.equal(isTursoSplitValidationMode(validationEnv), true);
  assert.equal(isTursoCatalogPrimarySplitEnabled(validationEnv), false);
  assert.equal(isTursoEpisodesSplitEnabled(validationEnv), false);
  assert.equal(isTursoPublicReadSplitEnabled(validationEnv), false);

  // Flag individual em modo legacy ativa somente aquele alvo
  const partialEnv = { TURSO_CATALOG_PRIMARY_SPLIT_ENABLED: "true" };
  assert.equal(isTursoCatalogPrimarySplitEnabled(partialEnv), true);
  assert.equal(isTursoEpisodesSplitEnabled(partialEnv), false);
  assert.equal(isTursoPublicReadSplitEnabled(partialEnv), false);

  // Modo split ativa os 3, respeitando override individual "false"
  const splitEnv = {
    TURSO_SPLIT_MODE: "split",
    TURSO_PUBLIC_READ_SPLIT_ENABLED: "false",
  };
  assert.deepEqual(getTursoSplitActivationState(splitEnv), {
    mode: "split",
    validationMode: false,
    catalogPrimaryEnabled: true,
    episodesEnabled: true,
    publicReadEnabled: false,
  });
});

test("roteamento: sem flag mantém modo legado; com flag explícita bloqueia sem fallback silencioso", async () => {
  // Sync sem flag e apenas credenciais split -> bloqueia como turso_unconfigured (não ativa split sozinho)
  const syncNoFlag = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    entities: ["catalog_anime"],
    redisClient: createFakeRedis(),
    envOverride: {
      TURSO_CATALOG_SYNC_ENABLED: "true",
      TURSO_CATALOG_PRIMARY_DATABASE_URL: "libsql://hikari-catalog.turso.io",
      TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "primary-tok",
    },
  });
  assert.equal(syncNoFlag.ok, false);
  assert.equal(syncNoFlag.blocked, true);
  assert.equal(syncNoFlag.reason, "turso_unconfigured");

  // Leitura com flag explícita de split mas sem TURSO_CATALOG_PRIMARY_* -> erro explícito (sem fallback para legado)
  await assert.rejects(
    () =>
      listTursoPublicCatalogAnimes(
        {},
        {
          envOverride: {
            TURSO_CATALOG_PRIMARY_SPLIT_ENABLED: "true",
            TURSO_CATALOG_DATABASE_URL: "libsql://legacy.turso.io",
            TURSO_CATALOG_AUTH_TOKEN: "legacy-tok",
          },
        },
      ),
    /TURSO_CATALOG_PRIMARY|not configured|CONFIG_ERROR/i,
  );
});

test("carga inicial: dry-run não grava; execute é idempotente, preserva campos proibidos fora do split e não vaza URLs", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const publicReadDb = await createPureHikariPublicReadDb();
  try {
    const fake = makeFakeNeonSource();
    const baseOpts = {
      neonSql: fake.sql,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: publicReadDb,
      bypassReadinessCache: true,
    };

    // 1) Dry-run não grava nada
    const dryRun = await runTursoSplitInitialLoad({
      ...baseOpts,
      mode: "dry_run",
    });
    assert.equal(dryRun.ok, true, dryRun.errors.join(" | "));
    assert.equal(dryRun.legacyTursoUsedAsSource, false);
    assert.equal(dryRun.neonEpisodeStorageTouched, false);
    assert.equal(dryRun.publicRead.isSourceOfTruth, false);
    assert.equal(dryRun.entities.catalog_anime.toInsertCount, 1);
    assert.equal(dryRun.entities.catalog_episode.omittedCount, 1); // ep-draft omitido
    assert.equal(dryRun.entities.catalog_episode.toInsertCount, 1);
    assert.equal((await catalogDb.execute(`SELECT COUNT(*) AS c FROM "catalog_anime"`)).rows[0]?.c, 0);
    assert.equal((await episodesDb.execute(`SELECT COUNT(*) AS c FROM "catalog_episode"`)).rows[0]?.c, 0);
    assert.equal((await publicReadDb.execute(`SELECT COUNT(*) AS c FROM "public_anime_projection"`)).rows[0]?.c, 0);

    // 2) Execute inicial (autoriza reconciliação de hikari-public-read vazio)
    const firstExec = await runTursoSplitInitialLoad({
      ...baseOpts,
      mode: "execute",
      reconcilePublicRead: true,
    });
    assert.equal(firstExec.ok, true, firstExec.errors.join(" | "));
    assert.equal(firstExec.entities.catalog_anime.countBefore, 0);
    assert.equal(firstExec.entities.catalog_anime.countAfter, 1);
    assert.equal(firstExec.entities.catalog_anime.insertedCount, 1);
    assert.equal(firstExec.entities.catalog_anime_id_alias.insertedCount, 1);
    assert.equal(firstExec.entities.anime_alias.insertedCount, 1);
    assert.equal(firstExec.entities.catalog_season.insertedCount, 1);
    assert.equal(firstExec.entities.catalog_episode.insertedCount, 1);
    assert.equal(firstExec.entities.episode_sources.insertedCount, 1);
    assert.equal(firstExec.publicRead.synced, true);
    assert.equal(firstExec.publicRead.consistencyAfter?.ok, true);

    // Nenhum segredo/URL de vídeo aparece no relatório
    const serializedReport = JSON.stringify(firstExec);
    assert.equal(serializedReport.includes("video-secret.example.com"), false);
    assert.equal(serializedReport.includes("direct-secret.example.com"), false);
    assert.equal(serializedReport.includes("hikari-secret-id"), false);
    assert.equal(serializedReport.includes("thumb-secret.jpg"), false);

    // 3) Reexecução é idempotente (zero inserts, zero updates)
    const secondExec = await runTursoSplitInitialLoad({
      ...baseOpts,
      mode: "execute",
    });
    assert.equal(secondExec.ok, true);
    assert.equal(secondExec.entities.catalog_anime.insertedCount, 0);
    assert.equal(secondExec.entities.catalog_anime.unchangedCount, 1);
    assert.equal(secondExec.entities.catalog_episode.insertedCount, 0);
    assert.equal(secondExec.entities.catalog_episode.unchangedCount, 1);
    assert.equal(secondExec.entities.episode_sources.unchangedCount, 1);
    assert.equal(secondExec.publicRead.consistencyAfter?.ok, true);
  } finally {
    catalogDb.close();
    episodesDb.close();
    publicReadDb.close();
  }
});

test("carga inicial: compara antes de gravar, não sobrescreve divergências nem apaga extras, e bloqueia órfãos/duplicados", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const publicReadDb = await createPureHikariPublicReadDb();
  try {
    // 1) Bloqueia antes de escrever se houver órfão ou anilistId duplicado
    const badSource = makeFakeNeonSource({
      animes: [
        { id: "a1", title: "A1", anilistId: 999, genres: [], episode_history: [], hidden: false },
        { id: "a2", title: "A2", anilistId: 999, genres: [], episode_history: [], hidden: false },
      ],
      episodes: [
        { id: "e-orphan", animeId: "missing", seasonNumber: 1, number: 1, published: true },
      ],
    });
    const blocked = await runTursoSplitInitialLoad({
      mode: "execute",
      neonSql: badSource.sql,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: publicReadDb,
      bypassReadinessCache: true,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.validation.ok, false);
    assert.ok(blocked.validation.duplicateExternalIds.anilistId > 0);
    assert.ok(blocked.validation.orphans.episodeWithoutAnime > 0);
    assert.equal((await catalogDb.execute(`SELECT COUNT(*) AS c FROM "catalog_anime"`)).rows[0]?.c, 0);

    // 2) Divergência existente não é sobrescrita por padrão e extra não é apagado
    const fake = makeFakeNeonSource();
    await runTursoSplitInitialLoad({
      mode: "execute",
      reconcilePublicRead: true,
      neonSql: fake.sql,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: publicReadDb,
      bypassReadinessCache: true,
    });
    await catalogDb.execute({
      sql: `UPDATE "catalog_anime" SET "title" = 'Manual Local Title' WHERE "id" = 'anime-1'`,
    });
    await catalogDb.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "genres", "hidden", "episode_history") VALUES ('extra-local', 'Extra Local', '[]', 0, '[]')`,
    });
    await episodesDb.execute({
      sql: `UPDATE "catalog_episode" SET "videoUrl" = 'https://other-secret-url.example.com/1.m3u8' WHERE "id" = 'ep-1'`,
    });
    await publicReadDb.execute({
      sql: `INSERT INTO "public_anime_projection" ("anime_id", "title") VALUES ('ghost-proj', 'Ghost')`,
    });

    const compareRun = await runTursoSplitInitialLoad({
      mode: "execute",
      neonSql: fake.sql,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: publicReadDb,
      bypassReadinessCache: true,
    });
    assert.equal(compareRun.entities.catalog_anime.divergentCount, 1);
    assert.equal(compareRun.entities.catalog_anime.updatedCount, 0);
    assert.equal(compareRun.entities.catalog_anime.extraInTargetCount, 1);
    assert.deepEqual(
      compareRun.entities.catalog_anime.divergenceSamples[0]?.differingFields,
      ["title"],
    );
    assert.equal(compareRun.entities.catalog_episode.divergentCount, 1);
    assert.deepEqual(
      compareRun.entities.catalog_episode.divergenceSamples[0]?.differingFields,
      ["videoUrl"],
    );
    // Nenhuma URL vazou no diff
    assert.equal(JSON.stringify(compareRun).includes("other-secret-url"), false);
    assert.equal(compareRun.ok, false);
    assert.equal(compareRun.validation.ok, false);
    assert.ok(
      compareRun.validation.blockers.some(
        (b) => b.includes("hikari-catalog") && b.includes("catalog_anime") && b.includes("extra"),
      ),
    );
    // Valor local divergente e registro extra foram preservados intactos
    const localAnime = await catalogDb.execute(`SELECT "title" FROM "catalog_anime" WHERE "id" = 'anime-1'`);
    assert.equal(String(localAnime.rows[0]?.title), "Manual Local Title");
    assert.equal((await catalogDb.execute(`SELECT COUNT(*) AS c FROM "catalog_anime" WHERE "id" = 'extra-local'`)).rows[0]?.c, 1);
    // Órfão em hikari-public-read preservado sem reconcilePublicRead=true
    assert.equal((await publicReadDb.execute(`SELECT COUNT(*) AS c FROM "public_anime_projection" WHERE "anime_id" = 'ghost-proj'`)).rows[0]?.c, 1);
  } finally {
    catalogDb.close();
    episodesDb.close();
    publicReadDb.close();
  }
});

test("workflow cloudflare.yml inclui os 6 secrets novos, preserva os legados, não imprime segredos e não habilita split", () => {
  const workflow = readFileSync(".github/workflows/cloudflare.yml", "utf8");
  for (const secretName of [
    "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
    "TURSO_EPISODES_DATABASE_URL",
    "TURSO_EPISODES_AUTH_TOKEN",
    "TURSO_PUBLIC_READ_DATABASE_URL",
    "TURSO_PUBLIC_READ_AUTH_TOKEN",
    // Legados preservados
    "TURSO_PUBLIC_CATALOG_DATABASE_URL",
    "TURSO_PUBLIC_CATALOG_AUTH_TOKEN",
    "TURSO_CATALOG_DATABASE_URL",
    "TURSO_CATALOG_AUTH_TOKEN",
  ]) {
    assert.ok(workflow.includes(secretName), `Secret ausente no workflow: ${secretName}`);
  }
  assert.equal(/echo\s+.*\$TURSO_/i.test(workflow), false);
  assert.equal(/TURSO_SPLIT_MODE\s*[:=]\s*["']?split/i.test(workflow), false);
  assert.equal(/SPLIT_ENABLED\s*[:=]\s*["']?true/i.test(workflow), false);
});

async function createSeededSplitFixture() {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const publicReadDb = await createPureHikariPublicReadDb();
  const fake = makeFakeNeonSource();
  const baseOpts = {
    neonSql: fake.sql,
    catalogClientOverride: catalogDb,
    episodesClientOverride: episodesDb,
    publicReadClientOverride: publicReadDb,
    bypassReadinessCache: true,
  };
  const seed = await runTursoSplitInitialLoad({
    ...baseOpts,
    mode: "execute",
    reconcilePublicRead: true,
  });
  assert.equal(seed.ok, true, seed.errors.join(" | "));
  return {
    catalogDb,
    episodesDb,
    publicReadDb,
    fake,
    baseOpts,
    close() {
      catalogDb.close();
      episodesDb.close();
      publicReadDb.close();
    },
  };
}

function extractSqlText(stmt: unknown): string {
  if (typeof stmt === "string") return stmt;
  if (Array.isArray(stmt)) return typeof stmt[0] === "string" ? stmt[0] : "";
  if (stmt && typeof stmt === "object" && "sql" in stmt) {
    const sqlVal = (stmt as { sql?: unknown }).sql;
    return typeof sqlVal === "string" ? sqlVal : "";
  }
  return "";
}

function wrapClientIgnoringSql(
  inner: Client,
  shouldSkip: (sql: string) => boolean,
): Client {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "execute") {
        return async (stmt: unknown) => {
          const sqlText = extractSqlText(stmt);
          if (shouldSkip(sqlText)) {
            return {
              columns: [],
              columnTypes: [],
              rows: [],
              rowsAffected: 0,
              lastInsertRowid: undefined,
            };
          }
          return target.execute(stmt as Parameters<Client["execute"]>[0]);
        };
      }
      if (prop === "batch") {
        return async (
          stmts: Parameters<Client["batch"]>[0],
          mode?: Parameters<Client["batch"]>[1],
        ) => {
          const kept = [];
          for (const stmt of stmts) {
            const sqlText = extractSqlText(stmt);
            if (!shouldSkip(sqlText)) kept.push(stmt);
          }
          if (kept.length === 0) return [];
          return target.batch(kept, mode);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function createFailingClient(inner: Client, errorMessage: string): Client {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "execute" || prop === "batch") {
        return async () => {
          throw new Error(errorMessage);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("Correção 1B.2 (01): três bancos consistentes resultam em ok: true", async () => {
  const fx = await createSeededSplitFixture();
  try {
    const run = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
    });
    assert.equal(run.ok, true, run.errors.join(" | "));
    assert.equal(run.validation.ok, true);
    assert.equal(run.errors.length, 0);
    assert.equal(run.validation.blockers.length, 0);
    assert.equal(run.publicRead.consistencyBefore?.ok, true);
    assert.equal(run.publicRead.consistencyAfter?.ok, true);
    assert.equal(run.entities.catalog_anime.divergentCount, 0);
    assert.equal(run.entities.catalog_anime.extraInTargetCount, 0);
    assert.equal(run.entities.catalog_episode.divergentCount, 0);
    assert.equal(run.entities.catalog_episode.extraInTargetCount, 0);
    assert.equal(
      String(
        (await fx.catalogDb.execute(`SELECT "title" FROM "catalog_anime" WHERE "id" = 'anime-1'`)).rows[0]?.title,
      ),
      "Frieren",
    );
    assert.equal(
      String(
        (await fx.episodesDb.execute(`SELECT "title" FROM "catalog_episode" WHERE "id" = 'ep-1'`)).rows[0]?.title,
      ),
      "Episode 1",
    );
    assert.equal(
      String(
        (await fx.publicReadDb.execute(`SELECT "title" FROM "public_anime_projection" WHERE "anime_id" = 'anime-1'`)).rows[0]?.title,
      ),
      "Frieren",
    );
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (02): divergência em catalog resulta em ok: false e preserva registro", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.catalogDb.execute(
      `UPDATE "catalog_anime" SET "title" = 'Divergent Catalog Title' WHERE "id" = 'anime-1'`,
    );
    const run = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
    });
    assert.equal(run.ok, false);
    assert.equal(run.validation.ok, false);
    assert.equal(run.entities.catalog_anime.divergentCount, 1);
    assert.equal(run.entities.catalog_anime.updatedCount, 0);
    assert.ok(
      run.validation.blockers.some(
        (b) => b.includes("hikari-catalog") && b.includes("catalog_anime"),
      ),
    );
    assert.equal(
      String(
        (await fx.catalogDb.execute(`SELECT "title" FROM "catalog_anime" WHERE "id" = 'anime-1'`)).rows[0]?.title,
      ),
      "Divergent Catalog Title",
    );
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (03): divergência em episodes resulta em ok: false e preserva registro", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.episodesDb.execute(
      `UPDATE "catalog_episode" SET "title" = 'Divergent Episode Title' WHERE "id" = 'ep-1'`,
    );
    const run = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
    });
    assert.equal(run.ok, false);
    assert.equal(run.validation.ok, false);
    assert.equal(run.entities.catalog_episode.divergentCount, 1);
    assert.equal(run.entities.catalog_episode.updatedCount, 0);
    assert.ok(
      run.validation.blockers.some(
        (b) => b.includes("hikari-episodes") && b.includes("catalog_episode"),
      ),
    );
    assert.equal(
      String(
        (await fx.episodesDb.execute(`SELECT "title" FROM "catalog_episode" WHERE "id" = 'ep-1'`)).rows[0]?.title,
      ),
      "Divergent Episode Title",
    );
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (04): extra em catalog bloqueia, identifica banco/entidade e permanece intacto", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.catalogDb.execute(
      `INSERT INTO "catalog_anime" ("id", "title", "genres", "hidden", "episode_history") VALUES ('extra-cat', 'Extra Catalog', '[]', 0, '[]')`,
    );
    const run = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
    });
    assert.equal(run.ok, false);
    assert.equal(run.validation.ok, false);
    assert.equal(run.entities.catalog_anime.targetDb, "hikari-catalog");
    assert.equal(run.entities.catalog_anime.extraInTargetCount, 1);
    assert.ok(
      run.validation.blockers.some(
        (b) =>
          b.includes("hikari-catalog") &&
          b.includes("catalog_anime") &&
          b.includes("extra"),
      ),
    );
    const extraRow = await fx.catalogDb.execute(
      `SELECT "id", "title" FROM "catalog_anime" WHERE "id" = 'extra-cat'`,
    );
    assert.equal(extraRow.rows.length, 1);
    assert.equal(String(extraRow.rows[0]?.title), "Extra Catalog");
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (05): extra em episodes bloqueia, identifica banco/entidade e permanece intacto", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.episodesDb.execute(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published") VALUES ('extra-ep', 'anime-1', 1, 99, 'Extra Episode', 1)`,
    );
    const run = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
    });
    assert.equal(run.ok, false);
    assert.equal(run.validation.ok, false);
    assert.equal(run.entities.catalog_episode.targetDb, "hikari-episodes");
    assert.equal(run.entities.catalog_episode.extraInTargetCount, 1);
    assert.ok(
      run.validation.blockers.some(
        (b) =>
          b.includes("hikari-episodes") &&
          b.includes("catalog_episode") &&
          b.includes("extra"),
      ),
    );
    const extraRow = await fx.episodesDb.execute(
      `SELECT "id", "title" FROM "catalog_episode" WHERE "id" = 'extra-ep'`,
    );
    assert.equal(extraRow.rows.length, 1);
    assert.equal(String(extraRow.rows[0]?.title), "Extra Episode");
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (06): updateDivergent: true não apaga extras nem aprova a execução", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.catalogDb.execute(
      `UPDATE "catalog_anime" SET "title" = 'Local Divergent' WHERE "id" = 'anime-1'`,
    );
    await fx.catalogDb.execute(
      `INSERT INTO "catalog_anime" ("id", "title", "genres", "hidden", "episode_history") VALUES ('extra-cat-upd', 'Extra Cat Keep', '[]', 0, '[]')`,
    );
    await fx.episodesDb.execute(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published") VALUES ('extra-ep-upd', 'anime-1', 1, 98, 'Extra Ep Keep', 1)`,
    );

    const blockedWithFlag = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      updateDivergent: true,
      reconcilePublicRead: true,
    });
    assert.equal(blockedWithFlag.ok, false);
    assert.equal(blockedWithFlag.validation.ok, false);
    assert.equal(blockedWithFlag.entities.catalog_anime.extraInTargetCount, 1);
    assert.equal(blockedWithFlag.entities.catalog_episode.extraInTargetCount, 1);
    assert.ok(
      blockedWithFlag.validation.blockers.some(
        (b) => b.includes("hikari-catalog") && b.includes("catalog_anime") && b.includes("extra"),
      ),
    );
    assert.ok(
      blockedWithFlag.validation.blockers.some(
        (b) => b.includes("hikari-episodes") && b.includes("catalog_episode") && b.includes("extra"),
      ),
    );
    // Extras permanecem intactos e nada foi gravado enquanto há bloqueio
    assert.equal(
      (await fx.catalogDb.execute(`SELECT COUNT(*) AS c FROM "catalog_anime" WHERE "id" = 'extra-cat-upd'`)).rows[0]?.c,
      1,
    );
    assert.equal(
      (await fx.episodesDb.execute(`SELECT COUNT(*) AS c FROM "catalog_episode" WHERE "id" = 'extra-ep-upd'`)).rows[0]?.c,
      1,
    );
    assert.equal(
      String(
        (await fx.catalogDb.execute(`SELECT "title" FROM "catalog_anime" WHERE "id" = 'anime-1'`)).rows[0]?.title,
      ),
      "Local Divergent",
    );

    // Sem extras, updateDivergent: true atualiza exclusivamente o divergente
    await fx.catalogDb.execute(`DELETE FROM "catalog_anime" WHERE "id" = 'extra-cat-upd'`);
    await fx.episodesDb.execute(`DELETE FROM "catalog_episode" WHERE "id" = 'extra-ep-upd'`);

    const resolved = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      updateDivergent: true,
      reconcilePublicRead: true,
    });
    assert.equal(resolved.ok, true, resolved.errors.join(" | "));
    assert.equal(resolved.entities.catalog_anime.divergentCount, 1);
    assert.equal(resolved.entities.catalog_anime.updatedCount, 1);
    assert.equal(resolved.entities.catalog_episode.updatedCount, 0);
    assert.equal(
      String(
        (await fx.catalogDb.execute(`SELECT "title" FROM "catalog_anime" WHERE "id" = 'anime-1'`)).rows[0]?.title,
      ),
      "Frieren",
    );
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (07): reconciliação autorizada corrige projeções divergentes", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.publicReadDb.execute(
      `UPDATE "public_anime_projection" SET "title" = 'Outdated Proj Title' WHERE "anime_id" = 'anime-1'`,
    );
    await fx.publicReadDb.execute(
      `INSERT INTO "public_anime_projection" ("anime_id", "title") VALUES ('stale-orphan', 'Orphan')`,
    );

    const run = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      reconcilePublicRead: true,
    });
    assert.equal(run.ok, true, run.errors.join(" | "));
    assert.equal(run.validation.ok, true);
    assert.equal(run.publicRead.consistencyBefore?.ok, false);
    assert.deepEqual(run.publicRead.consistencyBefore?.staleAnimeIds, ["anime-1"]);
    assert.deepEqual(run.publicRead.consistencyBefore?.orphanAnimeIds, ["stale-orphan"]);
    assert.equal(run.publicRead.synced, true);
    assert.equal(run.publicRead.consistencyAfter?.ok, true);

    assert.equal(
      String(
        (await fx.publicReadDb.execute(`SELECT "title" FROM "public_anime_projection" WHERE "anime_id" = 'anime-1'`)).rows[0]?.title,
      ),
      "Frieren",
    );
    assert.equal(
      (await fx.publicReadDb.execute(`SELECT COUNT(*) AS c FROM "public_anime_projection" WHERE "anime_id" = 'stale-orphan'`)).rows[0]?.c,
      0,
    );
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (08): divergência sem autorização permanece intacta e reprova", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.publicReadDb.execute(
      `UPDATE "public_anime_projection" SET "title" = 'Tampered Proj Title' WHERE "anime_id" = 'anime-1'`,
    );

    const run = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      reconcilePublicRead: false,
    });
    assert.equal(run.ok, false);
    assert.equal(run.validation.ok, false);
    assert.equal(run.publicRead.synced, false);
    assert.equal(run.publicRead.consistencyBefore?.ok, false);
    assert.deepEqual(run.publicRead.consistencyBefore?.staleAnimeIds, ["anime-1"]);
    assert.equal(run.publicRead.consistencyAfter?.ok, false);
    assert.deepEqual(run.publicRead.consistencyAfter?.staleAnimeIds, ["anime-1"]);
    assert.ok(run.validation.blockers.some((b) => b.includes("hikari-public-read")));
    assert.equal(
      String(
        (await fx.publicReadDb.execute(`SELECT "title" FROM "public_anime_projection" WHERE "anime_id" = 'anime-1'`)).rows[0]?.title,
      ),
      "Tampered Proj Title",
    );
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (09): órfão sem autorização permanece intacto e reprova", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.publicReadDb.execute(
      `INSERT INTO "public_anime_projection" ("anime_id", "title") VALUES ('orphan-proj', 'Orphan')`,
    );

    const run = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      reconcilePublicRead: false,
    });
    assert.equal(run.ok, false);
    assert.equal(run.validation.ok, false);
    assert.equal(run.publicRead.synced, false);
    assert.equal(run.publicRead.consistencyBefore?.ok, false);
    assert.deepEqual(run.publicRead.consistencyBefore?.orphanAnimeIds, ["orphan-proj"]);
    assert.equal(run.publicRead.consistencyAfter?.ok, false);
    assert.deepEqual(run.publicRead.consistencyAfter?.orphanAnimeIds, ["orphan-proj"]);
    assert.ok(run.validation.blockers.some((b) => b.includes("hikari-public-read")));
    assert.equal(
      (await fx.publicReadDb.execute(`SELECT COUNT(*) AS c FROM "public_anime_projection" WHERE "anime_id" = 'orphan-proj'`)).rows[0]?.c,
      1,
    );
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (10): projeção ausente após execução reprova", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.publicReadDb.execute(
      `DELETE FROM "public_anime_projection" WHERE "anime_id" = 'anime-1'`,
    );

    // Sem autorização: não insere e reprova
    const unauthorizedRun = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      reconcilePublicRead: false,
    });
    assert.equal(unauthorizedRun.ok, false);
    assert.equal(unauthorizedRun.publicRead.consistencyAfter?.ok, false);
    assert.deepEqual(unauthorizedRun.publicRead.consistencyAfter?.missingAnimeIds, ["anime-1"]);
    assert.equal(
      (await fx.publicReadDb.execute(`SELECT COUNT(*) AS c FROM "public_anime_projection" WHERE "anime_id" = 'anime-1'`)).rows[0]?.c,
      0,
    );

    // Mesmo com autorização, se a projeção permanecer ausente após execução, reprova
    const stubbornClient = wrapClientIgnoringSql(fx.publicReadDb, (sql) =>
      /INSERT\s+INTO\s+"public_anime_projection"/i.test(sql),
    );
    const failedPersistRun = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      publicReadClientOverride: stubbornClient,
      mode: "execute",
      reconcilePublicRead: true,
    });
    assert.equal(failedPersistRun.ok, false);
    assert.equal(failedPersistRun.validation.ok, false);
    assert.equal(failedPersistRun.publicRead.consistencyAfter?.ok, false);
    assert.deepEqual(failedPersistRun.publicRead.consistencyAfter?.missingAnimeIds, ["anime-1"]);
    assert.equal(
      (await fx.publicReadDb.execute(`SELECT COUNT(*) AS c FROM "public_anime_projection" WHERE "anime_id" = 'anime-1'`)).rows[0]?.c,
      0,
    );
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (11): projeção divergente após execução reprova", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.publicReadDb.execute(
      `UPDATE "public_anime_projection" SET "title" = 'Still Divergent' WHERE "anime_id" = 'anime-1'`,
    );
    const stubbornClient = wrapClientIgnoringSql(fx.publicReadDb, (sql) =>
      /INSERT\s+INTO\s+"public_anime_projection"/i.test(sql),
    );

    const run = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      publicReadClientOverride: stubbornClient,
      mode: "execute",
      reconcilePublicRead: true,
    });
    assert.equal(run.ok, false);
    assert.equal(run.validation.ok, false);
    assert.equal(run.publicRead.consistencyAfter?.ok, false);
    assert.deepEqual(run.publicRead.consistencyAfter?.staleAnimeIds, ["anime-1"]);
    assert.ok(run.validation.blockers.some((b) => b.includes("staleAnime=1")));
    assert.equal(
      String(
        (await fx.publicReadDb.execute(`SELECT "title" FROM "public_anime_projection" WHERE "anime_id" = 'anime-1'`)).rows[0]?.title,
      ),
      "Still Divergent",
    );
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (12): projeção órfã após execução reprova", async () => {
  const fx = await createSeededSplitFixture();
  try {
    await fx.publicReadDb.execute(
      `INSERT INTO "public_anime_projection" ("anime_id", "title") VALUES ('orphan-still-there', 'Orphan')`,
    );
    const stubbornClient = wrapClientIgnoringSql(fx.publicReadDb, (sql) =>
      /DELETE\s+FROM\s+"public_anime_projection"/i.test(sql),
    );

    const run = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      publicReadClientOverride: stubbornClient,
      mode: "execute",
      reconcilePublicRead: true,
    });
    assert.equal(run.ok, false);
    assert.equal(run.validation.ok, false);
    assert.equal(run.publicRead.consistencyAfter?.ok, false);
    assert.deepEqual(run.publicRead.consistencyAfter?.orphanAnimeIds, [
      "orphan-still-there",
    ]);
    assert.ok(run.validation.blockers.some((b) => b.includes("orphanAnime=1")));
    assert.equal(
      (await fx.publicReadDb.execute(`SELECT COUNT(*) AS c FROM "public_anime_projection" WHERE "anime_id" = 'orphan-still-there'`)).rows[0]?.c,
      1,
    );
  } finally {
    fx.close();
  }
});

test("Correção 1B.2 (13): falha em qualquer banco resulta em ok: false", async () => {
  const fx = await createSeededSplitFixture();
  try {
    const nullCat = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      catalogClientOverride: null,
    });
    assert.equal(nullCat.ok, false);
    assert.equal(nullCat.validation.ok, false);

    const nullEp = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      episodesClientOverride: null,
    });
    assert.equal(nullEp.ok, false);
    assert.equal(nullEp.validation.ok, false);

    const nullPub = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      publicReadClientOverride: null,
    });
    assert.equal(nullPub.ok, false);
    assert.equal(nullPub.validation.ok, false);

    const errCat = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      catalogClientOverride: createFailingClient(fx.catalogDb, "catalog offline"),
    });
    assert.equal(errCat.ok, false);
    assert.equal(errCat.validation.ok, false);

    const errEp = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      episodesClientOverride: createFailingClient(fx.episodesDb, "episodes offline"),
    });
    assert.equal(errEp.ok, false);
    assert.equal(errEp.validation.ok, false);

    const errPub = await runTursoSplitInitialLoad({
      ...fx.baseOpts,
      mode: "execute",
      publicReadClientOverride: createFailingClient(
        fx.publicReadDb,
        "public read offline",
      ),
    });
    assert.equal(errPub.ok, false);
    assert.equal(errPub.validation.ok, false);
  } finally {
    fx.close();
  }
});


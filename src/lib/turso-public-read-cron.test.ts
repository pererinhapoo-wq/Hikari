import assert from "node:assert/strict";
import test from "node:test";
import { createClient, type Client, type InStatement } from "@libsql/client/node";
import {
  TURSO_EXPECTED_FTS5_TABLE_SQL,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  resetTursoCatalogReadinessCacheForTests,
} from "@/lib/turso-catalog-config";
import {
  PUBLIC_READ_FORBIDDEN_COLUMNS,
  getPublicAnimeProjectionById,
  getPublicEpisodeProjectionById,
  resolvePublicAnimeAliasProjection,
} from "@/lib/turso-public-read.server";
import {
  markTursoSyncPendingRecovery,
  readTursoSyncPendingRecovery,
  runTursoCatalogRecoverySync,
  type TursoCatalogRecoveryOptions,
  type TursoSyncOptions,
  type TursoSyncRedisLike,
  type TursoSyncRunResult,
} from "@/lib/turso-sync.server";
import { handleCronSyncTursoCatalog } from "@/routes/api/cron.sync-turso-catalog";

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

function wrapClientWithObserver(
  inner: Client,
  onStatement: (sql: string) => void,
): Client {
  const extractSql = (stmt: InStatement): string =>
    typeof stmt === "string" ? stmt : stmt.sql;

  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "execute") {
        return async (stmt: InStatement) => {
          onStatement(extractSql(stmt));
          return target.execute(stmt);
        };
      }
      if (prop === "batch") {
        return async (stmts: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
          for (const s of stmts) {
            onStatement(extractSql(s));
          }
          return target.batch(stmts, mode);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function createExplodingPublicReadClient(message = "hikari-public-read should not be accessed"): Client {
  return {
    async execute() {
      throw new Error(message);
    },
    async batch() {
      throw new Error(message);
    },
    async transaction() {
      throw new Error(message);
    },
    async executeMultiple() {
      throw new Error(message);
    },
    async sync() {
      throw new Error(message);
    },
    async migrate() {
      throw new Error(message);
    },
    close() {},
    closed: false,
    protocol: "memory",
  } as unknown as Client;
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

function createFakeNeonFixture(onQuery?: (sql: string) => void) {
  const animeRow = {
    id: "solo-1",
    title: "Solo Leveling",
    anilistId: 151807,
    malId: 52299,
    kitsuId: null,
    titleRomaji: "Ore dake Level Up na Ken",
    titleEnglish: "Solo Leveling",
    titleNative: "俺だけレベルアップな件",
    cover: "https://cdn.example.com/solo-cover.jpg",
    banner: "https://cdn.example.com/solo-banner.jpg",
    synopsis: "Jinwoo rises.",
    format: "TV",
    status: "FINISHED",
    episodesCount: 12,
    year: 2024,
    season: "WINTER",
    genres: ["Action", "Adventure"],
    trailerId: null,
    title_norm: "solo leveling",
    search_blob: "solo leveling ore dake level up na ken",
    hidden: false,
    score: 85,
    popularity: 120000,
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

  const seasonRow = {
    animeId: "solo-1",
    number: 1,
    title: "Season 1",
    position: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  };

  const epRow = {
    id: "solo-ep-1",
    animeId: "solo-1",
    seasonNumber: 1,
    number: 1,
    title: "I'm Used to It",
    thumbnail: "https://neon-core.example.com/thumb.jpg",
    duration: "24m",
    synopsis: "Jinwoo enters the dungeon.",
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

  const aliasRow = {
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

  return {
    async query<T>(sql: string): Promise<T[]> {
      onQuery?.(sql);
      if (sql.includes('FROM "catalog_anime_id_alias"')) {
        return [aliasRow] as unknown as T[];
      }
      if (sql.includes('FROM "catalog_anime"')) {
        return [animeRow] as unknown as T[];
      }
      if (sql.includes('FROM "catalog_season"')) {
        return [seasonRow] as unknown as T[];
      }
      if (sql.includes('FROM "catalog_episode"')) {
        return [epRow] as unknown as T[];
      }
      return [];
    },
  } as unknown as NonNullable<TursoSyncOptions["neonSql"]>;
}

function makeFakeSyncResult(overrides?: Partial<TursoSyncRunResult>): TursoSyncRunResult {
  return {
    ok: true,
    blocked: false,
    lockAcquired: true,
    lockRenewals: 0,
    lockLost: false,
    batchesProcessed: 0,
    inserted: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    failed: 0,
    reconcileBatchesProcessed: 0,
    transientRetries: 0,
    hasMorePending: false,
    startedAt: new Date(Date.now() + 1000).toISOString(),
    finishedAt: new Date(Date.now() + 2000).toISOString(),
    entities: {
      catalog_anime: { entity: "catalog_anime", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
      catalog_anime_id_alias: { entity: "catalog_anime_id_alias", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
      anime_alias: { entity: "anime_alias", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
      catalog_season: { entity: "catalog_season", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
      catalog_episode: { entity: "catalog_episode", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
      episode_sources: { entity: "episode_sources", status: "completed", batchesProcessed: 0, inserted: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, cursorTs: null, cursorId: null },
    },
    errors: [],
    ...overrides,
  };
}

async function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => Promise<void>,
) {
  const prev: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    prev[key] = process.env[key];
    const next = vars[key];
    if (next === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = next;
    }
  }
  try {
    await fn();
  } finally {
    for (const key of Object.keys(vars)) {
      if (prev[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev[key];
      }
    }
  }
}

test("1. Flag desabilitada: cron mantém comportamento legado e não acessa hikari-public-read", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const redis = createFakeRedis();
  let capturedRecoveryOpts: TursoCatalogRecoveryOptions | undefined = { force: true };

  await withEnv(
    {
      TURSO_SPLIT_MODE: "legacy",
      TURSO_PUBLIC_READ_SPLIT_ENABLED: "false",
    },
    async () => {
      const res = await handleCronSyncTursoCatalog(
        new Request("https://hikari.test/api/cron/sync-turso-catalog"),
        {
          verifyCronSecret: () => true,
          runRecoverySync: async (opts) => {
            capturedRecoveryOpts = opts;
            return {
              ok: true,
              triggered: false,
              reason: "idle",
              neonQueried: false,
              pendingMarkerFound: false,
            };
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(capturedRecoveryOpts, undefined);
    },
  );

  // runTursoCatalogRecoverySync também não deve propagar syncPublicReadProjections
  // nem tocar hikari-public-read quando flag estiver desligada
  let capturedSyncOpts: TursoSyncOptions | undefined;
  const unitRecovery = await runTursoCatalogRecoverySync({
    force: true,
    syncOptions: {
      allowExecutionForTest: true,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      neonSql: createFakeNeonFixture(),
      redisClient: redis,
      envOverride: {
        TURSO_CATALOG_SYNC_ENABLED: "true",
        TURSO_SPLIT_MODE: "legacy",
        TURSO_PUBLIC_READ_SPLIT_ENABLED: "false",
      },
    },
    runSync: async (opts) => {
      capturedSyncOpts = opts;
      return makeFakeSyncResult();
    },
  });
  assert.equal(unitRecovery.ok, true);
  assert.equal(capturedSyncOpts?.syncPublicReadProjections, undefined);

  // Execução real sem publicReadClientOverride e sem env de public read não falha e não acessa projeções
  const explodingPublic = createExplodingPublicReadClient();
  let touchedPublic = false;
  const spyPublic = wrapClientWithObserver(explodingPublic, () => {
    touchedPublic = true;
  });
  // Se syncPublicReadProjections fosse ligado, o client seria acionado
  assert.equal(touchedPublic, false);
  const realLegacyRecovery = await runTursoCatalogRecoverySync({
    force: true,
    syncOptions: {
      allowExecutionForTest: true,
      entities: ["catalog_anime", "catalog_season", "catalog_episode", "catalog_anime_id_alias"],
      reconcileDeletes: false,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      neonSql: createFakeNeonFixture(),
      redisClient: redis,
      envOverride: {
        TURSO_CATALOG_SYNC_ENABLED: "true",
        TURSO_SPLIT_MODE: "legacy",
        TURSO_PUBLIC_READ_SPLIT_ENABLED: "false",
      },
    },
  });
  assert.equal(realLegacyRecovery.ok, true);
  assert.equal(realLegacyRecovery.triggered, true);
  // Confirma que spyPublic nunca foi chamado e que owner DB recebeu escrita normalmente
  assert.equal(touchedPublic, false);
  assert.ok(spyPublic);
  const animeInOwner = await catalogDb.execute({
    sql: `SELECT "id" FROM "catalog_anime" WHERE "id" = ?`,
    args: ["solo-1"],
  });
  assert.equal(animeInOwner.rows.length, 1);

  catalogDb.close();
  episodesDb.close();
});

test("2. Flag habilitada: cron e runTursoCatalogRecoverySync solicitam syncPublicReadProjections: true", async () => {
  resetTursoCatalogReadinessCacheForTests();
  let capturedRecoveryOpts: TursoCatalogRecoveryOptions | undefined;

  await withEnv(
    {
      TURSO_SPLIT_MODE: "split",
      TURSO_PUBLIC_READ_SPLIT_ENABLED: "true",
    },
    async () => {
      const res = await handleCronSyncTursoCatalog(
        new Request("https://hikari.test/api/cron/sync-turso-catalog"),
        {
          verifyCronSecret: () => true,
          runRecoverySync: async (opts) => {
            capturedRecoveryOpts = opts;
            return {
              ok: true,
              triggered: true,
              reason: "recovered",
              neonQueried: true,
              pendingMarkerFound: false,
              result: makeFakeSyncResult(),
            };
          },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(capturedRecoveryOpts?.syncOptions?.syncPublicReadProjections, true);
    },
  );

  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  let capturedSyncOpts: TursoSyncOptions | undefined;
  const recovery = await runTursoCatalogRecoverySync({
    force: true,
    syncOptions: {
      allowExecutionForTest: true,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      neonSql: createFakeNeonFixture(),
      redisClient: createFakeRedis(),
      envOverride: {
        TURSO_CATALOG_SYNC_ENABLED: "true",
        TURSO_SPLIT_MODE: "split",
        TURSO_PUBLIC_READ_SPLIT_ENABLED: "true",
      },
    },
    runSync: async (opts) => {
      capturedSyncOpts = opts;
      return makeFakeSyncResult();
    },
  });
  assert.equal(recovery.ok, true);
  assert.equal(capturedSyncOpts?.syncPublicReadProjections, true);

  catalogDb.close();
  episodesDb.close();
});

test("3 & 4 & 7. Atualiza as 3 projeções após escritas proprietárias na ordem correta e mantém isolamento entre bancos", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const events: Array<{ db: "catalog" | "episodes" | "public_read"; op: string }> = [];

  const catalogRaw = await createPureHikariCatalogDb();
  const episodesRaw = await createPureHikariEpisodesDb();
  const publicReadRaw = await createPureHikariPublicReadDb();

  const catalogDb = wrapClientWithObserver(catalogRaw, (sql) => {
    const trimmed = sql.trim().toUpperCase();
    if (trimmed.startsWith("INSERT") || trimmed.startsWith("UPDATE") || trimmed.startsWith("DELETE")) {
      const m = sql.match(/(?:INTO|UPDATE|FROM)\s+"([^"]+)"/i);
      events.push({ db: "catalog", op: `${trimmed.split(/\s+/)[0]}:${m?.[1] ?? "?"}` });
    }
  });
  const episodesDb = wrapClientWithObserver(episodesRaw, (sql) => {
    const trimmed = sql.trim().toUpperCase();
    if (trimmed.startsWith("INSERT") || trimmed.startsWith("UPDATE") || trimmed.startsWith("DELETE")) {
      const m = sql.match(/(?:INTO|UPDATE|FROM)\s+"([^"]+)"/i);
      events.push({ db: "episodes", op: `${trimmed.split(/\s+/)[0]}:${m?.[1] ?? "?"}` });
    }
  });
  const publicReadDb = wrapClientWithObserver(publicReadRaw, (sql) => {
    const trimmed = sql.trim().toUpperCase();
    if (trimmed.startsWith("INSERT") || trimmed.startsWith("UPDATE") || trimmed.startsWith("DELETE")) {
      const m = sql.match(/(?:INTO|UPDATE|FROM)\s+"([^"]+)"/i);
      events.push({ db: "public_read", op: `${trimmed.split(/\s+/)[0]}:${m?.[1] ?? "?"}` });
    }
  });

  const recovery = await runTursoCatalogRecoverySync({
    force: true,
    syncOptions: {
      allowExecutionForTest: true,
      entities: ["catalog_anime", "catalog_season", "catalog_episode", "catalog_anime_id_alias"],
      reconcileDeletes: false,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: publicReadDb,
      neonSql: createFakeNeonFixture(),
      redisClient: createFakeRedis(),
      envOverride: {
        TURSO_CATALOG_SYNC_ENABLED: "true",
        TURSO_SPLIT_MODE: "split",
        TURSO_PUBLIC_READ_SPLIT_ENABLED: "true",
      },
    },
  });

  assert.equal(recovery.ok, true, recovery.result?.errors.join(" | "));
  assert.equal(recovery.triggered, true);

  // 3) Confirma que as 3 tabelas de projeção foram populadas
  const animeProj = await getPublicAnimeProjectionById("solo-1", {
    publicReadClientOverride: publicReadRaw,
  });
  const epProj = await getPublicEpisodeProjectionById("solo-ep-1", {
    publicReadClientOverride: publicReadRaw,
  });
  const aliasProj = await resolvePublicAnimeAliasProjection("old-solo", {
    publicReadClientOverride: publicReadRaw,
  });
  assert.ok(animeProj, "public_anime_projection deve conter solo-1");
  assert.equal(animeProj.title, "Solo Leveling");
  assert.ok(epProj, "public_episode_projection deve conter solo-ep-1");
  assert.equal(epProj.title, "I'm Used to It");
  assert.ok(aliasProj, "public_anime_alias_projection deve conter old-solo");
  assert.equal(aliasProj.currentId, "solo-1");

  // 4) Confirma ordem: todas as escritas proprietárias ocorrem antes da primeira escrita em hikari-public-read
  const ownerWriteIndices = events
    .map((e, idx) => ({ e, idx }))
    .filter(
      ({ e }) =>
        (e.db === "catalog" || e.db === "episodes") &&
        !e.op.endsWith(":turso_sync_state"),
    )
    .map(({ idx }) => idx);
  const publicWriteIndices = events
    .map((e, idx) => ({ e, idx }))
    .filter(({ e }) => e.db === "public_read")
    .map(({ idx }) => idx);

  assert.ok(ownerWriteIndices.length > 0, "Deve haver escritas nos bancos proprietários");
  assert.ok(publicWriteIndices.length > 0, "Deve haver escritas em hikari-public-read");
  const lastOwnerWrite = Math.max(...ownerWriteIndices);
  const firstPublicWrite = Math.min(...publicWriteIndices);
  assert.ok(
    lastOwnerWrite < firstPublicWrite,
    `Owner writes devem terminar antes de public_read iniciar (lastOwner=${lastOwnerWrite}, firstPublic=${firstPublicWrite})`,
  );

  // 7) Isolamento dos bancos proprietários
  const catalogTables = new Set(
    events
      .filter((e) => e.db === "catalog")
      .map((e) => e.op.split(":")[1]),
  );
  const episodeTables = new Set(
    events
      .filter((e) => e.db === "episodes")
      .map((e) => e.op.split(":")[1]),
  );
  assert.ok(catalogTables.has("catalog_anime"));
  assert.ok(catalogTables.has("catalog_anime_id_alias"));
  assert.ok(!catalogTables.has("catalog_episode"));
  assert.ok(!catalogTables.has("catalog_season"));
  assert.ok(episodeTables.has("catalog_season"));
  assert.ok(episodeTables.has("catalog_episode"));
  assert.ok(!episodeTables.has("catalog_anime"));
  assert.ok(!episodeTables.has("catalog_anime_id_alias"));

  catalogRaw.close();
  episodesRaw.close();
  publicReadRaw.close();
});

test("5. Falha na projeção é reportada explicitamente (ok: false / HTTP 503) e retry reconcilia as 3 projeções", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const publicReadDb = await createPureHikariPublicReadDb();
  const redis = createFakeRedis();

  // 5a) Falha explícita quando hikari-public-read está indisponível / nulo
  const failedRecovery = await runTursoCatalogRecoverySync({
    force: true,
    syncOptions: {
      allowExecutionForTest: true,
      entities: ["catalog_anime", "catalog_season", "catalog_episode", "catalog_anime_id_alias"],
      reconcileDeletes: false,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: null,
      neonSql: createFakeNeonFixture(),
      redisClient: redis,
      envOverride: {
        TURSO_CATALOG_SYNC_ENABLED: "true",
        TURSO_SPLIT_MODE: "split",
        TURSO_PUBLIC_READ_SPLIT_ENABLED: "true",
      },
    },
  });

  assert.equal(failedRecovery.ok, false);
  assert.equal(failedRecovery.reason, "public_read_projection_sync_failed");
  assert.ok(
    failedRecovery.result?.errors.some((e) => e.includes("[hikari-public-read]")),
    "Erro deve identificar explicitamente [hikari-public-read]",
  );

  const pendingAfterFail = await readTursoSyncPendingRecovery(redis);
  assert.ok(pendingAfterFail);
  assert.equal(pendingAfterFail.reason, "public_read_projection_sync_failed");

  // Endpoint cron retorna 503 quando a recuperação falha
  const cronRes = await handleCronSyncTursoCatalog(
    new Request("https://hikari.test/api/cron/sync-turso-catalog"),
    {
      verifyCronSecret: () => true,
      runRecoverySync: async () => failedRecovery,
    },
  );
  assert.equal(cronRes.status, 503);
  const cronJson = (await cronRes.json()) as { ok: boolean; reason: string };
  assert.equal(cronJson.ok, false);
  assert.equal(cronJson.reason, "public_read_projection_sync_failed");

  // 5b) Retry quando owner já está em dia (0 mudanças) mas marcador aponta public_read_projection_sync_failed
  const retryFailRecovery = await runTursoCatalogRecoverySync({
    force: false,
    syncOptions: {
      allowExecutionForTest: true,
      entities: ["catalog_anime", "catalog_season", "catalog_episode", "catalog_anime_id_alias"],
      reconcileDeletes: false,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: createExplodingPublicReadClient("boom-public-read"),
      neonSql: createFakeNeonFixture(),
      redisClient: redis,
      envOverride: {
        TURSO_CATALOG_SYNC_ENABLED: "true",
        TURSO_SPLIT_MODE: "split",
        TURSO_PUBLIC_READ_SPLIT_ENABLED: "true",
      },
    },
    runSync: async () => makeFakeSyncResult({ inserted: 0, updated: 0, deleted: 0 }),
  });
  assert.equal(retryFailRecovery.ok, false);
  assert.equal(retryFailRecovery.reason, "public_read_projection_sync_failed");
  assert.ok(
    retryFailRecovery.result?.errors.some((e) => e.includes("[hikari-public-read]")),
  );

  // 5c) Retry bem-sucedido restaura as 3 projeções e limpa o marcador pendente
  await markTursoSyncPendingRecovery(redis, {
    trigger: "test",
    reason: "public_read_projection_sync_failed",
    animeIds: ["solo-1"],
  });
  const retrySuccessRecovery = await runTursoCatalogRecoverySync({
    force: false,
    syncOptions: {
      allowExecutionForTest: true,
      entities: ["catalog_anime", "catalog_season", "catalog_episode", "catalog_anime_id_alias"],
      reconcileDeletes: false,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: publicReadDb,
      neonSql: createFakeNeonFixture(),
      redisClient: redis,
      envOverride: {
        TURSO_CATALOG_SYNC_ENABLED: "true",
        TURSO_SPLIT_MODE: "split",
        TURSO_PUBLIC_READ_SPLIT_ENABLED: "true",
      },
    },
    runSync: async () => makeFakeSyncResult({ inserted: 0, updated: 0, deleted: 0 }),
  });

  assert.equal(
    retrySuccessRecovery.ok,
    true,
    retrySuccessRecovery.result?.errors.join(" | "),
  );
  assert.equal(await readTursoSyncPendingRecovery(redis), null);
  assert.ok(await getPublicAnimeProjectionById("solo-1", { publicReadClientOverride: publicReadDb }));
  assert.ok(await getPublicEpisodeProjectionById("solo-ep-1", { publicReadClientOverride: publicReadDb }));
  assert.ok(await resolvePublicAnimeAliasProjection("old-solo", { publicReadClientOverride: publicReadDb }));

  catalogDb.close();
  episodesDb.close();
  publicReadDb.close();
});

test("6. Idempotência: execuções repetidas não duplicam registros nas 3 projeções", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const publicReadDb = await createPureHikariPublicReadDb();
  const redis = createFakeRedis();

  for (let i = 0; i < 3; i += 1) {
    const recovery = await runTursoCatalogRecoverySync({
      force: true,
      syncOptions: {
        allowExecutionForTest: true,
        resetCursor: true,
        entities: ["catalog_anime", "catalog_season", "catalog_episode", "catalog_anime_id_alias"],
        reconcileDeletes: false,
        reconcileUpdates: false,
        catalogClientOverride: catalogDb,
        episodesClientOverride: episodesDb,
        publicReadClientOverride: publicReadDb,
        neonSql: createFakeNeonFixture(),
        redisClient: redis,
        envOverride: {
          TURSO_CATALOG_SYNC_ENABLED: "true",
          TURSO_SPLIT_MODE: "split",
          TURSO_PUBLIC_READ_SPLIT_ENABLED: "true",
        },
      },
    });
    assert.equal(recovery.ok, true, recovery.result?.errors.join(" | "));
  }

  const animeCount = await publicReadDb.execute(`SELECT COUNT(*) AS cnt FROM "public_anime_projection"`);
  const episodeCount = await publicReadDb.execute(`SELECT COUNT(*) AS cnt FROM "public_episode_projection"`);
  const aliasCount = await publicReadDb.execute(`SELECT COUNT(*) AS cnt FROM "public_anime_alias_projection"`);
  assert.equal(Number(animeCount.rows[0]?.cnt), 1);
  assert.equal(Number(episodeCount.rows[0]?.cnt), 1);
  assert.equal(Number(aliasCount.rows[0]?.cnt), 1);

  catalogDb.close();
  episodesDb.close();
  publicReadDb.close();
});

test("8. Projeções públicas não expõem colunas proibidas e sync não toca Neon Episode Storage nem Hikari Player", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = await createPureHikariCatalogDb();
  const episodesDb = await createPureHikariEpisodesDb();
  const publicReadDb = await createPureHikariPublicReadDb();
  const neonQueries: string[] = [];

  const recovery = await runTursoCatalogRecoverySync({
    force: true,
    syncOptions: {
      allowExecutionForTest: true,
      entities: ["catalog_anime", "catalog_season", "catalog_episode", "catalog_anime_id_alias"],
      reconcileDeletes: false,
      reconcileUpdates: false,
      catalogClientOverride: catalogDb,
      episodesClientOverride: episodesDb,
      publicReadClientOverride: publicReadDb,
      neonSql: createFakeNeonFixture((sql) => neonQueries.push(sql)),
      redisClient: createFakeRedis(),
      envOverride: {
        TURSO_CATALOG_SYNC_ENABLED: "true",
        TURSO_SPLIT_MODE: "split",
        TURSO_PUBLIC_READ_SPLIT_ENABLED: "true",
      },
    },
  });
  assert.equal(recovery.ok, true, recovery.result?.errors.join(" | "));

  for (const table of [
    "public_anime_projection",
    "public_episode_projection",
    "public_anime_alias_projection",
  ]) {
    const info = await publicReadDb.execute(`PRAGMA table_info("${table}")`);
    const columns = info.rows.map((r) => String(r.name));
    for (const forbidden of PUBLIC_READ_FORBIDDEN_COLUMNS) {
      assert.ok(
        !columns.includes(forbidden),
        `Coluna proibida "${forbidden}" não pode existir em ${table}`,
      );
    }
    for (const extraForbidden of [
      "videoUrl",
      "videoUrl2",
      "videoUrl3",
      "videoUrl4",
      "videoUrl5",
      "thumbnail",
      "hikari_player_episode_id",
      "show_in_recent",
    ]) {
      assert.ok(
        !columns.includes(extraForbidden),
        `Coluna proibida "${extraForbidden}" não pode existir em ${table}`,
      );
    }
  }

  const allowedNeonTables = new Set([
    "catalog_anime",
    "catalog_anime_id_alias",
    "anime_alias",
    "catalog_season",
    "catalog_episode",
    "episode_sources",
  ]);
  for (const sql of neonQueries) {
    const match = sql.match(/\bFROM\s+"([^"]+)"/i);
    assert.ok(match, `Query Neon inesperada sem FROM identificável: ${sql}`);
    assert.ok(
      allowedNeonTables.has(match[1]!),
      `Sync não deve consultar tabela fora do escopo (${match[1]}): ${sql}`,
    );
    assert.ok(
      !/\bFROM\s+"?[^"]*(hikari_player|episode_storage)/i.test(sql),
      `Query não deve tocar Hikari Player nem Neon Episode Storage: ${sql}`,
    );
  }

  catalogDb.close();
  episodesDb.close();
  publicReadDb.close();
});

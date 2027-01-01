import { TURSO_CATALOG_MIGRATIONS, TURSO_CATALOG_PRIMARY_MIGRATIONS } from "./turso-schema.server";
import { TURSO_ENTITIES_MIGRATIONS } from "./turso-entities-schema.server";

export interface OfflineSchemaMigration {
  version: number;
  name: string;
  statements: readonly string[];
}

export interface OfflineFourDbSchemaPlan {
  catalog: readonly OfflineSchemaMigration[];
  entities: readonly OfflineSchemaMigration[];
  episodes: readonly OfflineSchemaMigration[];
  publicRead: readonly OfflineSchemaMigration[];
  catalogBootstrap: readonly string[];
  entitiesBootstrap: readonly string[];
  episodesBootstrap: readonly string[];
  publicReadBootstrap: readonly string[];
}

export const TURSO_FOUR_DB_MIGRATIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS "_turso_migrations" (
  "version" INTEGER NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)`;

export const TURSO_CATALOG_SYNC_STATE_SQL = `CREATE TABLE IF NOT EXISTS "turso_sync_state" (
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
)`;

export const TURSO_PUBLIC_READ_MIGRATIONS: readonly OfflineSchemaMigration[] = [
  {
    version: 1,
    name: "0001_public_read_projection",
    statements: [
      `CREATE TABLE IF NOT EXISTS "public_anime_projection" (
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
      `CREATE INDEX IF NOT EXISTS "public_anime_projection_popularity_idx"
        ON "public_anime_projection" ("hidden", "archived_at", "popularity" DESC)`,
      `CREATE INDEX IF NOT EXISTS "public_anime_projection_trending_idx"
        ON "public_anime_projection" ("hidden", "archived_at", "trending" DESC)`,
      `CREATE INDEX IF NOT EXISTS "public_anime_projection_season_year_idx"
        ON "public_anime_projection" ("season", "year")`,
      `CREATE INDEX IF NOT EXISTS "public_anime_projection_updated_idx"
        ON "public_anime_projection" ("updated_at" DESC)`,
      `CREATE TABLE IF NOT EXISTS "public_episode_projection" (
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
      `CREATE INDEX IF NOT EXISTS "public_episode_projection_anime_order_idx"
        ON "public_episode_projection" ("anime_id", "published", "season_number", "episode_number")`,
      `CREATE INDEX IF NOT EXISTS "public_episode_projection_recent_idx"
        ON "public_episode_projection" ("published", "published_at" DESC)`,
      `CREATE INDEX IF NOT EXISTS "public_episode_projection_playable_idx"
        ON "public_episode_projection" ("published", "has_playable_source", "published_at" DESC)`,
      `CREATE TABLE IF NOT EXISTS "public_anime_alias_projection" (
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
      `CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_current_idx"
        ON "public_anime_alias_projection" ("current_id")`,
      `CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_anilist_idx"
        ON "public_anime_alias_projection" ("anilist_id", "is_dubbed")`,
      `CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_mal_idx"
        ON "public_anime_alias_projection" ("mal_id", "is_dubbed")`,
      `CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_kitsu_idx"
        ON "public_anime_alias_projection" ("kitsu_id", "is_dubbed")`,
    ],
  },
];

export const TURSO_EPISODE_TABLES = new Set(["catalog_season", "catalog_episode", "episode_sources"]);
const SHARED_CONTROL_TABLES = new Set(["turso_sync_state"]);

export function statementObjectName(sql: string): string | null {
  const createTableMatch = sql.match(/^\s*CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["']([^"']+)["']/i);
  if (createTableMatch?.[1]) return createTableMatch[1];
  const tableMatch = sql.match(/\bON\s+["']([^"']+)["']/i);
  return tableMatch?.[1] ?? null;
}

function belongsToEpisodeStore(sql: string): boolean {
  const objectName = statementObjectName(sql);
  return Boolean(objectName && (TURSO_EPISODE_TABLES.has(objectName) || SHARED_CONTROL_TABLES.has(objectName)));
}

function sanitizeEpisodeStatement(sql: string): string {
  return sql
    .replace(/^\s*"thumbnail" TEXT,\s*\r?\n/gm, "")
    .replace(/^\s*"hikari_player_episode_id" TEXT,\s*\r?\n/gm, "")
    .replace(/"animeId" TEXT NOT NULL REFERENCES "catalog_anime" \("id"\) ON DELETE CASCADE/g, '"animeId" TEXT NOT NULL');
}

export function createOfflineFourDbSchemaPlan(): OfflineFourDbSchemaPlan {
  const episodes: OfflineSchemaMigration[] = [];
  for (const migration of TURSO_CATALOG_MIGRATIONS) {
    if (migration.version === 6) continue;
    const statements = migration.statements.filter(belongsToEpisodeStore).map(sanitizeEpisodeStatement);
    if (statements.length > 0) episodes.push({ ...migration, statements });
  }
  episodes.push({
    version: 4,
    name: "0004_turso_episodes_thumbnail",
    statements: [
      `ALTER TABLE "catalog_episode" ADD COLUMN "thumbnail" TEXT`,
    ],
  });

  return {
    catalog: TURSO_CATALOG_PRIMARY_MIGRATIONS.map((migration) => ({ ...migration, statements: [...migration.statements] })),
    entities: TURSO_ENTITIES_MIGRATIONS.map((migration) => ({ ...migration, statements: [...migration.statements] })),
    episodes,
    publicRead: TURSO_PUBLIC_READ_MIGRATIONS.map((migration) => ({ ...migration, statements: [...migration.statements] })),
    catalogBootstrap: [TURSO_FOUR_DB_MIGRATIONS_TABLE_SQL, TURSO_CATALOG_SYNC_STATE_SQL],
    entitiesBootstrap: [TURSO_FOUR_DB_MIGRATIONS_TABLE_SQL],
    episodesBootstrap: [TURSO_FOUR_DB_MIGRATIONS_TABLE_SQL],
    publicReadBootstrap: [TURSO_FOUR_DB_MIGRATIONS_TABLE_SQL],
  };
}

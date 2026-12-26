
import { randomUUID } from "node:crypto";
import type { Client, InArgs, InStatement, ResultSet } from "@libsql/client/web";
import {
  executeTursoCatalogBatch,
  executeTursoCatalogPrimaryBatch,
  executeTursoCatalogPrimaryQuery,
  executeTursoCatalogQuery,
  executeTursoEpisodesBatch,
  executeTursoEpisodesQuery,
  type TursoCatalogEnvInput,
} from "@/lib/turso-catalog";
import { TursoError } from "@/lib/turso-errors";
import {
  executeTursoStagingBatch,
  executeTursoStagingQuery,
} from "@/lib/turso-staging.server";
import {
  TURSO_PUBLIC_CATALOG_TABLES,
  TURSO_CATALOG_PRIMARY_TABLES,
  TURSO_CATALOG_PRIMARY_REQUIRED_TABLES,
  TURSO_EPISODES_TABLES,
  TURSO_CONTROL_TABLES,
  TURSO_SEARCH_INDEX_TABLES,
  TURSO_EXPECTED_CATALOG_INDEXES,
  TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES,
  TURSO_EPISODES_EXPECTED_INDEXES,
  TURSO_EXPECTED_SEARCH_TRIGGERS,
  TURSO_EXPECTED_FTS5_TABLE_SQL,
  TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS,
  TURSO_FTS5_COMBINED_TEXT_EXPR,
  TURSO_LEGACY_MIN_SCHEMA_VERSION,
  TURSO_FTS5_MIN_SCHEMA_VERSION,
  LATEST_TURSO_CATALOG_SCHEMA_VERSION,
  LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION,
  LATEST_TURSO_EPISODES_SCHEMA_VERSION,
  getConfiguredTursoSearchMode,
  getRequiredTursoSchemaVersion,
  normalizeSqliteObjectSql,
  resolveTursoConnectionProfile,
  type TursoConnectionProfile,
  type TursoPendingMigrationInfo,
  type TursoSearchMode,
  type TursoSearchTriggerName,
} from "@/lib/turso-catalog-config";

export {
  TURSO_PUBLIC_CATALOG_TABLES,
  TURSO_CONTROL_TABLES,
  TURSO_SEARCH_INDEX_TABLES,
  TURSO_EXPECTED_CATALOG_INDEXES,
  TURSO_EXPECTED_SEARCH_TRIGGERS,
  TURSO_LEGACY_MIN_SCHEMA_VERSION,
  TURSO_FTS5_MIN_SCHEMA_VERSION,
  LATEST_TURSO_CATALOG_SCHEMA_VERSION,
};

export type TursoPublicCatalogTable =
  (typeof TURSO_PUBLIC_CATALOG_TABLES)[number];

export const TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY =
  "catalog_anime_fts_backfill";
export const TURSO_CATALOG_FTS_BACKFILL_LOCK_ENTITY =
  "catalog_anime_fts_backfill_lock";
const TURSO_FTS_BACKFILL_DEFAULT_LEASE_MS = 120_000;

const FTS5_SHADOW_TABLE_PATTERN =
  /^catalog_anime_fts_(?:data|idx|content|docsize|config)$/;

const NORMALIZED_EXPECTED_FTS5_TABLE_SQL = normalizeSqliteObjectSql(
  TURSO_EXPECTED_FTS5_TABLE_SQL,
);

const NORMALIZED_EXPECTED_TRIGGER_SQL: Record<TursoSearchTriggerName, string> =
  {
    catalog_anime_fts_ai: normalizeSqliteObjectSql(
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_ai,
    ),
    catalog_anime_fts_au: normalizeSqliteObjectSql(
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_au,
    ),
    catalog_anime_fts_ad: normalizeSqliteObjectSql(
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_ad,
    ),
    anime_alias_fts_ai: normalizeSqliteObjectSql(
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_ai,
    ),
    anime_alias_fts_au: normalizeSqliteObjectSql(
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_au,
    ),
    anime_alias_fts_ad: normalizeSqliteObjectSql(
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_ad,
    ),
  };

export interface TursoSchemaMigration {
  version: number;
  name: string;
  statements: readonly string[];
}

/**
 * Migrations versionadas e idempotentes do catálogo público no Turso (libSQL/SQLite).
 * Contém exclusivamente dados públicos de catálogo + tabelas internas de controle/cursor.
 * Nunca inclui tabelas ou colunas privadas/autenticação/usuários (ex.: authorId, manual_fields).
 */
export const TURSO_CATALOG_MIGRATIONS: readonly TursoSchemaMigration[] = [
  {
    version: 1,
    name: "0001_turso_public_catalog_core",
    statements: [
      `CREATE TABLE IF NOT EXISTS "catalog_anime" (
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
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_season" (
        "animeId" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "number" INTEGER NOT NULL,
        "title" TEXT,
        "position" INTEGER NOT NULL DEFAULT 0,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "number")
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_episode" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "animeId" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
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
        "hikari_player_episode_id" TEXT,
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
      `CREATE TABLE IF NOT EXISTS "episode_sources" (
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
      `CREATE TABLE IF NOT EXISTS "catalog_anime_id_alias" (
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
      `CREATE TABLE IF NOT EXISTS "anime_alias" (
        "anime_id" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "alias" TEXT NOT NULL,
        "alias_norm" TEXT NOT NULL,
        PRIMARY KEY ("anime_id", "alias_norm")
      )`,
      `CREATE TABLE IF NOT EXISTS "turso_sync_state" (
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
    ],
  },
  {
    version: 2,
    name: "0002_turso_public_catalog_indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS "catalog_anime_anilist_idx" ON "catalog_anime" ("anilistId") WHERE "anilistId" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_mal_idx" ON "catalog_anime" ("malId") WHERE "malId" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_kitsu_idx" ON "catalog_anime" ("kitsuId") WHERE "kitsuId" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_title_norm_idx" ON "catalog_anime" ("title_norm")`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_hidden" ON "catalog_anime" ("hidden")`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_active_idx" ON "catalog_anime" ("archived_at") WHERE "archived_at" IS NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_popularity" ON "catalog_anime" ("popularity" DESC)`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_trending" ON "catalog_anime" ("trending" DESC)`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_score" ON "catalog_anime" ("score" DESC)`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_season_year" ON "catalog_anime" ("season", "year")`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_country_of_origin_idx" ON "catalog_anime" ("country_of_origin") WHERE "country_of_origin" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_duplicate_of_id_idx" ON "catalog_anime" ("duplicate_of_id") WHERE "duplicate_of_id" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_updated_id_idx" ON "catalog_anime" ("updatedAt", "id")`,
      `CREATE INDEX IF NOT EXISTS "catalog_season_anime_position_idx" ON "catalog_season" ("animeId", "position")`,
      `CREATE INDEX IF NOT EXISTS "catalog_episode_animeId_idx" ON "catalog_episode" ("animeId")`,
      `CREATE INDEX IF NOT EXISTS "catalog_episode_published_recent_idx" ON "catalog_episode" ("published", "publishedAt" DESC, "createdAt" DESC)`,
      `CREATE INDEX IF NOT EXISTS "catalog_episode_updated_id_idx" ON "catalog_episode" ("updatedAt", "id")`,
      `CREATE INDEX IF NOT EXISTS "episode_sources_ep" ON "episode_sources" ("episode_id", "priority")`,
      `CREATE INDEX IF NOT EXISTS "episode_sources_ep_lang_prio_idx" ON "episode_sources" ("episode_id", "lang", "priority", "created_at")`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "episode_sources_ep_prov_lang_url_uidx" ON "episode_sources" ("episode_id", "provider", "lang", "url_path") WHERE "url_path" IS NOT NULL AND "url_path" <> ''`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_current_id" ON "catalog_anime_id_alias" ("current_id") WHERE "current_id" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_anilist_dub" ON "catalog_anime_id_alias" ("anilist_id", "is_dubbed") WHERE "anilist_id" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_mal_dub" ON "catalog_anime_id_alias" ("mal_id", "is_dubbed") WHERE "mal_id" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_kitsu_dub" ON "catalog_anime_id_alias" ("kitsu_id", "is_dubbed") WHERE "kitsu_id" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_identity_attr" ON "catalog_anime_id_alias" ("title_norm", "format", "year", "is_dubbed") WHERE "title_norm" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "anime_alias_norm_idx" ON "anime_alias" ("alias_norm")`,
    ],
  },
  {
    version: 3,
    name: "0003_turso_catalog_additional_indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS "catalog_anime_year_upper_season_active_idx" ON "catalog_anime" ("year", UPPER(TRIM("season"))) WHERE "archived_at" IS NULL AND COALESCE("hidden", 0) = 0`,
      `CREATE INDEX IF NOT EXISTS "catalog_episode_pub_anime_order_idx" ON "catalog_episode" ("published", "animeId", "seasonNumber", "number")`,
      `CREATE INDEX IF NOT EXISTS "catalog_episode_pub_jday_anime_idx" ON "catalog_episode" ("published", julianday(COALESCE("publishedAt", "createdAt")), "animeId")`,
      `CREATE INDEX IF NOT EXISTS "episode_sources_ep_lang_status_idx" ON "episode_sources" ("episode_id", "lang", "status")`,
    ],
  },
  {
    version: 4,
    name: "0004_turso_catalog_search_fts5",
    statements: [
      TURSO_EXPECTED_FTS5_TABLE_SQL,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_ai,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_au,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_ad,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_ai,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_au,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_ad,
    ],
  },
  {
    version: 5,
    name: "0005_turso_catalog_fts5_trigger_repair",
    statements: [
      `DROP TRIGGER IF EXISTS "catalog_anime_fts_ai"`,
      `DROP TRIGGER IF EXISTS "catalog_anime_fts_au"`,
      `DROP TRIGGER IF EXISTS "catalog_anime_fts_ad"`,
      `DROP TRIGGER IF EXISTS "anime_alias_fts_ai"`,
      `DROP TRIGGER IF EXISTS "anime_alias_fts_au"`,
      `DROP TRIGGER IF EXISTS "anime_alias_fts_ad"`,

      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_ai,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_au,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.catalog_anime_fts_ad,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_ai,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_au,
      TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS.anime_alias_fts_ad,
    ],
  },
  {
    version: 6,
    name: "0006_turso_catalog_show_in_recent",
    statements: [
      `ALTER TABLE "catalog_anime" ADD COLUMN "show_in_recent" INTEGER NOT NULL DEFAULT 1`,
    ],
  },
] as const;

const TURSO_EPISODE_SCHEMA_TABLES = new Set([
  "catalog_season",
  "catalog_episode",
  "episode_sources",
]);

function getMigrationStatementTable(sql: string): string | null {
  const createTableMatch = sql.match(
    /^\s*CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["']([^"']+)["']/i,
  );
  if (createTableMatch?.[1]) return createTableMatch[1];

  const targetMatch = sql.match(/\bON\s+["']([^"']+)["']/i);
  return targetMatch?.[1] ?? null;
}

function buildPrimaryCatalogBaseMigrations(): TursoSchemaMigration[] {
  return TURSO_CATALOG_MIGRATIONS
    .filter((migration) => migration.version <= 5)
    .map((migration) => ({
      ...migration,
      statements: migration.statements
        .filter((statement) => {
          const table = getMigrationStatementTable(statement);
          return !table || !TURSO_EPISODE_SCHEMA_TABLES.has(table);
        })
        .map((statement) =>
          statement.replace(
            /^\s*"show_in_recent" INTEGER NOT NULL DEFAULT 1 CHECK \("show_in_recent" IN \(0, 1\)\),\s*\r?\n/gm,
            "",
          ),
        ),
    }));
}

export const TURSO_CATALOG_PRIMARY_MIGRATIONS: readonly TursoSchemaMigration[] = [
  ...buildPrimaryCatalogBaseMigrations(),
  {
    version: 6,
    name: "0006_turso_catalog_entities",
    statements: [
      `CREATE TABLE IF NOT EXISTS "catalog_character" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "nativeName" TEXT,
        "imageUrl" TEXT,
        "description" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_studio" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL UNIQUE,
        "logoUrl" TEXT,
        "establishedYear" INTEGER,
        "description" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_company" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL UNIQUE,
        "logoUrl" TEXT,
        "website" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_person" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "nativeName" TEXT,
        "imageUrl" TEXT,
        "biography" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "anime_character" (
        "animeId" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "characterId" TEXT NOT NULL REFERENCES "catalog_character" ("id") ON DELETE CASCADE,
        "role" TEXT NOT NULL DEFAULT 'main'
          CHECK ("role" IN ('main', 'supporting', 'background')),
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "characterId")
      )`,
      `CREATE TABLE IF NOT EXISTS "character_voice_actor" (
        "animeId" TEXT NOT NULL,
        "characterId" TEXT NOT NULL,
        "personId" TEXT NOT NULL REFERENCES "catalog_person" ("id") ON DELETE CASCADE,
        "language" TEXT NOT NULL DEFAULT 'Japanese',
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "characterId", "personId", "language"),
        FOREIGN KEY ("animeId", "characterId")
          REFERENCES "anime_character" ("animeId", "characterId") ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS "anime_studio" (
        "animeId" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "studioId" TEXT NOT NULL REFERENCES "catalog_studio" ("id") ON DELETE CASCADE,
        "isMain" INTEGER NOT NULL DEFAULT 1 CHECK ("isMain" IN (0, 1)),
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "studioId")
      )`,
      `CREATE TABLE IF NOT EXISTS "anime_company" (
        "animeId" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "companyId" TEXT NOT NULL REFERENCES "catalog_company" ("id") ON DELETE CASCADE,
        "role" TEXT NOT NULL DEFAULT 'producer'
          CHECK ("role" IN ('producer', 'licensor', 'distributor')),
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "companyId", "role")
      )`,
      `CREATE TABLE IF NOT EXISTS "anime_staff" (
        "animeId" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "personId" TEXT NOT NULL REFERENCES "catalog_person" ("id") ON DELETE CASCADE,
        "role" TEXT NOT NULL,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "personId", "role")
      )`,
      `CREATE INDEX IF NOT EXISTS "anime_character_characterId_idx"
        ON "anime_character" ("characterId")`,
      `CREATE INDEX IF NOT EXISTS "character_voice_actor_personId_idx"
        ON "character_voice_actor" ("personId")`,
      `CREATE INDEX IF NOT EXISTS "character_voice_actor_lookup_idx"
        ON "character_voice_actor" ("animeId", "characterId")`,
      `CREATE INDEX IF NOT EXISTS "anime_studio_studioId_idx"
        ON "anime_studio" ("studioId")`,
      `CREATE INDEX IF NOT EXISTS "anime_company_companyId_idx"
        ON "anime_company" ("companyId")`,
      `CREATE INDEX IF NOT EXISTS "anime_staff_personId_idx"
        ON "anime_staff" ("personId")`,
    ],
  },
];

export interface TursoSchemaEnsureResult {
  appliedVersions: number[];
  currentVersion: number;
  alreadyUpToDate: boolean;
}

export interface TursoSchemaInspectionResult {
  schemaValid: boolean;
  connectionProfile: TursoConnectionProfile;
  searchMode: TursoSearchMode;
  currentVersion: number;
  expectedVersion: number;
  latestVersion: number;
  appliedMigrations: Array<{ version: number; name: string; appliedAt: string }>;
  pendingMigrations: TursoPendingMigrationInfo[];
  existingTables: string[];
  missingTables: string[];
  existingIndexes: string[];
  missingIndexes: string[];
  existingTriggers: string[];
  missingSearchTables: string[];
  invalidSearchTables?: string[];
  missingTriggers: string[];
  invalidTriggers?: string[];
  counts: Record<TursoPublicCatalogTable, number>;
}

const CREATE_MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS "_turso_migrations" (
    "version" INTEGER NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )
`;

export interface TursoSchemaClientOptions {
  clientOverride?: Client | null;
  envOverride?: TursoCatalogEnvInput;
  searchModeOverride?: TursoSearchMode;
  connectionProfile?: TursoConnectionProfile;
  catalogPrimary?: boolean;
  episodesSplit?: boolean;
  timeoutMs?: number;
}

export interface TursoSchemaEnsureOptions extends TursoSchemaClientOptions {
  maxVersion?: number;
}

type SchemaInternalQueryOptions = {
  clientOverride?: Client | null;
  envOverride?: TursoCatalogEnvInput;
  connectionProfile: TursoConnectionProfile;
  catalogPrimary: boolean;
  episodesSplit: boolean;
  timeoutMs?: number;
};

function toSchemaQueryOpts(
  options?: TursoSchemaClientOptions,
): SchemaInternalQueryOptions {
  return {
    clientOverride: options?.clientOverride,
    envOverride: options?.envOverride,
    connectionProfile: resolveTursoConnectionProfile(options?.connectionProfile),
    catalogPrimary: options?.catalogPrimary === true,
    episodesSplit: options?.episodesSplit === true,
    timeoutMs: options?.timeoutMs,
  };
}

async function runSchemaQuery(
  sql: string,
  args: InArgs,
  opts: SchemaInternalQueryOptions,
): Promise<ResultSet> {
  if (opts.connectionProfile === "staging") {
    return executeTursoStagingQuery(sql, args, {
      clientOverride: opts.clientOverride,
      envOverride: opts.envOverride,
      timeoutMs: opts.timeoutMs,
      connectionProfile: "staging",
    });
  }

  if (opts.catalogPrimary) {
    return executeTursoCatalogPrimaryQuery(sql, args, {
      clientOverride: opts.clientOverride,
      envOverride: opts.envOverride,
      timeoutMs: opts.timeoutMs,
    });
  }

  if (opts.episodesSplit) {
    return executeTursoEpisodesQuery(sql, args, {
      clientOverride: opts.clientOverride,
      envOverride: opts.envOverride,
      timeoutMs: opts.timeoutMs,
    });
  }

  return executeTursoCatalogQuery(sql, args, {
    clientOverride: opts.clientOverride,
    envOverride: opts.envOverride,
    timeoutMs: opts.timeoutMs,
  });
}

async function runSchemaBatch(
  statements: ReadonlyArray<InStatement>,
  opts: SchemaInternalQueryOptions,
): Promise<ResultSet[]> {
  if (opts.connectionProfile === "staging") {
    return executeTursoStagingBatch(statements, {
      clientOverride: opts.clientOverride,
      envOverride: opts.envOverride,
      timeoutMs: opts.timeoutMs,
      connectionProfile: "staging",
    });
  }

  if (opts.catalogPrimary) {
    return executeTursoCatalogPrimaryBatch(statements, {
      clientOverride: opts.clientOverride,
      envOverride: opts.envOverride,
      timeoutMs: opts.timeoutMs,
    });
  }

  if (opts.episodesSplit) {
    return executeTursoEpisodesBatch(statements, {
      clientOverride: opts.clientOverride,
      envOverride: opts.envOverride,
      timeoutMs: opts.timeoutMs,
    });
  }

  return executeTursoCatalogBatch(statements, {
    clientOverride: opts.clientOverride,
    envOverride: opts.envOverride,
    timeoutMs: opts.timeoutMs,
  });
}

/**
 * Aplica de forma idempotente e versionada as migrations do catálogo público no Turso.
 */
export async function ensureTursoCatalogSchema(
  options?: TursoSchemaEnsureOptions,
): Promise<TursoSchemaEnsureResult> {
  const queryOpts = toSchemaQueryOpts(options);

  const migrations = queryOpts.catalogPrimary
    ? TURSO_CATALOG_PRIMARY_MIGRATIONS
    : TURSO_CATALOG_MIGRATIONS;
  const latestSchemaVersion = queryOpts.catalogPrimary
    ? LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION
    : LATEST_TURSO_CATALOG_SCHEMA_VERSION;
  const maxVersion =
    typeof options?.maxVersion === "number" &&
    Number.isFinite(options.maxVersion)
      ? Math.max(1, Math.floor(options.maxVersion))
      : latestSchemaVersion;

  await runSchemaQuery(CREATE_MIGRATIONS_TABLE_SQL, [], queryOpts);

  const existingRows = await runSchemaQuery(
    `SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version" ASC`,
    [],
    queryOpts,
  );

  const appliedMigrationNames = new Map<number, string>();
  for (const row of existingRows.rows) {
    const record = row as Record<string, unknown>;
    const version = Number(record.version);
    if (Number.isInteger(version) && version > 0) {
      appliedMigrationNames.set(version, String(record.name ?? ""));
    }
  }

  const appliedVersions: number[] = [];

  for (const migration of migrations) {
    if (migration.version > maxVersion) continue;
    if (appliedMigrationNames.has(migration.version)) {
      const recordedName = appliedMigrationNames.get(migration.version);
      if (recordedName !== migration.name) {
        throw new Error(
          `Conflito de migration Turso: versão ${migration.version} está registrada como "${recordedName}", mas este schema exige "${migration.name}".`,
        );
      }
      continue;
    }

    const filteredStatements: InStatement[] = [];
    for (const stmt of migration.statements) {
      const sqlStr =
        typeof stmt === "string"
          ? stmt
          : typeof stmt === "object" && stmt !== null && "sql" in stmt
            ? String((stmt as { sql: unknown }).sql)
            : "";
      const alterAddMatch = sqlStr.match(
        /ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+ADD\s+COLUMN\s+["`]?(\w+)["`]?/i,
      );
      if (alterAddMatch) {
        const tableName = alterAddMatch[1];
        const colName = alterAddMatch[2].toLowerCase();
        try {
          const colInfo = await runSchemaQuery(
            `PRAGMA table_info("${tableName}")`,
            [],
            queryOpts,
          );
          const alreadyExists = colInfo.rows.some(
            (row) =>
              String((row as Record<string, unknown>).name ?? "").toLowerCase() ===
              colName,
          );
          if (alreadyExists) {
            continue;
          }
        } catch {
          // fallback: keep statement
        }
      }
      filteredStatements.push(stmt);
    }

    const statements: InStatement[] = [
      ...filteredStatements,
      {
        sql: `INSERT OR IGNORE INTO "_turso_migrations" ("version", "name", "applied_at") VALUES (?, ?, ?)`,
        args: [migration.version, migration.name, new Date().toISOString()],
      },
    ];

    await runSchemaBatch(statements, queryOpts);
    appliedVersions.push(migration.version);
    appliedMigrationNames.set(migration.version, migration.name);
  }

  const currentVersion =
    appliedMigrationNames.size > 0
      ? Math.max(...Array.from(appliedMigrationNames.keys()))
      : 0;

  return {
    appliedVersions,
    currentVersion,
    alreadyUpToDate: appliedVersions.length === 0,
  };
}

/**
 * Inspeciona somente o Turso (somente leitura) para diagnosticar versão de migration,
 * presença das tabelas públicas e contagens atuais. Nunca consulta o Neon.
 */
export async function inspectTursoCatalogSchema(
  options?: TursoSchemaClientOptions,
): Promise<TursoSchemaInspectionResult> {
  const queryOpts = toSchemaQueryOpts(options);

  const masterRows = await runSchemaQuery(
    `SELECT "type", "name", "sql" FROM "sqlite_master" WHERE "type" IN ('table', 'index', 'trigger') AND "name" NOT LIKE 'sqlite_%' ORDER BY "name" ASC`,
    [],
    queryOpts,
  );

  const existingTables: string[] = [];
  const existingIndexes: string[] = [];
  const existingTriggers: string[] = [];
  const rawTableNames = new Set<string>();
  const existingTableSql = new Map<string, string>();
  const existingTriggerSql = new Map<string, string>();

  for (const r of masterRows.rows) {
    const rec = r as Record<string, unknown>;
    const kind = String(rec.type ?? "");
    const name = String(rec.name ?? "");
    const rawSql = typeof rec.sql === "string" ? rec.sql : "";

    if (!name) continue;

    if (kind === "table") {
      rawTableNames.add(name);
      if (rawSql) existingTableSql.set(name, rawSql);

      if (!FTS5_SHADOW_TABLE_PATTERN.test(name)) {
        existingTables.push(name);
      }
    }

    if (kind === "index") {
      existingIndexes.push(name);
    }

    if (kind === "trigger") {
      existingTriggers.push(name);
      if (rawSql) existingTriggerSql.set(name, rawSql);
    }
  }

  const tableSet = rawTableNames;
  const indexSet = new Set(existingIndexes);
  const triggerSet = new Set(existingTriggers);

  const isPrimarySplit =
    queryOpts.catalogPrimary && queryOpts.connectionProfile !== "staging";
  const isEpisodesSplit =
    !isPrimarySplit &&
    queryOpts.episodesSplit &&
    queryOpts.connectionProfile !== "staging";
  const expectedPublicTables = isPrimarySplit
    ? TURSO_CATALOG_PRIMARY_TABLES
    : isEpisodesSplit
      ? TURSO_EPISODES_TABLES
      : TURSO_PUBLIC_CATALOG_TABLES;
  const expectedIndexesList = isPrimarySplit
    ? TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES
    : isEpisodesSplit
      ? TURSO_EPISODES_EXPECTED_INDEXES
      : TURSO_EXPECTED_CATALOG_INDEXES;
  const latestSchemaVersion = isPrimarySplit
    ? LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION
    : isEpisodesSplit
      ? LATEST_TURSO_EPISODES_SCHEMA_VERSION
      : LATEST_TURSO_CATALOG_SCHEMA_VERSION;

  const expectedAll = isPrimarySplit
    ? TURSO_CATALOG_PRIMARY_REQUIRED_TABLES
    : [...expectedPublicTables, ...TURSO_CONTROL_TABLES];

  const missingTables = expectedAll.filter((name) => !tableSet.has(name));

  const missingIndexes = expectedIndexesList.filter(
    (name) => !indexSet.has(name),
  );

  const missingSearchTables = isEpisodesSplit
    ? []
    : TURSO_SEARCH_INDEX_TABLES.filter((name) => !tableSet.has(name));

  const invalidSearchTables = isEpisodesSplit
    ? []
    : TURSO_SEARCH_INDEX_TABLES.filter((name) => {
        if (!tableSet.has(name)) return false;

        const actualSql = existingTableSql.get(name) ?? "";

        return (
          normalizeSqliteObjectSql(actualSql) !==
          NORMALIZED_EXPECTED_FTS5_TABLE_SQL
        );
      });

  const missingTriggers = isEpisodesSplit
    ? []
    : TURSO_EXPECTED_SEARCH_TRIGGERS.filter((name) => !triggerSet.has(name));

  const invalidTriggers = isEpisodesSplit
    ? []
    : TURSO_EXPECTED_SEARCH_TRIGGERS.filter((name) => {
        if (!triggerSet.has(name)) return false;

        const actualSql = existingTriggerSql.get(name) ?? "";

        return (
          normalizeSqliteObjectSql(actualSql) !==
          NORMALIZED_EXPECTED_TRIGGER_SQL[name]
        );
      });

  let appliedMigrations: Array<{
    version: number;
    name: string;
    appliedAt: string;
  }> = [];

  if (tableSet.has("_turso_migrations")) {
    const migRows = await runSchemaQuery(
      `SELECT "version", "name", "applied_at" FROM "_turso_migrations" ORDER BY "version" ASC`,
      [],
      queryOpts,
    );

    appliedMigrations = migRows.rows.map((row) => {
      const r = row as Record<string, unknown>;

      return {
        version: Number(r.version ?? 0),
        name: String(r.name ?? ""),
        appliedAt: String(r.applied_at ?? ""),
      };
    });
  }

  const appliedVersionSet = new Set(
    appliedMigrations
      .map((migration) => migration.version)
      .filter((version) => Number.isInteger(version) && version > 0),
  );

  const schemaMigrations = isPrimarySplit
    ? TURSO_CATALOG_PRIMARY_MIGRATIONS
    : TURSO_CATALOG_MIGRATIONS;
  const appliedMigrationNames = new Map(
    appliedMigrations.map((migration) => [migration.version, migration.name]),
  );
  const pendingMigrations: TursoPendingMigrationInfo[] = schemaMigrations
    .filter(
      (migration) =>
        migration.version <= latestSchemaVersion &&
        appliedMigrationNames.get(migration.version) !== migration.name,
    )
    .map((migration) => ({
      version: migration.version,
      name: migration.name,
    }));

  const currentVersion =
    appliedMigrations.length > 0
      ? Math.max(...appliedMigrations.map((migration) => migration.version))
      : 0;

  const counts = {
    catalog_anime: 0,
    catalog_season: 0,
    catalog_episode: 0,
    episode_sources: 0,
    catalog_anime_id_alias: 0,
    anime_alias: 0,
  } satisfies Record<TursoPublicCatalogTable, number>;

  for (const table of expectedPublicTables) {
    if (!tableSet.has(table)) continue;

    const countRes = await runSchemaQuery(
      `SELECT COUNT(*) AS total FROM "${table}"`,
      [],
      queryOpts,
    );

    const totalVal = (
      countRes.rows[0] as Record<string, unknown> | undefined
    )?.total;

    counts[table] = Number(totalVal ?? 0) || 0;
  }

  const searchMode = isEpisodesSplit
    ? "legacy"
    : options?.searchModeOverride ??
      getConfiguredTursoSearchMode(options?.envOverride);

  const expectedVersion = isPrimarySplit
    ? LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION
    : isEpisodesSplit
      ? LATEST_TURSO_EPISODES_SCHEMA_VERSION
      : getRequiredTursoSchemaVersion(searchMode);

  const requiredPendingMigrations = pendingMigrations.filter(
    (migration) => migration.version <= expectedVersion,
  );

  const ftsRequiredAndInvalid =
    !isEpisodesSplit &&
    searchMode === "fts5_hybrid" &&
    (missingSearchTables.length > 0 ||
      invalidSearchTables.length > 0 ||
      missingTriggers.length > 0 ||
      invalidTriggers.length > 0);

  const schemaValid =
    missingTables.length === 0 &&
    missingIndexes.length === 0 &&
    requiredPendingMigrations.length === 0 &&
    currentVersion >= expectedVersion &&
    !ftsRequiredAndInvalid;

  return {
    schemaValid,
    connectionProfile: queryOpts.connectionProfile,
    searchMode,
    currentVersion,
    expectedVersion,
    latestVersion: latestSchemaVersion,
    appliedMigrations,
    pendingMigrations,
    existingTables,
    missingTables,
    existingIndexes,
    missingIndexes,
    existingTriggers,
    missingSearchTables,
    invalidSearchTables,
    missingTriggers,
    invalidTriggers,
    counts,
  };
}

export interface TursoSearchFts5IntegrityReport {
  ok: boolean;
  internalIntegrityOk: boolean;
  internalIntegrityError: string | null;
  animeCount: number;
  ftsCount: number;
  distinctFtsAnimeCount: number;
  duplicateCount: number;
  missingCount: number;
  orphanCount: number;
  staleCount: number;
  missingSampleIds: string[];
  orphanSampleIds: string[];
  staleSampleIds: string[];
}

function isTransientOrAuthSchemaError(err: unknown): boolean {
  if (err instanceof TursoError) {
    return (
      err.code === "timeout" ||
      err.code === "TIMEOUT" ||
      err.code === "UNAUTHORIZED" ||
      err.code === "STAGING_NOT_CONFIGURED" ||
      err.code === "CONFIG_ERROR" ||
      err.code === "SERVER_ONLY"
    );
  }

  return false;
}

export async function verifyTursoCatalogSearchFts5Integrity(
  options?: TursoSchemaClientOptions,
): Promise<TursoSearchFts5IntegrityReport> {
  const queryOpts = toSchemaQueryOpts(options);

  const internalIntegrityCheckPromise = (async (): Promise<{
    internalIntegrityOk: boolean;
    internalIntegrityError: string | null;
  }> => {
    try {
      await runSchemaQuery(
        `INSERT INTO "catalog_anime_fts"("catalog_anime_fts") VALUES('integrity-check')`,
        [],
        queryOpts,
      );

      return {
        internalIntegrityOk: true,
        internalIntegrityError: null,
      };
    } catch (err) {
      if (isTransientOrAuthSchemaError(err)) {
        throw err;
      }

      const msg =
        err instanceof Error
          ? err.message
          : String(err ?? "FTS5 internal integrity check failed");

      return {
        internalIntegrityOk: false,
        internalIntegrityError: msg,
      };
    }
  })();

  const [
    internalIntegrity,
    animeCountRes,
    ftsCountRes,
    distinctRes,
    missingCountRes,
    orphanCountRes,
    staleCountRes,
    missingSampleRes,
    orphanSampleRes,
    staleSampleRes,
  ] = await Promise.all([
    internalIntegrityCheckPromise,

    runSchemaQuery(
      `SELECT COUNT(*) AS total FROM "catalog_anime"`,
      [],
      queryOpts,
    ),

    runSchemaQuery(
      `SELECT COUNT(*) AS total FROM "catalog_anime_fts"`,
      [],
      queryOpts,
    ),

    runSchemaQuery(
      `SELECT COUNT(DISTINCT "anime_id") AS total FROM "catalog_anime_fts"`,
      [],
      queryOpts,
    ),

    runSchemaQuery(
      `SELECT COUNT(*) AS total
       FROM "catalog_anime" a
       WHERE NOT EXISTS (
         SELECT 1 FROM "catalog_anime_fts" f WHERE f."anime_id" = a."id"
       )`,
      [],
      queryOpts,
    ),

    runSchemaQuery(
      `SELECT COUNT(*) AS total
       FROM "catalog_anime_fts" f
       WHERE NOT EXISTS (
         SELECT 1 FROM "catalog_anime" a WHERE a."id" = f."anime_id"
       )`,
      [],
      queryOpts,
    ),

    runSchemaQuery(
      `SELECT COUNT(*) AS total
       FROM "catalog_anime" a
       INNER JOIN "catalog_anime_fts" f ON f."anime_id" = a."id"
       WHERE f."combined_text" IS NOT (${TURSO_FTS5_COMBINED_TEXT_EXPR})`,
      [],
      queryOpts,
    ),

    runSchemaQuery(
      `SELECT a."id" AS id
       FROM "catalog_anime" a
       WHERE NOT EXISTS (
         SELECT 1 FROM "catalog_anime_fts" f WHERE f."anime_id" = a."id"
       )
       ORDER BY a."id" ASC
       LIMIT 20`,
      [],
      queryOpts,
    ),

    runSchemaQuery(
      `SELECT f."anime_id" AS id
       FROM "catalog_anime_fts" f
       WHERE NOT EXISTS (
         SELECT 1 FROM "catalog_anime" a WHERE a."id" = f."anime_id"
       )
       ORDER BY f."anime_id" ASC
       LIMIT 20`,
      [],
      queryOpts,
    ),

    runSchemaQuery(
      `SELECT a."id" AS id
       FROM "catalog_anime" a
       INNER JOIN "catalog_anime_fts" f ON f."anime_id" = a."id"
       WHERE f."combined_text" IS NOT (${TURSO_FTS5_COMBINED_TEXT_EXPR})
       ORDER BY a."id" ASC
       LIMIT 20`,
      [],
      queryOpts,
    ),
  ]);

  const toCount = (
    res: Awaited<ReturnType<typeof executeTursoCatalogQuery>>,
  ) =>
    Number(
      (res.rows[0] as Record<string, unknown> | undefined)?.total ?? 0,
    ) || 0;

  const toSampleIds = (
    res: Awaited<ReturnType<typeof executeTursoCatalogQuery>>,
  ) =>
    res.rows
      .map((row) => String((row as Record<string, unknown>).id ?? ""))
      .filter(Boolean);

  const animeCount = toCount(animeCountRes);
  const ftsCount = toCount(ftsCountRes);
  const distinctFtsAnimeCount = toCount(distinctRes);
  const duplicateCount = Math.max(0, ftsCount - distinctFtsAnimeCount);
  const missingCount = toCount(missingCountRes);
  const orphanCount = toCount(orphanCountRes);
  const staleCount = toCount(staleCountRes);

  const ok =
    internalIntegrity.internalIntegrityOk &&
    animeCount === ftsCount &&
    duplicateCount === 0 &&
    missingCount === 0 &&
    orphanCount === 0 &&
    staleCount === 0;

  return {
    ok,
    internalIntegrityOk: internalIntegrity.internalIntegrityOk,
    internalIntegrityError: internalIntegrity.internalIntegrityError,
    animeCount,
    ftsCount,
    distinctFtsAnimeCount,
    duplicateCount,
    missingCount,
    orphanCount,
    staleCount,
    missingSampleIds: toSampleIds(missingSampleRes),
    orphanSampleIds: toSampleIds(orphanSampleRes),
    staleSampleIds: toSampleIds(staleSampleRes),
  };
}

export interface TursoSearchFts5BackfillOptions
  extends TursoSchemaClientOptions {
  batchSize?: number;
  maxBatches?: number;
  resetCursor?: boolean;
  cursorAnimeId?: string | null;
  persistCursor?: boolean;
  /**
   * Remoção de órfãos exige autorização explícita (`cleanupOrphans: true`).
   * Por padrão (`false` / omitido), órfãos permanecem e serão reportados na verificação de integridade.
   */
  cleanupOrphans?: boolean;
  lockLeaseMs?: number;
  onBatchCommitted?: (info: {
    batchIndex: number;
    processedIds: string[];
    lastAnimeId: string;
  }) => void | Promise<void>;
}

export interface TursoSearchFts5BackfillResult {
  status: "completed" | "partial" | "integrity_failed";
  batchesProcessed: number;
  processedAnimes: number;
  deletedOrphans: number;
  startCursorId: string | null;
  nextCursorId: string | null;
  resumedFromSavedCursor: boolean;
  integrity: TursoSearchFts5IntegrityReport | null;
}

async function acquireFts5BackfillLease(
  ownerToken: string,
  leaseMs: number,
  queryOpts: SchemaInternalQueryOptions,
): Promise<boolean> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + leaseMs).toISOString();

  const res = await runSchemaQuery(
    `INSERT INTO "turso_sync_state" (
       "entity", "cursor_ts", "cursor_id", "status",
       "last_run_started_at", "last_run_finished_at",
       "total_inserted", "total_updated", "total_skipped", "total_failed",
       "last_error", "updated_at"
     ) VALUES (?, ?, ?, 'locked', ?, NULL, 0, 0, 0, 0, NULL, ?)
     ON CONFLICT("entity") DO UPDATE SET
       "cursor_ts" = excluded."cursor_ts",
       "cursor_id" = excluded."cursor_id",
       "status" = 'locked',
       "last_run_started_at" = excluded."last_run_started_at",
       "last_run_finished_at" = NULL,
       "last_error" = NULL,
       "updated_at" = excluded."updated_at"
     WHERE "turso_sync_state"."status" <> 'locked'
        OR "turso_sync_state"."cursor_ts" IS NULL
        OR "turso_sync_state"."cursor_ts" <= ?
     RETURNING "cursor_id"`,
    [
      TURSO_CATALOG_FTS_BACKFILL_LOCK_ENTITY,
      expiresIso,
      ownerToken,
      nowIso,
      nowIso,
      nowIso,
    ],
    queryOpts,
  );

  const row = res.rows[0] as Record<string, unknown> | undefined;

  return String(row?.cursor_id ?? "") === ownerToken;
}

async function renewFts5BackfillLease(
  ownerToken: string,
  leaseMs: number,
  queryOpts: SchemaInternalQueryOptions,
): Promise<void> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + leaseMs).toISOString();

  await runSchemaQuery(
    `UPDATE "turso_sync_state"
     SET "cursor_ts" = ?,
         "updated_at" = ?
     WHERE "entity" = ?
       AND "cursor_id" = ?
       AND "status" = 'locked'`,
    [
      expiresIso,
      nowIso,
      TURSO_CATALOG_FTS_BACKFILL_LOCK_ENTITY,
      ownerToken,
    ],
    queryOpts,
  );
}

async function releaseFts5BackfillLease(
  ownerToken: string,
  queryOpts: SchemaInternalQueryOptions,
): Promise<void> {
  const nowIso = new Date().toISOString();

  await runSchemaQuery(
    `UPDATE "turso_sync_state"
     SET "status" = 'idle',
         "cursor_id" = NULL,
         "cursor_ts" = NULL,
         "last_run_finished_at" = ?,
         "updated_at" = ?
     WHERE "entity" = ?
       AND "cursor_id" = ?
       AND "status" = 'locked'`,
    [
      nowIso,
      nowIso,
      TURSO_CATALOG_FTS_BACKFILL_LOCK_ENTITY,
      ownerToken,
    ],
    queryOpts,
  );
}

/**
 * Executa backfill idempotente e retomável de `catalog_anime_fts` em lotes controlados,
 * com lock/lease em `turso_sync_state`, sem carregar o catálogo inteiro na memória.
 */
export async function backfillTursoCatalogSearchFts5(
  options?: TursoSearchFts5BackfillOptions,
): Promise<TursoSearchFts5BackfillResult> {
  const queryOpts = toSchemaQueryOpts(options);

  const batchSize =
    typeof options?.batchSize === "number" &&
    Number.isFinite(options.batchSize)
      ? Math.min(Math.max(1, Math.floor(options.batchSize)), 500)
      : 100;

  const maxBatches =
    typeof options?.maxBatches === "number" &&
    Number.isFinite(options.maxBatches) &&
    options.maxBatches > 0
      ? Math.floor(options.maxBatches)
      : Number.POSITIVE_INFINITY;

  const persistCursor = options?.persistCursor !== false;
  const cleanupOrphans = options?.cleanupOrphans === true;

  const leaseMs =
    typeof options?.lockLeaseMs === "number" &&
    Number.isFinite(options.lockLeaseMs) &&
    options.lockLeaseMs > 0
      ? Math.min(Math.max(500, Math.floor(options.lockLeaseMs)), 600_000)
      : TURSO_FTS_BACKFILL_DEFAULT_LEASE_MS;

  const ownerToken = randomUUID();

  const acquired = await acquireFts5BackfillLease(
    ownerToken,
    leaseMs,
    queryOpts,
  );

  if (!acquired) {
    throw new TursoError(
      "FTS5 backfill already in progress by another active worker",
      {
        code: "BACKFILL_LOCKED",
        detailCode: "BACKFILL_LOCKED",
        statusCode: 409,
      },
    );
  }

  try {
    let startCursorId: string | null =
      typeof options?.cursorAnimeId === "string" &&
      options.cursorAnimeId.length > 0
        ? options.cursorAnimeId
        : null;

    let resumedFromSavedCursor = false;

    if (persistCursor && !options?.resetCursor && startCursorId === null) {
      const stateRes = await runSchemaQuery(
        `SELECT "cursor_id", "status"
         FROM "turso_sync_state"
         WHERE "entity" = ?`,
        [TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY],
        queryOpts,
      );

      const stateRow = stateRes.rows[0] as
        | Record<string, unknown>
        | undefined;

      if (
        stateRow &&
        String(stateRow.status ?? "") !== "completed" &&
        typeof stateRow.cursor_id === "string" &&
        stateRow.cursor_id.length > 0
      ) {
        startCursorId = stateRow.cursor_id;
        resumedFromSavedCursor = true;
      }
    }

    let cursorId = startCursorId;
    let batchesProcessed = 0;
    let processedAnimes = 0;
    let deletedOrphans = 0;
    let reachedEnd = false;

    const runStartedAt = new Date().toISOString();

    while (batchesProcessed < maxBatches) {
      const idsRes = cursorId
        ? await runSchemaQuery(
            `SELECT "id"
             FROM "catalog_anime"
             WHERE "id" > ?
             ORDER BY "id" ASC
             LIMIT ?`,
            [cursorId, batchSize],
            queryOpts,
          )
        : await runSchemaQuery(
            `SELECT "id"
             FROM "catalog_anime"
             ORDER BY "id" ASC
             LIMIT ?`,
            [batchSize],
            queryOpts,
          );

      const ids = idsRes.rows
        .map((row) => String((row as Record<string, unknown>).id ?? ""))
        .filter(Boolean);

      if (ids.length === 0) {
        reachedEnd = true;
        break;
      }

      const placeholders = ids.map(() => "?").join(", ");
      const lastAnimeId = ids[ids.length - 1]!;
      const batchNow = new Date().toISOString();

      const batchStatements: InStatement[] = [
        {
          sql: `DELETE FROM "catalog_anime_fts" WHERE "anime_id" IN (${placeholders})`,
          args: ids,
        },
        {
          sql: `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
                SELECT a."id", ${TURSO_FTS5_COMBINED_TEXT_EXPR}
                FROM "catalog_anime" a
                WHERE a."id" IN (${placeholders})`,
          args: ids,
        },
      ];

      if (persistCursor) {
        batchStatements.push({
          sql: `INSERT INTO "turso_sync_state" (
                  "entity", "cursor_ts", "cursor_id", "status",
                  "last_run_started_at", "last_run_finished_at",
                  "total_inserted", "total_updated", "total_skipped", "total_failed",
                  "last_error", "updated_at"
                ) VALUES (?, NULL, ?, 'partial', ?, NULL, ?, 0, 0, 0, NULL, ?)
                ON CONFLICT ("entity") DO UPDATE SET
                  "cursor_id" = excluded."cursor_id",
                  "status" = 'partial',
                  "last_run_started_at" = COALESCE("turso_sync_state"."last_run_started_at", excluded."last_run_started_at"),
                  "last_error" = NULL,
                  "updated_at" = excluded."updated_at"`,
          args: [
            TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY,
            lastAnimeId,
            runStartedAt,
            ids.length,
            batchNow,
          ],
        });
      }

      await runSchemaBatch(batchStatements, queryOpts);
      await renewFts5BackfillLease(ownerToken, leaseMs, queryOpts);

      batchesProcessed += 1;
      processedAnimes += ids.length;
      cursorId = lastAnimeId;

      if (options?.onBatchCommitted) {
        await options.onBatchCommitted({
          batchIndex: batchesProcessed,
          processedIds: ids,
          lastAnimeId,
        });
      }

      if (ids.length < batchSize) {
        reachedEnd = true;
        break;
      }
    }

    if (!reachedEnd && batchesProcessed >= maxBatches) {
      const probeRes = cursorId
        ? await runSchemaQuery(
            `SELECT 1 AS has_more FROM "catalog_anime" WHERE "id" > ? LIMIT 1`,
            [cursorId],
            queryOpts,
          )
        : await runSchemaQuery(
            `SELECT 1 AS has_more FROM "catalog_anime" LIMIT 1`,
            [],
            queryOpts,
          );

      if (probeRes.rows.length === 0) {
        reachedEnd = true;
      }
    }

    if (!reachedEnd) {
      return {
        status: "partial",
        batchesProcessed,
        processedAnimes,
        deletedOrphans: 0,
        startCursorId,
        nextCursorId: cursorId,
        resumedFromSavedCursor,
        integrity: null,
      };
    }

    if (cleanupOrphans) {
      while (true) {
        const orphanRes = await runSchemaQuery(
          `SELECT f."anime_id" AS id
           FROM "catalog_anime_fts" f
           WHERE NOT EXISTS (
             SELECT 1 FROM "catalog_anime" a WHERE a."id" = f."anime_id"
           )
           LIMIT ?`,
          [batchSize],
          queryOpts,
        );

        const orphanIds = orphanRes.rows
          .map((row) => String((row as Record<string, unknown>).id ?? ""))
          .filter(Boolean);

        if (orphanIds.length === 0) break;

        const placeholders = orphanIds.map(() => "?").join(", ");

        await runSchemaBatch(
          [
            {
              sql: `DELETE FROM "catalog_anime_fts" WHERE "anime_id" IN (${placeholders})`,
              args: orphanIds,
            },
          ],
          queryOpts,
        );

        deletedOrphans += orphanIds.length;

        await renewFts5BackfillLease(ownerToken, leaseMs, queryOpts);
      }
    }

    const integrity =
      await verifyTursoCatalogSearchFts5Integrity(options);

    if (!integrity.ok) {
      if (persistCursor) {
        const finishedAt = new Date().toISOString();

        const integritySummary =
          `Integrity check failed (internal=${integrity.internalIntegrityOk}, missing=${integrity.missingCount}, orphan=${integrity.orphanCount}, stale=${integrity.staleCount}, duplicate=${integrity.duplicateCount})`;

        await runSchemaQuery(
          `INSERT INTO "turso_sync_state" (
             "entity", "cursor_ts", "cursor_id", "status",
             "last_run_started_at", "last_run_finished_at",
             "total_inserted", "total_updated", "total_skipped", "total_failed",
             "last_error", "updated_at"
           ) VALUES (?, NULL, NULL, 'integrity_failed', ?, ?, ?, 0, 0, ?, ?, ?)
           ON CONFLICT ("entity") DO UPDATE SET
             "cursor_id" = NULL,
             "status" = 'integrity_failed',
             "last_run_finished_at" = excluded."last_run_finished_at",
             "total_inserted" = excluded."total_inserted",
             "total_failed" = excluded."total_failed",
             "last_error" = excluded."last_error",
             "updated_at" = excluded."updated_at"`,
          [
            TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY,
            runStartedAt,
            finishedAt,
            integrity.ftsCount,
            integrity.missingCount +
              integrity.orphanCount +
              integrity.staleCount +
              integrity.duplicateCount,
            integritySummary,
            finishedAt,
          ],
          queryOpts,
        );
      }

      return {
        status: "integrity_failed",
        batchesProcessed,
        processedAnimes,
        deletedOrphans,
        startCursorId,
        nextCursorId: null,
        resumedFromSavedCursor,
        integrity,
      };
    }

    if (persistCursor) {
      const finishedAt = new Date().toISOString();

      await runSchemaQuery(
        `INSERT INTO "turso_sync_state" (
           "entity", "cursor_ts", "cursor_id", "status",
           "last_run_started_at", "last_run_finished_at",
           "total_inserted", "total_updated", "total_skipped", "total_failed",
           "last_error", "updated_at"
         ) VALUES (?, NULL, NULL, 'completed', ?, ?, ?, 0, 0, 0, NULL, ?)
         ON CONFLICT ("entity") DO UPDATE SET
           "cursor_id" = NULL,
           "status" = 'completed',
           "last_run_finished_at" = excluded."last_run_finished_at",
           "total_inserted" = ?,
           "last_error" = NULL,
           "updated_at" = excluded."updated_at"`,
        [
          TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY,
          runStartedAt,
          finishedAt,
          integrity.ftsCount,
          finishedAt,
          integrity.ftsCount,
        ],
        queryOpts,
      );
    }

    return {
      status: "completed",
      batchesProcessed,
      processedAnimes,
      deletedOrphans,
      startCursorId,
      nextCursorId: null,
      resumedFromSavedCursor,
      integrity,
    };
  } finally {
    try {
      await releaseFts5BackfillLease(ownerToken, queryOpts);
    } catch {
      // ignore lease cleanup error on already-failed path so original error propagates
    }
  }
}

import { createHash } from "node:crypto";
import type { Client } from "@libsql/client/web";
import {
  executeTursoCatalogPrimaryQuery,
  executeTursoCatalogQuery,
  executeTursoEpisodesQuery,
  executeTursoPublicReadQuery,
  getTursoCatalogClient,
  getTursoCatalogPrimaryClient,
  getTursoEpisodesClient,
  getTursoPublicReadClient,
  readTursoCatalogConfig,
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  readTursoPublicReadConfig,
  sanitizeTursoCatalogErrorMessage,
} from "./turso-catalog";
import {
  DEFAULT_TURSO_CONNECTION_PROFILE,
  TursoError,
  getConfiguredCatalogReadSource,
  isTursoSchemaNotReadyError,
  logTursoSchemaFallbackWarning,
  resolveTursoConnectionProfile,
  type CatalogReadSource,
  type TursoConnectionProfile,
} from "./turso-errors";

export {
  DEFAULT_TURSO_CONNECTION_PROFILE,
  getConfiguredCatalogReadSource,
  isTursoSchemaNotReadyError,
  logTursoSchemaFallbackWarning,
  resolveTursoConnectionProfile,
  type CatalogReadSource,
  type TursoConnectionProfile,
};

export interface CatalogFeatureFlagEnv {
  HIKARI_CATALOG_READ_SOURCE?: string;
  HIKARI_TURSO_SEARCH_MODE?: string;
  TURSO_SPLIT_MODE?: string;
  TURSO_CATALOG_PRIMARY_SPLIT_ENABLED?: string;
  TURSO_EPISODES_SPLIT_ENABLED?: string;
  TURSO_PUBLIC_READ_SPLIT_ENABLED?: string;
  TURSO_CATALOG_SYNC_ENABLED?: string;
  HIKARI_CATALOG_WRITE_SYNC?: string;
  HIKARI_ENABLE_TURSO_SYNC?: string;
  TURSO_CATALOG_DATABASE_URL?: string;
  TURSO_CATALOG_AUTH_TOKEN?: string;
  TURSO_CATALOG_PRIMARY_DATABASE_URL?: string;
  TURSO_CATALOG_PRIMARY_AUTH_TOKEN?: string;
  TURSO_EPISODES_DATABASE_URL?: string;
  TURSO_EPISODES_AUTH_TOKEN?: string;
  TURSO_PUBLIC_READ_DATABASE_URL?: string;
  TURSO_PUBLIC_READ_AUTH_TOKEN?: string;
  [key: string]: string | undefined;
}

export type TursoSearchMode = "legacy" | "fts5_hybrid";
export type TursoSplitMode = "legacy" | "validation" | "split";

export interface TursoSplitActivationState {
  mode: TursoSplitMode;
  validationMode: boolean;
  catalogPrimaryEnabled: boolean;
  episodesEnabled: boolean;
  publicReadEnabled: boolean;
}

export const TURSO_CATALOG_READINESS_CACHE_TTL_MS = 30_000;
export const TURSO_LEGACY_MIN_SCHEMA_VERSION = 3;
export const TURSO_FTS5_MIN_SCHEMA_VERSION = 4;
export const LATEST_TURSO_CATALOG_SCHEMA_VERSION = 6;
export const LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION = 5;
export const LATEST_TURSO_EPISODES_SCHEMA_VERSION = 4;
export const LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION = 1;

export const TURSO_PUBLIC_CATALOG_TABLES = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "episode_sources",
  "catalog_anime_id_alias",
  "anime_alias",
] as const;

export const TURSO_CATALOG_PRIMARY_TABLES = [
  "catalog_anime",
  "catalog_anime_id_alias",
  "anime_alias",
] as const;

export const TURSO_CATALOG_PRIMARY_ENTITY_TABLES = [
  "catalog_character",
  "catalog_studio",
  "catalog_company",
  "catalog_person",
  "anime_character",
  "character_voice_actor",
  "anime_studio",
  "anime_company",
  "anime_staff",
] as const;

export const TURSO_EPISODES_TABLES = [
  "catalog_season",
  "catalog_episode",
  "episode_sources",
] as const;

export const TURSO_PUBLIC_READ_TABLES = [
  "public_anime_projection",
  "public_episode_projection",
  "public_anime_alias_projection",
] as const;

export const TURSO_CONTROL_TABLES = [
  "_turso_migrations",
  "turso_sync_state",
] as const;

export const TURSO_SEARCH_INDEX_TABLES = [
  "catalog_anime_fts",
] as const;

export const TURSO_EXPECTED_SEARCH_TRIGGERS = [
  "catalog_anime_fts_ai",
  "catalog_anime_fts_au",
  "catalog_anime_fts_ad",
  "anime_alias_fts_ai",
  "anime_alias_fts_au",
  "anime_alias_fts_ad",
] as const;

export type TursoSearchTriggerName =
  (typeof TURSO_EXPECTED_SEARCH_TRIGGERS)[number];

export const TURSO_FTS5_COMBINED_TEXT_EXPR = `trim(
  COALESCE(a."search_blob", '') || char(10) ||
  COALESCE(a."title_norm", '') || char(10) ||
  COALESCE(a."title", '') || char(10) ||
  COALESCE(a."titleRomaji", '') || char(10) ||
  COALESCE(a."titleEnglish", '') || char(10) ||
  COALESCE(a."titleNative", '') || char(10) ||
  COALESCE((
    SELECT group_concat(_aa_ord."pair", char(10))
    FROM (
      SELECT COALESCE(aa."alias", '') || char(10) || COALESCE(aa."alias_norm", '') AS "pair"
      FROM "anime_alias" aa
      WHERE aa."anime_id" = a."id"
      ORDER BY aa."alias_norm" ASC, aa."alias" ASC
    ) AS _aa_ord
  ), ''),
  char(10) || ' '
)`;

export function buildRebuildFtsForAnimeWhereSql(whereClauseSql: string): string {
  return `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text")
    SELECT a."id", ${TURSO_FTS5_COMBINED_TEXT_EXPR}
    FROM "catalog_anime" a
    WHERE ${whereClauseSql};`;
}

export const TURSO_EXPECTED_FTS5_TABLE_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS "catalog_anime_fts" USING fts5(
        "anime_id" UNINDEXED,
        "combined_text",
        tokenize = 'trigram remove_diacritics 1'
      )`;

export const TURSO_EXPECTED_TRIGGER_SQL_DEFINITIONS: Record<
  TursoSearchTriggerName,
  string
> = {
  catalog_anime_fts_ai: `CREATE TRIGGER IF NOT EXISTS "catalog_anime_fts_ai"
       AFTER INSERT ON "catalog_anime"
       BEGIN
         DELETE FROM "catalog_anime_fts" WHERE "anime_id" = NEW."id";
         ${buildRebuildFtsForAnimeWhereSql('a."id" = NEW."id"')}
       END`,
  catalog_anime_fts_au: `CREATE TRIGGER IF NOT EXISTS "catalog_anime_fts_au"
       AFTER UPDATE ON "catalog_anime"
       WHEN OLD."id" IS NOT NEW."id"
         OR OLD."search_blob" IS NOT NEW."search_blob"
         OR OLD."title_norm" IS NOT NEW."title_norm"
         OR OLD."title" IS NOT NEW."title"
         OR OLD."titleRomaji" IS NOT NEW."titleRomaji"
         OR OLD."titleEnglish" IS NOT NEW."titleEnglish"
         OR OLD."titleNative" IS NOT NEW."titleNative"
       BEGIN
         DELETE FROM "catalog_anime_fts" WHERE "anime_id" IN (OLD."id", NEW."id");
         ${buildRebuildFtsForAnimeWhereSql('a."id" = NEW."id"')}
       END`,
  catalog_anime_fts_ad: `CREATE TRIGGER IF NOT EXISTS "catalog_anime_fts_ad"
       AFTER DELETE ON "catalog_anime"
       BEGIN
         DELETE FROM "catalog_anime_fts" WHERE "anime_id" = OLD."id";
       END`,
  anime_alias_fts_ai: `CREATE TRIGGER IF NOT EXISTS "anime_alias_fts_ai"
       AFTER INSERT ON "anime_alias"
       BEGIN
         DELETE FROM "catalog_anime_fts" WHERE "anime_id" = NEW."anime_id";
         ${buildRebuildFtsForAnimeWhereSql('a."id" = NEW."anime_id"')}
       END`,
  anime_alias_fts_au: `CREATE TRIGGER IF NOT EXISTS "anime_alias_fts_au"
       AFTER UPDATE ON "anime_alias"
       BEGIN
         DELETE FROM "catalog_anime_fts" WHERE "anime_id" IN (OLD."anime_id", NEW."anime_id");
         ${buildRebuildFtsForAnimeWhereSql('a."id" IN (OLD."anime_id", NEW."anime_id")')}
       END`,
  anime_alias_fts_ad: `CREATE TRIGGER IF NOT EXISTS "anime_alias_fts_ad"
       AFTER DELETE ON "anime_alias"
       BEGIN
         DELETE FROM "catalog_anime_fts" WHERE "anime_id" = OLD."anime_id";
         ${buildRebuildFtsForAnimeWhereSql('a."id" = OLD."anime_id"')}
       END`,
};

export function normalizeSqliteObjectSql(sql: string): string {
  return sql
    .trim()
    .replace(/;+\s*$/g, "")
    .replace(
      /^CREATE\s+(VIRTUAL\s+TABLE|TRIGGER)\s+IF\s+NOT\s+EXISTS\b/i,
      "CREATE $1",
    )
    .replace(/\s+/g, " ")
    .trim();
}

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

export const TURSO_EXPECTED_CATALOG_INDEXES = [
  "catalog_anime_anilist_idx",
  "catalog_anime_mal_idx",
  "catalog_anime_kitsu_idx",
  "catalog_anime_title_norm_idx",
  "idx_catalog_anime_hidden",
  "catalog_anime_active_idx",
  "idx_catalog_anime_popularity",
  "idx_catalog_anime_trending",
  "idx_catalog_anime_score",
  "idx_catalog_anime_season_year",
  "catalog_anime_year_upper_season_active_idx",
  "catalog_anime_country_of_origin_idx",
  "catalog_anime_duplicate_of_id_idx",
  "catalog_anime_updated_id_idx",
  "catalog_season_anime_position_idx",
  "catalog_episode_animeId_idx",
  "catalog_episode_published_recent_idx",
  "catalog_episode_pub_anime_order_idx",
  "catalog_episode_pub_jday_anime_idx",
  "catalog_episode_updated_id_idx",
  "episode_sources_ep",
  "episode_sources_ep_lang_prio_idx",
  "episode_sources_ep_lang_status_idx",
  "episode_sources_ep_prov_lang_url_uidx",
  "idx_catalog_anime_id_alias_current_id",
  "idx_catalog_anime_id_alias_anilist_dub",
  "idx_catalog_anime_id_alias_mal_dub",
  "idx_catalog_anime_id_alias_kitsu_dub",
  "idx_catalog_anime_id_alias_identity_attr",
  "anime_alias_norm_idx",
] as const;

export const TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES = [
  "catalog_anime_anilist_idx",
  "catalog_anime_mal_idx",
  "catalog_anime_kitsu_idx",
  "catalog_anime_title_norm_idx",
  "idx_catalog_anime_hidden",
  "catalog_anime_active_idx",
  "idx_catalog_anime_popularity",
  "idx_catalog_anime_trending",
  "idx_catalog_anime_score",
  "idx_catalog_anime_season_year",
  "catalog_anime_year_upper_season_active_idx",
  "catalog_anime_country_of_origin_idx",
  "catalog_anime_duplicate_of_id_idx",
  "catalog_anime_updated_id_idx",
  "idx_catalog_anime_id_alias_current_id",
  "idx_catalog_anime_id_alias_anilist_dub",
  "idx_catalog_anime_id_alias_mal_dub",
  "idx_catalog_anime_id_alias_kitsu_dub",
  "idx_catalog_anime_id_alias_identity_attr",
  "anime_alias_norm_idx",
] as const;

export const TURSO_EPISODES_EXPECTED_INDEXES = [
  "catalog_season_anime_position_idx",
  "catalog_episode_animeId_idx",
  "catalog_episode_published_recent_idx",
  "catalog_episode_updated_id_idx",
  "catalog_episode_pub_anime_order_idx",
  "catalog_episode_pub_jday_anime_idx",
  "episode_sources_ep",
  "episode_sources_ep_lang_prio_idx",
  "episode_sources_ep_prov_lang_url_uidx",
  "episode_sources_ep_lang_status_idx",
] as const;

export const TURSO_PUBLIC_READ_EXPECTED_INDEXES = [
  "public_anime_projection_popularity_idx",
  "public_anime_projection_trending_idx",
  "public_anime_projection_season_year_idx",
  "public_anime_projection_updated_idx",
  "public_episode_projection_anime_order_idx",
  "public_episode_projection_recent_idx",
  "public_episode_projection_playable_idx",
  "public_anime_alias_projection_current_idx",
  "public_anime_alias_projection_anilist_idx",
  "public_anime_alias_projection_mal_idx",
  "public_anime_alias_projection_kitsu_idx",
] as const;

export const TURSO_CATALOG_REQUIRED_TABLES = [
  ...TURSO_PUBLIC_CATALOG_TABLES,
  ...TURSO_CONTROL_TABLES,
] as const;

export const TURSO_CATALOG_PRIMARY_REQUIRED_TABLES = [
  ...TURSO_CATALOG_PRIMARY_TABLES,
  ...TURSO_SEARCH_INDEX_TABLES,
  ...TURSO_CONTROL_TABLES,
] as const;

export const TURSO_EPISODES_REQUIRED_TABLES = [
  ...TURSO_EPISODES_TABLES,
  ...TURSO_CONTROL_TABLES,
] as const;

export const TURSO_PUBLIC_READ_REQUIRED_TABLES = [
  "_turso_migrations",
  ...TURSO_PUBLIC_READ_TABLES,
] as const;

export interface TursoPendingMigrationInfo {
  version: number;
  name: string;
}

export const TURSO_CATALOG_MIGRATION_MANIFEST: readonly TursoPendingMigrationInfo[] =
  [
    { version: 1, name: "0001_turso_public_catalog_core" },
    { version: 2, name: "0002_turso_public_catalog_indexes" },
    { version: 3, name: "0003_turso_catalog_additional_indexes" },
    { version: 4, name: "0004_turso_catalog_search_fts5" },
    { version: 5, name: "0005_turso_catalog_fts5_trigger_repair" },
  ];

export const TURSO_CATALOG_PRIMARY_MIGRATION_MANIFEST: readonly TursoPendingMigrationInfo[] =
  [...TURSO_CATALOG_MIGRATION_MANIFEST];

export const TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS: readonly TursoPendingMigrationInfo[] =
  [
    { version: 6, name: "0006_turso_catalog_show_in_recent" },
    { version: 6, name: "0006_turso_catalog_entities" },
  ];

export function findTursoCatalogPrimaryLegacyMigrationConflict(
  appliedMigrationNames: ReadonlyMap<number, string>,
): TursoPendingMigrationInfo | null {
  const legacyVersions = new Set(
    TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS.map((migration) => migration.version),
  );

  for (const version of legacyVersions) {
    const recorded = appliedMigrationNames.get(version);
    if (recorded === undefined) continue;

    const isKnownLegacyName = TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS.some(
      (migration) => migration.version === version && migration.name === recorded,
    );
    if (!isKnownLegacyName) {
      return { version, name: recorded };
    }
  }

  return null;
}

export const TURSO_EPISODES_MIGRATION_MANIFEST: readonly TursoPendingMigrationInfo[] =
  [
    { version: 1, name: "0001_turso_public_catalog_core" },
    { version: 2, name: "0002_turso_public_catalog_indexes" },
    { version: 3, name: "0003_turso_catalog_additional_indexes" },
    { version: 4, name: "0004_turso_episodes_thumbnail" },
  ];

export const TURSO_PUBLIC_READ_MIGRATION_MANIFEST: readonly TursoPendingMigrationInfo[] =
  [{ version: 1, name: "0001_public_read_projection" }];

export interface TursoCatalogReadinessResult {
  ready: boolean;
  configured: boolean;
  reachable: boolean;
  schemaValid: boolean;
  connectionProfile: TursoConnectionProfile;
  maskedHostname?: string | null;
  searchMode: TursoSearchMode;
  schemaVersion: number;
  currentVersion: number;
  expectedVersion: number;
  latestVersion: number;
  hasRequiredTables: boolean;
  missingTables: string[];
  missingIndexes: string[];
  missingSearchTables: string[];
  invalidSearchTables: string[];
  missingTriggers: string[];
  invalidTriggers: string[];
  pendingMigrations: TursoPendingMigrationInfo[];
  errorCode?: string;
  errorMessage?: string;
  checkedAt: number;
}

let cachedReadiness: {
  key: string;
  result: TursoCatalogReadinessResult;
  expiresAt: number;
} | null = null;

let cachedPrimaryReadiness: {
  key: string;
  result: TursoCatalogReadinessResult;
  expiresAt: number;
} | null = null;

let cachedEpisodesReadiness: {
  key: string;
  result: TursoCatalogReadinessResult;
  expiresAt: number;
} | null = null;

let cachedPublicReadReadiness: {
  key: string;
  result: TursoCatalogReadinessResult;
  expiresAt: number;
} | null = null;

let cachedStagingReadiness: {
  key: string;
  result: TursoCatalogReadinessResult;
  expiresAt: number;
} | null = null;

export function resetTursoCatalogReadinessCacheForTests(): void {
  cachedReadiness = null;
  cachedPrimaryReadiness = null;
  cachedEpisodesReadiness = null;
  cachedPublicReadReadiness = null;
  cachedStagingReadiness = null;
}

function resolveEnv(envOverride?: CatalogFeatureFlagEnv): CatalogFeatureFlagEnv {
  if (envOverride) return envOverride;
  if (typeof process !== "undefined" && process.env) {
    return process.env as CatalogFeatureFlagEnv;
  }
  return {};
}

export function isTursoCatalogReadEnabled(
  envOverride?: CatalogFeatureFlagEnv,
): boolean {
  if (typeof window !== "undefined" && !envOverride) {
    return false;
  }
  return getConfiguredCatalogReadSource(envOverride) === "turso";
}

/**
 * Resolve o modo de busca textual no Turso.
 *
 * FTS5 trigram é o padrão para evitar buscas contains com LIKE '%termo%',
 * que podem varrer o catálogo inteiro. O modo legado permanece disponível
 * apenas por opt-in explícito; a prontidão do schema valida FTS5 antes do uso.
 */
export function getConfiguredTursoSearchMode(
  envOverride?: CatalogFeatureFlagEnv,
): TursoSearchMode {
  if (typeof window !== "undefined" && !envOverride) {
    return "fts5_hybrid";
  }
  const env = resolveEnv(envOverride);
  const raw =
    typeof env.HIKARI_TURSO_SEARCH_MODE === "string"
      ? env.HIKARI_TURSO_SEARCH_MODE.trim().toLowerCase()
      : "";
  if (raw === "legacy") {
    return "legacy";
  }
  return "fts5_hybrid";
}

export function getRequiredTursoSchemaVersion(
  searchMode: TursoSearchMode,
): number {
  return searchMode === "fts5_hybrid"
    ? TURSO_FTS5_MIN_SCHEMA_VERSION
    : TURSO_LEGACY_MIN_SCHEMA_VERSION;
}

const SYNC_TRUTHY_VALUES = new Set(["true", "1", "yes"]);
const SYNC_FALSY_VALUES = new Set(["false", "0", "no"]);

function parseSyncFlagValue(raw: string | undefined): boolean | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (SYNC_TRUTHY_VALUES.has(normalized)) return true;
  if (SYNC_FALSY_VALUES.has(normalized)) return false;
  // Qualquer valor explícito não reconhecido falha fechado (desabilitado)
  return false;
}

/**
 * Resolve o modo de operação do split Turso:
 * - "legacy" (padrão): mantém o comportamento legado; splits só ligam se a flag individual for "true".
 * - "validation": modo exclusivo de inspeção/carga/comparação; nunca redireciona tráfego de produção.
 * - "split": habilita os 3 alvos do split por padrão, salvo flag individual explícita como "false".
 *
 * Qualquer valor desconhecido falha fechado para "legacy".
 */
export function getConfiguredTursoSplitMode(
  envOverride?: CatalogFeatureFlagEnv,
): TursoSplitMode {
  if (typeof window !== "undefined" && !envOverride) {
    return "legacy";
  }
  const env = resolveEnv(envOverride);
  const raw =
    typeof env.TURSO_SPLIT_MODE === "string"
      ? env.TURSO_SPLIT_MODE.trim().toLowerCase()
      : "";
  if (raw === "validation") return "validation";
  if (raw === "split") return "split";
  return "legacy";
}

export function getTursoSplitActivationState(
  envOverride?: CatalogFeatureFlagEnv,
): TursoSplitActivationState {
  if (typeof window !== "undefined" && !envOverride) {
    return {
      mode: "legacy",
      validationMode: false,
      catalogPrimaryEnabled: false,
      episodesEnabled: false,
      publicReadEnabled: false,
    };
  }
  const env = resolveEnv(envOverride);
  const mode = getConfiguredTursoSplitMode(env);

  if (mode === "validation") {
    return {
      mode,
      validationMode: true,
      catalogPrimaryEnabled: false,
      episodesEnabled: false,
      publicReadEnabled: false,
    };
  }

  const defaultForMode = mode === "split";
  const resolveTarget = (raw: string | undefined): boolean => {
    const parsed = parseSyncFlagValue(raw);
    return parsed === null ? defaultForMode : parsed;
  };

  return {
    mode,
    validationMode: false,
    catalogPrimaryEnabled: resolveTarget(env.TURSO_CATALOG_PRIMARY_SPLIT_ENABLED),
    episodesEnabled: resolveTarget(env.TURSO_EPISODES_SPLIT_ENABLED),
    publicReadEnabled: resolveTarget(env.TURSO_PUBLIC_READ_SPLIT_ENABLED),
  };
}

export function isTursoSplitValidationMode(
  envOverride?: CatalogFeatureFlagEnv,
): boolean {
  return getTursoSplitActivationState(envOverride).validationMode;
}

export function isTursoCatalogPrimarySplitEnabled(
  envOverride?: CatalogFeatureFlagEnv,
): boolean {
  return getTursoSplitActivationState(envOverride).catalogPrimaryEnabled;
}

export function isTursoEpisodesSplitEnabled(
  envOverride?: CatalogFeatureFlagEnv,
): boolean {
  return getTursoSplitActivationState(envOverride).episodesEnabled;
}

export function isTursoPublicReadSplitEnabled(
  envOverride?: CatalogFeatureFlagEnv,
): boolean {
  // Public Read Turso fica desativado no runtime de produção.
  // envOverride é reservado aos testes isolados.
  if (!envOverride) return false;
  return getTursoSplitActivationState(envOverride).publicReadEnabled;
}



/**
 * Determina se a sincronização/escrita Neon -> Turso está explicitamente habilitada.
 *
 * Precedência de variáveis:
 * 1. `TURSO_CATALOG_SYNC_ENABLED` (variável principal)
 * 2. `HIKARI_CATALOG_WRITE_SYNC` (alias legado de compatibilidade)
 * 3. `HIKARI_ENABLE_TURSO_SYNC` (alias legado de compatibilidade)
 *
 * Nunca habilita sincronização implicitamente com base em `HIKARI_CATALOG_READ_SOURCE=turso`.
 */
export function isTursoCatalogSyncEnabled(
  envOverride?: CatalogFeatureFlagEnv,
): boolean {
  if (typeof window !== "undefined" && !envOverride) {
    return false;
  }
  const env = resolveEnv(envOverride);
  const candidates = [
    env.TURSO_CATALOG_SYNC_ENABLED,
    env.HIKARI_CATALOG_WRITE_SYNC,
    env.HIKARI_ENABLE_TURSO_SYNC,
  ];
  for (const raw of candidates) {
    const parsed = parseSyncFlagValue(raw);
    if (parsed !== null) {
      return parsed;
    }
  }
  return false;
}

export function assertTursoCatalogReadReady(
  envOverride?: CatalogFeatureFlagEnv,
): void {
  if (typeof window !== "undefined") {
    throw new TursoError("Turso catalog read is server-only", {
      code: "SERVER_ONLY",
      statusCode: 403,
    });
  }
  const source = getConfiguredCatalogReadSource(envOverride);
  if (source !== "turso") {
    return;
  }
  const cfg = readTursoCatalogConfig(envOverride);
  if (!cfg.configured) {
    throw new TursoError(`Turso catalog is not configured (${cfg.reason})`, {
      code: "CONFIG_ERROR",
      reason: cfg.reason,
      statusCode: 503,
    });
  }
}

export function assertTursoCatalogPrimaryReadReady(
  envOverride?: CatalogFeatureFlagEnv,
): void {
  if (typeof window !== "undefined") {
    throw new TursoError("Turso hikari-catalog read is server-only", {
      code: "SERVER_ONLY",
      statusCode: 403,
    });
  }
  const source = getConfiguredCatalogReadSource(envOverride);
  if (source !== "turso") {
    return;
  }
  const cfg = readTursoCatalogPrimaryConfig(envOverride);
  if (!cfg.configured) {
    throw new TursoError(
      `Turso hikari-catalog is not configured (${cfg.reason})`,
      {
        code: "CONFIG_ERROR",
        reason: cfg.reason,
        statusCode: 503,
      },
    );
  }
}

export function assertTursoEpisodesReadReady(
  envOverride?: CatalogFeatureFlagEnv,
): void {
  if (typeof window !== "undefined") {
    throw new TursoError("Turso hikari-episodes read is server-only", {
      code: "SERVER_ONLY",
      statusCode: 403,
    });
  }
  const source = getConfiguredCatalogReadSource(envOverride);
  if (source !== "turso") {
    return;
  }
  const cfg = readTursoEpisodesConfig(envOverride);
  if (!cfg.configured) {
    throw new TursoError(
      `Turso hikari-episodes is not configured (${cfg.reason})`,
      {
        code: "CONFIG_ERROR",
        reason: cfg.reason,
        statusCode: 503,
      },
    );
  }
}

export async function verifyTursoCatalogReadiness(options?: {
  clientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  searchModeOverride?: TursoSearchMode;
  connectionProfile?: TursoConnectionProfile;
  timeoutMs?: number;
  bypassCache?: boolean;
  forceCheck?: boolean;
}): Promise<TursoCatalogReadinessResult> {
  const now = Date.now();
  const connectionProfile = resolveTursoConnectionProfile(
    options?.connectionProfile,
  );
  const searchMode =
    options?.searchModeOverride ??
    getConfiguredTursoSearchMode(options?.envOverride);
  const expectedVersion = getRequiredTursoSchemaVersion(searchMode);
  if (typeof window !== "undefined") {
    return {
      ready: false,
      configured: false,
      reachable: false,
      schemaValid: false,
      connectionProfile,
      searchMode,
      schemaVersion: 0,
      currentVersion: 0,
      expectedVersion,
      latestVersion: LATEST_TURSO_CATALOG_SCHEMA_VERSION,
      hasRequiredTables: false,
      missingTables: [...TURSO_CATALOG_REQUIRED_TABLES],
      missingIndexes: [...TURSO_EXPECTED_CATALOG_INDEXES],
      missingSearchTables: [...TURSO_SEARCH_INDEX_TABLES],
      invalidSearchTables: [],
      missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
      invalidTriggers: [],
      pendingMigrations: [...TURSO_CATALOG_MIGRATION_MANIFEST],
      errorCode: "SERVER_ONLY",
      errorMessage: "Turso catalog read is server-only",
      checkedAt: now,
    };
  }
  const bypass = Boolean(options?.bypassCache || options?.forceCheck);
  const useCache = !bypass && !options?.clientOverride;

  if (connectionProfile === "staging") {
    const stagingMod = await import("./turso-staging.server");
    const stagingCfg = options?.clientOverride
      ? null
      : stagingMod.readTursoStagingConfig(options?.envOverride);
    const stagingTokenHash = stagingCfg?.authToken
      ? createHash("sha256").update(stagingCfg.authToken).digest("hex").slice(0, 12)
      : "none";
    const cacheKey = `staging:${stagingCfg?.hostHash ?? "default"}:${stagingTokenHash}:${searchMode}`;

    if (
      useCache &&
      cachedStagingReadiness &&
      cachedStagingReadiness.key === cacheKey &&
      cachedStagingReadiness.expiresAt > now
    ) {
      return cachedStagingReadiness.result;
    }

    const client =
      options?.clientOverride ??
      stagingMod.getTursoStagingClient({
        envOverride: options?.envOverride,
        connectionProfile: "staging",
      });
    if (!client) {
      return {
        ready: false,
        configured: false,
        reachable: false,
        schemaValid: false,
        connectionProfile: "staging",
        maskedHostname: stagingCfg?.maskedHostname ?? null,
        searchMode,
        schemaVersion: 0,
        currentVersion: 0,
        expectedVersion,
        latestVersion: LATEST_TURSO_CATALOG_SCHEMA_VERSION,
        hasRequiredTables: false,
        missingTables: [...TURSO_CATALOG_REQUIRED_TABLES],
        missingIndexes: [...TURSO_EXPECTED_CATALOG_INDEXES],
        missingSearchTables: [...TURSO_SEARCH_INDEX_TABLES],
        invalidSearchTables: [],
        missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
        invalidTriggers: [],
        pendingMigrations: [...TURSO_CATALOG_MIGRATION_MANIFEST],
        errorCode: "STAGING_NOT_CONFIGURED",
        errorMessage: `[turso:staging] Turso STAGING client not configured (${stagingCfg?.reason ?? "missing_both"}); fallback to production is disabled`,
        checkedAt: now,
      };
    }

    try {
      const masterRes = await stagingMod.executeTursoStagingQuery(
        `SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')`,
        [],
        {
          clientOverride: client,
          envOverride: options?.envOverride,
          timeoutMs: options?.timeoutMs,
          connectionProfile: "staging",
        },
      );

      const existingTables = new Set<string>();
      const existingTableSql = new Map<string, string>();
      const existingIndexes = new Set<string>();
      const existingTriggers = new Set<string>();
      const existingTriggerSql = new Map<string, string>();
      for (const r of masterRes.rows ?? []) {
        const row = r as Record<string, unknown>;
        const kind = String(row.type ?? "");
        const name = String(row.name ?? "");
        const rawSql = typeof row.sql === "string" ? row.sql : "";
        if (!name) continue;
        if (kind === "table") {
          existingTables.add(name);
          if (rawSql) existingTableSql.set(name, rawSql);
        }
        if (kind === "index") existingIndexes.add(name);
        if (kind === "trigger") {
          existingTriggers.add(name);
          if (rawSql) existingTriggerSql.set(name, rawSql);
        }
      }

      const missingTables = TURSO_CATALOG_REQUIRED_TABLES.filter(
        (t) => !existingTables.has(t),
      );
      const missingIndexes = TURSO_EXPECTED_CATALOG_INDEXES.filter(
        (idx) => !existingIndexes.has(idx),
      );
      const missingSearchTables = TURSO_SEARCH_INDEX_TABLES.filter(
        (t) => !existingTables.has(t),
      );
      const invalidSearchTables = TURSO_SEARCH_INDEX_TABLES.filter((t) => {
        if (!existingTables.has(t)) return false;
        const actualSql = existingTableSql.get(t) ?? "";
        return (
          normalizeSqliteObjectSql(actualSql) !==
          NORMALIZED_EXPECTED_FTS5_TABLE_SQL
        );
      });
      const missingTriggers = TURSO_EXPECTED_SEARCH_TRIGGERS.filter(
        (trg) => !existingTriggers.has(trg),
      );
      const invalidTriggers = TURSO_EXPECTED_SEARCH_TRIGGERS.filter((trg) => {
        if (!existingTriggers.has(trg)) return false;
        const actualSql = existingTriggerSql.get(trg) ?? "";
        return (
          normalizeSqliteObjectSql(actualSql) !==
          NORMALIZED_EXPECTED_TRIGGER_SQL[trg]
        );
      });
      const hasRequiredTables = missingTables.length === 0;

      let appliedVersions = new Set<number>();
      let currentVersion = 0;
      if (existingTables.has("_turso_migrations")) {
        try {
          const verRes = await stagingMod.executeTursoStagingQuery(
            `SELECT "version" FROM "_turso_migrations" ORDER BY "version" ASC`,
            [],
            {
              clientOverride: client,
              envOverride: options?.envOverride,
              timeoutMs: options?.timeoutMs,
              connectionProfile: "staging",
            },
          );
          for (const r of verRes.rows ?? []) {
            const v = Number((r as Record<string, unknown>).version);
            if (Number.isInteger(v) && v > 0) {
              appliedVersions.add(v);
              if (v > currentVersion) currentVersion = v;
            }
          }
        } catch {
          appliedVersions = new Set<number>();
          currentVersion = 0;
        }
      }

      const pendingMigrations = TURSO_CATALOG_MIGRATION_MANIFEST.filter(
        (m) => !appliedVersions.has(m.version),
      );
      const requiredPendingMigrations = pendingMigrations.filter(
        (m) => m.version <= expectedVersion,
      );
      const ftsRequiredAndInvalid =
        searchMode === "fts5_hybrid" &&
        (missingSearchTables.length > 0 ||
          invalidSearchTables.length > 0 ||
          missingTriggers.length > 0 ||
          invalidTriggers.length > 0);

      const schemaValid =
        hasRequiredTables &&
        missingIndexes.length === 0 &&
        requiredPendingMigrations.length === 0 &&
        currentVersion >= expectedVersion &&
        !ftsRequiredAndInvalid;

      const result: TursoCatalogReadinessResult = {
        ready: schemaValid,
        configured: true,
        reachable: true,
        schemaValid,
        connectionProfile: "staging",
        maskedHostname: stagingCfg?.maskedHostname ?? null,
        searchMode,
        schemaVersion: currentVersion,
        currentVersion,
        expectedVersion,
        latestVersion: LATEST_TURSO_CATALOG_SCHEMA_VERSION,
        hasRequiredTables,
        missingTables,
        missingIndexes,
        missingSearchTables,
        invalidSearchTables,
        missingTriggers,
        invalidTriggers,
        pendingMigrations,
        ...(schemaValid
          ? {}
          : {
              errorCode: "SCHEMA_NOT_READY",
              errorMessage:
                missingTables.length > 0
                  ? `Missing tables: ${missingTables.join(", ")}`
                  : missingIndexes.length > 0
                    ? `Missing indexes: ${missingIndexes.join(", ")}`
                    : searchMode === "fts5_hybrid" && missingSearchTables.length > 0
                      ? `Missing search FTS tables (fts5_hybrid requires v4): ${missingSearchTables.join(", ")}`
                      : searchMode === "fts5_hybrid" && invalidSearchTables.length > 0
                        ? `Invalid search FTS table definitions (fts5_hybrid requires canonical v4 schema): ${invalidSearchTables.join(", ")}`
                        : searchMode === "fts5_hybrid" && missingTriggers.length > 0
                          ? `Missing search triggers (fts5_hybrid requires v4): ${missingTriggers.join(", ")}`
                          : searchMode === "fts5_hybrid" && invalidTriggers.length > 0
                            ? `Invalid search trigger definitions (fts5_hybrid requires canonical v4 triggers): ${invalidTriggers.join(", ")}`
                            : `Schema version ${currentVersion} < ${expectedVersion}`,
            }),
        checkedAt: now,
      };

      if (useCache) {
        cachedStagingReadiness = {
          key: cacheKey,
          result,
          expiresAt: now + TURSO_CATALOG_READINESS_CACHE_TTL_MS,
        };
      }

      return result;
    } catch (err) {
      const sanitized = stagingMod.sanitizeTursoStagingErrorMessage(err, {
        url: stagingCfg?.url,
        authToken: stagingCfg?.authToken,
      });
      return {
        ready: false,
        configured: true,
        reachable: false,
        schemaValid: false,
        connectionProfile: "staging",
        maskedHostname: stagingCfg?.maskedHostname ?? null,
        searchMode,
        schemaVersion: 0,
        currentVersion: 0,
        expectedVersion,
        latestVersion: LATEST_TURSO_CATALOG_SCHEMA_VERSION,
        hasRequiredTables: false,
        missingTables: [...TURSO_CATALOG_REQUIRED_TABLES],
        missingIndexes: [...TURSO_EXPECTED_CATALOG_INDEXES],
        missingSearchTables: [...TURSO_SEARCH_INDEX_TABLES],
        invalidSearchTables: [],
        missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
        invalidTriggers: [],
        pendingMigrations: [...TURSO_CATALOG_MIGRATION_MANIFEST],
        errorCode:
          err instanceof TursoError
            ? err.code === "TIMEOUT" || err.code === "timeout"
              ? "timeout"
              : err.code
            : "QUERY_ERROR",
        errorMessage: `[turso:staging] ${sanitized.errorMessage}`,
        checkedAt: now,
      };
    }
  }

  const cfg = options?.clientOverride
    ? null
    : readTursoCatalogConfig(options?.envOverride);
  const prodTokenHash = cfg?.authToken
    ? createHash("sha256").update(cfg.authToken).digest("hex").slice(0, 12)
    : "none";
  const cacheKey = `production:${cfg?.hostHash ?? "default"}:${prodTokenHash}:${searchMode}`;

  if (
    useCache &&
    cachedReadiness &&
    cachedReadiness.key === cacheKey &&
    cachedReadiness.expiresAt > now
  ) {
    return cachedReadiness.result;
  }

  const client =
    options?.clientOverride ??
    getTursoCatalogClient({ envOverride: options?.envOverride });
  if (!client) {
    return {
      ready: false,
      configured: false,
      reachable: false,
      schemaValid: false,
      connectionProfile: "production",
      searchMode,
      schemaVersion: 0,
      currentVersion: 0,
      expectedVersion,
      latestVersion: LATEST_TURSO_CATALOG_SCHEMA_VERSION,
      hasRequiredTables: false,
      missingTables: [...TURSO_CATALOG_REQUIRED_TABLES],
      missingIndexes: [...TURSO_EXPECTED_CATALOG_INDEXES],
      missingSearchTables: [...TURSO_SEARCH_INDEX_TABLES],
      invalidSearchTables: [],
      missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
      invalidTriggers: [],
      pendingMigrations: [...TURSO_CATALOG_MIGRATION_MANIFEST],
      errorCode: "CONFIG_ERROR",
      errorMessage: "Turso catalog client not configured",
      checkedAt: now,
    };
  }

  try {
    const masterRes = await executeTursoCatalogQuery(
      `SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')`,
      [],
      {
        clientOverride: client,
        envOverride: options?.envOverride,
        timeoutMs: options?.timeoutMs,
      },
    );

    const existingTables = new Set<string>();
    const existingTableSql = new Map<string, string>();
    const existingIndexes = new Set<string>();
    const existingTriggers = new Set<string>();
    const existingTriggerSql = new Map<string, string>();
    for (const r of masterRes.rows ?? []) {
      const row = r as Record<string, unknown>;
      const kind = String(row.type ?? "");
      const name = String(row.name ?? "");
      const rawSql = typeof row.sql === "string" ? row.sql : "";
      if (!name) continue;
      if (kind === "table") {
        existingTables.add(name);
        if (rawSql) existingTableSql.set(name, rawSql);
      }
      if (kind === "index") existingIndexes.add(name);
      if (kind === "trigger") {
        existingTriggers.add(name);
        if (rawSql) existingTriggerSql.set(name, rawSql);
      }
    }

    const missingTables = TURSO_CATALOG_REQUIRED_TABLES.filter(
      (t) => !existingTables.has(t),
    );
    const missingIndexes = TURSO_EXPECTED_CATALOG_INDEXES.filter(
      (idx) => !existingIndexes.has(idx),
    );
    const missingSearchTables = TURSO_SEARCH_INDEX_TABLES.filter(
      (t) => !existingTables.has(t),
    );
    const invalidSearchTables = TURSO_SEARCH_INDEX_TABLES.filter((t) => {
      if (!existingTables.has(t)) return false;
      const actualSql = existingTableSql.get(t) ?? "";
      return (
        normalizeSqliteObjectSql(actualSql) !==
        NORMALIZED_EXPECTED_FTS5_TABLE_SQL
      );
    });
    const missingTriggers = TURSO_EXPECTED_SEARCH_TRIGGERS.filter(
      (trg) => !existingTriggers.has(trg),
    );
    const invalidTriggers = TURSO_EXPECTED_SEARCH_TRIGGERS.filter((trg) => {
      if (!existingTriggers.has(trg)) return false;
      const actualSql = existingTriggerSql.get(trg) ?? "";
      return (
        normalizeSqliteObjectSql(actualSql) !==
        NORMALIZED_EXPECTED_TRIGGER_SQL[trg]
      );
    });
    const hasRequiredTables = missingTables.length === 0;

    let appliedVersions = new Set<number>();
    let currentVersion = 0;
    if (existingTables.has("_turso_migrations")) {
      try {
        const verRes = await executeTursoCatalogQuery(
          `SELECT "version" FROM "_turso_migrations" ORDER BY "version" ASC`,
          [],
          {
            clientOverride: client,
            envOverride: options?.envOverride,
            timeoutMs: options?.timeoutMs,
          },
        );
        for (const r of verRes.rows ?? []) {
          const v = Number((r as Record<string, unknown>).version);
          if (Number.isInteger(v) && v > 0) {
            appliedVersions.add(v);
            if (v > currentVersion) currentVersion = v;
          }
        }
      } catch {
        appliedVersions = new Set<number>();
        currentVersion = 0;
      }
    }

    const pendingMigrations = TURSO_CATALOG_MIGRATION_MANIFEST.filter(
      (m) => !appliedVersions.has(m.version),
    );
    const requiredPendingMigrations = pendingMigrations.filter(
      (m) => m.version <= expectedVersion,
    );
    const ftsRequiredAndInvalid =
      searchMode === "fts5_hybrid" &&
      (missingSearchTables.length > 0 ||
        invalidSearchTables.length > 0 ||
        missingTriggers.length > 0 ||
        invalidTriggers.length > 0);

    const schemaValid =
      hasRequiredTables &&
      missingIndexes.length === 0 &&
      requiredPendingMigrations.length === 0 &&
      currentVersion >= expectedVersion &&
      !ftsRequiredAndInvalid;

    const result: TursoCatalogReadinessResult = {
      ready: schemaValid,
      configured: true,
      reachable: true,
      schemaValid,
      connectionProfile: "production",
      searchMode,
      schemaVersion: currentVersion,
      currentVersion,
      expectedVersion,
      latestVersion: LATEST_TURSO_CATALOG_SCHEMA_VERSION,
      hasRequiredTables,
      missingTables,
      missingIndexes,
      missingSearchTables,
      invalidSearchTables,
      missingTriggers,
      invalidTriggers,
      pendingMigrations,
      ...(schemaValid
        ? {}
        : {
            errorCode: "SCHEMA_NOT_READY",
            errorMessage:
              missingTables.length > 0
                ? `Missing tables: ${missingTables.join(", ")}`
                : missingIndexes.length > 0
                  ? `Missing indexes: ${missingIndexes.join(", ")}`
                  : searchMode === "fts5_hybrid" && missingSearchTables.length > 0
                    ? `Missing search FTS tables (fts5_hybrid requires v4): ${missingSearchTables.join(", ")}`
                    : searchMode === "fts5_hybrid" && invalidSearchTables.length > 0
                      ? `Invalid search FTS table definitions (fts5_hybrid requires canonical v4 schema): ${invalidSearchTables.join(", ")}`
                      : searchMode === "fts5_hybrid" && missingTriggers.length > 0
                        ? `Missing search triggers (fts5_hybrid requires v4): ${missingTriggers.join(", ")}`
                        : searchMode === "fts5_hybrid" && invalidTriggers.length > 0
                          ? `Invalid search trigger definitions (fts5_hybrid requires canonical v4 triggers): ${invalidTriggers.join(", ")}`
                          : `Schema version ${currentVersion} < ${expectedVersion}`,
          }),
      checkedAt: now,
    };

    if (useCache) {
      cachedReadiness = {
        key: cacheKey,
        result,
        expiresAt: now + TURSO_CATALOG_READINESS_CACHE_TTL_MS,
      };
    }

    return result;
  } catch (err) {
    const sanitized = sanitizeTursoCatalogErrorMessage(err, {
      url: cfg?.url ?? options?.envOverride?.TURSO_CATALOG_DATABASE_URL,
      authToken: cfg?.authToken ?? options?.envOverride?.TURSO_CATALOG_AUTH_TOKEN,
    });
    return {
      ready: false,
      configured: true,
      reachable: false,
      schemaValid: false,
      connectionProfile: "production",
      searchMode,
      schemaVersion: 0,
      currentVersion: 0,
      expectedVersion,
      latestVersion: LATEST_TURSO_CATALOG_SCHEMA_VERSION,
      hasRequiredTables: false,
      missingTables: [...TURSO_CATALOG_REQUIRED_TABLES],
      missingIndexes: [...TURSO_EXPECTED_CATALOG_INDEXES],
      missingSearchTables: [...TURSO_SEARCH_INDEX_TABLES],
      invalidSearchTables: [],
      missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
      invalidTriggers: [],
      pendingMigrations: [...TURSO_CATALOG_MIGRATION_MANIFEST],
      errorCode:
        err instanceof TursoError
          ? err.code === "TIMEOUT" || err.code === "timeout"
            ? "timeout"
            : err.code
          : "QUERY_ERROR",
      errorMessage: sanitized.errorMessage,
      checkedAt: now,
    };
  }
}

export async function verifyTursoCatalogPrimaryReadiness(options?: {
  clientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  searchModeOverride?: TursoSearchMode;
  timeoutMs?: number;
  bypassCache?: boolean;
  forceCheck?: boolean;
}): Promise<TursoCatalogReadinessResult> {
  const now = Date.now();
  const searchMode =
    options?.searchModeOverride ??
    getConfiguredTursoSearchMode(options?.envOverride);
  const expectedVersion = LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION;
  const baseMissing = {
    hasRequiredTables: false,
    missingTables: [...TURSO_CATALOG_PRIMARY_REQUIRED_TABLES],
    missingIndexes: [...TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES],
    missingSearchTables: [...TURSO_SEARCH_INDEX_TABLES],
    invalidSearchTables: [] as string[],
    missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
    invalidTriggers: [] as string[],
    pendingMigrations: [...TURSO_CATALOG_PRIMARY_MIGRATION_MANIFEST],
  };

  if (typeof window !== "undefined") {
    return {
      ready: false,
      configured: false,
      reachable: false,
      schemaValid: false,
      connectionProfile: "production",
      searchMode,
      schemaVersion: 0,
      currentVersion: 0,
      expectedVersion,
      latestVersion: LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION,
      ...baseMissing,
      errorCode: "SERVER_ONLY",
      errorMessage: "Turso hikari-catalog read is server-only",
      checkedAt: now,
    };
  }

  const bypass = Boolean(options?.bypassCache || options?.forceCheck);
  const useCache = !bypass && !options?.clientOverride;
  const cfg = options?.clientOverride
    ? null
    : readTursoCatalogPrimaryConfig(options?.envOverride);
  const tokenHash = cfg?.authToken
    ? createHash("sha256").update(cfg.authToken).digest("hex").slice(0, 12)
    : "none";
  const cacheKey = `primary:${cfg?.hostHash ?? "default"}:${tokenHash}:${searchMode}`;

  if (
    useCache &&
    cachedPrimaryReadiness &&
    cachedPrimaryReadiness.key === cacheKey &&
    cachedPrimaryReadiness.expiresAt > now
  ) {
    return cachedPrimaryReadiness.result;
  }

  const client =
    options?.clientOverride ??
    getTursoCatalogPrimaryClient({ envOverride: options?.envOverride });
  if (!client) {
    return {
      ready: false,
      configured: false,
      reachable: false,
      schemaValid: false,
      connectionProfile: "production",
      searchMode,
      schemaVersion: 0,
      currentVersion: 0,
      expectedVersion,
      latestVersion: LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION,
      ...baseMissing,
      errorCode: "CONFIG_ERROR",
      errorMessage: "Turso hikari-catalog primary client not configured",
      checkedAt: now,
    };
  }

  try {
    const masterRes = await executeTursoCatalogPrimaryQuery(
      `SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')`,
      [],
      {
        clientOverride: client,
        envOverride: options?.envOverride,
        timeoutMs: options?.timeoutMs,
      },
    );

    const existingTables = new Set<string>();
    const existingTableSql = new Map<string, string>();
    const existingIndexes = new Set<string>();
    const existingTriggers = new Set<string>();
    const existingTriggerSql = new Map<string, string>();
    for (const r of masterRes.rows ?? []) {
      const row = r as Record<string, unknown>;
      const kind = String(row.type ?? "");
      const name = String(row.name ?? "");
      const rawSql = typeof row.sql === "string" ? row.sql : "";
      if (!name) continue;
      if (kind === "table") {
        existingTables.add(name);
        if (rawSql) existingTableSql.set(name, rawSql);
      }
      if (kind === "index") existingIndexes.add(name);
      if (kind === "trigger") {
        existingTriggers.add(name);
        if (rawSql) existingTriggerSql.set(name, rawSql);
      }
    }

    const missingTables = TURSO_CATALOG_PRIMARY_REQUIRED_TABLES.filter(
      (t) => !existingTables.has(t),
    );
    const missingIndexes = TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES.filter(
      (idx) => !existingIndexes.has(idx),
    );
    const missingSearchTables = TURSO_SEARCH_INDEX_TABLES.filter(
      (t) => !existingTables.has(t),
    );
    const invalidSearchTables = TURSO_SEARCH_INDEX_TABLES.filter((t) => {
      if (!existingTables.has(t)) return false;
      const actualSql = existingTableSql.get(t) ?? "";
      return (
        normalizeSqliteObjectSql(actualSql) !==
        NORMALIZED_EXPECTED_FTS5_TABLE_SQL
      );
    });
    const missingTriggers = TURSO_EXPECTED_SEARCH_TRIGGERS.filter(
      (trg) => !existingTriggers.has(trg),
    );
    const invalidTriggers = TURSO_EXPECTED_SEARCH_TRIGGERS.filter((trg) => {
      if (!existingTriggers.has(trg)) return false;
      const actualSql = existingTriggerSql.get(trg) ?? "";
      return (
        normalizeSqliteObjectSql(actualSql) !==
        NORMALIZED_EXPECTED_TRIGGER_SQL[trg]
      );
    });
    const hasRequiredTables = missingTables.length === 0;

    const appliedMigrationNames = new Map<number, string>();
    let currentVersion = 0;
    if (existingTables.has("_turso_migrations")) {
      try {
        const verRes = await executeTursoCatalogPrimaryQuery(
          `SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version" ASC`,
          [],
          {
            clientOverride: client,
            envOverride: options?.envOverride,
            timeoutMs: options?.timeoutMs,
          },
        );
        for (const r of verRes.rows ?? []) {
          const row = r as Record<string, unknown>;
          const v = Number(row.version);
          if (Number.isInteger(v) && v > 0) {
            appliedMigrationNames.set(v, String(row.name ?? ""));
            if (v > currentVersion) currentVersion = v;
          }
        }
      } catch {
        appliedMigrationNames.clear();
        currentVersion = 0;
      }
    }

    const pendingMigrations = TURSO_CATALOG_PRIMARY_MIGRATION_MANIFEST.filter(
      (migration) => appliedMigrationNames.get(migration.version) !== migration.name,
    );
    const migrationConflicts = TURSO_CATALOG_PRIMARY_MIGRATION_MANIFEST.filter(
      (migration) => {
        const recorded = appliedMigrationNames.get(migration.version);
        return recorded !== undefined && recorded !== migration.name;
      },
    );
    const legacyMigrationConflict =
      findTursoCatalogPrimaryLegacyMigrationConflict(appliedMigrationNames);
    const requiredPendingMigrations = pendingMigrations.filter(
      (m) => m.version <= expectedVersion,
    );
    const ftsInvalid =
      missingSearchTables.length > 0 ||
      invalidSearchTables.length > 0 ||
      missingTriggers.length > 0 ||
      invalidTriggers.length > 0;

    const schemaValid =
      hasRequiredTables &&
      missingIndexes.length === 0 &&
      requiredPendingMigrations.length === 0 &&
      !legacyMigrationConflict &&
      !ftsInvalid;

    const result: TursoCatalogReadinessResult = {
      ready: schemaValid,
      configured: true,
      reachable: true,
      schemaValid,
      connectionProfile: "production",
      searchMode,
      schemaVersion: currentVersion,
      currentVersion,
      expectedVersion,
      latestVersion: LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION,
      hasRequiredTables,
      missingTables,
      missingIndexes,
      missingSearchTables,
      invalidSearchTables,
      missingTriggers,
      invalidTriggers,
      pendingMigrations,
      ...(schemaValid
        ? {}
        : {
            errorCode: "SCHEMA_NOT_READY",
            errorMessage: legacyMigrationConflict
              ? `Legacy migration conflict on hikari-catalog: version ${legacyMigrationConflict.version} recorded as "${legacyMigrationConflict.name}" (allowed legacy names: ${TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS.map((migration) => `"${migration.name}"`).join(" or ")})`
              : migrationConflicts.length > 0
                ? `Migration conflict on hikari-catalog: ${migrationConflicts.map((m) => `v${m.version} expected "${m.name}", found "${appliedMigrationNames.get(m.version) ?? ""}"`).join(", ")}`
                : missingTables.length > 0
                  ? `Missing tables: ${missingTables.join(", ")}`
                  : missingIndexes.length > 0
                    ? `Missing indexes: ${missingIndexes.join(", ")}`
                    : missingSearchTables.length > 0
                      ? `Missing search FTS tables: ${missingSearchTables.join(", ")}`
                      : invalidSearchTables.length > 0
                        ? `Invalid search FTS table definitions: ${invalidSearchTables.join(", ")}`
                        : missingTriggers.length > 0
                          ? `Missing search triggers: ${missingTriggers.join(", ")}`
                          : invalidTriggers.length > 0
                            ? `Invalid search trigger definitions: ${invalidTriggers.join(", ")}`
                            : requiredPendingMigrations.length > 0
                              ? `Pending migrations: ${requiredPendingMigrations.map((m) => `v${m.version}=${m.name}`).join(", ")}`
                              : `Schema version ${currentVersion} < ${expectedVersion}`,
          }),
      checkedAt: now,
    };

    if (useCache) {
      cachedPrimaryReadiness = {
        key: cacheKey,
        result,
        expiresAt: now + TURSO_CATALOG_READINESS_CACHE_TTL_MS,
      };
    }

    return result;
  } catch (err) {
    const sanitized = sanitizeTursoCatalogErrorMessage(err, {
      url: cfg?.url ?? options?.envOverride?.TURSO_CATALOG_PRIMARY_DATABASE_URL,
      authToken:
        cfg?.authToken ?? options?.envOverride?.TURSO_CATALOG_PRIMARY_AUTH_TOKEN,
    });
    return {
      ready: false,
      configured: true,
      reachable: false,
      schemaValid: false,
      connectionProfile: "production",
      searchMode,
      schemaVersion: 0,
      currentVersion: 0,
      expectedVersion,
      latestVersion: LATEST_TURSO_CATALOG_PRIMARY_SCHEMA_VERSION,
      ...baseMissing,
      errorCode:
        err instanceof TursoError
          ? err.code === "TIMEOUT" || err.code === "timeout"
            ? "timeout"
            : err.code
          : "QUERY_ERROR",
      errorMessage: sanitized.errorMessage,
      checkedAt: now,
    };
  }
}

export async function verifyTursoEpisodesReadiness(options?: {
  clientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  timeoutMs?: number;
  bypassCache?: boolean;
  forceCheck?: boolean;
}): Promise<TursoCatalogReadinessResult> {
  const now = Date.now();
  const expectedVersion = LATEST_TURSO_EPISODES_SCHEMA_VERSION;
  const baseMissing = {
    hasRequiredTables: false,
    missingTables: [...TURSO_EPISODES_REQUIRED_TABLES],
    missingIndexes: [...TURSO_EPISODES_EXPECTED_INDEXES],
    missingSearchTables: [] as string[],
    invalidSearchTables: [] as string[],
    missingTriggers: [] as string[],
    invalidTriggers: [] as string[],
    pendingMigrations: [...TURSO_EPISODES_MIGRATION_MANIFEST],
  };

  if (typeof window !== "undefined") {
    return {
      ready: false,
      configured: false,
      reachable: false,
      schemaValid: false,
      connectionProfile: "production",
      searchMode: "legacy",
      schemaVersion: 0,
      currentVersion: 0,
      expectedVersion,
      latestVersion: LATEST_TURSO_EPISODES_SCHEMA_VERSION,
      ...baseMissing,
      errorCode: "SERVER_ONLY",
      errorMessage: "Turso hikari-episodes read is server-only",
      checkedAt: now,
    };
  }

  const bypass = Boolean(options?.bypassCache || options?.forceCheck);
  const useCache = !bypass && !options?.clientOverride;
  const cfg = options?.clientOverride
    ? null
    : readTursoEpisodesConfig(options?.envOverride);
  const episodesTokenHash = cfg?.authToken
    ? createHash("sha256").update(cfg.authToken).digest("hex").slice(0, 12)
    : "none";
  const cacheKey = `episodes:${cfg?.hostHash ?? "default"}:${episodesTokenHash}`;

  if (
    useCache &&
    cachedEpisodesReadiness &&
    cachedEpisodesReadiness.key === cacheKey &&
    cachedEpisodesReadiness.expiresAt > now
  ) {
    return cachedEpisodesReadiness.result;
  }

  if (!options?.clientOverride) {
    if (!cfg || !cfg.configured) {
      return {
        ready: false,
        configured: false,
        reachable: false,
        schemaValid: false,
        connectionProfile: "production",
        searchMode: "legacy",
        schemaVersion: 0,
        currentVersion: 0,
        expectedVersion,
        latestVersion: LATEST_TURSO_EPISODES_SCHEMA_VERSION,
        ...baseMissing,
        errorCode: cfg?.reason ?? "missing_both",
        errorMessage: `Turso hikari-episodes is not configured (${cfg?.reason ?? "missing_both"})`,
        checkedAt: now,
      };
    }
    const client = getTursoEpisodesClient({
      envOverride: options?.envOverride,
    });
    if (!client) {
      return {
        ready: false,
        configured: false,
        reachable: false,
        schemaValid: false,
        connectionProfile: "production",
        searchMode: "legacy",
        schemaVersion: 0,
        currentVersion: 0,
        expectedVersion,
        latestVersion: LATEST_TURSO_EPISODES_SCHEMA_VERSION,
        ...baseMissing,
        errorCode: "CONFIG_ERROR",
        errorMessage: "Failed to initialize Turso hikari-episodes client",
        checkedAt: now,
      };
    }
  }

  try {
    const masterRes = await executeTursoEpisodesQuery(
      `SELECT "type", "name" FROM "sqlite_master" WHERE "type" IN ('table', 'index') AND "name" NOT LIKE 'sqlite_%'`,
      [],
      {
        clientOverride: options?.clientOverride,
        envOverride: options?.envOverride,
        timeoutMs: options?.timeoutMs,
      },
    );

    const tableNames = new Set<string>();
    const indexNames = new Set<string>();
    for (const r of masterRes.rows) {
      const rec = r as Record<string, unknown>;
      const kind = String(rec.type ?? "");
      const name = String(rec.name ?? "");
      if (!name) continue;
      if (kind === "table") tableNames.add(name);
      if (kind === "index") indexNames.add(name);
    }

    const missingTables = TURSO_EPISODES_REQUIRED_TABLES.filter(
      (t) => !tableNames.has(t),
    );
    const missingIndexes = TURSO_EPISODES_EXPECTED_INDEXES.filter(
      (idx) => !indexNames.has(idx),
    );

    let currentVersion = 0;
    const appliedVersions = new Set<number>();
    if (tableNames.has("_turso_migrations")) {
      const verRes = await executeTursoEpisodesQuery(
        `SELECT "version" FROM "_turso_migrations" ORDER BY "version" ASC`,
        [],
        {
          clientOverride: options?.clientOverride,
          envOverride: options?.envOverride,
          timeoutMs: options?.timeoutMs,
        },
      );
      for (const r of verRes.rows) {
        const v = Number((r as Record<string, unknown>).version ?? 0);
        if (Number.isInteger(v) && v > 0) {
          appliedVersions.add(v);
          if (v > currentVersion) currentVersion = v;
        }
      }
    }

    const pendingMigrations = TURSO_EPISODES_MIGRATION_MANIFEST.filter(
      (m) => !appliedVersions.has(m.version),
    );
    const hasRequiredTables = missingTables.length === 0;
    const schemaValid =
      hasRequiredTables &&
      missingIndexes.length === 0 &&
      currentVersion >= expectedVersion;

    const result: TursoCatalogReadinessResult = {
      ready: schemaValid,
      configured: true,
      reachable: true,
      schemaValid,
      connectionProfile: "production",
      searchMode: "legacy",
      schemaVersion: currentVersion,
      currentVersion,
      expectedVersion,
      latestVersion: LATEST_TURSO_EPISODES_SCHEMA_VERSION,
      hasRequiredTables,
      missingTables,
      missingIndexes,
      missingSearchTables: [],
      invalidSearchTables: [],
      missingTriggers: [],
      invalidTriggers: [],
      pendingMigrations,
      ...(schemaValid
        ? {}
        : {
            errorCode: "SCHEMA_NOT_READY",
            errorMessage:
              missingTables.length > 0
                ? `Missing tables: ${missingTables.join(", ")}`
                : missingIndexes.length > 0
                  ? `Missing indexes: ${missingIndexes.join(", ")}`
                  : `Schema version ${currentVersion} < ${expectedVersion}`,
          }),
      checkedAt: now,
    };

    if (useCache) {
      cachedEpisodesReadiness = {
        key: cacheKey,
        result,
        expiresAt: now + TURSO_CATALOG_READINESS_CACHE_TTL_MS,
      };
    }

    return result;
  } catch (err) {
    const sanitized = sanitizeTursoCatalogErrorMessage(err, {
      url: cfg?.url ?? options?.envOverride?.TURSO_EPISODES_DATABASE_URL,
      authToken:
        cfg?.authToken ?? options?.envOverride?.TURSO_EPISODES_AUTH_TOKEN,
    });
    return {
      ready: false,
      configured: true,
      reachable: false,
      schemaValid: false,
      connectionProfile: "production",
      searchMode: "legacy",
      schemaVersion: 0,
      currentVersion: 0,
      expectedVersion,
      latestVersion: LATEST_TURSO_EPISODES_SCHEMA_VERSION,
      ...baseMissing,
      errorCode:
        err instanceof TursoError
          ? err.code === "TIMEOUT" || err.code === "timeout"
            ? "timeout"
            : err.code
          : "QUERY_ERROR",
      errorMessage: sanitized.errorMessage,
      checkedAt: now,
    };
  }
}

export function assertTursoPublicReadReady(
  envOverride?: CatalogFeatureFlagEnv,
): void {
  const cfg = readTursoPublicReadConfig(envOverride);
  if (!cfg.configured) {
    throw new TursoError(
      `Turso hikari-public-read is not configured (${cfg.reason})`,
      {
        code: "CONFIG_ERROR",
        reason: cfg.reason,
        statusCode: 503,
      },
    );
  }
}

export async function verifyTursoPublicReadReadiness(options?: {
  clientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  timeoutMs?: number;
  bypassCache?: boolean;
  forceCheck?: boolean;
}): Promise<TursoCatalogReadinessResult> {
  const now = Date.now();
  const expectedVersion = LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION;
  const baseMissing = {
    hasRequiredTables: false,
    missingTables: [...TURSO_PUBLIC_READ_REQUIRED_TABLES],
    missingIndexes: [...TURSO_PUBLIC_READ_EXPECTED_INDEXES],
    missingSearchTables: [] as string[],
    invalidSearchTables: [] as string[],
    missingTriggers: [] as string[],
    invalidTriggers: [] as string[],
    pendingMigrations: [...TURSO_PUBLIC_READ_MIGRATION_MANIFEST],
  };

  if (typeof window !== "undefined") {
    return {
      ready: false,
      configured: false,
      reachable: false,
      schemaValid: false,
      connectionProfile: "production",
      searchMode: "legacy",
      schemaVersion: 0,
      currentVersion: 0,
      expectedVersion,
      latestVersion: LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION,
      ...baseMissing,
      errorCode: "SERVER_ONLY",
      errorMessage: "Turso hikari-public-read is server-only",
      checkedAt: now,
    };
  }

  const bypass = Boolean(options?.bypassCache || options?.forceCheck);
  const useCache = !bypass && !options?.clientOverride;
  const cfg = options?.clientOverride
    ? null
    : readTursoPublicReadConfig(options?.envOverride);
  const tokenHash = cfg?.authToken
    ? createHash("sha256").update(cfg.authToken).digest("hex").slice(0, 12)
    : "none";
  const cacheKey = `public_read:${cfg?.hostHash ?? "default"}:${tokenHash}`;

  if (
    useCache &&
    cachedPublicReadReadiness &&
    cachedPublicReadReadiness.key === cacheKey &&
    cachedPublicReadReadiness.expiresAt > now
  ) {
    return cachedPublicReadReadiness.result;
  }

  if (!options?.clientOverride) {
    if (!cfg || !cfg.configured) {
      return {
        ready: false,
        configured: false,
        reachable: false,
        schemaValid: false,
        connectionProfile: "production",
        searchMode: "legacy",
        schemaVersion: 0,
        currentVersion: 0,
        expectedVersion,
        latestVersion: LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION,
        ...baseMissing,
        errorCode: cfg?.reason ?? "missing_both",
        errorMessage: `Turso hikari-public-read is not configured (${cfg?.reason ?? "missing_both"})`,
        checkedAt: now,
      };
    }
    const client = getTursoPublicReadClient({
      envOverride: options?.envOverride,
    });
    if (!client) {
      return {
        ready: false,
        configured: false,
        reachable: false,
        schemaValid: false,
        connectionProfile: "production",
        searchMode: "legacy",
        schemaVersion: 0,
        currentVersion: 0,
        expectedVersion,
        latestVersion: LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION,
        ...baseMissing,
        errorCode: "CONFIG_ERROR",
        errorMessage: "Failed to initialize Turso hikari-public-read client",
        checkedAt: now,
      };
    }
  }

  try {
    const masterRes = await executeTursoPublicReadQuery(
      `SELECT "type", "name" FROM "sqlite_master" WHERE "type" IN ('table', 'index') AND "name" NOT LIKE 'sqlite_%'`,
      [],
      {
        clientOverride: options?.clientOverride,
        envOverride: options?.envOverride,
        timeoutMs: options?.timeoutMs,
      },
    );

    const tableNames = new Set<string>();
    const indexNames = new Set<string>();
    for (const r of masterRes.rows) {
      const rec = r as Record<string, unknown>;
      const kind = String(rec.type ?? "");
      const name = String(rec.name ?? "");
      if (!name) continue;
      if (kind === "table") tableNames.add(name);
      if (kind === "index") indexNames.add(name);
    }

    const missingTables = TURSO_PUBLIC_READ_REQUIRED_TABLES.filter(
      (t) => !tableNames.has(t),
    );
    const missingIndexes = TURSO_PUBLIC_READ_EXPECTED_INDEXES.filter(
      (idx) => !indexNames.has(idx),
    );

    let currentVersion = 0;
    const appliedVersions = new Set<number>();
    if (tableNames.has("_turso_migrations")) {
      const verRes = await executeTursoPublicReadQuery(
        `SELECT "version" FROM "_turso_migrations" ORDER BY "version" ASC`,
        [],
        {
          clientOverride: options?.clientOverride,
          envOverride: options?.envOverride,
          timeoutMs: options?.timeoutMs,
        },
      );
      for (const r of verRes.rows) {
        const v = Number((r as Record<string, unknown>).version ?? 0);
        if (Number.isInteger(v) && v > 0) {
          appliedVersions.add(v);
          if (v > currentVersion) currentVersion = v;
        }
      }
    }

    const pendingMigrations = TURSO_PUBLIC_READ_MIGRATION_MANIFEST.filter(
      (m) => !appliedVersions.has(m.version),
    );
    const hasRequiredTables = missingTables.length === 0;
    const schemaValid =
      hasRequiredTables &&
      missingIndexes.length === 0 &&
      currentVersion >= expectedVersion;

    const result: TursoCatalogReadinessResult = {
      ready: schemaValid,
      configured: true,
      reachable: true,
      schemaValid,
      connectionProfile: "production",
      searchMode: "legacy",
      schemaVersion: currentVersion,
      currentVersion,
      expectedVersion,
      latestVersion: LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION,
      hasRequiredTables,
      missingTables,
      missingIndexes,
      missingSearchTables: [],
      invalidSearchTables: [],
      missingTriggers: [],
      invalidTriggers: [],
      pendingMigrations,
      ...(schemaValid
        ? {}
        : {
            errorCode: "SCHEMA_NOT_READY",
            errorMessage:
              missingTables.length > 0
                ? `Missing tables: ${missingTables.join(", ")}`
                : missingIndexes.length > 0
                  ? `Missing indexes: ${missingIndexes.join(", ")}`
                  : `Schema version ${currentVersion} < ${expectedVersion}`,
          }),
      checkedAt: now,
    };

    if (useCache) {
      cachedPublicReadReadiness = {
        key: cacheKey,
        result,
        expiresAt: now + TURSO_CATALOG_READINESS_CACHE_TTL_MS,
      };
    }

    return result;
  } catch (err) {
    const sanitized = sanitizeTursoCatalogErrorMessage(err, {
      url: cfg?.url ?? options?.envOverride?.TURSO_PUBLIC_READ_DATABASE_URL,
      authToken:
        cfg?.authToken ?? options?.envOverride?.TURSO_PUBLIC_READ_AUTH_TOKEN,
    });
    return {
      ready: false,
      configured: true,
      reachable: false,
      schemaValid: false,
      connectionProfile: "production",
      searchMode: "legacy",
      schemaVersion: 0,
      currentVersion: 0,
      expectedVersion,
      latestVersion: LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION,
      ...baseMissing,
      errorCode:
        err instanceof TursoError
          ? err.code === "TIMEOUT" || err.code === "timeout"
            ? "timeout"
            : err.code
          : "QUERY_ERROR",
      errorMessage: sanitized.errorMessage,
      checkedAt: now,
    };
  }
}

export function assertTursoCatalogSchemaAndReady(
  schemaVersion: number,
  hasRequiredTables: boolean,
): void;
export function assertTursoCatalogSchemaAndReady(options?: {
  clientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  searchModeOverride?: TursoSearchMode;
  connectionProfile?: TursoConnectionProfile;
  timeoutMs?: number;
  bypassCache?: boolean;
  forceCheck?: boolean;
}): Promise<TursoCatalogReadinessResult>;
export function assertTursoCatalogSchemaAndReady(
  schemaVersionOrOptions?:
    | number
    | {
        clientOverride?: Client | null;
        envOverride?: CatalogFeatureFlagEnv;
        searchModeOverride?: TursoSearchMode;
        connectionProfile?: TursoConnectionProfile;
        timeoutMs?: number;
        bypassCache?: boolean;
        forceCheck?: boolean;
      },
  hasRequiredTables?: boolean,
): void | Promise<TursoCatalogReadinessResult> {
  if (typeof schemaVersionOrOptions === "number") {
    if (schemaVersionOrOptions <= 0 || !hasRequiredTables) {
      throw new TursoError(
        "Turso catalog schema is not ready (version 0 or missing tables/indexes)",
        "SCHEMA_NOT_READY",
        503,
        "SCHEMA_NOT_READY",
      );
    }
    return;
  }

  const options = schemaVersionOrOptions;
  return (async () => {
    const connectionProfile = resolveTursoConnectionProfile(
      options?.connectionProfile,
    );
    if (
      typeof window !== "undefined" &&
      !options?.envOverride &&
      !options?.clientOverride
    ) {
      throw new TursoError("Turso catalog read is server-only", {
        code: "SERVER_ONLY",
        statusCode: 403,
      });
    }
    if (!options?.clientOverride && connectionProfile === "production") {
      assertTursoCatalogReadReady(options?.envOverride);
    }
    const readiness = await verifyTursoCatalogReadiness(options);
    if (!readiness.ready) {
      throw new TursoError(
        readiness.errorMessage || "Turso catalog schema is not ready",
        {
          code:
            readiness.errorCode === "STAGING_NOT_CONFIGURED"
              ? "STAGING_NOT_CONFIGURED"
              : "CONFIG_ERROR",
          detailCode: readiness.errorCode || "SCHEMA_NOT_READY",
          statusCode: 503,
        },
      );
    }
    return readiness;
  })();
}

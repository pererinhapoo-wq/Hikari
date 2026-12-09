import { createHash } from "node:crypto";
import type { Client } from "@libsql/client/web";
import {
  executeTursoCatalogQuery,
  getTursoCatalogClient,
  readTursoCatalogConfig,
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
  TURSO_CATALOG_SYNC_ENABLED?: string;
  HIKARI_CATALOG_WRITE_SYNC?: string;
  HIKARI_ENABLE_TURSO_SYNC?: string;
  TURSO_CATALOG_DATABASE_URL?: string;
  TURSO_CATALOG_AUTH_TOKEN?: string;
  [key: string]: string | undefined;
}

export type TursoSearchMode = "legacy" | "fts5_hybrid";

export const TURSO_CATALOG_READINESS_CACHE_TTL_MS = 30_000;
export const TURSO_LEGACY_MIN_SCHEMA_VERSION = 3;
export const TURSO_FTS5_MIN_SCHEMA_VERSION = 4;
export const LATEST_TURSO_CATALOG_SCHEMA_VERSION = 4;

export const TURSO_PUBLIC_CATALOG_TABLES = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "episode_sources",
  "catalog_anime_id_alias",
  "anime_alias",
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

export const TURSO_CATALOG_REQUIRED_TABLES = [
  ...TURSO_PUBLIC_CATALOG_TABLES,
  ...TURSO_CONTROL_TABLES,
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
  ];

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
  missingTriggers: string[];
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

let cachedStagingReadiness: {
  key: string;
  result: TursoCatalogReadinessResult;
  expiresAt: number;
} | null = null;

export function resetTursoCatalogReadinessCacheForTests(): void {
  cachedReadiness = null;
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
 * Resolve o modo de busca textual no Turso (`legacy` por padrão; `fts5_hybrid` apenas quando explícito).
 */
export function getConfiguredTursoSearchMode(
  envOverride?: CatalogFeatureFlagEnv,
): TursoSearchMode {
  if (typeof window !== "undefined" && !envOverride) {
    return "legacy";
  }
  const env = resolveEnv(envOverride);
  const raw =
    typeof env.HIKARI_TURSO_SEARCH_MODE === "string"
      ? env.HIKARI_TURSO_SEARCH_MODE.trim().toLowerCase()
      : "";
  if (raw === "fts5_hybrid") {
    return "fts5_hybrid";
  }
  return "legacy";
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
      missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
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
        missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
        pendingMigrations: [...TURSO_CATALOG_MIGRATION_MANIFEST],
        errorCode: "STAGING_NOT_CONFIGURED",
        errorMessage: `[turso:staging] Turso STAGING client not configured (${stagingCfg?.reason ?? "missing_both"}); fallback to production is disabled`,
        checkedAt: now,
      };
    }

    try {
      const masterRes = await stagingMod.executeTursoStagingQuery(
        `SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')`,
        [],
        {
          clientOverride: client,
          envOverride: options?.envOverride,
          timeoutMs: options?.timeoutMs,
          connectionProfile: "staging",
        },
      );

      const existingTables = new Set<string>();
      const existingIndexes = new Set<string>();
      const existingTriggers = new Set<string>();
      for (const r of masterRes.rows ?? []) {
        const row = r as Record<string, unknown>;
        const kind = String(row.type ?? "");
        const name = String(row.name ?? "");
        if (!name) continue;
        if (kind === "table") existingTables.add(name);
        if (kind === "index") existingIndexes.add(name);
        if (kind === "trigger") existingTriggers.add(name);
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
      const missingTriggers = TURSO_EXPECTED_SEARCH_TRIGGERS.filter(
        (trg) => !existingTriggers.has(trg),
      );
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
      const ftsRequiredAndMissing =
        searchMode === "fts5_hybrid" &&
        (missingSearchTables.length > 0 || missingTriggers.length > 0);

      const schemaValid =
        hasRequiredTables &&
        missingIndexes.length === 0 &&
        requiredPendingMigrations.length === 0 &&
        currentVersion >= expectedVersion &&
        !ftsRequiredAndMissing;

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
        missingTriggers,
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
                      : searchMode === "fts5_hybrid" && missingTriggers.length > 0
                        ? `Missing search triggers (fts5_hybrid requires v4): ${missingTriggers.join(", ")}`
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
        missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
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
      missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
      pendingMigrations: [...TURSO_CATALOG_MIGRATION_MANIFEST],
      errorCode: "CONFIG_ERROR",
      errorMessage: "Turso catalog client not configured",
      checkedAt: now,
    };
  }

  try {
    const masterRes = await executeTursoCatalogQuery(
      `SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')`,
      [],
      {
        clientOverride: client,
        envOverride: options?.envOverride,
        timeoutMs: options?.timeoutMs,
      },
    );

    const existingTables = new Set<string>();
    const existingIndexes = new Set<string>();
    const existingTriggers = new Set<string>();
    for (const r of masterRes.rows ?? []) {
      const row = r as Record<string, unknown>;
      const kind = String(row.type ?? "");
      const name = String(row.name ?? "");
      if (!name) continue;
      if (kind === "table") existingTables.add(name);
      if (kind === "index") existingIndexes.add(name);
      if (kind === "trigger") existingTriggers.add(name);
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
    const missingTriggers = TURSO_EXPECTED_SEARCH_TRIGGERS.filter(
      (trg) => !existingTriggers.has(trg),
    );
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
    const ftsRequiredAndMissing =
      searchMode === "fts5_hybrid" &&
      (missingSearchTables.length > 0 || missingTriggers.length > 0);

    const schemaValid =
      hasRequiredTables &&
      missingIndexes.length === 0 &&
      requiredPendingMigrations.length === 0 &&
      currentVersion >= expectedVersion &&
      !ftsRequiredAndMissing;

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
      missingTriggers,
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
                    : searchMode === "fts5_hybrid" && missingTriggers.length > 0
                      ? `Missing search triggers (fts5_hybrid requires v4): ${missingTriggers.join(", ")}`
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
      missingTriggers: [...TURSO_EXPECTED_SEARCH_TRIGGERS],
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

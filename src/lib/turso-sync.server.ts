import { randomUUID } from "node:crypto";
import type { Client, InStatement, InValue } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import { getEpisodeSql, isEpisodeDatabaseConfigured } from "@/lib/episode-db";
import { getAnimesShowInRecentMapFromEpisodeDb } from "@/lib/episode-persistence.server";
import { getRedisInternalClient, type RedisEvalClient } from "@/lib/redis";
import type { AdminUserSession } from "@/lib/auth/admin.server";
import {
  executeTursoCatalogBatch,
  executeTursoCatalogPrimaryBatch,
  executeTursoCatalogPrimaryQuery,
  executeTursoCatalogQuery,
  executeTursoEpisodesBatch,
  executeTursoEpisodesQuery,
  getTursoCatalogConfigStatus,
  isTursoCatalogConfigured,
  isTursoCatalogPrimaryConfigured,
  isTursoEpisodesConfigured,
  isTursoPublicReadConfigured,
  pingTursoCatalog,
  sanitizeTursoCatalogErrorMessage,
  type TursoConfigReason,
  type TursoCatalogEnvInput,
  type TursoCatalogPingResult,
} from "@/lib/turso-catalog";
import {
  TURSO_EXPECTED_CATALOG_INDEXES,
  getConfiguredCatalogReadSource,
  getConfiguredTursoSearchMode,
  getRequiredTursoSchemaVersion,
  isTursoCatalogPrimarySplitEnabled,
  isTursoCatalogReadEnabled,
  isTursoCatalogSyncEnabled,
  isTursoEpisodesSplitEnabled,
  isTursoPublicReadSplitEnabled,
  verifyTursoCatalogPrimaryReadiness,
  verifyTursoEpisodesReadiness,
  type CatalogFeatureFlagEnv,
  type CatalogReadSource,
  type TursoPendingMigrationInfo,
} from "@/lib/turso-catalog-config";
import {
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
  type TursoSchemaInspectionResult,
} from "@/lib/turso-schema.server";
import { isRemoteDefaultCdn } from "@/lib/types";

export const TURSO_SYNC_LOCK_KEY = "hikari:lock:turso-catalog-sync:v1";
export const TURSO_SYNC_PENDING_RECOVERY_KEY = "hikari:turso:sync:pending-recovery:v1";
export const TURSO_SYNC_PENDING_RECOVERY_TTL_SECONDS = 86_400;
export const TURSO_SYNC_LOCK_TTL_SECONDS = 60;
export const TURSO_SYNC_DEFAULT_BATCH_SIZE = 100;
export const TURSO_SYNC_MAX_BATCH_SIZE = 500;

export const TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG = {
  preset: "conservative_initial" as const,
  batchSize: 50,
  maxBatches: 20,
  maxDurationMs: 25_000,
  recommendedPauseBetweenRunsMs: 1_500,
  lockTtlSeconds: 60,
  lockRenewThresholdMs: 20_000,
  maxTransientRetries: 2,
  retryBackoffMs: 400,
  requiresSyncEnabledFlag: true,
  requiresManualAdminTrigger: true,
  resumable: true,
  autoExecuteCron: false,
} as const;

export const TURSO_SYNC_ENTITY_ORDER = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "episode_sources",
  "catalog_anime_id_alias",
  "anime_alias",
] as const;

export type TursoSyncEntity = (typeof TURSO_SYNC_ENTITY_ORDER)[number];

const TURSO_CATALOG_PRIMARY_SYNC_ENTITIES = new Set<TursoSyncEntity>([
  "catalog_anime",
  "catalog_anime_id_alias",
  "anime_alias",
]);

const TURSO_EPISODES_SYNC_ENTITIES = new Set<TursoSyncEntity>([
  "catalog_season",
  "catalog_episode",
  "episode_sources",
]);

interface TursoSyncClientOpts {
  clientOverride?: Client | null;
  catalogClientOverride?: Client | null;
  episodesClientOverride?: Client | null;
  envOverride?: TursoCatalogEnvInput;
}

function shouldUsePrimaryCatalogSync(tursoOpts: TursoSyncClientOpts): boolean {
  if (tursoOpts.catalogClientOverride !== undefined) {
    return true;
  }
  if (tursoOpts.clientOverride !== undefined) {
    return false;
  }
  return isTursoCatalogPrimarySplitEnabled(tursoOpts.envOverride);
}

function shouldUseEpisodesSplitSync(tursoOpts: TursoSyncClientOpts): boolean {
  if (tursoOpts.episodesClientOverride !== undefined) {
    return true;
  }
  if (tursoOpts.clientOverride !== undefined) {
    return false;
  }
  return isTursoEpisodesSplitEnabled(tursoOpts.envOverride);
}

function resolveSyncStateEntity(stateKey: string): TursoSyncEntity | null {
  const base = stateKey.startsWith("reconcile:")
    ? stateKey.slice("reconcile:".length)
    : stateKey.startsWith("reconcile_delete:")
      ? stateKey.slice("reconcile_delete:".length)
      : stateKey;
  if ((TURSO_SYNC_ENTITY_ORDER as readonly string[]).includes(base)) {
    return base as TursoSyncEntity;
  }
  return null;
}

async function runSyncEntityQuery(
  entity: TursoSyncEntity,
  sql: string,
  args: Parameters<typeof executeTursoCatalogQuery>[1],
  tursoOpts: TursoSyncClientOpts,
) {
  if (
    TURSO_CATALOG_PRIMARY_SYNC_ENTITIES.has(entity) &&
    shouldUsePrimaryCatalogSync(tursoOpts)
  ) {
    return executeTursoCatalogPrimaryQuery(sql, args, {
      clientOverride: tursoOpts.catalogClientOverride,
      envOverride: tursoOpts.envOverride,
    });
  }
  if (
    TURSO_EPISODES_SYNC_ENTITIES.has(entity) &&
    shouldUseEpisodesSplitSync(tursoOpts)
  ) {
    return executeTursoEpisodesQuery(sql, args, {
      clientOverride: tursoOpts.episodesClientOverride,
      envOverride: tursoOpts.envOverride,
    });
  }
  return executeTursoCatalogQuery(sql, args, {
    clientOverride: tursoOpts.clientOverride,
    envOverride: tursoOpts.envOverride,
  });
}

async function runSyncEntityBatch(
  entity: TursoSyncEntity,
  statements: ReadonlyArray<InStatement>,
  tursoOpts: TursoSyncClientOpts,
) {
  if (
    TURSO_CATALOG_PRIMARY_SYNC_ENTITIES.has(entity) &&
    shouldUsePrimaryCatalogSync(tursoOpts)
  ) {
    return executeTursoCatalogPrimaryBatch(statements, {
      clientOverride: tursoOpts.catalogClientOverride,
      envOverride: tursoOpts.envOverride,
    });
  }
  if (
    TURSO_EPISODES_SYNC_ENTITIES.has(entity) &&
    shouldUseEpisodesSplitSync(tursoOpts)
  ) {
    return executeTursoEpisodesBatch(statements, {
      clientOverride: tursoOpts.episodesClientOverride,
      envOverride: tursoOpts.envOverride,
    });
  }
  return executeTursoCatalogBatch(statements, {
    clientOverride: tursoOpts.clientOverride,
    envOverride: tursoOpts.envOverride,
  });
}

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
} as const;

const RENEW_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export interface TursoSyncRedisLike {
  set: (
    key: string,
    value: string,
    opts?: { nx?: boolean; ex?: number },
  ) => Promise<unknown>;
  get: (key: string) => Promise<unknown>;
  del: (key: string) => Promise<unknown>;
  eval: <TArgs extends unknown[] = unknown[], TResult = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ) => Promise<TResult>;
}

export const TURSO_RECONCILE_DELETE_ORDER = [
  "episode_sources",
  "catalog_episode",
  "catalog_season",
  "anime_alias",
  "catalog_anime_id_alias",
  "catalog_anime",
] as const satisfies readonly TursoSyncEntity[];

export const TURSO_RECONCILE_SWEEP_ENTITIES = new Set<TursoSyncEntity>([
  "catalog_season",
  "episode_sources",
  "catalog_anime_id_alias",
  "anime_alias",
]);

export interface TursoSyncEntityReport {
  entity: TursoSyncEntity;
  status: "completed" | "partial" | "failed" | "aborted_lock_lost" | "skipped";
  batchesProcessed: number;
  inserted: number;
  updated: number;
  deleted: number;
  skipped: number;
  failed: number;
  reconcileBatchesProcessed?: number;
  cursorTs: string | null;
  cursorId: string | null;
  reconcileCursor?: string | null;
  deleteCursor?: string | null;
  lastError?: string;
}

export type TursoSyncBlockReason =
  | "sync_disabled"
  | "turso_unconfigured"
  | "redis_lock_unavailable"
  | "lock_already_held"
  | "lock_lost"
  | "staging_profile_forbidden";

export interface TursoSyncCacheInvalidationReport {
  ok: boolean;
  skipped?: boolean;
  sourceScope: "turso";
  animeIdsInvalidated: string[];
  failedDomains: string[];
  errors: string[];
}

export interface TursoSyncDeleteHints {
  episodeIds?: string[];
  seasonRefs?: Array<{ animeId: string; seasonNumber: number }>;
  animeIds?: string[];
}

export interface TursoSyncPendingRecoveryState {
  pending: true;
  markerId?: string;
  seq?: number;
  trigger: string;
  reason: string;
  animeIds: string[];
  episodeIds: string[];
  deletedEpisodeIds: string[];
  deletedSeasonRefs?: Array<{ animeId: string; seasonNumber: number }>;
  failedDomains?: string[];
  errors: string[];
  recordedAt: string;
  attempts: number;
}

export interface TursoSyncRunResult {
  ok: boolean;
  blocked: boolean;
  reason?: TursoSyncBlockReason;
  lockAcquired: boolean;
  lockRenewals: number;
  lockLost: boolean;
  batchesProcessed: number;
  inserted: number;
  updated: number;
  deleted: number;
  skipped: number;
  failed: number;
  reconcileBatchesProcessed?: number;
  transientRetries?: number;
  hasMorePending?: boolean;
  pauseRecommendedMs?: number;
  nextResumeEntity?: TursoSyncEntity | null;
  conservativePresetApplied?: boolean;
  changedAnimeIds?: string[];
  cacheInvalidation?: TursoSyncCacheInvalidationReport;
  entities: Record<TursoSyncEntity, TursoSyncEntityReport>;
  errors: string[];
  startedAt: string;
  finishedAt: string;
}

export interface TursoSyncOptions {
  batchSize?: number;
  maxBatches?: number;
  maxDurationMs?: number;
  entities?: TursoSyncEntity[];
  resetCursor?: boolean;
  reconcileUpdates?: boolean;
  reconcileDeletes?: boolean;
  reconcileBatchSize?: number;
  reconcileMaxBatchesPerEntity?: number;
  lockTtlSeconds?: number;
  lockRenewThresholdMs?: number;
  maxTransientRetries?: number;
  retryBackoffMs?: number;
  preset?: "conservative_initial";
  envOverride?: CatalogFeatureFlagEnv;
  clientOverride?: Client | null;
  catalogClientOverride?: Client | null;
  episodesClientOverride?: Client | null;
  publicReadClientOverride?: Client | null;
  /**
   * Opt-in explícito para atualizar as projeções em "hikari-public-read" após
   * alterações confirmadas nos bancos proprietários (sem cutover automático).
   */
  syncPublicReadProjections?: boolean;
  neonSql?: Sql;
  redisClient?: TursoSyncRedisLike | null;
  cacheInvalidationRedisOverride?: RedisEvalClient | null;
  deleteHints?: TursoSyncDeleteHints;
  now?: () => number;
  /**
   * Exclusivo para testes automatizados com mocks em memória (nunca exposto via HTTP).
   */
  allowExecutionForTest?: boolean;
}

export interface TursoSyncStateRow {
  entity: string;
  cursorTs: string | null;
  cursorId: string | null;
  status: string;
  lastRunStartedAt: string | null;
  lastRunFinishedAt: string | null;
  totalInserted: number;
  totalUpdated: number;
  totalSkipped: number;
  totalFailed: number;
  lastError: string | null;
  updatedAt: string;
}

export interface UpstashCoordinationValidationResult {
  ok: boolean;
  configured: boolean;
  urlPresent: boolean;
  tokenPresent: boolean;
  connected: boolean;
  nxSupported: boolean;
  exSupported: boolean;
  evalLuaSupported: boolean;
  lockAcquireVerified: boolean;
  lockMutualExclusionVerified: boolean;
  lockRenewWrongTokenRejected: boolean;
  lockRenewOwnerVerified: boolean;
  lockReleaseWrongTokenRejected: boolean;
  lockReleaseOwnerVerified: boolean;
  probeCleanedUp: boolean;
  localMemoryFallbackAllowed: false;
  limitations: string[];
  error?: string;
}

export interface TursoCatalogDiagnostics {
  ok: boolean;
  stage: "etapa_t1";
  neonTouched: false;
  syncEnabled: boolean;
  readSource: CatalogReadSource;
  tursoReadEnabled: boolean;
  tursoConfigured: boolean;
  tursoConfigReason: TursoConfigReason;
  tursoConnected: boolean;
  tursoLatencyMs: number;
  tursoStatus: TursoCatalogPingResult["status"];
  schemaValid: boolean;
  schemaVersion: number;
  expectedSchemaVersion: number;
  pendingMigrations?: TursoPendingMigrationInfo[];
  missingTables: string[];
  existingIndexesCount?: number;
  expectedIndexesCount?: number;
  missingIndexes?: string[];
  tursoCounts: TursoSchemaInspectionResult["counts"];
  syncStates: TursoSyncStateRow[];
  redisConfigured: boolean;
  redisLockAvailable: boolean;
  upstashCoordination?: UpstashCoordinationValidationResult;
  conservativeInitialSyncConfig?: typeof TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG;
  errors: string[];
  checkedAt: string;
}

function createEmptyEntityReport(
  entity: TursoSyncEntity,
): TursoSyncEntityReport {
  return {
    entity,
    status: "skipped",
    batchesProcessed: 0,
    inserted: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    failed: 0,
    reconcileBatchesProcessed: 0,
    cursorTs: null,
    cursorId: null,
    reconcileCursor: null,
    deleteCursor: null,
  };
}

function createEmptyEntitiesMap(): Record<
  TursoSyncEntity,
  TursoSyncEntityReport
> {
  return {
    catalog_anime: createEmptyEntityReport("catalog_anime"),
    catalog_season: createEmptyEntityReport("catalog_season"),
    catalog_episode: createEmptyEntityReport("catalog_episode"),
    episode_sources: createEmptyEntityReport("episode_sources"),
    catalog_anime_id_alias: createEmptyEntityReport("catalog_anime_id_alias"),
    anime_alias: createEmptyEntityReport("anime_alias"),
  };
}

export function sanitizeSyncError(
  err: unknown,
  env?: TursoCatalogEnvInput,
): string {
  const { errorMessage } = sanitizeTursoCatalogErrorMessage(err, {
    url: env?.TURSO_CATALOG_DATABASE_URL ?? env?.TURSO_CATALOG_PRIMARY_DATABASE_URL,
    authToken:
      env?.TURSO_CATALOG_AUTH_TOKEN ?? env?.TURSO_CATALOG_PRIMARY_AUTH_TOKEN,
  });
  const afterPrimary = sanitizeTursoCatalogErrorMessage(errorMessage, {
    url: env?.TURSO_CATALOG_PRIMARY_DATABASE_URL,
    authToken: env?.TURSO_CATALOG_PRIMARY_AUTH_TOKEN,
  }).errorMessage;
  const afterEpisodes = sanitizeTursoCatalogErrorMessage(afterPrimary, {
    url: env?.TURSO_EPISODES_DATABASE_URL,
    authToken: env?.TURSO_EPISODES_AUTH_TOKEN,
  }).errorMessage;
  const afterPublicRead = sanitizeTursoCatalogErrorMessage(afterEpisodes, {
    url: env?.TURSO_PUBLIC_READ_DATABASE_URL,
    authToken: env?.TURSO_PUBLIC_READ_AUTH_TOKEN,
  }).errorMessage;

  const core2Url =
    typeof process !== "undefined" ? process.env.DATABASE_URL_CORE_2?.trim() : "";
  const adminDbUrl =
    typeof process !== "undefined"
      ? process.env.HIKARI_ADMIN_DATABASE_URL?.trim()
      : "";
  const redisToken =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN_INTERNAL?.trim()
      : "";
  const redisUrl =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL_INTERNAL?.trim()
      : "";

  let cleaned = afterPublicRead;
  for (const secret of [adminDbUrl, core2Url, redisToken, redisUrl]) {
    if (secret) {
      cleaned = cleaned.split(secret).join("[REDACTED]");
    }
  }

  return cleaned
    .replace(/(?:postgres(?:ql)?|redis|rediss|libsql|https?):\/\/[^\s"'`]+@[^\s"'`]+/gi, "[REDACTED_URL]")
    .replace(/(?:postgres(?:ql)?|redis|rediss):\/\/[^\s"'`]+/gi, "[REDACTED_URL]")
    .slice(0, 240);
}

function sanitizeLogValue(
  value: unknown,
  env?: TursoCatalogEnvInput,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return sanitizeSyncError(value, env);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => sanitizeLogValue(item, env));
  }
  if (value instanceof Error) {
    return sanitizeSyncError(value, env);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lowerKey = k.toLowerCase();
      if (
        lowerKey.includes("token") ||
        lowerKey.includes("secret") ||
        lowerKey.includes("password") ||
        lowerKey.includes("authorization") ||
        lowerKey.includes("databaseurl") ||
        lowerKey.includes("database_url")
      ) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeLogValue(v, env);
      }
    }
    return out;
  }
  return String(value);
}

export function emitTursoSyncLog(
  level: "info" | "warn" | "error",
  event: string,
  payload: Record<string, unknown>,
  env?: TursoCatalogEnvInput,
): void {
  try {
    const entry = {
      service: "turso-sync",
      level,
      event,
      timestamp: new Date().toISOString(),
      ...(sanitizeLogValue(payload, env) as Record<string, unknown>),
    };
    const serialized = JSON.stringify(entry);
    if (level === "error") {
      console.error(serialized);
    } else if (level === "warn") {
      console.warn(serialized);
    } else {
      console.info(serialized);
    }
  } catch {
    // Nunca quebra fluxo principal por erro de log
  }
}

function appendUniqueLimitedStrings(
  existing: string[] | undefined,
  incoming: Array<string | undefined | null> | undefined,
  max = 200,
): string[] {
  const out = new Set<string>(
    (existing ?? []).map((v) => v.trim()).filter(Boolean),
  );
  for (const raw of incoming ?? []) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim();
    if (!clean) continue;
    out.add(clean);
    if (out.size >= max) break;
  }
  return Array.from(out);
}

function mergeSeasonRefsLimited(
  existing: Array<{ animeId: string; seasonNumber: number }> | undefined,
  incoming: Array<{ animeId: string; seasonNumber: number }> | undefined,
  max = 100,
): Array<{ animeId: string; seasonNumber: number }> {
  const map = new Map<string, { animeId: string; seasonNumber: number }>();
  for (const item of [...(existing ?? []), ...(incoming ?? [])]) {
    if (!item?.animeId || !Number.isFinite(item.seasonNumber)) continue;
    const cleanId = item.animeId.trim();
    const num = Math.trunc(item.seasonNumber);
    if (!cleanId || num < 1) continue;
    map.set(`${cleanId}\u0000${num}`, { animeId: cleanId, seasonNumber: num });
    if (map.size >= max) break;
  }
  return Array.from(map.values());
}

let pendingRecoverySeqCounter = 0;

export async function readTursoSyncPendingRecovery(
  redis?: TursoSyncRedisLike | null,
): Promise<TursoSyncPendingRecoveryState | null> {
  const client = resolveSyncRedisClient(redis);
  if (!client) return null;
  try {
    const raw = await client.get(TURSO_SYNC_PENDING_RECOVERY_KEY);
    if (!raw) return null;
    const parsed =
      typeof raw === "string"
        ? (JSON.parse(raw) as Partial<TursoSyncPendingRecoveryState>)
        : (raw as Partial<TursoSyncPendingRecoveryState>);
    if (!parsed || parsed.pending !== true) return null;
    return {
      pending: true,
      ...(typeof parsed.markerId === "string" && parsed.markerId
        ? { markerId: parsed.markerId }
        : {}),
      ...(typeof parsed.seq === "number" && Number.isFinite(parsed.seq)
        ? { seq: parsed.seq }
        : {}),
      trigger: typeof parsed.trigger === "string" ? parsed.trigger : "unknown",
      reason: typeof parsed.reason === "string" ? parsed.reason : "unknown",
      animeIds: Array.isArray(parsed.animeIds)
        ? parsed.animeIds.filter((v): v is string => typeof v === "string")
        : [],
      episodeIds: Array.isArray(parsed.episodeIds)
        ? parsed.episodeIds.filter((v): v is string => typeof v === "string")
        : [],
      deletedEpisodeIds: Array.isArray(parsed.deletedEpisodeIds)
        ? parsed.deletedEpisodeIds.filter((v): v is string => typeof v === "string")
        : [],
      ...(Array.isArray(parsed.deletedSeasonRefs) && parsed.deletedSeasonRefs.length > 0
        ? { deletedSeasonRefs: parsed.deletedSeasonRefs }
        : {}),
      ...(Array.isArray(parsed.failedDomains) && parsed.failedDomains.length > 0
        ? { failedDomains: parsed.failedDomains.filter((v): v is string => typeof v === "string") }
        : {}),
      errors: Array.isArray(parsed.errors)
        ? parsed.errors.filter((v): v is string => typeof v === "string").slice(0, 10)
        : [],
      recordedAt:
        typeof parsed.recordedAt === "string" && parsed.recordedAt
          ? parsed.recordedAt
          : new Date().toISOString(),
      attempts: typeof parsed.attempts === "number" && parsed.attempts >= 0 ? parsed.attempts : 0,
    };
  } catch {
    return null;
  }
}

export async function markTursoSyncPendingRecovery(
  redis: TursoSyncRedisLike | null | undefined,
  params: {
    trigger: string;
    reason: string;
    animeIds?: Array<string | undefined | null>;
    episodeIds?: Array<string | undefined | null>;
    deletedEpisodeIds?: Array<string | undefined | null>;
    deletedSeasonRefs?: Array<{ animeId: string; seasonNumber: number }>;
    failedDomains?: string[];
    errors?: string[];
    incrementAttempts?: boolean;
    nowIso?: string;
    envOverride?: TursoCatalogEnvInput;
  },
): Promise<TursoSyncPendingRecoveryState | null> {
  const client = resolveSyncRedisClient(redis);
  if (!client) return null;
  try {
    const existing = await readTursoSyncPendingRecovery(client);
    const mergedSeasonRefs = mergeSeasonRefsLimited(
      existing?.deletedSeasonRefs,
      params.deletedSeasonRefs,
    );
    const mergedFailedDomains = appendUniqueLimitedStrings(
      existing?.failedDomains,
      params.failedDomains,
      50,
    );
    const sanitizedErrors = (params.errors ?? [])
      .map((e) => sanitizeSyncError(e, params.envOverride))
      .filter(Boolean);
    pendingRecoverySeqCounter += 1;
    const nextState: TursoSyncPendingRecoveryState = {
      pending: true,
      markerId: randomUUID(),
      seq: pendingRecoverySeqCounter,
      trigger: params.trigger || existing?.trigger || "unknown",
      reason: params.reason || existing?.reason || "unknown",
      animeIds: appendUniqueLimitedStrings(existing?.animeIds, params.animeIds),
      episodeIds: appendUniqueLimitedStrings(existing?.episodeIds, params.episodeIds),
      deletedEpisodeIds: appendUniqueLimitedStrings(
        existing?.deletedEpisodeIds,
        params.deletedEpisodeIds,
      ),
      ...(mergedSeasonRefs.length > 0 ? { deletedSeasonRefs: mergedSeasonRefs } : {}),
      ...(mergedFailedDomains.length > 0 ? { failedDomains: mergedFailedDomains } : {}),
      errors: appendUniqueLimitedStrings(existing?.errors, sanitizedErrors, 10),
      recordedAt: params.nowIso ?? new Date().toISOString(),
      attempts: (existing?.attempts ?? 0) + (params.incrementAttempts ? 1 : 0),
    };
    await client.set(
      TURSO_SYNC_PENDING_RECOVERY_KEY,
      JSON.stringify(nextState),
      { ex: TURSO_SYNC_PENDING_RECOVERY_TTL_SECONDS },
    );
    return nextState;
  } catch (err) {
    emitTursoSyncLog(
      "warn",
      "pending_recovery_mark_failed",
      {
        trigger: params.trigger,
        reason: params.reason,
        error: sanitizeSyncError(err, params.envOverride),
      },
      params.envOverride,
    );
    return null;
  }
}

export async function clearTursoSyncPendingRecoveryIfUnchanged(
  redis: TursoSyncRedisLike | null | undefined,
  runStartedAtIso: string,
  options?: { baselineMarkerId?: string; baselineSeq?: number },
): Promise<boolean> {
  const client = resolveSyncRedisClient(redis);
  if (!client) return false;
  try {
    const existing = await readTursoSyncPendingRecovery(client);
    if (!existing) return true;
    const markerMs = Date.parse(existing.recordedAt);
    const runStartMs = Date.parse(runStartedAtIso);

    if (
      typeof options?.baselineSeq === "number" &&
      typeof existing.seq === "number" &&
      existing.seq > options.baselineSeq
    ) {
      return false;
    }

    if (
      options?.baselineMarkerId &&
      existing.markerId &&
      existing.markerId !== options.baselineMarkerId &&
      (!(Number.isFinite(markerMs) && Number.isFinite(runStartMs)) ||
        markerMs >= runStartMs)
    ) {
      return false;
    }

    if (
      Number.isFinite(markerMs) &&
      Number.isFinite(runStartMs) &&
      markerMs > runStartMs
    ) {
      // Outro disparo foi enfileirado/marcado depois que esta execução começou;
      // preserva o marcador para que a próxima execução/recuperação sincronize a mutação mais nova.
      return false;
    }
    await client.del(TURSO_SYNC_PENDING_RECOVERY_KEY);
    return true;
  } catch {
    return false;
  }
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const str = String(value).trim();
  if (!str) return null;
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return str;
}

function normalizeRequiredIsoTimestamp(
  value: unknown,
  fallbackIso: string,
): string {
  return normalizeIsoTimestamp(value) ?? fallbackIso;
}

function normalizeNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function normalizeNullableInteger(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

function normalizeRequiredInteger(value: unknown, fallback = 0): number {
  const num = normalizeNullableInteger(value);
  return num !== null ? num : fallback;
}

function normalizeBit(value: unknown, defaultBit: 0 | 1 = 0): 0 | 1 {
  if (value === null || value === undefined) return defaultBit;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value !== 0 ? 1 : 0;
  const s = String(value).trim().toLowerCase();
  if (s === "1" || s === "true" || s === "t") return 1;
  if (s === "0" || s === "false" || s === "f") return 0;
  return defaultBit;
}

function normalizeJsonString(value: unknown, fallbackJson: string): string {
  if (value === null || value === undefined) return fallbackJson;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallbackJson;
    try {
      return JSON.stringify(JSON.parse(trimmed));
    } catch {
      return fallbackJson;
    }
  }
  try {
    return JSON.stringify(value);
  } catch {
    return fallbackJson;
  }
}

function normalizeStringArrayJson(value: unknown): string {
  if (Array.isArray(value)) {
    return JSON.stringify(value.map((item) => String(item)));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "[]";
    if (trimmed.startsWith("[")) {
      return normalizeJsonString(trimmed, "[]");
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return "[]";
      const items = inner
        .split(",")
        .map((part) => part.trim().replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);
      return JSON.stringify(items);
    }
  }
  return "[]";
}

export function normalizeManualFieldsSet(value: unknown): Set<string> {
  const result = new Set<string>();
  const addToken = (token: unknown) => {
    const clean = String(token ?? "").trim();
    if (clean) result.add(clean);
  };

  if (value instanceof Set) {
    for (const item of value) addToken(item);
    return result;
  }
  if (Array.isArray(value)) {
    for (const item of value) addToken(item);
    return result;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return result;
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const item of parsed) addToken(item);
          return result;
        }
      } catch {
        // Fallback para parsing literal abaixo
      }
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return result;
      for (const part of inner.split(",")) {
        addToken(part.trim().replace(/^"(.*)"$/, "$1"));
      }
      return result;
    }
    for (const part of trimmed.split(",")) {
      addToken(part);
    }
  }
  return result;
}

export function resolveSyncedCatalogMediaField(params: {
  field: "cover" | "banner";
  neonValue: InValue;
  tursoValue: InValue | undefined;
  manualFields: ReadonlySet<string>;
}): string | null {
  const neonStr = normalizeNullableString(params.neonValue);
  if (params.tursoValue === undefined) {
    return neonStr;
  }

  if (params.manualFields.has(params.field)) {
    return neonStr;
  }

  const neonTrim = neonStr?.trim() ?? "";
  const tursoStr = normalizeNullableString(params.tursoValue);
  const tursoTrim = tursoStr?.trim() ?? "";

  const neonIsCustom = neonTrim.length > 0 && !isRemoteDefaultCdn(neonTrim);
  if (neonIsCustom) {
    return neonStr;
  }

  const tursoIsCustom = tursoTrim.length > 0 && !isRemoteDefaultCdn(tursoTrim);
  if (tursoIsCustom) {
    return tursoStr;
  }

  return neonStr;
}

function applyCatalogAnimeMediaResolution(
  neonItem: Record<string, InValue>,
  tursoPrev: Record<string, InValue> | undefined,
  manualFields: ReadonlySet<string>,
): Record<string, InValue> {
  if (!tursoPrev) return neonItem;
  const resolvedCover = resolveSyncedCatalogMediaField({
    field: "cover",
    neonValue: neonItem.cover ?? null,
    tursoValue: tursoPrev.cover ?? null,
    manualFields,
  });
  const resolvedBanner = resolveSyncedCatalogMediaField({
    field: "banner",
    neonValue: neonItem.banner ?? null,
    tursoValue: tursoPrev.banner ?? null,
    manualFields,
  });
  if (resolvedCover === neonItem.cover && resolvedBanner === neonItem.banner) {
    return neonItem;
  }
  return {
    ...neonItem,
    cover: resolvedCover,
    banner: resolvedBanner,
  };
}

async function prepareCatalogAnimeExternalIdConflictCleanupStatements(
  items: Array<Record<string, InValue>>,
  tursoOpts: TursoSyncClientOpts,
): Promise<{
  statements: InStatement[];
  affectedAnimeIds: string[];
}> {
  if (items.length === 0) {
    return { statements: [], affectedAnimeIds: [] };
  }

  const anilistOwners = new Map<number, string>();
  const malOwners = new Map<number, string>();
  const kitsuOwners = new Map<number, string>();

  for (const item of items) {
    const id = String(item.id);
    if (typeof item.anilistId === "number" && item.anilistId > 0) {
      anilistOwners.set(item.anilistId, id);
    }
    if (typeof item.malId === "number" && item.malId > 0) {
      malOwners.set(item.malId, id);
    }
    if (typeof item.kitsuId === "number" && item.kitsuId > 0) {
      kitsuOwners.set(item.kitsuId, id);
    }
  }

  const anilistIds = Array.from(anilistOwners.keys());
  const malIds = Array.from(malOwners.keys());
  const kitsuIds = Array.from(kitsuOwners.keys());

  if (anilistIds.length === 0 && malIds.length === 0 && kitsuIds.length === 0) {
    return { statements: [], affectedAnimeIds: [] };
  }

  const whereParts: string[] = [];
  const args: InValue[] = [];
  if (anilistIds.length > 0) {
    whereParts.push(`"anilistId" IN (${makePlaceholders(anilistIds.length)})`);
    args.push(...anilistIds);
  }
  if (malIds.length > 0) {
    whereParts.push(`"malId" IN (${makePlaceholders(malIds.length)})`);
    args.push(...malIds);
  }
  if (kitsuIds.length > 0) {
    whereParts.push(`"kitsuId" IN (${makePlaceholders(kitsuIds.length)})`);
    args.push(...kitsuIds);
  }

  const conflictsRes = await runSyncEntityQuery(
    "catalog_anime",
    `SELECT "id", "anilistId", "malId", "kitsuId"
     FROM "catalog_anime"
     WHERE ${whereParts.join(" OR ")}`,
    args,
    tursoOpts,
  );

  const statements: InStatement[] = [];
  const affectedAnimeIds: string[] = [];

  for (const row of conflictsRes.rows) {
    const rec = row as Record<string, unknown>;
    const conflictId = String(rec.id ?? "");
    if (!conflictId) continue;

    const rowAnilistId = normalizeNullableInteger(rec.anilistId);
    const rowMalId = normalizeNullableInteger(rec.malId);
    const rowKitsuId = normalizeNullableInteger(rec.kitsuId);

    const setClauses: string[] = [];
    if (
      rowAnilistId !== null &&
      anilistOwners.has(rowAnilistId) &&
      anilistOwners.get(rowAnilistId) !== conflictId
    ) {
      setClauses.push(`"anilistId" = NULL`);
    }
    if (
      rowMalId !== null &&
      malOwners.has(rowMalId) &&
      malOwners.get(rowMalId) !== conflictId
    ) {
      setClauses.push(`"malId" = NULL`);
    }
    if (
      rowKitsuId !== null &&
      kitsuOwners.has(rowKitsuId) &&
      kitsuOwners.get(rowKitsuId) !== conflictId
    ) {
      setClauses.push(`"kitsuId" = NULL`);
    }

    if (setClauses.length > 0) {
      affectedAnimeIds.push(conflictId);
      statements.push({
        sql: `UPDATE "catalog_anime" SET ${setClauses.join(", ")} WHERE "id" = ?`,
        args: [conflictId],
      });
    }
  }

  return { statements, affectedAnimeIds };
}

function recordsEqual(
  a: Record<string, InValue>,
  b: Record<string, InValue>,
  fields: readonly string[],
): boolean {
  for (const field of fields) {
    const va = a[field] ?? null;
    const vb = b[field] ?? null;
    if (va !== vb) return false;
  }
  return true;
}

function resolveSyncRedisClient(
  override?: TursoSyncRedisLike | null,
): TursoSyncRedisLike | null {
  const raw = override !== undefined ? override : getRedisInternalClient();
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<TursoSyncRedisLike>;
  if (
    typeof candidate.set !== "function" ||
    typeof candidate.get !== "function" ||
    typeof candidate.del !== "function" ||
    typeof candidate.eval !== "function"
  ) {
    return null;
  }
  return candidate as TursoSyncRedisLike;
}

interface DistributedLockSession {
  key: string;
  token: string;
  ttlSeconds: number;
  renewThresholdMs: number;
  lastRenewedAt: number;
  renewals: number;
  lost: boolean;
}

async function acquireTursoSyncLock(
  redis: TursoSyncRedisLike,
  ttlSeconds: number,
  renewThresholdMs: number,
  nowMs: number,
): Promise<{
  acquired: boolean;
  reason?: "lock_already_held" | "redis_lock_unavailable";
  session?: DistributedLockSession;
}> {
  const token = `turso-sync-${randomUUID()}`;
  try {
    const result = await redis.set(TURSO_SYNC_LOCK_KEY, token, {
      nx: true,
      ex: ttlSeconds,
    });
    if (!result) {
      return { acquired: false, reason: "lock_already_held" };
    }
    return {
      acquired: true,
      session: {
        key: TURSO_SYNC_LOCK_KEY,
        token,
        ttlSeconds,
        renewThresholdMs,
        lastRenewedAt: nowMs,
        renewals: 0,
        lost: false,
      },
    };
  } catch {
    return { acquired: false, reason: "redis_lock_unavailable" };
  }
}

async function ensureLockAliveOrRenew(
  redis: TursoSyncRedisLike,
  session: DistributedLockSession,
  nowMs: number,
  options?: { verifyOwnership?: boolean },
): Promise<boolean> {
  if (session.lost) return false;
  if (nowMs - session.lastRenewedAt >= session.renewThresholdMs) {
    try {
      const res = await redis.eval<[string, string], unknown>(
        RENEW_LOCK_LUA,
        [session.key],
        [session.token, String(session.ttlSeconds)],
      );
      const ok = Number(res) === 1;
      if (!ok) {
        session.lost = true;
        return false;
      }
      session.lastRenewedAt = nowMs;
      session.renewals += 1;
      return true;
    } catch {
      session.lost = true;
      return false;
    }
  }
  if (options?.verifyOwnership) {
    try {
      const current = await redis.get(session.key);
      if (current !== session.token) {
        session.lost = true;
        return false;
      }
    } catch {
      session.lost = true;
      return false;
    }
  }
  return true;
}

async function releaseTursoSyncLock(
  redis: TursoSyncRedisLike,
  session: DistributedLockSession,
): Promise<void> {
  try {
    await redis.eval<[string], unknown>(
      RELEASE_LOCK_LUA,
      [session.key],
      [session.token],
    );
  } catch {
    // Silencia erro de liberação; o TTL expira de forma segura sem vazar credenciais
  }
}

function getReconcileSweepStateKey(entity: TursoSyncEntity): string {
  return `reconcile:${entity}`;
}

function getReconcileDeleteStateKey(entity: TursoSyncEntity): string {
  return `reconcile_delete:${entity}`;
}

async function readEntitySyncState(
  entity: string,
  tursoOpts: TursoSyncClientOpts,
): Promise<TursoSyncStateRow | null> {
  const baseEntity = resolveSyncStateEntity(entity);
  const rs = baseEntity
    ? await runSyncEntityQuery(
        baseEntity,
        `SELECT "entity", "cursor_ts", "cursor_id", "status", "last_run_started_at", "last_run_finished_at",
                "total_inserted", "total_updated", "total_skipped", "total_failed", "last_error", "updated_at"
         FROM "turso_sync_state"
         WHERE "entity" = ?`,
        [entity],
        tursoOpts,
      )
    : await executeTursoCatalogQuery(
        `SELECT "entity", "cursor_ts", "cursor_id", "status", "last_run_started_at", "last_run_finished_at",
                "total_inserted", "total_updated", "total_skipped", "total_failed", "last_error", "updated_at"
         FROM "turso_sync_state"
         WHERE "entity" = ?`,
        [entity],
        {
          clientOverride: tursoOpts.clientOverride,
          envOverride: tursoOpts.envOverride,
        },
      );
  const row = rs.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    entity: String(row.entity ?? entity),
    cursorTs: normalizeNullableString(row.cursor_ts),
    cursorId: normalizeNullableString(row.cursor_id),
    status: String(row.status ?? "idle"),
    lastRunStartedAt: normalizeNullableString(row.last_run_started_at),
    lastRunFinishedAt: normalizeNullableString(row.last_run_finished_at),
    totalInserted: normalizeRequiredInteger(row.total_inserted, 0),
    totalUpdated: normalizeRequiredInteger(row.total_updated, 0),
    totalSkipped: normalizeRequiredInteger(row.total_skipped, 0),
    totalFailed: normalizeRequiredInteger(row.total_failed, 0),
    lastError: normalizeNullableString(row.last_error),
    updatedAt: String(row.updated_at ?? ""),
  };
}

function buildSyncStateUpsertStatement(params: {
  entity: string;
  cursorTs: string | null;
  cursorId: string | null;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  insertedDelta: number;
  updatedDelta: number;
  skippedDelta: number;
  failedDelta: number;
  lastError: string | null;
  nowIso: string;
}): InStatement {
  return {
    sql: `INSERT INTO "turso_sync_state" (
      "entity", "cursor_ts", "cursor_id", "status", "last_run_started_at", "last_run_finished_at",
      "total_inserted", "total_updated", "total_skipped", "total_failed", "last_error", "updated_at"
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT ("entity") DO UPDATE SET
      "cursor_ts" = excluded."cursor_ts",
      "cursor_id" = excluded."cursor_id",
      "status" = excluded."status",
      "last_run_started_at" = excluded."last_run_started_at",
      "last_run_finished_at" = excluded."last_run_finished_at",
      "total_inserted" = "turso_sync_state"."total_inserted" + excluded."total_inserted",
      "total_updated" = "turso_sync_state"."total_updated" + excluded."total_updated",
      "total_skipped" = "turso_sync_state"."total_skipped" + excluded."total_skipped",
      "total_failed" = "turso_sync_state"."total_failed" + excluded."total_failed",
      "last_error" = excluded."last_error",
      "updated_at" = excluded."updated_at"`,
    args: [
      params.entity,
      params.cursorTs,
      params.cursorId,
      params.status,
      params.startedAt,
      params.finishedAt,
      params.insertedDelta,
      params.updatedDelta,
      params.skippedDelta,
      params.failedDelta,
      params.lastError,
      params.nowIso,
    ],
  };
}

function makePlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

const CATALOG_ANIME_COMPARE_FIELDS = [
  "id",
  "title",
  "anilistId",
  "malId",
  "kitsuId",
  "titleRomaji",
  "titleEnglish",
  "titleNative",
  "cover",
  "banner",
  "synopsis",
  "format",
  "status",
  "episodesCount",
  "year",
  "season",
  "genres",
  "trailerId",
  "title_norm",
  "search_blob",
  "hidden",
  "score",
  "popularity",
  "trending",
  "archived_at",
  "episode_history",
  "country_of_origin",
  "duplicate_of_id",
  "show_in_recent",
  "createdAt",
  "updatedAt",
] as const;

const CATALOG_ANIME_PRIMARY_COMPARE_FIELDS = CATALOG_ANIME_COMPARE_FIELDS.filter(
  (field) => field !== "show_in_recent",
);

function getCatalogAnimeCompareFields(
  tursoOpts: TursoSyncClientOpts,
): readonly string[] {
  return shouldUsePrimaryCatalogSync(tursoOpts)
    ? CATALOG_ANIME_PRIMARY_COMPARE_FIELDS
    : CATALOG_ANIME_COMPARE_FIELDS;
}

const CATALOG_SEASON_COMPARE_FIELDS = [
  "animeId",
  "number",
  "title",
  "position",
  "createdAt",
] as const;

const CATALOG_EPISODE_COMPARE_FIELDS = [
  "id",
  "animeId",
  "seasonNumber",
  "number",
  "title",
  "thumbnail",
  "duration",
  "synopsis",
  "videoUrl",
  "videoUrl2",
  "videoUrl3",
  "videoUrl4",
  "videoUrl5",
  "hikari_player_episode_id",
  "audio",
  "opening_start_seconds",
  "opening_end_seconds",
  "badge_lancamento",
  "badge_novo",
  "badge_final",
  "published",
  "publishedAt",
  "createdAt",
  "updatedAt",
] as const;

const CATALOG_EPISODE_SPLIT_COMPARE_FIELDS =
  CATALOG_EPISODE_COMPARE_FIELDS.filter(
    (field) => field !== "thumbnail" && field !== "hikari_player_episode_id",
  );

function getCatalogEpisodeCompareFields(
  tursoOpts: TursoSyncClientOpts,
): readonly string[] {
  return shouldUseEpisodesSplitSync(tursoOpts)
    ? CATALOG_EPISODE_SPLIT_COMPARE_FIELDS
    : CATALOG_EPISODE_COMPARE_FIELDS;
}

const EPISODE_SOURCES_COMPARE_FIELDS = [
  "id",
  "episode_id",
  "provider",
  "external_id",
  "lang",
  "quality",
  "priority",
  "status",
  "fail_count",
  "last_checked_at",
  "name_path",
  "url_path",
  "img_url",
  "page_url",
  "direct_url",
  "resolved_at",
  "created_at",
] as const;

const ANIME_ID_ALIAS_COMPARE_FIELDS = [
  "old_id",
  "current_id",
  "anilist_id",
  "mal_id",
  "kitsu_id",
  "title_norm",
  "format",
  "year",
  "is_dubbed",
  "episode_history",
  "archived_at",
  "created_at",
  "updated_at",
] as const;

const ANIME_ALIAS_COMPARE_FIELDS = [
  "anime_id",
  "alias",
  "alias_norm",
] as const;

function normalizeCatalogAnimeRow(
  raw: Record<string, unknown>,
  fallbackIso: string,
): Record<string, InValue> {
  return {
    id: String(raw.id),
    title: String(raw.title ?? ""),
    anilistId: normalizeNullableInteger(raw.anilistId),
    malId: normalizeNullableInteger(raw.malId),
    kitsuId: normalizeNullableInteger(raw.kitsuId),
    titleRomaji: normalizeNullableString(raw.titleRomaji),
    titleEnglish: normalizeNullableString(raw.titleEnglish),
    titleNative: normalizeNullableString(raw.titleNative),
    cover: normalizeNullableString(raw.cover),
    banner: normalizeNullableString(raw.banner),
    synopsis: normalizeNullableString(raw.synopsis),
    format: normalizeNullableString(raw.format),
    status: normalizeNullableString(raw.status),
    episodesCount: normalizeNullableInteger(raw.episodesCount),
    year: normalizeNullableInteger(raw.year),
    season: normalizeNullableString(raw.season),
    genres: normalizeStringArrayJson(raw.genres),
    trailerId: normalizeNullableString(raw.trailerId),
    title_norm: normalizeNullableString(raw.title_norm),
    search_blob: normalizeNullableString(raw.search_blob),
    hidden: normalizeBit(raw.hidden, 0),
    score: normalizeNullableInteger(raw.score),
    popularity: normalizeNullableInteger(raw.popularity),
    trending: normalizeNullableInteger(raw.trending),
    archived_at: normalizeIsoTimestamp(raw.archived_at),
    episode_history: normalizeJsonString(raw.episode_history, "[]"),
    country_of_origin: normalizeNullableString(raw.country_of_origin),
    duplicate_of_id: normalizeNullableString(raw.duplicate_of_id),
    show_in_recent: normalizeBit(raw.show_in_recent, 0),
    createdAt: normalizeRequiredIsoTimestamp(raw.createdAt, fallbackIso),
    updatedAt: normalizeRequiredIsoTimestamp(raw.updatedAt, fallbackIso),
  };
}

export async function applyAuthoritativeShowInRecentForTursoSync(
  normalizedRows: Array<Record<string, InValue>>,
  options?: { episodeSqlOverride?: Sql },
): Promise<Array<Record<string, InValue>>> {
  if (normalizedRows.length === 0) return normalizedRows;
  if (!options?.episodeSqlOverride && !isEpisodeDatabaseConfigured()) {
    return normalizedRows.map((row) => ({
      ...row,
      show_in_recent: 0,
    }));
  }
  const epSql = options?.episodeSqlOverride ?? (await getEpisodeSql());
  const ids = normalizedRows.map((r) => String(r.id));
  const authMap = await getAnimesShowInRecentMapFromEpisodeDb(epSql, ids);
  return normalizedRows.map((row) => {
    const id = String(row.id);
    return {
      ...row,
      show_in_recent: authMap.has(id) ? (authMap.get(id) === true ? 1 : 0) : 0,
    };
  });
}

function normalizeCatalogSeasonRow(
  raw: Record<string, unknown>,
  fallbackIso: string,
): Record<string, InValue> {
  return {
    animeId: String(raw.animeId),
    number: normalizeRequiredInteger(raw.number, 1),
    title: normalizeNullableString(raw.title),
    position: normalizeRequiredInteger(raw.position, 0),
    createdAt: normalizeRequiredIsoTimestamp(raw.createdAt, fallbackIso),
  };
}

function normalizeCatalogEpisodeRow(
  raw: Record<string, unknown>,
  fallbackIso: string,
): Record<string, InValue> {
  const rawAudio = normalizeNullableString(raw.audio);
  const validAudio = rawAudio === "sub" || rawAudio === "dub" ? rawAudio : null;
  return {
    id: String(raw.id),
    animeId: String(raw.animeId),
    seasonNumber: normalizeRequiredInteger(raw.seasonNumber, 1),
    number: normalizeRequiredInteger(raw.number, 0),
    title: normalizeNullableString(raw.title),
    thumbnail: normalizeNullableString(raw.thumbnail),
    duration: normalizeNullableString(raw.duration),
    synopsis: normalizeNullableString(raw.synopsis),
    videoUrl: normalizeNullableString(raw.videoUrl),
    videoUrl2: normalizeNullableString(raw.videoUrl2),
    videoUrl3: normalizeNullableString(raw.videoUrl3),
    videoUrl4: normalizeNullableString(raw.videoUrl4),
    videoUrl5: normalizeNullableString(raw.videoUrl5),
    hikari_player_episode_id: normalizeNullableString(
      raw.hikari_player_episode_id,
    ),
    audio: validAudio,
    opening_start_seconds: normalizeNullableInteger(raw.opening_start_seconds),
    opening_end_seconds: normalizeNullableInteger(raw.opening_end_seconds),
    badge_lancamento: normalizeBit(raw.badge_lancamento, 0),
    badge_novo: normalizeBit(raw.badge_novo, 0),
    badge_final: normalizeBit(raw.badge_final, 0),
    published: normalizeBit(raw.published, 1),
    publishedAt: normalizeIsoTimestamp(raw.publishedAt),
    createdAt: normalizeRequiredIsoTimestamp(raw.createdAt, fallbackIso),
    updatedAt: normalizeRequiredIsoTimestamp(raw.updatedAt, fallbackIso),
  };
}

function normalizeEpisodeSourceRow(
  raw: Record<string, unknown>,
  fallbackIso: string,
): Record<string, InValue> {
  return {
    id: String(raw.id),
    episode_id: String(raw.episode_id),
    provider: String(raw.provider ?? ""),
    external_id: String(raw.external_id ?? ""),
    lang: String(raw.lang ?? "sub"),
    quality: normalizeNullableString(raw.quality),
    priority: normalizeRequiredInteger(raw.priority, 0),
    status: String(raw.status ?? "active"),
    fail_count: normalizeRequiredInteger(raw.fail_count, 0),
    last_checked_at: normalizeIsoTimestamp(raw.last_checked_at),
    name_path: normalizeNullableString(raw.name_path),
    url_path: normalizeNullableString(raw.url_path),
    img_url: normalizeNullableString(raw.img_url),
    page_url: normalizeNullableString(raw.page_url),
    direct_url: normalizeNullableString(raw.direct_url),
    resolved_at: normalizeIsoTimestamp(raw.resolved_at),
    created_at: normalizeRequiredIsoTimestamp(raw.created_at, fallbackIso),
  };
}

function normalizeAnimeIdAliasRow(
  raw: Record<string, unknown>,
  fallbackIso: string,
): Record<string, InValue> {
  return {
    old_id: String(raw.old_id),
    current_id: normalizeNullableString(raw.current_id),
    anilist_id: normalizeNullableInteger(raw.anilist_id),
    mal_id: normalizeNullableInteger(raw.mal_id),
    kitsu_id: normalizeNullableInteger(raw.kitsu_id),
    title_norm: normalizeNullableString(raw.title_norm),
    format: normalizeNullableString(raw.format),
    year: normalizeNullableInteger(raw.year),
    is_dubbed: normalizeBit(raw.is_dubbed, 0),
    episode_history: normalizeJsonString(raw.episode_history, "[]"),
    archived_at: normalizeIsoTimestamp(raw.archived_at),
    created_at: normalizeRequiredIsoTimestamp(raw.created_at, fallbackIso),
    updated_at: normalizeRequiredIsoTimestamp(raw.updated_at, fallbackIso),
  };
}

function normalizeAnimeAliasRow(
  raw: Record<string, unknown>,
): Record<string, InValue> {
  return {
    anime_id: String(raw.anime_id),
    alias: String(raw.alias ?? ""),
    alias_norm: String(raw.alias_norm ?? ""),
  };
}

interface SyncEntityBatchContext {
  entity: TursoSyncEntity;
  neonSql: Sql;
  batchSize: number;
  cursorTs: string | null;
  cursorId: string | null;
  tursoOpts: TursoSyncClientOpts;
  fallbackIso: string;
}

interface PreparedEntityBatch {
  fetchedCount: number;
  nextCursorTs: string | null;
  nextCursorId: string | null;
  statements: InStatement[];
  inserted: number;
  updated: number;
  skipped: number;
  changedAnimeIds?: string[];
  detailExtraIds?: string[];
  fetchedIds?: string[];
  animeDomainChanged?: boolean;
  episodeDomainChanged?: boolean;
}

function decodeSeasonCursorId(
  cursorId: string | null,
): { animeId: string; number: number } | null {
  if (!cursorId) return null;
  try {
    const parsed = JSON.parse(cursorId) as {
      animeId?: unknown;
      number?: unknown;
    };
    if (
      typeof parsed?.animeId === "string" &&
      typeof parsed?.number === "number"
    ) {
      return { animeId: parsed.animeId, number: parsed.number };
    }
    return null;
  } catch {
    return null;
  }
}

function decodeAnimeAliasCursorId(
  cursorId: string | null,
): { animeId: string; aliasNorm: string } | null {
  if (!cursorId) return null;
  try {
    const parsed = JSON.parse(cursorId) as {
      animeId?: unknown;
      aliasNorm?: unknown;
    };
    if (
      typeof parsed?.animeId === "string" &&
      typeof parsed?.aliasNorm === "string"
    ) {
      return { animeId: parsed.animeId, aliasNorm: parsed.aliasNorm };
    }
    return null;
  } catch {
    return null;
  }
}

async function prepareEntityBatch(
  ctx: SyncEntityBatchContext,
): Promise<PreparedEntityBatch> {
  const { entity, neonSql, batchSize, cursorTs, cursorId, tursoOpts, fallbackIso } =
    ctx;

  if (entity === "catalog_anime") {
    const rows =
      cursorTs && cursorId
        ? await neonSql.query<Record<string, unknown>>(
            `SELECT "id", "title", "anilistId", "malId", "kitsuId", "titleRomaji", "titleEnglish", "titleNative",
                    "cover", "banner", "synopsis", "format", "status", "episodesCount", "year", "season",
                    "genres", "trailerId", "title_norm", "search_blob", "hidden", "score", "popularity", "trending",
                    "archived_at", "episode_history", "country_of_origin", "duplicate_of_id", "show_in_recent", "createdAt", "updatedAt",
                    "manual_fields",
                    to_char("updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "__cursor_updated_at"
             FROM "catalog_anime"
             WHERE ("updatedAt" > $1::timestamptz) OR ("updatedAt" = $1::timestamptz AND "id" > $2)
             ORDER BY "updatedAt" ASC, "id" ASC
             LIMIT $3`,
            [cursorTs, cursorId, batchSize],
          )
        : await neonSql.query<Record<string, unknown>>(
            `SELECT "id", "title", "anilistId", "malId", "kitsuId", "titleRomaji", "titleEnglish", "titleNative",
                    "cover", "banner", "synopsis", "format", "status", "episodesCount", "year", "season",
                    "genres", "trailerId", "title_norm", "search_blob", "hidden", "score", "popularity", "trending",
                    "archived_at", "episode_history", "country_of_origin", "duplicate_of_id", "show_in_recent", "createdAt", "updatedAt",
                    "manual_fields",
                    to_char("updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "__cursor_updated_at"
             FROM "catalog_anime"
             ORDER BY "updatedAt" ASC, "id" ASC
             LIMIT $1`,
            [batchSize],
          );

    if (!rows.length) {
      return {
        fetchedCount: 0,
        nextCursorTs: cursorTs,
        nextCursorId: cursorId,
        statements: [],
        inserted: 0,
        updated: 0,
        skipped: 0,
      };
    }

    const manualFieldsMap = new Map<string, Set<string>>();
    const normalizedBase = rows.map((r) => {
      const norm = normalizeCatalogAnimeRow(r, fallbackIso);
      manualFieldsMap.set(String(norm.id), normalizeManualFieldsSet(r.manual_fields));
      return norm;
    });
    const normalized = await applyAuthoritativeShowInRecentForTursoSync(normalizedBase);
    const ids = normalized.map((r) => String(r.id));
    const animeFields = getCatalogAnimeCompareFields(tursoOpts);
    const existingRes = await runSyncEntityQuery(
      "catalog_anime",
      `SELECT ${animeFields.map((c) => `"${c}"`).join(", ")}
       FROM "catalog_anime"
       WHERE "id" IN (${makePlaceholders(ids.length)})`,
      ids,
      tursoOpts,
    );
    const existingMap = new Map<string, Record<string, InValue>>();
    for (const row of existingRes.rows) {
      const norm = normalizeCatalogAnimeRow(
        row as Record<string, unknown>,
        fallbackIso,
      );
      existingMap.set(String(norm.id), norm);
    }

    const statements: InStatement[] = [];
    const itemsToUpsert: Array<Record<string, InValue>> = [];
    const batchAnimeIds = new Set<string>();
    const batchDetailExtraIds = new Set<string>();
    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    for (const item of normalized) {
      const itemId = String(item.id);
      const prev = existingMap.get(itemId);
      const manualFields = manualFieldsMap.get(itemId) ?? new Set<string>();
      const effectiveItem = applyCatalogAnimeMediaResolution(
        item,
        prev,
        manualFields,
      );
      if (prev && recordsEqual(effectiveItem, prev, animeFields)) {
        skipped += 1;
        continue;
      }
      if (prev) {
        updated += 1;
      } else {
        inserted += 1;
      }
      batchAnimeIds.add(itemId);
      for (const sourceRow of [effectiveItem, prev]) {
        if (!sourceRow) continue;
        const aniId =
          typeof sourceRow.anilistId === "number" && sourceRow.anilistId > 0
            ? sourceRow.anilistId
            : null;
        const malId =
          typeof sourceRow.malId === "number" && sourceRow.malId > 0
            ? sourceRow.malId
            : null;
        const kitsuId =
          typeof sourceRow.kitsuId === "number" && sourceRow.kitsuId > 0
            ? sourceRow.kitsuId
            : null;
        if (aniId !== null) batchDetailExtraIds.add(String(aniId));
        if (malId !== null) batchDetailExtraIds.add(`mal-${malId}`);
        if (kitsuId !== null) batchDetailExtraIds.add(`kitsu-${kitsuId}`);
      }
      itemsToUpsert.push(effectiveItem);
    }

    if (itemsToUpsert.length > 0) {
      const conflictCleanup =
        await prepareCatalogAnimeExternalIdConflictCleanupStatements(
          itemsToUpsert,
          tursoOpts,
        );
      for (const affectedId of conflictCleanup.affectedAnimeIds) {
        batchAnimeIds.add(affectedId);
      }
      statements.push(...conflictCleanup.statements);
      for (const effectiveItem of itemsToUpsert) {
        statements.push(buildCatalogAnimeUpsertStatement(effectiveItem, animeFields));
      }
    }

    const rawLast = rows[rows.length - 1]!;
    const last = normalized[normalized.length - 1]!;
    const rawCursorTs =
      typeof rawLast.__cursor_updated_at === "string" &&
      rawLast.__cursor_updated_at.trim().length > 0
        ? rawLast.__cursor_updated_at.trim()
        : null;
    return {
      fetchedCount: rows.length,
      nextCursorTs: rawCursorTs ?? String(last.updatedAt),
      nextCursorId: String(last.id),
      statements,
      inserted,
      updated,
      skipped,
      changedAnimeIds: Array.from(batchAnimeIds),
      detailExtraIds: Array.from(batchDetailExtraIds),
      fetchedIds: ids,
      animeDomainChanged: statements.length > 0,
      episodeDomainChanged: false,
    };
  }

  if (entity === "catalog_season") {
    const seasonCursor = decodeSeasonCursorId(cursorId);
    const rows =
      cursorTs && seasonCursor
        ? await neonSql.query<Record<string, unknown>>(
            `SELECT "animeId", "number", "title", "position", "createdAt"
             FROM "catalog_season"
             WHERE ("createdAt" > $1::timestamptz)
                OR ("createdAt" = $1::timestamptz AND ("animeId" > $2 OR ("animeId" = $2 AND "number" > $3)))
             ORDER BY "createdAt" ASC, "animeId" ASC, "number" ASC
             LIMIT $4`,
            [cursorTs, seasonCursor.animeId, seasonCursor.number, batchSize],
          )
        : await neonSql.query<Record<string, unknown>>(
            `SELECT "animeId", "number", "title", "position", "createdAt"
             FROM "catalog_season"
             ORDER BY "createdAt" ASC, "animeId" ASC, "number" ASC
             LIMIT $1`,
            [batchSize],
          );

    if (!rows.length) {
      return {
        fetchedCount: 0,
        nextCursorTs: cursorTs,
        nextCursorId: cursorId,
        statements: [],
        inserted: 0,
        updated: 0,
        skipped: 0,
      };
    }

    const normalized = rows.map((r) => normalizeCatalogSeasonRow(r, fallbackIso));
    const animeIds = Array.from(new Set(normalized.map((r) => String(r.animeId))));
    const existingRes = await runSyncEntityQuery(
      "catalog_season",
      `SELECT "animeId", "number", "title", "position", "createdAt"
       FROM "catalog_season"
       WHERE "animeId" IN (${makePlaceholders(animeIds.length)})`,
      animeIds,
      tursoOpts,
    );
    const existingMap = new Map<string, Record<string, InValue>>();
    for (const row of existingRes.rows) {
      const norm = normalizeCatalogSeasonRow(
        row as Record<string, unknown>,
        fallbackIso,
      );
      existingMap.set(`${norm.animeId}\u0000${norm.number}`, norm);
    }

    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    for (const item of normalized) {
      const key = `${item.animeId}\u0000${item.number}`;
      const prev = existingMap.get(key);
      if (prev && recordsEqual(item, prev, CATALOG_SEASON_COMPARE_FIELDS)) {
        skipped += 1;
        continue;
      }
      if (prev) {
        updated += 1;
      } else {
        inserted += 1;
      }
      batchAnimeIds.add(String(item.animeId));
      statements.push({
        sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT ("animeId", "number") DO UPDATE SET
                "title" = excluded."title",
                "position" = excluded."position"`,
        args: CATALOG_SEASON_COMPARE_FIELDS.map((c) => item[c] ?? null),
      });
    }

    const last = normalized[normalized.length - 1]!;
    return {
      fetchedCount: rows.length,
      nextCursorTs: String(last.createdAt),
      nextCursorId: JSON.stringify({
        animeId: String(last.animeId),
        number: Number(last.number),
      }),
      statements,
      inserted,
      updated,
      skipped,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: false,
      episodeDomainChanged: statements.length > 0,
    };
  }

  if (entity === "catalog_episode") {
    const rows =
      cursorTs && cursorId
        ? await neonSql.query<Record<string, unknown>>(
            `SELECT "id", "animeId", "seasonNumber", "number", "title", "thumbnail", "duration", "synopsis",
                    "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
                    "hikari_player_episode_id", "audio", "opening_start_seconds", "opening_end_seconds",
                    "badge_lancamento", "badge_novo", "badge_final",
                    "published", "publishedAt", "createdAt", "updatedAt"
             FROM "catalog_episode"
             WHERE ("updatedAt" > $1::timestamptz) OR ("updatedAt" = $1::timestamptz AND "id" > $2)
             ORDER BY "updatedAt" ASC, "id" ASC
             LIMIT $3`,
            [cursorTs, cursorId, batchSize],
          )
        : await neonSql.query<Record<string, unknown>>(
            `SELECT "id", "animeId", "seasonNumber", "number", "title", "thumbnail", "duration", "synopsis",
                    "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
                    "hikari_player_episode_id", "audio", "opening_start_seconds", "opening_end_seconds",
                    "badge_lancamento", "badge_novo", "badge_final",
                    "published", "publishedAt", "createdAt", "updatedAt"
             FROM "catalog_episode"
             ORDER BY "updatedAt" ASC, "id" ASC
             LIMIT $1`,
            [batchSize],
          );

    if (!rows.length) {
      return {
        fetchedCount: 0,
        nextCursorTs: cursorTs,
        nextCursorId: cursorId,
        statements: [],
        inserted: 0,
        updated: 0,
        skipped: 0,
      };
    }

    const normalized = rows.map((r) => normalizeCatalogEpisodeRow(r, fallbackIso));
    const ids = normalized.map((r) => String(r.id));
    const episodeFields = getCatalogEpisodeCompareFields(tursoOpts);
    const existingRes = await runSyncEntityQuery(
      "catalog_episode",
      `SELECT ${episodeFields.map((c) => `"${c}"`).join(", ")}
       FROM "catalog_episode"
       WHERE "id" IN (${makePlaceholders(ids.length)})`,
      ids,
      tursoOpts,
    );
    const existingMap = new Map<string, Record<string, InValue>>();
    for (const row of existingRes.rows) {
      const norm = normalizeCatalogEpisodeRow(
        row as Record<string, unknown>,
        fallbackIso,
      );
      existingMap.set(String(norm.id), norm);
    }

    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    for (const item of normalized) {
      const prev = existingMap.get(String(item.id));
      const isPublished = item.published === 1;

      // Episódios despublicados nunca são inseridos do zero no Turso;
      // se já existirem no Turso, são marcados com published = 0 (sem DELETE destrutivo).
      if (!isPublished && !prev) {
        skipped += 1;
        continue;
      }

      if (prev && recordsEqual(item, prev, episodeFields)) {
        skipped += 1;
        continue;
      }

      if (prev) {
        updated += 1;
      } else {
        inserted += 1;
      }
      batchAnimeIds.add(String(item.animeId));

      statements.push(buildCatalogEpisodeUpsertStatement(item, episodeFields));
    }

    const last = normalized[normalized.length - 1]!;
    return {
      fetchedCount: rows.length,
      nextCursorTs: String(last.updatedAt),
      nextCursorId: String(last.id),
      statements,
      inserted,
      updated,
      skipped,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: false,
      episodeDomainChanged: statements.length > 0,
    };
  }

  if (entity === "episode_sources") {
    const rows =
      cursorTs && cursorId
        ? await neonSql.query<Record<string, unknown>>(
            `SELECT es."id", es."episode_id", es."provider", es."external_id", es."lang", es."quality",
                    es."priority", es."status", es."fail_count", es."last_checked_at", es."name_path",
                    es."url_path", es."img_url", es."page_url", es."direct_url", es."resolved_at", es."created_at",
                    ce."animeId" AS "__anime_id",
                    GREATEST(
                      es."created_at",
                      COALESCE(es."last_checked_at", es."created_at"),
                      COALESCE(es."resolved_at", es."created_at"),
                      COALESCE(ce."updatedAt", es."created_at")
                    ) AS "sync_cursor_ts"
             FROM "episode_sources" es
             INNER JOIN "catalog_episode" ce ON ce."id" = es."episode_id"
             WHERE ce."published" = true
               AND (
                 (GREATEST(
                    es."created_at",
                    COALESCE(es."last_checked_at", es."created_at"),
                    COALESCE(es."resolved_at", es."created_at"),
                    COALESCE(ce."updatedAt", es."created_at")
                  ) > $1::timestamptz)
                 OR (GREATEST(
                    es."created_at",
                    COALESCE(es."last_checked_at", es."created_at"),
                    COALESCE(es."resolved_at", es."created_at"),
                    COALESCE(ce."updatedAt", es."created_at")
                  ) = $1::timestamptz AND es."id"::text > $2)
               )
             ORDER BY "sync_cursor_ts" ASC, es."id" ASC
             LIMIT $3`,
            [cursorTs, cursorId, batchSize],
          )
        : await neonSql.query<Record<string, unknown>>(
            `SELECT es."id", es."episode_id", es."provider", es."external_id", es."lang", es."quality",
                    es."priority", es."status", es."fail_count", es."last_checked_at", es."name_path",
                    es."url_path", es."img_url", es."page_url", es."direct_url", es."resolved_at", es."created_at",
                    ce."animeId" AS "__anime_id",
                    GREATEST(
                      es."created_at",
                      COALESCE(es."last_checked_at", es."created_at"),
                      COALESCE(es."resolved_at", es."created_at"),
                      COALESCE(ce."updatedAt", es."created_at")
                    ) AS "sync_cursor_ts"
             FROM "episode_sources" es
             INNER JOIN "catalog_episode" ce ON ce."id" = es."episode_id"
             WHERE ce."published" = true
             ORDER BY "sync_cursor_ts" ASC, es."id" ASC
             LIMIT $1`,
            [batchSize],
          );

    if (!rows.length) {
      return {
        fetchedCount: 0,
        nextCursorTs: cursorTs,
        nextCursorId: cursorId,
        statements: [],
        inserted: 0,
        updated: 0,
        skipped: 0,
      };
    }

    const rowAnimeById = new Map<string, string>();
    for (const r of rows) {
      const aid = normalizeNullableString(r.__anime_id);
      if (aid && r.id !== undefined && r.id !== null) {
        rowAnimeById.set(String(r.id), aid);
      }
    }
    const normalized = rows.map((r) => normalizeEpisodeSourceRow(r, fallbackIso));
    const ids = normalized.map((r) => String(r.id));
    const existingRes = await runSyncEntityQuery(
      "episode_sources",
      `SELECT ${EPISODE_SOURCES_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")}
       FROM "episode_sources"
       WHERE "id" IN (${makePlaceholders(ids.length)})`,
      ids,
      tursoOpts,
    );
    const existingMap = new Map<string, Record<string, InValue>>();
    for (const row of existingRes.rows) {
      const norm = normalizeEpisodeSourceRow(
        row as Record<string, unknown>,
        fallbackIso,
      );
      existingMap.set(String(norm.id), norm);
    }

    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    const unresolvedEpisodeIds = new Set<string>();
    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    for (const item of normalized) {
      const prev = existingMap.get(String(item.id));
      if (prev && recordsEqual(item, prev, EPISODE_SOURCES_COMPARE_FIELDS)) {
        skipped += 1;
        continue;
      }
      if (prev) {
        updated += 1;
      } else {
        inserted += 1;
      }
      const mappedAnime = rowAnimeById.get(String(item.id));
      if (mappedAnime) {
        batchAnimeIds.add(mappedAnime);
      } else if (item.episode_id) {
        unresolvedEpisodeIds.add(String(item.episode_id));
      }
      statements.push({
        sql: `INSERT INTO "episode_sources" (${EPISODE_SOURCES_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")})
              VALUES (${makePlaceholders(EPISODE_SOURCES_COMPARE_FIELDS.length)})
              ON CONFLICT ("id") DO UPDATE SET
              ${EPISODE_SOURCES_COMPARE_FIELDS.filter((c) => c !== "id" && c !== "created_at")
                .map((c) => `"${c}" = excluded."${c}"`)
                .join(", ")}`,
        args: EPISODE_SOURCES_COMPARE_FIELDS.map((c) => item[c] ?? null),
      });
    }

    if (unresolvedEpisodeIds.size > 0) {
      const epIds = Array.from(unresolvedEpisodeIds);
      const tursoEpRes = await runSyncEntityQuery(
        "catalog_episode",
        `SELECT "id", "animeId" FROM "catalog_episode" WHERE "id" IN (${makePlaceholders(epIds.length)})`,
        epIds,
        tursoOpts,
      );
      for (const epRow of tursoEpRes.rows) {
        const aid = normalizeNullableString((epRow as Record<string, unknown>).animeId);
        if (aid) batchAnimeIds.add(aid);
      }
    }

    const lastRaw = rows[rows.length - 1]!;
    const last = normalized[normalized.length - 1]!;
    const effectiveTsCandidates = [
      normalizeIsoTimestamp(lastRaw.sync_cursor_ts),
      normalizeIsoTimestamp(last.created_at),
      normalizeIsoTimestamp(last.last_checked_at),
      normalizeIsoTimestamp(last.resolved_at),
    ].filter((v): v is string => Boolean(v));
    effectiveTsCandidates.sort();
    const nextCursorTs =
      effectiveTsCandidates[effectiveTsCandidates.length - 1] ??
      String(last.created_at);

    return {
      fetchedCount: rows.length,
      nextCursorTs,
      nextCursorId: String(last.id),
      statements,
      inserted,
      updated,
      skipped,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: false,
      episodeDomainChanged: statements.length > 0,
    };
  }

  if (entity === "catalog_anime_id_alias") {
    const rows =
      cursorTs && cursorId
        ? await neonSql.query<Record<string, unknown>>(
            `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm",
                    "format", "year", "is_dubbed", "episode_history", "archived_at", "created_at", "updated_at"
             FROM "catalog_anime_id_alias"
             WHERE ("updated_at" > $1::timestamptz) OR ("updated_at" = $1::timestamptz AND "old_id" > $2)
             ORDER BY "updated_at" ASC, "old_id" ASC
             LIMIT $3`,
            [cursorTs, cursorId, batchSize],
          )
        : await neonSql.query<Record<string, unknown>>(
            `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm",
                    "format", "year", "is_dubbed", "episode_history", "archived_at", "created_at", "updated_at"
             FROM "catalog_anime_id_alias"
             ORDER BY "updated_at" ASC, "old_id" ASC
             LIMIT $1`,
            [batchSize],
          );

    if (!rows.length) {
      return {
        fetchedCount: 0,
        nextCursorTs: cursorTs,
        nextCursorId: cursorId,
        statements: [],
        inserted: 0,
        updated: 0,
        skipped: 0,
      };
    }

    const normalized = rows.map((r) => normalizeAnimeIdAliasRow(r, fallbackIso));
    const oldIds = normalized.map((r) => String(r.old_id));
    const existingRes = await runSyncEntityQuery(
      "catalog_anime_id_alias",
      `SELECT ${ANIME_ID_ALIAS_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")}
       FROM "catalog_anime_id_alias"
       WHERE "old_id" IN (${makePlaceholders(oldIds.length)})`,
      oldIds,
      tursoOpts,
    );
    const existingMap = new Map<string, Record<string, InValue>>();
    for (const row of existingRes.rows) {
      const norm = normalizeAnimeIdAliasRow(
        row as Record<string, unknown>,
        fallbackIso,
      );
      existingMap.set(String(norm.old_id), norm);
    }

    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    for (const item of normalized) {
      const prev = existingMap.get(String(item.old_id));
      if (prev && recordsEqual(item, prev, ANIME_ID_ALIAS_COMPARE_FIELDS)) {
        skipped += 1;
        continue;
      }
      if (prev) {
        updated += 1;
      } else {
        inserted += 1;
      }
      batchAnimeIds.add(String(item.old_id));
      if (typeof item.current_id === "string" && item.current_id.trim()) {
        batchAnimeIds.add(item.current_id.trim());
      }
      statements.push({
        sql: `INSERT INTO "catalog_anime_id_alias" (${ANIME_ID_ALIAS_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")})
              VALUES (${makePlaceholders(ANIME_ID_ALIAS_COMPARE_FIELDS.length)})
              ON CONFLICT ("old_id") DO UPDATE SET
              ${ANIME_ID_ALIAS_COMPARE_FIELDS.filter((c) => c !== "old_id" && c !== "created_at")
                .map((c) => `"${c}" = excluded."${c}"`)
                .join(", ")}`,
        args: ANIME_ID_ALIAS_COMPARE_FIELDS.map((c) => item[c] ?? null),
      });
    }

    const last = normalized[normalized.length - 1]!;
    return {
      fetchedCount: rows.length,
      nextCursorTs: String(last.updated_at),
      nextCursorId: String(last.old_id),
      statements,
      inserted,
      updated,
      skipped,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: statements.length > 0,
      episodeDomainChanged: false,
    };
  }

  // anime_alias
  const aliasCursor = decodeAnimeAliasCursorId(cursorId);
  const rows = aliasCursor
    ? await neonSql.query<Record<string, unknown>>(
        `SELECT "anime_id", "alias", "alias_norm"
         FROM "anime_alias"
         WHERE ("anime_id" > $1) OR ("anime_id" = $1 AND "alias_norm" > $2)
         ORDER BY "anime_id" ASC, "alias_norm" ASC
         LIMIT $3`,
        [aliasCursor.animeId, aliasCursor.aliasNorm, batchSize],
      )
    : await neonSql.query<Record<string, unknown>>(
        `SELECT "anime_id", "alias", "alias_norm"
         FROM "anime_alias"
         ORDER BY "anime_id" ASC, "alias_norm" ASC
         LIMIT $1`,
        [batchSize],
      );

  if (!rows.length) {
    return {
      fetchedCount: 0,
      nextCursorTs: null,
      nextCursorId: cursorId,
      statements: [],
      inserted: 0,
      updated: 0,
      skipped: 0,
    };
  }

  const normalized = rows.map((r) => normalizeAnimeAliasRow(r));
  const animeIds = Array.from(new Set(normalized.map((r) => String(r.anime_id))));
  const existingRes = await runSyncEntityQuery(
    "anime_alias",
    `SELECT "anime_id", "alias", "alias_norm"
     FROM "anime_alias"
     WHERE "anime_id" IN (${makePlaceholders(animeIds.length)})`,
    animeIds,
    tursoOpts,
  );
  const existingMap = new Map<string, Record<string, InValue>>();
  for (const row of existingRes.rows) {
    const norm = normalizeAnimeAliasRow(row as Record<string, unknown>);
    existingMap.set(`${norm.anime_id}\u0000${norm.alias_norm}`, norm);
  }

  const statements: InStatement[] = [];
  const batchAnimeIds = new Set<string>();
  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const item of normalized) {
    const key = `${item.anime_id}\u0000${item.alias_norm}`;
    const prev = existingMap.get(key);
    if (prev && recordsEqual(item, prev, ANIME_ALIAS_COMPARE_FIELDS)) {
      skipped += 1;
      continue;
    }
    if (prev) {
      updated += 1;
    } else {
      inserted += 1;
    }
    batchAnimeIds.add(String(item.anime_id));
    statements.push({
      sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
            VALUES (?, ?, ?)
            ON CONFLICT ("anime_id", "alias_norm") DO UPDATE SET
              "alias" = excluded."alias"`,
      args: ANIME_ALIAS_COMPARE_FIELDS.map((c) => item[c] ?? null),
    });
  }

  const last = normalized[normalized.length - 1]!;
  return {
    fetchedCount: rows.length,
    nextCursorTs: null,
    nextCursorId: JSON.stringify({
      animeId: String(last.anime_id),
      aliasNorm: String(last.alias_norm),
    }),
    statements,
    inserted,
    updated,
    skipped,
    changedAnimeIds: Array.from(batchAnimeIds),
    animeDomainChanged: statements.length > 0,
    episodeDomainChanged: false,
  };
}

interface PreparedReconcileSweepBatch {
  fetchedCount: number;
  nextSweepCursor: string | null;
  statements: InStatement[];
  inserted: number;
  updated: number;
  changedAnimeIds?: string[];
  detailExtraIds?: string[];
  animeDomainChanged?: boolean;
  episodeDomainChanged?: boolean;
}

function buildCatalogAnimeUpsertStatement(
  item: Record<string, InValue>,
  fields: readonly string[] = CATALOG_ANIME_COMPARE_FIELDS,
): InStatement {
  return {
    sql: `INSERT INTO "catalog_anime" (${fields.map((c) => `"${c}"`).join(", ")})
          VALUES (${makePlaceholders(fields.length)})
          ON CONFLICT ("id") DO UPDATE SET
          ${fields
            .filter((c) => c !== "id" && c !== "createdAt")
            .map((c) => `"${c}" = excluded."${c}"`)
            .join(", ")}`,
    args: fields.map((c) => item[c] ?? null),
  };
}

function buildCatalogSeasonUpsertStatement(item: Record<string, InValue>): InStatement {
  return {
    sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT ("animeId", "number") DO UPDATE SET
            "title" = excluded."title",
            "position" = excluded."position"`,
    args: CATALOG_SEASON_COMPARE_FIELDS.map((c) => item[c] ?? null),
  };
}

function buildCatalogEpisodeUpsertStatement(
  item: Record<string, InValue>,
  fields: readonly string[] = CATALOG_EPISODE_COMPARE_FIELDS,
): InStatement {
  return {
    sql: `INSERT INTO "catalog_episode" (${fields.map((c) => `"${c}"`).join(", ")})
          VALUES (${makePlaceholders(fields.length)})
          ON CONFLICT ("id") DO UPDATE SET
          ${fields
            .filter((c) => c !== "id" && c !== "createdAt")
            .map((c) => `"${c}" = excluded."${c}"`)
            .join(", ")}`,
    args: fields.map((c) => item[c] ?? null),
  };
}

function buildEpisodeSourceUpsertStatement(item: Record<string, InValue>): InStatement {
  return {
    sql: `INSERT INTO "episode_sources" (${EPISODE_SOURCES_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")})
          VALUES (${makePlaceholders(EPISODE_SOURCES_COMPARE_FIELDS.length)})
          ON CONFLICT ("id") DO UPDATE SET
          ${EPISODE_SOURCES_COMPARE_FIELDS.filter((c) => c !== "id" && c !== "created_at")
            .map((c) => `"${c}" = excluded."${c}"`)
            .join(", ")}`,
    args: EPISODE_SOURCES_COMPARE_FIELDS.map((c) => item[c] ?? null),
  };
}

function buildAnimeIdAliasUpsertStatement(item: Record<string, InValue>): InStatement {
  return {
    sql: `INSERT INTO "catalog_anime_id_alias" (${ANIME_ID_ALIAS_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")})
          VALUES (${makePlaceholders(ANIME_ID_ALIAS_COMPARE_FIELDS.length)})
          ON CONFLICT ("old_id") DO UPDATE SET
          ${ANIME_ID_ALIAS_COMPARE_FIELDS.filter((c) => c !== "old_id" && c !== "created_at")
            .map((c) => `"${c}" = excluded."${c}"`)
            .join(", ")}`,
    args: ANIME_ID_ALIAS_COMPARE_FIELDS.map((c) => item[c] ?? null),
  };
}

function buildAnimeAliasUpsertStatement(item: Record<string, InValue>): InStatement {
  return {
    sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
          VALUES (?, ?, ?)
          ON CONFLICT ("anime_id", "alias_norm") DO UPDATE SET
            "alias" = excluded."alias"`,
    args: ANIME_ALIAS_COMPARE_FIELDS.map((c) => item[c] ?? null),
  };
}

async function prepareReconcileSweepBatch(params: {
  entity: TursoSyncEntity;
  neonSql: Sql;
  batchSize: number;
  sweepCursor: string | null;
  tursoOpts: TursoSyncClientOpts;
  fallbackIso: string;
}): Promise<PreparedReconcileSweepBatch> {
  const { entity, neonSql, batchSize, sweepCursor, tursoOpts, fallbackIso } = params;

  if (entity === "catalog_season") {
    const cursor = decodeSeasonCursorId(sweepCursor);
    const rows = cursor
      ? await neonSql.query<Record<string, unknown>>(
          `SELECT "animeId", "number", "title", "position", "createdAt"
           FROM "catalog_season"
           WHERE ("animeId" > $1) OR ("animeId" = $1 AND "number" > $2)
           ORDER BY "animeId" ASC, "number" ASC
           LIMIT $3`,
          [cursor.animeId, cursor.number, batchSize],
        )
      : await neonSql.query<Record<string, unknown>>(
          `SELECT "animeId", "number", "title", "position", "createdAt"
           FROM "catalog_season"
           ORDER BY "animeId" ASC, "number" ASC
           LIMIT $1`,
          [batchSize],
        );

    if (!rows.length) {
      return {
        fetchedCount: 0,
        nextSweepCursor: null,
        statements: [],
        inserted: 0,
        updated: 0,
      };
    }

    const normalized = rows.map((r) => normalizeCatalogSeasonRow(r, fallbackIso));
    const animeIds = Array.from(new Set(normalized.map((r) => String(r.animeId))));
    const existingRes = await runSyncEntityQuery(
      "catalog_season",
      `SELECT "animeId", "number", "title", "position", "createdAt"
       FROM "catalog_season"
       WHERE "animeId" IN (${makePlaceholders(animeIds.length)})`,
      animeIds,
      tursoOpts,
    );
    const existingMap = new Map<string, Record<string, InValue>>();
    for (const row of existingRes.rows) {
      const norm = normalizeCatalogSeasonRow(
        row as Record<string, unknown>,
        fallbackIso,
      );
      existingMap.set(`${norm.animeId}\u0000${norm.number}`, norm);
    }

    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    let inserted = 0;
    let updated = 0;

    for (const item of normalized) {
      const key = `${item.animeId}\u0000${item.number}`;
      const prev = existingMap.get(key);
      if (prev && recordsEqual(item, prev, CATALOG_SEASON_COMPARE_FIELDS)) {
        continue;
      }
      if (prev) {
        updated += 1;
      } else {
        inserted += 1;
      }
      batchAnimeIds.add(String(item.animeId));
      statements.push(buildCatalogSeasonUpsertStatement(item));
    }

    const last = normalized[normalized.length - 1]!;
    return {
      fetchedCount: rows.length,
      nextSweepCursor:
        rows.length < batchSize
          ? null
          : JSON.stringify({
              animeId: String(last.animeId),
              number: Number(last.number),
            }),
      statements,
      inserted,
      updated,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: false,
      episodeDomainChanged: statements.length > 0,
    };
  }

  if (entity === "episode_sources") {
    const rows = sweepCursor
      ? await neonSql.query<Record<string, unknown>>(
          `SELECT es."id", es."episode_id", es."provider", es."external_id", es."lang", es."quality",
                  es."priority", es."status", es."fail_count", es."last_checked_at", es."name_path",
                  es."url_path", es."img_url", es."page_url", es."direct_url", es."resolved_at", es."created_at",
                  ce."animeId" AS "__anime_id"
           FROM "episode_sources" es
           INNER JOIN "catalog_episode" ce ON ce."id" = es."episode_id"
           WHERE ce."published" = true
             AND es."id"::text > $1
           ORDER BY es."id" ASC
           LIMIT $2`,
          [sweepCursor, batchSize],
        )
      : await neonSql.query<Record<string, unknown>>(
          `SELECT es."id", es."episode_id", es."provider", es."external_id", es."lang", es."quality",
                  es."priority", es."status", es."fail_count", es."last_checked_at", es."name_path",
                  es."url_path", es."img_url", es."page_url", es."direct_url", es."resolved_at", es."created_at",
                  ce."animeId" AS "__anime_id"
           FROM "episode_sources" es
           INNER JOIN "catalog_episode" ce ON ce."id" = es."episode_id"
           WHERE ce."published" = true
           ORDER BY es."id" ASC
           LIMIT $1`,
          [batchSize],
        );

    if (!rows.length) {
      return {
        fetchedCount: 0,
        nextSweepCursor: null,
        statements: [],
        inserted: 0,
        updated: 0,
      };
    }

    const rowAnimeById = new Map<string, string>();
    for (const r of rows) {
      const aid = normalizeNullableString(r.__anime_id);
      if (aid && r.id !== undefined && r.id !== null) {
        rowAnimeById.set(String(r.id), aid);
      }
    }
    const normalized = rows.map((r) => normalizeEpisodeSourceRow(r, fallbackIso));
    const ids = normalized.map((r) => String(r.id));
    const existingRes = await runSyncEntityQuery(
      "episode_sources",
      `SELECT ${EPISODE_SOURCES_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")}
       FROM "episode_sources"
       WHERE "id" IN (${makePlaceholders(ids.length)})`,
      ids,
      tursoOpts,
    );
    const existingMap = new Map<string, Record<string, InValue>>();
    for (const row of existingRes.rows) {
      const norm = normalizeEpisodeSourceRow(
        row as Record<string, unknown>,
        fallbackIso,
      );
      existingMap.set(String(norm.id), norm);
    }

    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    const unresolvedEpisodeIds = new Set<string>();
    let inserted = 0;
    let updated = 0;

    for (const item of normalized) {
      const prev = existingMap.get(String(item.id));
      if (prev && recordsEqual(item, prev, EPISODE_SOURCES_COMPARE_FIELDS)) {
        continue;
      }
      if (prev) {
        updated += 1;
      } else {
        inserted += 1;
      }
      const mappedAnime = rowAnimeById.get(String(item.id));
      if (mappedAnime) {
        batchAnimeIds.add(mappedAnime);
      } else if (item.episode_id) {
        unresolvedEpisodeIds.add(String(item.episode_id));
      }
      statements.push(buildEpisodeSourceUpsertStatement(item));
    }

    if (unresolvedEpisodeIds.size > 0) {
      const epIds = Array.from(unresolvedEpisodeIds);
      const tursoEpRes = await runSyncEntityQuery(
        "catalog_episode",
        `SELECT "id", "animeId" FROM "catalog_episode" WHERE "id" IN (${makePlaceholders(epIds.length)})`,
        epIds,
        tursoOpts,
      );
      for (const epRow of tursoEpRes.rows) {
        const aid = normalizeNullableString((epRow as Record<string, unknown>).animeId);
        if (aid) batchAnimeIds.add(aid);
      }
    }

    const last = normalized[normalized.length - 1]!;
    return {
      fetchedCount: rows.length,
      nextSweepCursor: rows.length < batchSize ? null : String(last.id),
      statements,
      inserted,
      updated,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: false,
      episodeDomainChanged: statements.length > 0,
    };
  }

  if (entity === "catalog_anime_id_alias") {
    const rows = sweepCursor
      ? await neonSql.query<Record<string, unknown>>(
          `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm",
                  "format", "year", "is_dubbed", "episode_history", "archived_at", "created_at", "updated_at"
           FROM "catalog_anime_id_alias"
           WHERE "old_id" > $1
           ORDER BY "old_id" ASC
           LIMIT $2`,
          [sweepCursor, batchSize],
        )
      : await neonSql.query<Record<string, unknown>>(
          `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm",
                  "format", "year", "is_dubbed", "episode_history", "archived_at", "created_at", "updated_at"
           FROM "catalog_anime_id_alias"
           ORDER BY "old_id" ASC
           LIMIT $1`,
          [batchSize],
        );

    if (!rows.length) {
      return {
        fetchedCount: 0,
        nextSweepCursor: null,
        statements: [],
        inserted: 0,
        updated: 0,
      };
    }

    const normalized = rows.map((r) => normalizeAnimeIdAliasRow(r, fallbackIso));
    const oldIds = normalized.map((r) => String(r.old_id));
    const existingRes = await runSyncEntityQuery(
      "catalog_anime_id_alias",
      `SELECT ${ANIME_ID_ALIAS_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")}
       FROM "catalog_anime_id_alias"
       WHERE "old_id" IN (${makePlaceholders(oldIds.length)})`,
      oldIds,
      tursoOpts,
    );
    const existingMap = new Map<string, Record<string, InValue>>();
    for (const row of existingRes.rows) {
      const norm = normalizeAnimeIdAliasRow(
        row as Record<string, unknown>,
        fallbackIso,
      );
      existingMap.set(String(norm.old_id), norm);
    }

    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    let inserted = 0;
    let updated = 0;

    for (const item of normalized) {
      const prev = existingMap.get(String(item.old_id));
      if (prev && recordsEqual(item, prev, ANIME_ID_ALIAS_COMPARE_FIELDS)) {
        continue;
      }
      if (prev) {
        updated += 1;
      } else {
        inserted += 1;
      }
      batchAnimeIds.add(String(item.old_id));
      if (typeof item.current_id === "string" && item.current_id.trim()) {
        batchAnimeIds.add(item.current_id.trim());
      }
      statements.push(buildAnimeIdAliasUpsertStatement(item));
    }

    const last = normalized[normalized.length - 1]!;
    return {
      fetchedCount: rows.length,
      nextSweepCursor: rows.length < batchSize ? null : String(last.old_id),
      statements,
      inserted,
      updated,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: statements.length > 0,
      episodeDomainChanged: false,
    };
  }

  // anime_alias
  const aliasCursor = decodeAnimeAliasCursorId(sweepCursor);
  const rows = aliasCursor
    ? await neonSql.query<Record<string, unknown>>(
        `SELECT "anime_id", "alias", "alias_norm"
         FROM "anime_alias"
         WHERE ("anime_id" > $1) OR ("anime_id" = $1 AND "alias_norm" > $2)
         ORDER BY "anime_id" ASC, "alias_norm" ASC
         LIMIT $3`,
        [aliasCursor.animeId, aliasCursor.aliasNorm, batchSize],
      )
    : await neonSql.query<Record<string, unknown>>(
        `SELECT "anime_id", "alias", "alias_norm"
         FROM "anime_alias"
         ORDER BY "anime_id" ASC, "alias_norm" ASC
         LIMIT $1`,
        [batchSize],
      );

  if (!rows.length) {
    return {
      fetchedCount: 0,
      nextSweepCursor: null,
      statements: [],
      inserted: 0,
      updated: 0,
    };
  }

  const normalized = rows.map((r) => normalizeAnimeAliasRow(r));
  const animeIds = Array.from(new Set(normalized.map((r) => String(r.anime_id))));
  const existingRes = await runSyncEntityQuery(
    "anime_alias",
    `SELECT "anime_id", "alias", "alias_norm"
     FROM "anime_alias"
     WHERE "anime_id" IN (${makePlaceholders(animeIds.length)})`,
    animeIds,
    tursoOpts,
  );
  const existingMap = new Map<string, Record<string, InValue>>();
  for (const row of existingRes.rows) {
    const norm = normalizeAnimeAliasRow(row as Record<string, unknown>);
    existingMap.set(`${norm.anime_id}\u0000${norm.alias_norm}`, norm);
  }

  const statements: InStatement[] = [];
  const batchAnimeIds = new Set<string>();
  let inserted = 0;
  let updated = 0;

  for (const item of normalized) {
    const key = `${item.anime_id}\u0000${item.alias_norm}`;
    const prev = existingMap.get(key);
    if (prev && recordsEqual(item, prev, ANIME_ALIAS_COMPARE_FIELDS)) {
      continue;
    }
    if (prev) {
      updated += 1;
    } else {
      inserted += 1;
    }
    batchAnimeIds.add(String(item.anime_id));
    statements.push(buildAnimeAliasUpsertStatement(item));
  }

  const last = normalized[normalized.length - 1]!;
  return {
    fetchedCount: rows.length,
    nextSweepCursor:
      rows.length < batchSize
        ? null
        : JSON.stringify({
            animeId: String(last.anime_id),
            aliasNorm: String(last.alias_norm),
          }),
    statements,
    inserted,
    updated,
    changedAnimeIds: Array.from(batchAnimeIds),
    animeDomainChanged: statements.length > 0,
    episodeDomainChanged: false,
  };
}

interface PreparedReconcileDeleteBatch {
  tursoScannedCount: number;
  nextDeleteCursor: string | null;
  statements: InStatement[];
  episodeDeleteStatements?: InStatement[];
  updated: number;
  deleted: number;
  changedAnimeIds?: string[];
  detailExtraIds?: string[];
  animeDomainChanged?: boolean;
  episodeDomainChanged?: boolean;
}

function assertValidNeonVerificationRows(
  rows: unknown,
  entity: TursoSyncEntity,
  requiredKey: string,
): Record<string, unknown>[] {
  if (!Array.isArray(rows)) {
    throw new Error(
      `Resposta inválida do Neon ao verificar ${entity} para reconciliação; exclusões abortadas por segurança.`,
    );
  }
  for (const row of rows) {
    if (
      typeof row !== "object" ||
      row === null ||
      row[requiredKey as keyof typeof row] === undefined ||
      row[requiredKey as keyof typeof row] === null
    ) {
      throw new Error(
        `Linha malformada do Neon ao verificar ${entity} (chave '${requiredKey}' ausente); exclusões abortadas por segurança.`,
      );
    }
  }
  return rows as Record<string, unknown>[];
}

async function prepareReconcileDeleteBatch(params: {
  entity: TursoSyncEntity;
  neonSql: Sql;
  batchSize: number;
  deleteCursor: string | null;
  tursoOpts: TursoSyncClientOpts;
  fallbackIso: string;
}): Promise<PreparedReconcileDeleteBatch> {
  const { entity, neonSql, batchSize, deleteCursor, tursoOpts, fallbackIso } = params;

  if (entity === "episode_sources") {
    const tursoRes = deleteCursor
      ? await runSyncEntityQuery(
          "episode_sources",
          `SELECT ${EPISODE_SOURCES_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")}
           FROM "episode_sources"
           WHERE "id" > ?
           ORDER BY "id" ASC
           LIMIT ?`,
          [deleteCursor, batchSize],
          tursoOpts,
        )
      : await runSyncEntityQuery(
          "episode_sources",
          `SELECT ${EPISODE_SOURCES_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")}
           FROM "episode_sources"
           ORDER BY "id" ASC
           LIMIT ?`,
          [batchSize],
          tursoOpts,
        );

    const tursoRows = tursoRes.rows.map((r) =>
      normalizeEpisodeSourceRow(r as Record<string, unknown>, fallbackIso),
    );
    if (tursoRows.length === 0) {
      return {
        tursoScannedCount: 0,
        nextDeleteCursor: null,
        statements: [],
        updated: 0,
        deleted: 0,
      };
    }

    const ids = tursoRows.map((r) => String(r.id));
    const rawNeon = await neonSql.query<Record<string, unknown>>(
      `SELECT es."id", es."episode_id", es."provider", es."external_id", es."lang", es."quality",
              es."priority", es."status", es."fail_count", es."last_checked_at", es."name_path",
              es."url_path", es."img_url", es."page_url", es."direct_url", es."resolved_at", es."created_at"
       FROM "episode_sources" es
       INNER JOIN "catalog_episode" ce ON ce."id" = es."episode_id"
       WHERE es."id"::text = ANY($1::text[])`,
      [ids],
    );
    const neonRows = assertValidNeonVerificationRows(rawNeon, entity, "id");
    const neonMap = new Map<string, Record<string, InValue>>();
    for (const r of neonRows) {
      const norm = normalizeEpisodeSourceRow(r, fallbackIso);
      neonMap.set(String(norm.id), norm);
    }

    const missingIds: string[] = [];
    const statements: InStatement[] = [];
    const mutatedEpisodeIds = new Set<string>();
    let updated = 0;

    for (const tursoItem of tursoRows) {
      const id = String(tursoItem.id);
      const neonItem = neonMap.get(id);
      if (!neonItem) {
        missingIds.push(id);
        if (tursoItem.episode_id) mutatedEpisodeIds.add(String(tursoItem.episode_id));
        continue;
      }
      if (!recordsEqual(neonItem, tursoItem, EPISODE_SOURCES_COMPARE_FIELDS)) {
        updated += 1;
        if (neonItem.episode_id) mutatedEpisodeIds.add(String(neonItem.episode_id));
        statements.push(buildEpisodeSourceUpsertStatement(neonItem));
      }
    }

    const batchAnimeIds = new Set<string>();
    if (mutatedEpisodeIds.size > 0) {
      const epIds = Array.from(mutatedEpisodeIds);
      const tursoEpRes = await runSyncEntityQuery(
        "catalog_episode",
        `SELECT "id", "animeId" FROM "catalog_episode" WHERE "id" IN (${makePlaceholders(epIds.length)})`,
        epIds,
        tursoOpts,
      );
      for (const epRow of tursoEpRes.rows) {
        const aid = normalizeNullableString((epRow as Record<string, unknown>).animeId);
        if (aid) batchAnimeIds.add(aid);
      }
    }

    if (missingIds.length > 0) {
      statements.push({
        sql: `DELETE FROM "episode_sources" WHERE "id" IN (${makePlaceholders(missingIds.length)})`,
        args: missingIds,
      });
    }

    const last = tursoRows[tursoRows.length - 1]!;
    return {
      tursoScannedCount: tursoRows.length,
      nextDeleteCursor: tursoRows.length < batchSize ? null : String(last.id),
      statements,
      updated,
      deleted: missingIds.length,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: false,
      episodeDomainChanged: statements.length > 0,
    };
  }

  if (entity === "catalog_episode") {
    const episodeFields = getCatalogEpisodeCompareFields(tursoOpts);
    const tursoRes = deleteCursor
      ? await runSyncEntityQuery(
          "catalog_episode",
          `SELECT ${episodeFields.map((c) => `"${c}"`).join(", ")}
           FROM "catalog_episode"
           WHERE "id" > ?
           ORDER BY "id" ASC
           LIMIT ?`,
          [deleteCursor, batchSize],
          tursoOpts,
        )
      : await runSyncEntityQuery(
          "catalog_episode",
          `SELECT ${episodeFields.map((c) => `"${c}"`).join(", ")}
           FROM "catalog_episode"
           ORDER BY "id" ASC
           LIMIT ?`,
          [batchSize],
          tursoOpts,
        );

    const tursoRows = tursoRes.rows.map((r) =>
      normalizeCatalogEpisodeRow(r as Record<string, unknown>, fallbackIso),
    );
    if (tursoRows.length === 0) {
      return {
        tursoScannedCount: 0,
        nextDeleteCursor: null,
        statements: [],
        updated: 0,
        deleted: 0,
      };
    }

    const ids = tursoRows.map((r) => String(r.id));
    const rawNeon = await neonSql.query<Record<string, unknown>>(
      `SELECT "id", "animeId", "seasonNumber", "number", "title", "thumbnail", "duration", "synopsis",
              "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
              "hikari_player_episode_id", "audio", "opening_start_seconds", "opening_end_seconds",
              "badge_lancamento", "badge_novo", "badge_final",
              "published", "publishedAt", "createdAt", "updatedAt"
       FROM "catalog_episode"
       WHERE "id" = ANY($1::text[])`,
      [ids],
    );
    const neonRows = assertValidNeonVerificationRows(rawNeon, entity, "id");
    const neonMap = new Map<string, Record<string, InValue>>();
    for (const r of neonRows) {
      const norm = normalizeCatalogEpisodeRow(r, fallbackIso);
      neonMap.set(String(norm.id), norm);
    }

    const missingIds: string[] = [];
    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    let updated = 0;

    for (const tursoItem of tursoRows) {
      const id = String(tursoItem.id);
      const neonItem = neonMap.get(id);
      if (!neonItem) {
        missingIds.push(id);
        if (tursoItem.animeId) batchAnimeIds.add(String(tursoItem.animeId));
        continue;
      }
      if (!recordsEqual(neonItem, tursoItem, episodeFields)) {
        updated += 1;
        if (neonItem.animeId) batchAnimeIds.add(String(neonItem.animeId));
        statements.push(buildCatalogEpisodeUpsertStatement(neonItem, episodeFields));
      }
    }

    if (missingIds.length > 0) {
      statements.push(
        {
          sql: `DELETE FROM "episode_sources" WHERE "episode_id" IN (${makePlaceholders(missingIds.length)})`,
          args: missingIds,
        },
        {
          sql: `DELETE FROM "catalog_episode" WHERE "id" IN (${makePlaceholders(missingIds.length)})`,
          args: missingIds,
        },
      );
    }

    const last = tursoRows[tursoRows.length - 1]!;
    return {
      tursoScannedCount: tursoRows.length,
      nextDeleteCursor: tursoRows.length < batchSize ? null : String(last.id),
      statements,
      updated,
      deleted: missingIds.length,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: false,
      episodeDomainChanged: statements.length > 0,
    };
  }

  if (entity === "catalog_season") {
    const cursor = decodeSeasonCursorId(deleteCursor);
    const tursoRes = cursor
      ? await runSyncEntityQuery(
          "catalog_season",
          `SELECT "animeId", "number", "title", "position", "createdAt"
           FROM "catalog_season"
           WHERE ("animeId" > ?) OR ("animeId" = ? AND "number" > ?)
           ORDER BY "animeId" ASC, "number" ASC
           LIMIT ?`,
          [cursor.animeId, cursor.animeId, cursor.number, batchSize],
          tursoOpts,
        )
      : await runSyncEntityQuery(
          "catalog_season",
          `SELECT "animeId", "number", "title", "position", "createdAt"
           FROM "catalog_season"
           ORDER BY "animeId" ASC, "number" ASC
           LIMIT ?`,
          [batchSize],
          tursoOpts,
        );

    const tursoRows = tursoRes.rows.map((r) =>
      normalizeCatalogSeasonRow(r as Record<string, unknown>, fallbackIso),
    );
    if (tursoRows.length === 0) {
      return {
        tursoScannedCount: 0,
        nextDeleteCursor: null,
        statements: [],
        updated: 0,
        deleted: 0,
      };
    }

    const animeIds = Array.from(new Set(tursoRows.map((r) => String(r.animeId))));
    const rawNeon = await neonSql.query<Record<string, unknown>>(
      `SELECT "animeId", "number", "title", "position", "createdAt"
       FROM "catalog_season"
       WHERE "animeId" = ANY($1::text[])`,
      [animeIds],
    );
    const neonRows = assertValidNeonVerificationRows(rawNeon, entity, "animeId");
    const neonMap = new Map<string, Record<string, InValue>>();
    for (const r of neonRows) {
      const norm = normalizeCatalogSeasonRow(r, fallbackIso);
      neonMap.set(`${norm.animeId}\u0000${norm.number}`, norm);
    }

    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    let updated = 0;
    let deleted = 0;

    for (const tursoItem of tursoRows) {
      const key = `${tursoItem.animeId}\u0000${tursoItem.number}`;
      const neonItem = neonMap.get(key);
      if (!neonItem) {
        deleted += 1;
        batchAnimeIds.add(String(tursoItem.animeId));
        statements.push({
          sql: `DELETE FROM "catalog_season" WHERE "animeId" = ? AND "number" = ?`,
          args: [tursoItem.animeId, tursoItem.number],
        });
        continue;
      }
      if (!recordsEqual(neonItem, tursoItem, CATALOG_SEASON_COMPARE_FIELDS)) {
        updated += 1;
        batchAnimeIds.add(String(neonItem.animeId));
        statements.push(buildCatalogSeasonUpsertStatement(neonItem));
      }
    }

    const last = tursoRows[tursoRows.length - 1]!;
    return {
      tursoScannedCount: tursoRows.length,
      nextDeleteCursor:
        tursoRows.length < batchSize
          ? null
          : JSON.stringify({
              animeId: String(last.animeId),
              number: Number(last.number),
            }),
      statements,
      updated,
      deleted,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: false,
      episodeDomainChanged: statements.length > 0,
    };
  }

  if (entity === "anime_alias") {
    const cursor = decodeAnimeAliasCursorId(deleteCursor);
    const tursoRes = cursor
      ? await runSyncEntityQuery(
          "anime_alias",
          `SELECT "anime_id", "alias", "alias_norm"
           FROM "anime_alias"
           WHERE ("anime_id" > ?) OR ("anime_id" = ? AND "alias_norm" > ?)
           ORDER BY "anime_id" ASC, "alias_norm" ASC
           LIMIT ?`,
          [cursor.animeId, cursor.animeId, cursor.aliasNorm, batchSize],
          tursoOpts,
        )
      : await runSyncEntityQuery(
          "anime_alias",
          `SELECT "anime_id", "alias", "alias_norm"
           FROM "anime_alias"
           ORDER BY "anime_id" ASC, "alias_norm" ASC
           LIMIT ?`,
          [batchSize],
          tursoOpts,
        );

    const tursoRows = tursoRes.rows.map((r) =>
      normalizeAnimeAliasRow(r as Record<string, unknown>),
    );
    if (tursoRows.length === 0) {
      return {
        tursoScannedCount: 0,
        nextDeleteCursor: null,
        statements: [],
        updated: 0,
        deleted: 0,
      };
    }

    const animeIds = Array.from(new Set(tursoRows.map((r) => String(r.anime_id))));
    const rawNeon = await neonSql.query<Record<string, unknown>>(
      `SELECT "anime_id", "alias", "alias_norm"
       FROM "anime_alias"
       WHERE "anime_id" = ANY($1::text[])`,
      [animeIds],
    );
    const neonRows = assertValidNeonVerificationRows(rawNeon, entity, "anime_id");
    const neonMap = new Map<string, Record<string, InValue>>();
    for (const r of neonRows) {
      const norm = normalizeAnimeAliasRow(r);
      neonMap.set(`${norm.anime_id}\u0000${norm.alias_norm}`, norm);
    }

    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    let updated = 0;
    let deleted = 0;

    for (const tursoItem of tursoRows) {
      const key = `${tursoItem.anime_id}\u0000${tursoItem.alias_norm}`;
      const neonItem = neonMap.get(key);
      if (!neonItem) {
        deleted += 1;
        batchAnimeIds.add(String(tursoItem.anime_id));
        statements.push({
          sql: `DELETE FROM "anime_alias" WHERE "anime_id" = ? AND "alias_norm" = ?`,
          args: [tursoItem.anime_id, tursoItem.alias_norm],
        });
        continue;
      }
      if (!recordsEqual(neonItem, tursoItem, ANIME_ALIAS_COMPARE_FIELDS)) {
        updated += 1;
        batchAnimeIds.add(String(neonItem.anime_id));
        statements.push(buildAnimeAliasUpsertStatement(neonItem));
      }
    }

    const last = tursoRows[tursoRows.length - 1]!;
    return {
      tursoScannedCount: tursoRows.length,
      nextDeleteCursor:
        tursoRows.length < batchSize
          ? null
          : JSON.stringify({
              animeId: String(last.anime_id),
              aliasNorm: String(last.alias_norm),
            }),
      statements,
      updated,
      deleted,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: statements.length > 0,
      episodeDomainChanged: false,
    };
  }

  if (entity === "catalog_anime_id_alias") {
    const tursoRes = deleteCursor
      ? await runSyncEntityQuery(
          "catalog_anime_id_alias",
          `SELECT ${ANIME_ID_ALIAS_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")}
           FROM "catalog_anime_id_alias"
           WHERE "old_id" > ?
           ORDER BY "old_id" ASC
           LIMIT ?`,
          [deleteCursor, batchSize],
          tursoOpts,
        )
      : await runSyncEntityQuery(
          "catalog_anime_id_alias",
          `SELECT ${ANIME_ID_ALIAS_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")}
           FROM "catalog_anime_id_alias"
           ORDER BY "old_id" ASC
           LIMIT ?`,
          [batchSize],
          tursoOpts,
        );

    const tursoRows = tursoRes.rows.map((r) =>
      normalizeAnimeIdAliasRow(r as Record<string, unknown>, fallbackIso),
    );
    if (tursoRows.length === 0) {
      return {
        tursoScannedCount: 0,
        nextDeleteCursor: null,
        statements: [],
        updated: 0,
        deleted: 0,
      };
    }

    const oldIds = tursoRows.map((r) => String(r.old_id));
    const rawNeon = await neonSql.query<Record<string, unknown>>(
      `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm",
              "format", "year", "is_dubbed", "episode_history", "archived_at", "created_at", "updated_at"
       FROM "catalog_anime_id_alias"
       WHERE "old_id" = ANY($1::text[])`,
      [oldIds],
    );
    const neonRows = assertValidNeonVerificationRows(rawNeon, entity, "old_id");
    const neonMap = new Map<string, Record<string, InValue>>();
    for (const r of neonRows) {
      const norm = normalizeAnimeIdAliasRow(r, fallbackIso);
      neonMap.set(String(norm.old_id), norm);
    }

    const missingOldIds: string[] = [];
    const statements: InStatement[] = [];
    const batchAnimeIds = new Set<string>();
    let updated = 0;

    for (const tursoItem of tursoRows) {
      const oldId = String(tursoItem.old_id);
      const neonItem = neonMap.get(oldId);
      if (!neonItem) {
        missingOldIds.push(oldId);
        batchAnimeIds.add(oldId);
        if (typeof tursoItem.current_id === "string" && tursoItem.current_id.trim()) {
          batchAnimeIds.add(tursoItem.current_id.trim());
        }
        continue;
      }
      if (!recordsEqual(neonItem, tursoItem, ANIME_ID_ALIAS_COMPARE_FIELDS)) {
        updated += 1;
        batchAnimeIds.add(oldId);
        if (typeof neonItem.current_id === "string" && neonItem.current_id.trim()) {
          batchAnimeIds.add(neonItem.current_id.trim());
        }
        statements.push(buildAnimeIdAliasUpsertStatement(neonItem));
      }
    }

    if (missingOldIds.length > 0) {
      statements.push({
        sql: `DELETE FROM "catalog_anime_id_alias" WHERE "old_id" IN (${makePlaceholders(missingOldIds.length)})`,
        args: missingOldIds,
      });
    }

    const last = tursoRows[tursoRows.length - 1]!;
    return {
      tursoScannedCount: tursoRows.length,
      nextDeleteCursor: tursoRows.length < batchSize ? null : String(last.old_id),
      statements,
      updated,
      deleted: missingOldIds.length,
      changedAnimeIds: Array.from(batchAnimeIds),
      animeDomainChanged: statements.length > 0,
      episodeDomainChanged: false,
    };
  }

  // catalog_anime (pai — remove dependentes residuais no banco de episódios antes do DELETE no catálogo)
  const usePrimarySplit = shouldUsePrimaryCatalogSync(tursoOpts);
  const animeFields = getCatalogAnimeCompareFields(tursoOpts);
  const tursoRes = deleteCursor
    ? await runSyncEntityQuery(
        "catalog_anime",
        `SELECT ${animeFields.map((c) => `"${c}"`).join(", ")}
         FROM "catalog_anime"
         WHERE "id" > ?
         ORDER BY "id" ASC
         LIMIT ?`,
        [deleteCursor, batchSize],
        tursoOpts,
      )
    : await runSyncEntityQuery(
        "catalog_anime",
        `SELECT ${animeFields.map((c) => `"${c}"`).join(", ")}
         FROM "catalog_anime"
         ORDER BY "id" ASC
         LIMIT ?`,
        [batchSize],
        tursoOpts,
      );

  const tursoRows = tursoRes.rows.map((r) =>
    normalizeCatalogAnimeRow(r as Record<string, unknown>, fallbackIso),
  );
  if (tursoRows.length === 0) {
    return {
      tursoScannedCount: 0,
      nextDeleteCursor: null,
      statements: [],
      updated: 0,
      deleted: 0,
    };
  }

  const ids = tursoRows.map((r) => String(r.id));
  const rawNeon = await neonSql.query<Record<string, unknown>>(
    `SELECT "id", "title", "anilistId", "malId", "kitsuId", "titleRomaji", "titleEnglish", "titleNative",
            "cover", "banner", "synopsis", "format", "status", "episodesCount", "year", "season",
            "genres", "trailerId", "title_norm", "search_blob", "hidden", "score", "popularity", "trending",
            "archived_at", "episode_history", "country_of_origin", "duplicate_of_id", "show_in_recent", "createdAt", "updatedAt",
            "manual_fields"
     FROM "catalog_anime"
     WHERE "id" = ANY($1::text[])`,
    [ids],
  );
  const neonRows = assertValidNeonVerificationRows(rawNeon, entity, "id");
  const neonMap = new Map<string, Record<string, InValue>>();
  const manualFieldsMap = new Map<string, Set<string>>();
  const normalizedNeonBase = neonRows.map((r) => {
    const norm = normalizeCatalogAnimeRow(r, fallbackIso);
    manualFieldsMap.set(String(norm.id), normalizeManualFieldsSet(r.manual_fields));
    return norm;
  });
  const normalizedNeon = await applyAuthoritativeShowInRecentForTursoSync(normalizedNeonBase);
  for (const norm of normalizedNeon) {
    neonMap.set(String(norm.id), norm);
  }

  const missingIds: string[] = [];
  const statements: InStatement[] = [];
  const itemsToUpsert: Array<Record<string, InValue>> = [];
  const batchAnimeIds = new Set<string>();
  const batchDetailExtraIds = new Set<string>();
  let updated = 0;

  for (const tursoItem of tursoRows) {
    const id = String(tursoItem.id);
    const neonItem = neonMap.get(id);
    const collectAliases = (row?: Record<string, InValue>) => {
      if (!row) return;
      const aniId =
        typeof row.anilistId === "number" && row.anilistId > 0 ? row.anilistId : null;
      const malId =
        typeof row.malId === "number" && row.malId > 0 ? row.malId : null;
      const kitsuId =
        typeof row.kitsuId === "number" && row.kitsuId > 0 ? row.kitsuId : null;
      if (aniId !== null) batchDetailExtraIds.add(String(aniId));
      if (malId !== null) batchDetailExtraIds.add(`mal-${malId}`);
      if (kitsuId !== null) batchDetailExtraIds.add(`kitsu-${kitsuId}`);
    };
    if (!neonItem) {
      missingIds.push(id);
      batchAnimeIds.add(id);
      collectAliases(tursoItem);
      continue;
    }
    const manualFields = manualFieldsMap.get(id) ?? new Set<string>();
    const effectiveNeonItem = applyCatalogAnimeMediaResolution(
      neonItem,
      tursoItem,
      manualFields,
    );
    if (!recordsEqual(effectiveNeonItem, tursoItem, animeFields)) {
      updated += 1;
      batchAnimeIds.add(id);
      collectAliases(tursoItem);
      collectAliases(effectiveNeonItem);
      itemsToUpsert.push(effectiveNeonItem);
    }
  }

  if (itemsToUpsert.length > 0) {
    const conflictCleanup =
      await prepareCatalogAnimeExternalIdConflictCleanupStatements(
        itemsToUpsert,
        tursoOpts,
      );
    for (const affectedId of conflictCleanup.affectedAnimeIds) {
      batchAnimeIds.add(affectedId);
    }
    statements.push(...conflictCleanup.statements);
    for (const effectiveNeonItem of itemsToUpsert) {
      statements.push(buildCatalogAnimeUpsertStatement(effectiveNeonItem, animeFields));
    }
  }

  const episodeDeleteStatements: InStatement[] = [];
  if (missingIds.length > 0) {
    const ph = makePlaceholders(missingIds.length);
    const epDeletes: InStatement[] = [
      {
        sql: `DELETE FROM "episode_sources" WHERE "episode_id" IN (SELECT "id" FROM "catalog_episode" WHERE "animeId" IN (${ph}))`,
        args: missingIds,
      },
      {
        sql: `DELETE FROM "catalog_episode" WHERE "animeId" IN (${ph})`,
        args: missingIds,
      },
      {
        sql: `DELETE FROM "catalog_season" WHERE "animeId" IN (${ph})`,
        args: missingIds,
      },
    ];
    const catalogDeletes: InStatement[] = [
      {
        sql: `DELETE FROM "anime_alias" WHERE "anime_id" IN (${ph})`,
        args: missingIds,
      },
      {
        sql: `DELETE FROM "catalog_anime" WHERE "id" IN (${ph})`,
        args: missingIds,
      },
    ];
    if (usePrimarySplit || shouldUseEpisodesSplitSync(tursoOpts)) {
      episodeDeleteStatements.push(...epDeletes);
      statements.push(...catalogDeletes);
    } else {
      statements.push(...epDeletes, ...catalogDeletes);
    }
  }

  const last = tursoRows[tursoRows.length - 1]!;
  return {
    tursoScannedCount: tursoRows.length,
    nextDeleteCursor: tursoRows.length < batchSize ? null : String(last.id),
    statements,
    ...(episodeDeleteStatements.length > 0 ? { episodeDeleteStatements } : {}),
    updated,
    deleted: missingIds.length,
    changedAnimeIds: Array.from(batchAnimeIds),
    detailExtraIds: Array.from(batchDetailExtraIds),
    animeDomainChanged: statements.length > 0,
    episodeDomainChanged: missingIds.length > 0,
  };
}

class SyncLockLostAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncLockLostAbortError";
  }
}

export function getTursoConservativeInitialSyncOptions(
  overrides?: Partial<TursoSyncOptions>,
): TursoSyncOptions {
  return {
    preset: "conservative_initial",
    batchSize: TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.batchSize,
    maxBatches: TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.maxBatches,
    maxDurationMs: TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.maxDurationMs,
    reconcileMaxBatchesPerEntity: 5,
    lockTtlSeconds: TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.lockTtlSeconds,
    lockRenewThresholdMs:
      TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.lockRenewThresholdMs,
    maxTransientRetries:
      TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.maxTransientRetries,
    retryBackoffMs: TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.retryBackoffMs,
    ...overrides,
  };
}

export function isTransientSyncError(err: unknown): boolean {
  if (err instanceof SyncLockLostAbortError) {
    return false;
  }
  const raw =
    err instanceof Error
      ? `${err.name} ${err.message}`
      : typeof err === "string"
        ? err
        : "";
  const lower = raw.toLowerCase();
  if (!lower) return false;
  if (
    lower.includes("config_error") ||
    lower.includes("server_only") ||
    lower.includes("unauthorized") ||
    lower.includes("401") ||
    lower.includes("403") ||
    lower.includes("constraint") ||
    lower.includes("unique") ||
    lower.includes("syntax error") ||
    lower.includes("no such table") ||
    lower.includes("permission denied")
  ) {
    return false;
  }
  return (
    lower.includes("timeout") ||
    lower.includes("etimedout") ||
    lower.includes("econnreset") ||
    lower.includes("econnrefused") ||
    lower.includes("eai_again") ||
    lower.includes("socket hang up") ||
    lower.includes("fetch failed") ||
    lower.includes("network") ||
    lower.includes("429") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("504") ||
    lower.includes("sqlite_busy") ||
    lower.includes("database is locked") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("hrana")
  );
}

export async function invalidateTursoCachesForSync(params: {
  animeIds: string[];
  detailExtraIds?: string[];
  animeDomainChanged: boolean;
  episodeDomainChanged: boolean;
  deletedCount?: number;
  allowExecutionForTest?: boolean;
  cacheInvalidationRedisOverride?: RedisEvalClient | null;
  envOverride?: TursoCatalogEnvInput;
}): Promise<TursoSyncCacheInvalidationReport> {
  const uniqueAnimeIds = Array.from(
    new Set(params.animeIds.map((id) => id.trim()).filter(Boolean)),
  );
  const uniqueDetailIds = Array.from(
    new Set(
      [...uniqueAnimeIds, ...(params.detailExtraIds ?? []).map((id) => id.trim())].filter(
        Boolean,
      ),
    ),
  );
  const failedDomains: string[] = [];
  const errors: string[] = [];
  const shouldRunRedis =
    !params.allowExecutionForTest ||
    Boolean(params.cacheInvalidationRedisOverride);
  const redisOverride = params.cacheInvalidationRedisOverride;
  const includeAnimeDomains =
    params.animeDomainChanged || (params.deletedCount ?? 0) > 0;
  const activeReadSource = getConfiguredCatalogReadSource(params.envOverride);

  type ScopedTask = {
    domain: string;
    run: () => Promise<{ ok?: boolean; error?: string } | unknown>;
  };
  const tasks: ScopedTask[] = [];

  tasks.push({
    domain: "api_local_l1",
    run: async () => {
      const apiMod = await import("@/lib/api");
      apiMod.invalidateApiLocalDomainCachesForScope(
        "turso",
        uniqueDetailIds[0],
        uniqueDetailIds.length > 1
          ? { extraIds: uniqueDetailIds.slice(1) }
          : undefined,
        activeReadSource,
      );
      return { ok: true };
    },
  });

  if (uniqueAnimeIds.length > 0) {
    tasks.push({
      domain: "catalog:episodes",
      run: async () => {
        const mod = await import("@/lib/catalog-episodes.server");
        if (!shouldRunRedis) {
          const epMod = await import("@/lib/catalog-episodes");
          epMod.invalidateCatalogEpisodesLocalCacheForScope(
            "turso",
            ...uniqueAnimeIds,
          );
          return { ok: true, skipped: true };
        }
        return mod.invalidateCatalogEpisodesCacheScopedAsync({
          animeIds: uniqueAnimeIds,
          sourceScope: "turso",
          redisOverride,
          skipJikan: true,
        });
      },
    });
  }

  tasks.push(
    {
      domain: "home_trending",
      run: async () => {
        const m = await import("@/lib/home-trending.server");
        m.invalidateHomeTrendingLocalCache({ sourceScope: "turso" });
        if (!shouldRunRedis) return { ok: true, skipped: true };
        return m.invalidateHomeTrendingCacheAsync(redisOverride, {
          sourceScope: "turso",
        });
      },
    },
    {
      domain: "hero_banner",
      run: async () => {
        const heroMod = await import("@/lib/home-hero.server");
        heroMod.invalidateHomeHeroLocalCache({ sourceScope: "turso" });
        if (!shouldRunRedis) return { ok: true, skipped: true };
        return heroMod.invalidateHomeHeroCacheAsync(redisOverride, {
          sourceScope: "turso",
        });
      },
    },
    {
      domain: "home_recently_added",
      run: async () => {
        const recentMod = await import("@/lib/home-recently-added.server");
        recentMod.invalidateHomeRecentlyAddedLocalCache({
          sourceScope: "turso",
        });
        if (!shouldRunRedis) return { ok: true, skipped: true };
        return recentMod.invalidateHomeRecentlyAddedCacheAsync({
          redisOverride,
          sourceScope: "turso",
        });
      },
    },
    {
      domain: "home_episodes",
      run: async () => {
        const epMod = await import("@/lib/home-episodes");
        epMod.invalidateHomePublicEpisodesLocalCache({
          sourceScope: "turso",
        });
        if (!shouldRunRedis) return { ok: true, skipped: true };
        return epMod.invalidateHomePublicEpisodesCacheAsync({
          skipHeroAndTrending: true,
          redisOverride,
          sourceScope: "turso",
        });
      },
    },
    {
      domain: "public_catalog_episodes",
      run: async () => {
        const mod = await import("@/lib/catalog-episodes.server");
        const epMod = await import("@/lib/catalog-episodes");
        epMod.invalidatePublicCatalogEpisodesLocalCacheForScope("turso");
        if (!shouldRunRedis) return { ok: true, skipped: true };
        return mod.invalidatePublicCatalogEpisodesCacheAsync(
          redisOverride,
          "turso",
        );
      },
    },
    {
      domain: "paginated_episodes",
      run: async () => {
        if (!shouldRunRedis) return { ok: true, skipped: true };
        const { invalidateRedisPublicPaginatedEpisodes } = await import(
          "@/lib/redis"
        );
        return invalidateRedisPublicPaginatedEpisodes(redisOverride, "turso");
      },
    },
    {
      domain: "public_catalog_anime_options",
      run: async () => {
        if (!shouldRunRedis) return { ok: true, skipped: true };
        const { invalidateRedisPublicCatalogAnimeOptions } = await import(
          "@/lib/redis"
        );
        return invalidateRedisPublicCatalogAnimeOptions(
          redisOverride,
          "turso",
        );
      },
    },
  );

  if (includeAnimeDomains) {
    if (uniqueDetailIds.length > 0) {
      tasks.push({
        domain: "anime_detail",
        run: async () => {
          if (!shouldRunRedis) return { ok: true, skipped: true };
          const { invalidateRedisAnimeDetail } = await import("@/lib/redis");
          return invalidateRedisAnimeDetail(
            uniqueDetailIds[0],
            { extraIds: uniqueDetailIds.slice(1) },
            redisOverride,
            "turso",
          );
        },
      });
    }
    tasks.push(
      {
        domain: "catalog_index",
        run: async () => {
          const overlayMod = await import(
            "@/lib/catalog-server-overlay.server"
          );
          if (!shouldRunRedis) {
            overlayMod.invalidateCatalogIndex({ sourceScope: "turso" });
            return { ok: true, skipped: true };
          }
          return overlayMod.invalidateCatalogIndexAsync(
            redisOverride,
            "turso",
          );
        },
      },
      {
        domain: "catalog_search",
        run: async () => {
          if (!shouldRunRedis) return { ok: true, skipped: true };
          const { invalidateRedisCatalogSearch } = await import("@/lib/redis");
          return invalidateRedisCatalogSearch(undefined, redisOverride, "turso");
        },
      },
      {
        domain: "browse",
        run: async () => {
          if (!shouldRunRedis) return { ok: true, skipped: true };
          const { invalidateRedisBrowse } = await import("@/lib/redis");
          return invalidateRedisBrowse(redisOverride, "turso");
        },
      },
      {
        domain: "public_search",
        run: async () => {
          if (!shouldRunRedis) return { ok: true, skipped: true };
          const { invalidateRedisPublicSearch } = await import("@/lib/redis");
          return invalidateRedisPublicSearch(redisOverride, "turso");
        },
      },
      {
        domain: "public_visibility",
        run: async () => {
          const visMod = await import("@/lib/public-visibility-server");
          if (!shouldRunRedis) {
            visMod.invalidatePublicVisibilityCache({ sourceScope: "turso" });
            return { ok: true, skipped: true };
          }
          return visMod.invalidatePublicVisibilityCacheAsync(
            redisOverride,
            "turso",
          );
        },
      },
      {
        domain: "sitemap",
        run: async () => {
          const seoMod = await import("@/lib/seo");
          if (activeReadSource === "turso") {
            seoMod.invalidateSitemapCache();
          }
          if (!shouldRunRedis) {
            return { ok: true, skipped: true };
          }
          const { invalidateRedisSitemap } = await import("@/lib/redis");
          return invalidateRedisSitemap(redisOverride, "turso");
        },
      },
    );
  }

  await Promise.all(
    tasks.map(async (task) => {
      try {
        const res = await task.run();
        if (
          res &&
          typeof res === "object" &&
          "ok" in res &&
          (res as { ok: boolean }).ok === false
        ) {
          const errMsg = sanitizeSyncError(
            (res as { error?: string }).error ||
              `Invalidation failed for ${task.domain}`,
            params.envOverride,
          );
          failedDomains.push(task.domain);
          errors.push(`[${task.domain}] ${errMsg}`);
        }
      } catch (err) {
        const errMsg = sanitizeSyncError(err, params.envOverride);
        failedDomains.push(task.domain);
        errors.push(`[${task.domain}] ${errMsg}`);
      }
    }),
  );

  const report: TursoSyncCacheInvalidationReport = {
    ok: failedDomains.length === 0,
    ...(shouldRunRedis ? {} : { skipped: true }),
    sourceScope: "turso",
    animeIdsInvalidated: uniqueAnimeIds,
    failedDomains,
    errors,
  };

  if (!report.ok) {
    emitTursoSyncLog(
      "error",
      "turso_sync_cache_invalidation_failed",
      {
        sourceScope: "turso",
        failedDomains,
        errors,
        animeIdsCount: uniqueAnimeIds.length,
      },
      params.envOverride,
    );
  }

  return report;
}

interface PreparedTargetedDeleteHintsBatch {
  statements: InStatement[];
  deleted: number;
  changedAnimeIds: string[];
  animeDomainChanged: boolean;
  episodeDomainChanged: boolean;
}

async function prepareTargetedDeleteHintsBatch(params: {
  deleteHints: TursoSyncDeleteHints;
  neonSql: Sql;
  tursoOpts: TursoSyncClientOpts;
}): Promise<PreparedTargetedDeleteHintsBatch> {
  const { deleteHints, neonSql, tursoOpts } = params;
  const statements: InStatement[] = [];
  const changedAnimeIds = new Set<string>(
    (deleteHints.animeIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  let deleted = 0;
  let animeDomainChanged = false;
  let episodeDomainChanged = false;

  const episodeIds = Array.from(
    new Set((deleteHints.episodeIds ?? []).map((id) => id.trim()).filter(Boolean)),
  );
  if (episodeIds.length > 0) {
    const tursoEpRes = await runSyncEntityQuery(
      "catalog_episode",
      `SELECT "id", "animeId" FROM "catalog_episode" WHERE "id" IN (${makePlaceholders(episodeIds.length)})`,
      episodeIds,
      tursoOpts,
    );
    const presentIds = tursoEpRes.rows
      .map((r) => String((r as Record<string, unknown>).id ?? ""))
      .filter(Boolean);
    for (const r of tursoEpRes.rows) {
      const aid = normalizeNullableString((r as Record<string, unknown>).animeId);
      if (aid) changedAnimeIds.add(aid);
    }
    if (presentIds.length > 0) {
      const rawNeon = await neonSql.query<Record<string, unknown>>(
        `SELECT "id" FROM "catalog_episode" WHERE "id" = ANY($1::text[])`,
        [presentIds],
      );
      const neonRows = assertValidNeonVerificationRows(
        rawNeon,
        "catalog_episode",
        "id",
      );
      const neonSet = new Set(neonRows.map((r) => String(r.id)));
      const missingIds = presentIds.filter((id) => !neonSet.has(id));
      if (missingIds.length > 0) {
        deleted += missingIds.length;
        episodeDomainChanged = true;
        statements.push(
          {
            sql: `DELETE FROM "episode_sources" WHERE "episode_id" IN (${makePlaceholders(missingIds.length)})`,
            args: missingIds,
          },
          {
            sql: `DELETE FROM "catalog_episode" WHERE "id" IN (${makePlaceholders(missingIds.length)})`,
            args: missingIds,
          },
        );
      }
    }
  }

  const seasonRefs = mergeSeasonRefsLimited(undefined, deleteHints.seasonRefs);
  if (seasonRefs.length > 0) {
    const seasonAnimeIds = Array.from(new Set(seasonRefs.map((s) => s.animeId)));
    const tursoSeasonRes = await runSyncEntityQuery(
      "catalog_season",
      `SELECT "animeId", "number" FROM "catalog_season" WHERE "animeId" IN (${makePlaceholders(seasonAnimeIds.length)})`,
      seasonAnimeIds,
      tursoOpts,
    );
    const refKeys = new Set(
      seasonRefs.map((s) => `${s.animeId}\u0000${s.seasonNumber}`),
    );
    const presentSeasons = tursoSeasonRes.rows
      .map((r) => ({
        animeId: String((r as Record<string, unknown>).animeId ?? ""),
        number: normalizeRequiredInteger(
          (r as Record<string, unknown>).number,
          0,
        ),
      }))
      .filter(
        (s) => s.animeId && s.number >= 1 && refKeys.has(`${s.animeId}\u0000${s.number}`),
      );

    if (presentSeasons.length > 0) {
      const rawNeonSeasons = await neonSql.query<Record<string, unknown>>(
        `SELECT "animeId", "number" FROM "catalog_season" WHERE "animeId" = ANY($1::text[])`,
        [seasonAnimeIds],
      );
      const neonSeasonRows = assertValidNeonVerificationRows(
        rawNeonSeasons,
        "catalog_season",
        "animeId",
      );
      const neonSeasonKeys = new Set(
        neonSeasonRows.map(
          (r) =>
            `${String(r.animeId)}\u0000${normalizeRequiredInteger(r.number, 0)}`,
        ),
      );
      for (const s of presentSeasons) {
        if (!neonSeasonKeys.has(`${s.animeId}\u0000${s.number}`)) {
          deleted += 1;
          episodeDomainChanged = true;
          changedAnimeIds.add(s.animeId);
          statements.push(
            {
              sql: `DELETE FROM "episode_sources" WHERE "episode_id" IN (SELECT "id" FROM "catalog_episode" WHERE "animeId" = ? AND "seasonNumber" = ?)`,
              args: [s.animeId, s.number],
            },
            {
              sql: `DELETE FROM "catalog_episode" WHERE "animeId" = ? AND "seasonNumber" = ?`,
              args: [s.animeId, s.number],
            },
            {
              sql: `DELETE FROM "catalog_season" WHERE "animeId" = ? AND "number" = ?`,
              args: [s.animeId, s.number],
            },
          );
        }
      }
    }
  }

  return {
    statements,
    deleted,
    changedAnimeIds: Array.from(changedAnimeIds),
    animeDomainChanged,
    episodeDomainChanged,
  };
}

interface PreparedTargetedAnimeHintsBatch {
  fetchedCount: number;
  statements: InStatement[];
  inserted: number;
  updated: number;
  changedAnimeIds: string[];
  detailExtraIds: string[];
  animeDomainChanged: boolean;
}

async function prepareTargetedAnimeHintsBatch(params: {
  animeIds: string[];
  neonSql: Sql;
  tursoOpts: TursoSyncClientOpts;
  fallbackIso: string;
}): Promise<PreparedTargetedAnimeHintsBatch> {
  const uniqueIds = Array.from(
    new Set(params.animeIds.map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) {
    return {
      fetchedCount: 0,
      statements: [],
      inserted: 0,
      updated: 0,
      changedAnimeIds: [],
      detailExtraIds: [],
      animeDomainChanged: false,
    };
  }

  const rawNeon = await params.neonSql.query<Record<string, unknown>>(
    `SELECT "id", "title", "anilistId", "malId", "kitsuId", "titleRomaji", "titleEnglish", "titleNative",
            "cover", "banner", "synopsis", "format", "status", "episodesCount", "year", "season",
            "genres", "trailerId", "title_norm", "search_blob", "hidden", "score", "popularity", "trending",
            "archived_at", "episode_history", "country_of_origin", "duplicate_of_id", "show_in_recent", "createdAt", "updatedAt",
            "manual_fields"
     FROM "catalog_anime"
     WHERE "id" = ANY($1::text[])`,
    [uniqueIds],
  );
  const neonRows = assertValidNeonVerificationRows(rawNeon, "catalog_anime", "id");
  if (neonRows.length === 0) {
    return {
      fetchedCount: 0,
      statements: [],
      inserted: 0,
      updated: 0,
      changedAnimeIds: [],
      detailExtraIds: [],
      animeDomainChanged: false,
    };
  }

  const manualFieldsMap = new Map<string, Set<string>>();
  const normalizedBase = neonRows.map((r) => {
    const norm = normalizeCatalogAnimeRow(r, params.fallbackIso);
    manualFieldsMap.set(String(norm.id), normalizeManualFieldsSet(r.manual_fields));
    return norm;
  });
  const normalized = await applyAuthoritativeShowInRecentForTursoSync(normalizedBase);
  const ids = normalized.map((r) => String(r.id));
  const animeFields = getCatalogAnimeCompareFields(params.tursoOpts);
  const existingRes = await runSyncEntityQuery(
    "catalog_anime",
    `SELECT ${animeFields.map((c) => `"${c}"`).join(", ")}
     FROM "catalog_anime"
     WHERE "id" IN (${makePlaceholders(ids.length)})`,
    ids,
    params.tursoOpts,
  );
  const existingMap = new Map<string, Record<string, InValue>>();
  for (const row of existingRes.rows) {
    const norm = normalizeCatalogAnimeRow(
      row as Record<string, unknown>,
      params.fallbackIso,
    );
    existingMap.set(String(norm.id), norm);
  }

  const itemsToUpsert: Array<Record<string, InValue>> = [];
  const batchAnimeIds = new Set<string>();
  const batchDetailExtraIds = new Set<string>();
  let inserted = 0;
  let updated = 0;

  for (const item of normalized) {
    const id = String(item.id);
    const prev = existingMap.get(id);
    const manualFields = manualFieldsMap.get(id) ?? new Set<string>();
    const effectiveItem = applyCatalogAnimeMediaResolution(
      item,
      prev,
      manualFields,
    );
    if (prev && recordsEqual(effectiveItem, prev, animeFields)) {
      continue;
    }
    if (prev) {
      updated += 1;
    } else {
      inserted += 1;
    }
    batchAnimeIds.add(id);
    for (const sourceRow of [effectiveItem, prev]) {
      if (!sourceRow) continue;
      const aniId =
        typeof sourceRow.anilistId === "number" && sourceRow.anilistId > 0
          ? sourceRow.anilistId
          : null;
      const malId =
        typeof sourceRow.malId === "number" && sourceRow.malId > 0
          ? sourceRow.malId
          : null;
      const kitsuId =
        typeof sourceRow.kitsuId === "number" && sourceRow.kitsuId > 0
          ? sourceRow.kitsuId
          : null;
      if (aniId !== null) batchDetailExtraIds.add(String(aniId));
      if (malId !== null) batchDetailExtraIds.add(`mal-${malId}`);
      if (kitsuId !== null) batchDetailExtraIds.add(`kitsu-${kitsuId}`);
    }
    itemsToUpsert.push(effectiveItem);
  }

  const statements: InStatement[] = [];
  if (itemsToUpsert.length > 0) {
    const conflictCleanup =
      await prepareCatalogAnimeExternalIdConflictCleanupStatements(
        itemsToUpsert,
        params.tursoOpts,
      );
    for (const affectedId of conflictCleanup.affectedAnimeIds) {
      batchAnimeIds.add(affectedId);
    }
    statements.push(...conflictCleanup.statements);
    for (const effectiveItem of itemsToUpsert) {
      statements.push(buildCatalogAnimeUpsertStatement(effectiveItem, animeFields));
    }
  }

  return {
    fetchedCount: neonRows.length,
    statements,
    inserted,
    updated,
    changedAnimeIds: Array.from(batchAnimeIds),
    detailExtraIds: Array.from(batchDetailExtraIds),
    animeDomainChanged: statements.length > 0,
  };
}

/**
 * Sincronizador incremental, idempotente, reconciliável e retomável (Neon -> Turso).
 * Permanece DESABILITADO por padrão até ser explicitamente habilitado
 * (`TURSO_CATALOG_SYNC_ENABLED`, ou aliases legados `HIKARI_CATALOG_WRITE_SYNC` /
 * `HIKARI_ENABLE_TURSO_SYNC`, respeitando precedência):
 * retorna imediatamente com `blocked: true` e zero consultas ao Neon.
 */
export async function syncCatalogNeonToTurso(
  rawOptions?: TursoSyncOptions,
): Promise<TursoSyncRunResult> {
  const conservativePresetApplied = rawOptions?.preset === "conservative_initial";
  const options: TursoSyncOptions | undefined = conservativePresetApplied
    ? getTursoConservativeInitialSyncOptions(rawOptions)
    : rawOptions;

  const now = options?.now ?? (() => Date.now());
  const startedAt = new Date(now()).toISOString();
  const entitiesMap = createEmptyEntitiesMap();

  const requestedProfile = (
    options as { connectionProfile?: string } | undefined
  )?.connectionProfile;
  if (requestedProfile === "staging") {
    return {
      ok: false,
      blocked: true,
      reason: "staging_profile_forbidden",
      lockAcquired: false,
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
      nextResumeEntity: null,
      conservativePresetApplied,
      entities: entitiesMap,
      errors: [
        "Sincronização normal Neon -> Turso não pode utilizar o perfil STAGING; apenas o catálogo de produção é permitido.",
      ],
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  }

  const canBypassFlagForUnitTest =
    options?.allowExecutionForTest === true && Boolean(options?.neonSql);

  if (!canBypassFlagForUnitTest && !isTursoCatalogSyncEnabled(options?.envOverride)) {
    return {
      ok: false,
      blocked: true,
      reason: "sync_disabled",
      lockAcquired: false,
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
      nextResumeEntity: null,
      conservativePresetApplied,
      entities: entitiesMap,
      errors: [
        "Sincronização Neon -> Turso desabilitada: defina TURSO_CATALOG_SYNC_ENABLED=true (precedência: TURSO_CATALOG_SYNC_ENABLED > HIKARI_CATALOG_WRITE_SYNC > HIKARI_ENABLE_TURSO_SYNC).",
      ],
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  }

  const requestedEntities =
    options?.entities && options.entities.length > 0
      ? options.entities
      : [...TURSO_SYNC_ENTITY_ORDER];
  const needsCatalogPrimary = requestedEntities.some((entity) =>
    TURSO_CATALOG_PRIMARY_SYNC_ENTITIES.has(entity),
  );
  const needsEpisodeDb = requestedEntities.some(
    (entity) => !TURSO_CATALOG_PRIMARY_SYNC_ENTITIES.has(entity),
  );
  const usePrimarySplitForSync = shouldUsePrimaryCatalogSync({
    clientOverride: options?.clientOverride,
    catalogClientOverride: options?.catalogClientOverride,
    episodesClientOverride: options?.episodesClientOverride,
    envOverride: options?.envOverride,
  });
  const useEpisodesSplitForSync = shouldUseEpisodesSplitSync({
    clientOverride: options?.clientOverride,
    catalogClientOverride: options?.catalogClientOverride,
    episodesClientOverride: options?.episodesClientOverride,
    envOverride: options?.envOverride,
  });
  const hasCatalogPrimaryClient =
    !needsCatalogPrimary ||
    (usePrimarySplitForSync
      ? Boolean(options?.catalogClientOverride) ||
        isTursoCatalogPrimaryConfigured(options?.envOverride)
      : Boolean(options?.clientOverride) ||
        isTursoCatalogConfigured(options?.envOverride));
  const hasEpisodeClient =
    !needsEpisodeDb ||
    (useEpisodesSplitForSync
      ? Boolean(options?.episodesClientOverride) ||
        isTursoEpisodesConfigured(options?.envOverride)
      : Boolean(options?.clientOverride) ||
        isTursoCatalogConfigured(options?.envOverride));
  const hasTursoClient = hasCatalogPrimaryClient && hasEpisodeClient;
  if (!hasTursoClient) {
    return {
      ok: false,
      blocked: true,
      reason: "turso_unconfigured",
      lockAcquired: false,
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
      nextResumeEntity: null,
      conservativePresetApplied,
      entities: entitiesMap,
      errors: ["Credenciais do Turso não configuradas."],
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  }

  const redis = resolveSyncRedisClient(options?.redisClient);
  if (!redis) {
    return {
      ok: false,
      blocked: true,
      reason: "redis_lock_unavailable",
      lockAcquired: false,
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
      nextResumeEntity: null,
      conservativePresetApplied,
      entities: entitiesMap,
      errors: [
        "Coordenação distribuída no Upstash Redis indisponível; sincronização abortada antes de consultar o Neon.",
      ],
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  }

  const lockTtlSeconds = Math.max(
    5,
    Math.min(options?.lockTtlSeconds ?? TURSO_SYNC_LOCK_TTL_SECONDS, 600),
  );
  const lockRenewThresholdMs = Math.max(
    1,
    options?.lockRenewThresholdMs ?? Math.floor((lockTtlSeconds * 1000) / 3),
  );

  const lockAcquisition = await acquireTursoSyncLock(
    redis,
    lockTtlSeconds,
    lockRenewThresholdMs,
    now(),
  );
  if (!lockAcquisition.acquired || !lockAcquisition.session) {
    const reason = lockAcquisition.reason ?? "lock_already_held";
    return {
      ok: false,
      blocked: true,
      reason,
      lockAcquired: false,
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
      nextResumeEntity: null,
      conservativePresetApplied,
      entities: entitiesMap,
      errors: [
        reason === "lock_already_held"
          ? "Outra sincronização Neon -> Turso já detém o lock distribuído no Redis."
          : "Falha ao adquirir lock distribuído no Upstash Redis.",
      ],
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  }

  const lockSession = lockAcquisition.session;
  const tursoOpts: TursoSyncClientOpts = {
    clientOverride: options?.clientOverride,
    catalogClientOverride: options?.catalogClientOverride,
    episodesClientOverride: options?.episodesClientOverride,
    envOverride: options?.envOverride,
  };
  const errors: string[] = [];
  let batchesProcessed = 0;
  let reconcileBatchesProcessed = 0;
  let inserted = 0;
  let updated = 0;
  let deleted = 0;
  let skipped = 0;
  let failed = 0;
  let transientRetries = 0;
  let nextResumeEntity: TursoSyncEntity | null = null;
  let budgetExhausted = false;

  const changedAnimeIds = new Set<string>(
    (options?.deleteHints?.animeIds ?? [])
      .map((id) => id.trim())
      .filter(Boolean),
  );
  const changedDetailExtraIds = new Set<string>();
  let animeDomainChanged = false;
  let episodeDomainChanged = false;
  let cacheInvalidationReport: TursoSyncCacheInvalidationReport | undefined;

  const invalidateCommittedTursoCachesIfNeeded = async (): Promise<void> => {
    if (cacheInvalidationReport || inserted + updated + deleted <= 0) {
      return;
    }
    const changedAnimeIdsList = Array.from(changedAnimeIds);
    const changedDetailExtraIdsList = Array.from(changedDetailExtraIds);
    cacheInvalidationReport = await invalidateTursoCachesForSync({
      animeIds: changedAnimeIdsList,
      detailExtraIds: changedDetailExtraIdsList,
      animeDomainChanged,
      episodeDomainChanged,
      deletedCount: deleted,
      allowExecutionForTest: options?.allowExecutionForTest,
      cacheInvalidationRedisOverride: options?.cacheInvalidationRedisOverride,
      envOverride: options?.envOverride,
    });
    if (
      !cacheInvalidationReport.ok &&
      (!options?.allowExecutionForTest ||
        Boolean(options?.cacheInvalidationRedisOverride))
    ) {
      await markTursoSyncPendingRecovery(redis, {
        trigger: "post_sync_cache_invalidation",
        reason: "cache_invalidation_failed",
        animeIds: changedAnimeIdsList,
        failedDomains: cacheInvalidationReport.failedDomains,
        errors: cacheInvalidationReport.errors,
        nowIso: new Date(now()).toISOString(),
        envOverride: options?.envOverride,
      });
    }
  };

  const buildLockLostResult = async (
    resumeEntity: TursoSyncEntity,
  ): Promise<TursoSyncRunResult> => {
    await invalidateCommittedTursoCachesIfNeeded();
    const changedAnimeIdsList = Array.from(changedAnimeIds);
    return {
      ok: false,
      blocked: false,
      reason: "lock_lost",
      lockAcquired: true,
      lockRenewals: lockSession.renewals,
      lockLost: true,
      batchesProcessed,
      inserted,
      updated,
      deleted,
      skipped,
      failed,
      reconcileBatchesProcessed,
      transientRetries,
      hasMorePending: true,
      nextResumeEntity: resumeEntity,
      conservativePresetApplied,
      ...(changedAnimeIdsList.length > 0
        ? { changedAnimeIds: changedAnimeIdsList }
        : {}),
      ...(cacheInvalidationReport
        ? { cacheInvalidation: cacheInvalidationReport }
        : {}),
      entities: entitiesMap,
      errors,
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  };

  try {
    const activeSearchMode = getConfiguredTursoSearchMode(options?.envOverride);
    if (usePrimarySplitForSync || useEpisodesSplitForSync) {
      if (needsCatalogPrimary) {
        if (usePrimarySplitForSync) {
          const primaryReadiness = await verifyTursoCatalogPrimaryReadiness({
            clientOverride: tursoOpts.catalogClientOverride,
            envOverride: tursoOpts.envOverride,
            searchModeOverride: activeSearchMode,
          });
          if (!primaryReadiness.ready) {
            throw new Error(
              `Schema do hikari-catalog não está pronto para sincronização: ${primaryReadiness.errorMessage ?? `missingTables=${primaryReadiness.missingTables.join(",")}`}`,
            );
          }
        } else {
          await ensureTursoCatalogSchema({
            clientOverride: tursoOpts.clientOverride,
            envOverride: tursoOpts.envOverride,
            maxVersion: getRequiredTursoSchemaVersion(activeSearchMode),
          });
        }
      }
      if (needsEpisodeDb) {
        if (useEpisodesSplitForSync) {
          const episodesReadiness = await verifyTursoEpisodesReadiness({
            clientOverride: tursoOpts.episodesClientOverride,
            envOverride: tursoOpts.envOverride,
          });
          if (!episodesReadiness.ready) {
            throw new Error(
              `Schema do hikari-episodes não está pronto para sincronização: ${episodesReadiness.errorMessage ?? `missingTables=${episodesReadiness.missingTables.join(",")}`}`,
            );
          }
        } else {
          await ensureTursoCatalogSchema({
            clientOverride: tursoOpts.clientOverride,
            envOverride: tursoOpts.envOverride,
            maxVersion: getRequiredTursoSchemaVersion(activeSearchMode),
          });
        }
      }
    } else {
      await ensureTursoCatalogSchema({
        ...tursoOpts,
        maxVersion: getRequiredTursoSchemaVersion(activeSearchMode),
      });
    }
    const neonSql = options?.neonSql ?? (await getHikariAdminSql());

    const batchSize = Math.max(
      1,
      Math.min(
        options?.batchSize ?? TURSO_SYNC_DEFAULT_BATCH_SIZE,
        TURSO_SYNC_MAX_BATCH_SIZE,
      ),
    );
    const reconcileBatchSize = Math.max(
      1,
      Math.min(
        options?.reconcileBatchSize ?? batchSize,
        TURSO_SYNC_MAX_BATCH_SIZE,
      ),
    );
    const maxBatches = Math.max(1, options?.maxBatches ?? 500);
    const reconcileMaxBatchesPerEntity = Math.max(
      1,
      Math.min(options?.reconcileMaxBatchesPerEntity ?? 20, 500),
    );
    const enableReconcileUpdates = options?.reconcileUpdates !== false;
    const enableReconcileDeletes = options?.reconcileDeletes !== false;
    const startEpochMs = now();
    const maxDurationMs = Math.max(100, options?.maxDurationMs ?? 45_000);
    const maxTransientRetries = Math.max(
      0,
      Math.min(options?.maxTransientRetries ?? 2, 5),
    );
    const retryBackoffMs = Math.max(
      0,
      Math.min(options?.retryBackoffMs ?? 250, 5_000),
    );
    const targetEntities =
      options?.entities && options.entities.length > 0
        ? options.entities
        : [...TURSO_SYNC_ENTITY_ORDER];

    let totalBatchesThisRun = 0;
    const fullScannedInPhase1 = new Set<TursoSyncEntity>();

    const recordChangedBatch = (meta: {
      changedAnimeIds?: string[];
      detailExtraIds?: string[];
      animeDomainChanged?: boolean;
      episodeDomainChanged?: boolean;
    }) => {
      for (const id of meta.changedAnimeIds ?? []) {
        const clean = id.trim();
        if (clean) changedAnimeIds.add(clean);
      }
      for (const extraId of meta.detailExtraIds ?? []) {
        const clean = extraId.trim();
        if (clean) changedDetailExtraIds.add(clean);
      }
      if (meta.animeDomainChanged) animeDomainChanged = true;
      if (meta.episodeDomainChanged) episodeDomainChanged = true;
    };

    const executeBatchWithLockAndRetry = async <T>(
      entity: TursoSyncEntity,
      runner: () => Promise<T>,
    ): Promise<T> => {
      let attempt = 0;
      while (true) {
        try {
          return await runner();
        } catch (batchErr) {
          if (batchErr instanceof SyncLockLostAbortError) {
            throw batchErr;
          }
          if (attempt < maxTransientRetries && isTransientSyncError(batchErr)) {
            attempt += 1;
            transientRetries += 1;
            if (retryBackoffMs > 0) {
              await new Promise((r) => setTimeout(r, retryBackoffMs * attempt));
            }
            const stillLocked = await ensureLockAliveOrRenew(
              redis,
              lockSession,
              now(),
              { verifyOwnership: true },
            );
            if (!stillLocked) {
              throw new SyncLockLostAbortError(
                `Lock distribuído expirado ou perdido durante retentativa transitória em ${entity}.`,
              );
            }
            continue;
          }
          throw batchErr;
        }
      }
    };

    const targetedAnimeIds = Array.from(
      new Set(
        (options?.deleteHints?.animeIds ?? [])
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    );
    const phase1FetchedCatalogAnimeIds = new Set<string>();

    // =========================================================================
    // FASE 1: Sincronização Incremental por Cursor
    // =========================================================================
    for (const entity of targetEntities) {
      if (failed > 0) {
        break;
      }
      const entityReport = entitiesMap[entity];
      const existingState = options?.resetCursor
        ? null
        : await readEntitySyncState(entity, tursoOpts);

      let cursorTs = existingState?.cursorTs ?? null;
      let cursorId = existingState?.cursorId ?? null;
      const startedFromScratch = cursorTs === null && cursorId === null;
      entityReport.cursorTs = cursorTs;
      entityReport.cursorId = cursorId;

      if (budgetExhausted) {
        entityReport.status = "partial";
        if (!nextResumeEntity) nextResumeEntity = entity;
        continue;
      }

      try {
        while (true) {
          if (
            totalBatchesThisRun >= maxBatches ||
            now() - startEpochMs >= maxDurationMs
          ) {
            budgetExhausted = true;
            entityReport.status = "partial";
            if (!nextResumeEntity) nextResumeEntity = entity;
            break;
          }

          const lockAlive = await ensureLockAliveOrRenew(
            redis,
            lockSession,
            now(),
          );
          if (!lockAlive) {
            entityReport.status = "aborted_lock_lost";
            entityReport.lastError =
              "Lock distribuído expirado ou perdido durante a execução.";
            errors.push(entityReport.lastError);
            return await buildLockLostResult(entity);
          }

          const prepared = await executeBatchWithLockAndRetry(entity, async () => {
            const candidateBatch = await prepareEntityBatch({
              entity,
              neonSql,
              batchSize,
              cursorTs,
              cursorId,
              tursoOpts,
              fallbackIso: startedAt,
            });

            const lockBeforeWrite = await ensureLockAliveOrRenew(
              redis,
              lockSession,
              now(),
              { verifyOwnership: true },
            );
            if (!lockBeforeWrite) {
              throw new SyncLockLostAbortError(
                "Lock distribuído expirado ou perdido antes da gravação no Turso.",
              );
            }

            if (candidateBatch.fetchedCount === 0) {
              const finishIso = new Date(now()).toISOString();
              await runSyncEntityBatch(
                entity,
                [
                  buildSyncStateUpsertStatement({
                    entity,
                    cursorTs,
                    cursorId,
                    status: "completed",
                    startedAt,
                    finishedAt: finishIso,
                    insertedDelta: 0,
                    updatedDelta: 0,
                    skippedDelta: 0,
                    failedDelta: 0,
                    lastError: null,
                    nowIso: finishIso,
                  }),
                ],
                tursoOpts,
              );
              return candidateBatch;
            }

            const reachedEnd = candidateBatch.fetchedCount < batchSize;
            const batchFinishIso = new Date(now()).toISOString();
            const stateStmt = buildSyncStateUpsertStatement({
              entity,
              cursorTs: candidateBatch.nextCursorTs,
              cursorId: candidateBatch.nextCursorId,
              status: reachedEnd ? "completed" : "running",
              startedAt,
              finishedAt: reachedEnd ? batchFinishIso : null,
              insertedDelta: candidateBatch.inserted,
              updatedDelta: candidateBatch.updated,
              skippedDelta: candidateBatch.skipped,
              failedDelta: 0,
              lastError: null,
              nowIso: batchFinishIso,
            });

            await runSyncEntityBatch(
              entity,
              [...candidateBatch.statements, stateStmt],
              tursoOpts,
            );
            return candidateBatch;
          });

          if (entity === "catalog_anime" && prepared.fetchedIds?.length) {
            for (const fetchedId of prepared.fetchedIds) {
              phase1FetchedCatalogAnimeIds.add(fetchedId);
            }
          }

          if (prepared.statements.length > 0) {
            recordChangedBatch(prepared);
          }

          if (prepared.fetchedCount === 0) {
            entityReport.status = "completed";
            if (startedFromScratch) {
              fullScannedInPhase1.add(entity);
            }
            break;
          }

          const reachedEnd = prepared.fetchedCount < batchSize;
          cursorTs = prepared.nextCursorTs;
          cursorId = prepared.nextCursorId;
          entityReport.cursorTs = cursorTs;
          entityReport.cursorId = cursorId;
          entityReport.batchesProcessed += 1;
          entityReport.inserted += prepared.inserted;
          entityReport.updated += prepared.updated;
          entityReport.skipped += prepared.skipped;

          batchesProcessed += 1;
          totalBatchesThisRun += 1;
          inserted += prepared.inserted;
          updated += prepared.updated;
          skipped += prepared.skipped;

          if (reachedEnd) {
            entityReport.status = "completed";
            if (startedFromScratch) {
              fullScannedInPhase1.add(entity);
            }
            break;
          }
        }
      } catch (err) {
        if (err instanceof SyncLockLostAbortError) {
          entityReport.status = "aborted_lock_lost";
          entityReport.lastError = err.message;
          errors.push(err.message);
          return await buildLockLostResult(entity);
        }
        const sanitizedErr = sanitizeSyncError(err, options?.envOverride);
        entityReport.status = "failed";
        entityReport.failed += 1;
        entityReport.lastError = sanitizedErr;
        failed += 1;
        errors.push(`[${entity}] ${sanitizedErr}`);
        if (!nextResumeEntity) nextResumeEntity = entity;

        if (!lockSession.lost) {
          const errIso = new Date(now()).toISOString();
          try {
            await runSyncEntityBatch(
              entity,
              [
                buildSyncStateUpsertStatement({
                  entity,
                  cursorTs,
                  cursorId,
                  status: "failed",
                  startedAt,
                  finishedAt: errIso,
                  insertedDelta: 0,
                  updatedDelta: 0,
                  skippedDelta: 0,
                  failedDelta: 1,
                  lastError: sanitizedErr,
                  nowIso: errIso,
                }),
              ],
              tursoOpts,
            );
          } catch {
            // Não mascara o erro principal se gravação de estado falhar
          }
        }
        break;
      }

      // Sincronização direcionada para animeIds indicados que não entraram na varredura
      // incremental desta execução (ex.: cursor global já adiantado ou timestamp não avançado).
      if (entity === "catalog_anime" && failed === 0 && !budgetExhausted) {
        const remainingTargetedAnimeIds = targetedAnimeIds.filter(
          (id) => !phase1FetchedCatalogAnimeIds.has(id),
        );
        if (remainingTargetedAnimeIds.length > 0) {
          try {
            for (
              let offset = 0;
              offset < remainingTargetedAnimeIds.length;
              offset += batchSize
            ) {
              if (
                totalBatchesThisRun >= maxBatches ||
                now() - startEpochMs >= maxDurationMs
              ) {
                budgetExhausted = true;
                entityReport.status = "partial";
                if (!nextResumeEntity) nextResumeEntity = "catalog_anime";
                break;
              }

              const lockAlive = await ensureLockAliveOrRenew(
                redis,
                lockSession,
                now(),
              );
              if (!lockAlive) {
                entityReport.status = "aborted_lock_lost";
                entityReport.lastError =
                  "Lock distribuído expirado ou perdido durante sincronização direcionada de anime.";
                errors.push(entityReport.lastError);
                return await buildLockLostResult("catalog_anime");
              }

              const chunkIds = remainingTargetedAnimeIds.slice(
                offset,
                offset + batchSize,
              );
              const targeted = await executeBatchWithLockAndRetry(
                "catalog_anime",
                async () => {
                  const candidate = await prepareTargetedAnimeHintsBatch({
                    animeIds: chunkIds,
                    neonSql,
                    tursoOpts,
                    fallbackIso: startedAt,
                  });
                  if (candidate.statements.length === 0) {
                    return candidate;
                  }
                  const lockBeforeWrite = await ensureLockAliveOrRenew(
                    redis,
                    lockSession,
                    now(),
                    { verifyOwnership: true },
                  );
                  if (!lockBeforeWrite) {
                    throw new SyncLockLostAbortError(
                      "Lock distribuído perdido antes de gravar anime direcionado no Turso.",
                    );
                  }
                  await runSyncEntityBatch(
                    "catalog_anime",
                    candidate.statements,
                    tursoOpts,
                  );
                  return candidate;
                },
              );

              if (targeted.statements.length > 0) {
                recordChangedBatch(targeted);
                entityReport.batchesProcessed += 1;
                entityReport.inserted += targeted.inserted;
                entityReport.updated += targeted.updated;
                batchesProcessed += 1;
                totalBatchesThisRun += 1;
                inserted += targeted.inserted;
                updated += targeted.updated;
              }
            }
          } catch (err) {
            if (err instanceof SyncLockLostAbortError) {
              entityReport.status = "aborted_lock_lost";
              entityReport.lastError = err.message;
              errors.push(err.message);
              return await buildLockLostResult("catalog_anime");
            }
            const sanitizedErr = sanitizeSyncError(err, options?.envOverride);
            entityReport.status = "failed";
            entityReport.failed += 1;
            entityReport.lastError = sanitizedErr;
            failed += 1;
            errors.push(`[catalog_anime:targeted] ${sanitizedErr}`);
            if (!nextResumeEntity) nextResumeEntity = "catalog_anime";
            break;
          }
        }
      }
    }

    // =========================================================================
    // FASE 2: Reconciliação em Lotes para Atualizações Antigas & Aliases/Fontes
    // =========================================================================
    let hasMoreReconcilePending = false;
    if (enableReconcileUpdates && failed === 0 && !budgetExhausted) {
      for (const entity of targetEntities) {
        if (!TURSO_RECONCILE_SWEEP_ENTITIES.has(entity)) continue;

        const entityReport = entitiesMap[entity];
        const sweepStateKey = getReconcileSweepStateKey(entity);

        if (fullScannedInPhase1.has(entity) && !options?.resetCursor) {
          // Fase 1 acabou de varrer a tabela inteira do início ao fim nesta execução.
          continue;
        }

        if (options?.resetCursor && fullScannedInPhase1.has(entity)) {
          const lockAlive = await ensureLockAliveOrRenew(
            redis,
            lockSession,
            now(),
            { verifyOwnership: true },
          );
          if (!lockAlive) {
            entityReport.status = "aborted_lock_lost";
            entityReport.lastError =
              "Lock distribuído perdido antes de redefinir estado de varredura.";
            errors.push(entityReport.lastError);
            return await buildLockLostResult(entity);
          }
          const finishIso = new Date(now()).toISOString();
          await runSyncEntityBatch(
            entity,
            [
              buildSyncStateUpsertStatement({
                entity: sweepStateKey,
                cursorTs: finishIso,
                cursorId: null,
                status: "completed",
                startedAt,
                finishedAt: finishIso,
                insertedDelta: 0,
                updatedDelta: 0,
                skippedDelta: 0,
                failedDelta: 0,
                lastError: null,
                nowIso: finishIso,
              }),
            ],
            tursoOpts,
          );
          entityReport.reconcileCursor = null;
          continue;
        }

        const existingSweepState = options?.resetCursor
          ? null
          : await readEntitySyncState(sweepStateKey, tursoOpts);
        let sweepCursor = existingSweepState?.cursorId ?? null;
        entityReport.reconcileCursor = sweepCursor;
        let entitySweepBatches = 0;

        if (budgetExhausted) {
          hasMoreReconcilePending = true;
          entityReport.status = "partial";
          if (!nextResumeEntity) nextResumeEntity = entity;
          continue;
        }

        try {
          while (true) {
            if (
              totalBatchesThisRun >= maxBatches ||
              now() - startEpochMs >= maxDurationMs
            ) {
              budgetExhausted = true;
              hasMoreReconcilePending = true;
              entityReport.status = "partial";
              if (!nextResumeEntity) nextResumeEntity = entity;
              break;
            }
            if (entitySweepBatches >= reconcileMaxBatchesPerEntity) {
              hasMoreReconcilePending = true;
              entityReport.status = "partial";
              if (!nextResumeEntity) nextResumeEntity = entity;
              break;
            }

            const lockAlive = await ensureLockAliveOrRenew(
              redis,
              lockSession,
              now(),
            );
            if (!lockAlive) {
              entityReport.status = "aborted_lock_lost";
              entityReport.lastError =
                "Lock distribuído expirado ou perdido durante reconciliação de atualizações.";
              errors.push(entityReport.lastError);
              return await buildLockLostResult(entity);
            }

            const preparedSweep = await executeBatchWithLockAndRetry(
              entity,
              async () => {
                const candidate = await prepareReconcileSweepBatch({
                  entity,
                  neonSql,
                  batchSize: reconcileBatchSize,
                  sweepCursor,
                  tursoOpts,
                  fallbackIso: startedAt,
                });

                const lockBeforeWrite = await ensureLockAliveOrRenew(
                  redis,
                  lockSession,
                  now(),
                  { verifyOwnership: true },
                );
                if (!lockBeforeWrite) {
                  throw new SyncLockLostAbortError(
                    "Lock distribuído perdido antes de gravar reconciliação de atualizações no Turso.",
                  );
                }

                const reachedEnd =
                  candidate.fetchedCount === 0 ||
                  candidate.fetchedCount < reconcileBatchSize;
                const finishIso = new Date(now()).toISOString();
                const shouldPersistState =
                  candidate.statements.length > 0 ||
                  !reachedEnd ||
                  sweepCursor !== null ||
                  Boolean(options?.resetCursor);

                if (shouldPersistState) {
                  const stateStmt = buildSyncStateUpsertStatement({
                    entity: sweepStateKey,
                    cursorTs: reachedEnd ? finishIso : existingSweepState?.cursorTs ?? null,
                    cursorId: candidate.nextSweepCursor,
                    status: reachedEnd ? "completed" : "partial",
                    startedAt,
                    finishedAt: reachedEnd ? finishIso : null,
                    insertedDelta: candidate.inserted,
                    updatedDelta: candidate.updated,
                    skippedDelta: 0,
                    failedDelta: 0,
                    lastError: null,
                    nowIso: finishIso,
                  });
                  await runSyncEntityBatch(
                    entity,
                    [...candidate.statements, stateStmt],
                    tursoOpts,
                  );
                }
                return candidate;
              },
            );

            if (preparedSweep.statements.length > 0) {
              recordChangedBatch(preparedSweep);
            }

            sweepCursor = preparedSweep.nextSweepCursor;
            entityReport.reconcileCursor = sweepCursor;
            entitySweepBatches += 1;
            entityReport.reconcileBatchesProcessed =
              (entityReport.reconcileBatchesProcessed ?? 0) + 1;
            entityReport.inserted += preparedSweep.inserted;
            entityReport.updated += preparedSweep.updated;

            reconcileBatchesProcessed += 1;
            batchesProcessed += 1;
            totalBatchesThisRun += 1;
            inserted += preparedSweep.inserted;
            updated += preparedSweep.updated;

            if (
              preparedSweep.fetchedCount === 0 ||
              preparedSweep.fetchedCount < reconcileBatchSize ||
              sweepCursor === null
            ) {
              break;
            }
          }
        } catch (err) {
          if (err instanceof SyncLockLostAbortError) {
            entityReport.status = "aborted_lock_lost";
            entityReport.lastError = err.message;
            errors.push(err.message);
            return await buildLockLostResult(entity);
          }
          const sanitizedErr = sanitizeSyncError(err, options?.envOverride);
          entityReport.status = "failed";
          entityReport.failed += 1;
          entityReport.lastError = sanitizedErr;
          failed += 1;
          errors.push(`[${entity}:reconcile] ${sanitizedErr}`);
          if (!nextResumeEntity) nextResumeEntity = entity;

          if (!lockSession.lost) {
            const errIso = new Date(now()).toISOString();
            try {
              await runSyncEntityBatch(
                entity,
                [
                  buildSyncStateUpsertStatement({
                    entity: sweepStateKey,
                    cursorTs: existingSweepState?.cursorTs ?? null,
                    cursorId: sweepCursor,
                    status: "failed",
                    startedAt,
                    finishedAt: errIso,
                    insertedDelta: 0,
                    updatedDelta: 0,
                    skippedDelta: 0,
                    failedDelta: 1,
                    lastError: sanitizedErr,
                    nowIso: errIso,
                  }),
                ],
                tursoOpts,
              );
            } catch {
              // ignore state write failure
            }
          }
          break;
        }
      }
    }

    // =========================================================================
    // FASE 3: Propagação Segura de Exclusões + Paridade de Campos (Ordem Inversa FK)
    // =========================================================================
    if (enableReconcileDeletes && failed === 0 && !budgetExhausted) {
      const targetSet = new Set(targetEntities);
      const deleteOrder = TURSO_RECONCILE_DELETE_ORDER.filter((e) =>
        targetSet.has(e),
      );

      for (const entity of deleteOrder) {
        const entityReport = entitiesMap[entity];
        const deleteStateKey = getReconcileDeleteStateKey(entity);
        const existingDeleteState = options?.resetCursor
          ? null
          : await readEntitySyncState(deleteStateKey, tursoOpts);
        let deleteCursor = existingDeleteState?.cursorId ?? null;
        entityReport.deleteCursor = deleteCursor;
        let entityDeleteBatches = 0;

        if (budgetExhausted) {
          hasMoreReconcilePending = true;
          entityReport.status = "partial";
          if (!nextResumeEntity) nextResumeEntity = entity;
          continue;
        }

        try {
          while (true) {
            if (
              totalBatchesThisRun >= maxBatches ||
              now() - startEpochMs >= maxDurationMs
            ) {
              budgetExhausted = true;
              hasMoreReconcilePending = true;
              entityReport.status = "partial";
              if (!nextResumeEntity) nextResumeEntity = entity;
              break;
            }
            if (entityDeleteBatches >= reconcileMaxBatchesPerEntity) {
              hasMoreReconcilePending = true;
              entityReport.status = "partial";
              if (!nextResumeEntity) nextResumeEntity = entity;
              break;
            }

            const lockAlive = await ensureLockAliveOrRenew(
              redis,
              lockSession,
              now(),
            );
            if (!lockAlive) {
              entityReport.status = "aborted_lock_lost";
              entityReport.lastError =
                "Lock distribuído expirado ou perdido durante reconciliação de exclusões.";
              errors.push(entityReport.lastError);
              return await buildLockLostResult(entity);
            }

            const preparedDelete = await executeBatchWithLockAndRetry(
              entity,
              async () => {
                const candidate = await prepareReconcileDeleteBatch({
                  entity,
                  neonSql,
                  batchSize: reconcileBatchSize,
                  deleteCursor,
                  tursoOpts,
                  fallbackIso: startedAt,
                });

                const lockBeforeWrite = await ensureLockAliveOrRenew(
                  redis,
                  lockSession,
                  now(),
                  { verifyOwnership: true },
                );
                if (!lockBeforeWrite) {
                  throw new SyncLockLostAbortError(
                    "Lock distribuído perdido antes de gravar exclusões no Turso.",
                  );
                }

                const reachedEnd =
                  candidate.tursoScannedCount === 0 ||
                  candidate.tursoScannedCount < reconcileBatchSize;
                const finishIso = new Date(now()).toISOString();
                const shouldPersistState =
                  candidate.statements.length > 0 ||
                  !reachedEnd ||
                  deleteCursor !== null ||
                  Boolean(options?.resetCursor);

                if (shouldPersistState) {
                  const stateStmt = buildSyncStateUpsertStatement({
                    entity: deleteStateKey,
                    cursorTs: reachedEnd
                      ? finishIso
                      : existingDeleteState?.cursorTs ?? null,
                    cursorId: candidate.nextDeleteCursor,
                    status: reachedEnd ? "completed" : "partial",
                    startedAt,
                    finishedAt: reachedEnd ? finishIso : null,
                    insertedDelta: 0,
                    updatedDelta: candidate.updated,
                    skippedDelta: 0,
                    failedDelta: 0,
                    lastError: null,
                    nowIso: finishIso,
                  });
                  if (candidate.episodeDeleteStatements?.length) {
                    await runSyncEntityBatch(
                      "catalog_episode",
                      candidate.episodeDeleteStatements,
                      tursoOpts,
                    );
                  }
                  await runSyncEntityBatch(
                    entity,
                    [...candidate.statements, stateStmt],
                    tursoOpts,
                  );
                }
                return candidate;
              },
            );

            if (preparedDelete.statements.length > 0) {
              recordChangedBatch(preparedDelete);
            }

            deleteCursor = preparedDelete.nextDeleteCursor;
            entityReport.deleteCursor = deleteCursor;
            if (preparedDelete.tursoScannedCount > 0 || preparedDelete.deleted > 0) {
              entityDeleteBatches += 1;
              entityReport.reconcileBatchesProcessed =
                (entityReport.reconcileBatchesProcessed ?? 0) + 1;
              reconcileBatchesProcessed += 1;
              batchesProcessed += 1;
              totalBatchesThisRun += 1;
            }
            entityReport.updated += preparedDelete.updated;
            entityReport.deleted += preparedDelete.deleted;
            updated += preparedDelete.updated;
            deleted += preparedDelete.deleted;

            if (
              preparedDelete.tursoScannedCount === 0 ||
              preparedDelete.tursoScannedCount < reconcileBatchSize ||
              deleteCursor === null
            ) {
              break;
            }
          }
        } catch (err) {
          if (err instanceof SyncLockLostAbortError) {
            entityReport.status = "aborted_lock_lost";
            entityReport.lastError = err.message;
            errors.push(err.message);
            return await buildLockLostResult(entity);
          }
          const sanitizedErr = sanitizeSyncError(err, options?.envOverride);
          entityReport.status = "failed";
          entityReport.failed += 1;
          entityReport.lastError = sanitizedErr;
          failed += 1;
          errors.push(`[${entity}:delete_reconcile] ${sanitizedErr}`);
          if (!nextResumeEntity) nextResumeEntity = entity;

          if (!lockSession.lost) {
            const errIso = new Date(now()).toISOString();
            try {
              await runSyncEntityBatch(
                entity,
                [
                  buildSyncStateUpsertStatement({
                    entity: deleteStateKey,
                    cursorTs: existingDeleteState?.cursorTs ?? null,
                    cursorId: deleteCursor,
                    status: "failed",
                    startedAt,
                    finishedAt: errIso,
                    insertedDelta: 0,
                    updatedDelta: 0,
                    skippedDelta: 0,
                    failedDelta: 1,
                    lastError: sanitizedErr,
                    nowIso: errIso,
                  }),
                ],
                tursoOpts,
              );
            } catch {
              // ignore state write failure
            }
          }
          break;
        }
      }
    }

    // =========================================================================
    // FASE 3B: Exclusões direcionadas por hints (episódio/temporada recém-removidos)
    // =========================================================================
    if (
      failed === 0 &&
      !budgetExhausted &&
      ((options?.deleteHints?.episodeIds?.length ?? 0) > 0 ||
        (options?.deleteHints?.seasonRefs?.length ?? 0) > 0)
    ) {
      const lockAlive = await ensureLockAliveOrRenew(
        redis,
        lockSession,
        now(),
      );
      if (!lockAlive) {
        errors.push(
          "Lock distribuído expirado ou perdido antes da reconciliação direcionada de exclusões.",
        );
        return await buildLockLostResult("catalog_episode");
      }

      const targeted = await executeBatchWithLockAndRetry(
        "catalog_episode",
        async () => {
          const candidate = await prepareTargetedDeleteHintsBatch({
            deleteHints: options!.deleteHints!,
            neonSql,
            tursoOpts,
          });
          if (candidate.statements.length === 0) {
            return candidate;
          }
          const lockBeforeWrite = await ensureLockAliveOrRenew(
            redis,
            lockSession,
            now(),
            { verifyOwnership: true },
          );
          if (!lockBeforeWrite) {
            throw new SyncLockLostAbortError(
              "Lock distribuído perdido antes de gravar exclusões direcionadas no Turso.",
            );
          }
          await runSyncEntityBatch(
            "catalog_episode",
            candidate.statements,
            tursoOpts,
          );
          return candidate;
        },
      );

      if (targeted.deleted > 0) {
        deleted += targeted.deleted;
        entitiesMap.catalog_episode.deleted += targeted.deleted;
        recordChangedBatch(targeted);
      }
    }

    const hasMorePending =
      budgetExhausted || hasMoreReconcilePending || failed > 0;
    const changedAnimeIdsList = Array.from(changedAnimeIds);

    await invalidateCommittedTursoCachesIfNeeded();

    const shouldSyncPublicRead =
      options?.syncPublicReadProjections === true ||
      options?.publicReadClientOverride !== undefined;
    if (shouldSyncPublicRead) {
      const publicReadMissingOrDisabled =
        options?.publicReadClientOverride === null ||
        (options?.publicReadClientOverride === undefined &&
          !isTursoPublicReadConfigured(options?.envOverride));
      const hasCommittedChanges =
        inserted + updated + deleted > 0 || changedAnimeIdsList.length > 0;
      if (publicReadMissingOrDisabled || hasCommittedChanges) {
        try {
          const {
            reconcilePublicReadProjections,
            refreshPublicReadProjectionsForIds,
          } = await import("@/lib/turso-public-read.server");
          const publicReadOpts = {
            catalogClientOverride: options?.catalogClientOverride,
            episodesClientOverride: options?.episodesClientOverride,
            publicReadClientOverride: options?.publicReadClientOverride,
            envOverride: options?.envOverride,
          };
          if (publicReadMissingOrDisabled) {
            await refreshPublicReadProjectionsForIds({}, publicReadOpts);
          } else {
            const aliasChanged =
              entitiesMap.catalog_anime_id_alias.inserted +
                entitiesMap.catalog_anime_id_alias.updated +
                entitiesMap.catalog_anime_id_alias.deleted >
              0;
            if (aliasChanged) {
              await reconcilePublicReadProjections(publicReadOpts);
            } else {
              await refreshPublicReadProjectionsForIds(
                {
                  animeIds: changedAnimeIdsList,
                  episodeIds: options?.deleteHints?.episodeIds,
                },
                publicReadOpts,
              );
            }
          }
        } catch (projErr) {
          const sanitizedProjErr = sanitizeSyncError(
            projErr,
            options?.envOverride,
          );
          failed += 1;
          errors.push(`[hikari-public-read] ${sanitizedProjErr}`);
        }
      }
    }

    const finalHasMorePending =
      hasMorePending || failed > 0;

    return {
      ok: errors.length === 0 && failed === 0 && !lockSession.lost,
      blocked: false,
      lockAcquired: true,
      lockRenewals: lockSession.renewals,
      lockLost: lockSession.lost,
      batchesProcessed,
      inserted,
      updated,
      deleted,
      skipped,
      failed,
      reconcileBatchesProcessed,
      transientRetries,
      hasMorePending: finalHasMorePending,
      ...(budgetExhausted || hasMoreReconcilePending
        ? {
            pauseRecommendedMs:
              TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG
                .recommendedPauseBetweenRunsMs,
          }
        : {}),
      nextResumeEntity,
      conservativePresetApplied,
      ...(changedAnimeIdsList.length > 0
        ? { changedAnimeIds: changedAnimeIdsList }
        : {}),
      ...(cacheInvalidationReport
        ? { cacheInvalidation: cacheInvalidationReport }
        : {}),
      entities: entitiesMap,
      errors,
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  } catch (err) {
    if (err instanceof SyncLockLostAbortError) {
      errors.push(err.message);
      return await buildLockLostResult("catalog_episode");
    }
    await invalidateCommittedTursoCachesIfNeeded();
    const changedAnimeIdsList = Array.from(changedAnimeIds);
    const sanitized = sanitizeSyncError(err, options?.envOverride);
    errors.push(sanitized);
    emitTursoSyncLog(
      "error",
      "turso_sync_execution_failed",
      {
        error: sanitized,
        batchesProcessed,
        inserted,
        updated,
        deleted,
        failed: Math.max(failed, 1),
      },
      options?.envOverride,
    );
    return {
      ok: false,
      blocked: false,
      lockAcquired: true,
      lockRenewals: lockSession.renewals,
      lockLost: lockSession.lost,
      batchesProcessed,
      inserted,
      updated,
      deleted,
      skipped,
      failed: Math.max(failed, 1),
      reconcileBatchesProcessed,
      transientRetries,
      hasMorePending: true,
      nextResumeEntity,
      conservativePresetApplied,
      ...(changedAnimeIdsList.length > 0
        ? { changedAnimeIds: changedAnimeIdsList }
        : {}),
      ...(cacheInvalidationReport
        ? { cacheInvalidation: cacheInvalidationReport }
        : {}),
      entities: entitiesMap,
      errors,
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  } finally {
    await releaseTursoSyncLock(redis, lockSession);
  }
}

const TANSTACK_SYNC_EVENT_STORAGE_KEY = Symbol.for(
  "tanstack-start:event-storage",
);

type SyncWaitUntilFn = (promise: Promise<unknown>) => void;

interface RuntimeRequestWithSyncWaitUntil {
  waitUntil?: SyncWaitUntilFn;
  runtime?: {
    vercel?: {
      context?: {
        waitUntil?: SyncWaitUntilFn;
      };
    };
  };
}

function resolveRequestWaitUntil(
  explicitRequest?: Request,
  explicitWaitUntil?: SyncWaitUntilFn,
): SyncWaitUntilFn | undefined {
  if (typeof explicitWaitUntil === "function") {
    return explicitWaitUntil;
  }
  try {
    const directReq = explicitRequest as unknown as
      | RuntimeRequestWithSyncWaitUntil
      | undefined;
    if (typeof directReq?.runtime?.vercel?.context?.waitUntil === "function") {
      return directReq.runtime.vercel.context.waitUntil.bind(
        directReq.runtime.vercel.context,
      );
    }
    if (typeof directReq?.waitUntil === "function") {
      return directReq.waitUntil.bind(directReq);
    }
    const storage = (
      globalThis as Record<
        symbol,
        | {
            getStore?: () =>
              | { request?: RuntimeRequestWithSyncWaitUntil }
              | undefined;
          }
        | undefined
      >
    )[TANSTACK_SYNC_EVENT_STORAGE_KEY];
    const storedReq = storage?.getStore?.()?.request;
    if (typeof storedReq?.runtime?.vercel?.context?.waitUntil === "function") {
      return storedReq.runtime.vercel.context.waitUntil.bind(
        storedReq.runtime.vercel.context,
      );
    }
    if (typeof storedReq?.waitUntil === "function") {
      return storedReq.waitUntil.bind(storedReq);
    }
  } catch {
    // ignore runtime context inspection failures
  }
  return undefined;
}

export interface TriggerReliableTursoSyncParams {
  trigger: string;
  request?: Request;
  waitUntil?: SyncWaitUntilFn;
  animeIds?: Array<string | undefined | null>;
  episodeIds?: Array<string | undefined | null>;
  deletedEpisodeIds?: Array<string | undefined | null>;
  deletedSeasonRefs?: Array<{ animeId: string; seasonNumber: number }>;
  syncOptions?: TursoSyncOptions;
  runSync?: (opts?: TursoSyncOptions) => Promise<TursoSyncRunResult>;
  noWaitUntilTimeoutMs?: number;
}

export interface TriggerReliableTursoSyncResult {
  triggered: boolean;
  skipped?: boolean;
  mode: "disabled" | "waitUntil" | "awaited" | "timeout_recovery";
  synced?: boolean;
  tursoSynced?: boolean;
  confirmed?: boolean;
  cacheInvalidated?: boolean;
  syncEnabled?: boolean;
  readSource?: CatalogReadSource;
  staleReadRisk?: boolean;
  reason?: string;
  result?: TursoSyncRunResult;
  recoveryPending?: boolean;
  pendingPromise?: Promise<TursoSyncRunResult>;
}

export async function triggerReliableTursoCatalogSync(
  params: TriggerReliableTursoSyncParams,
): Promise<TriggerReliableTursoSyncResult> {
  const canBypassFlag =
    params.syncOptions?.allowExecutionForTest === true &&
    Boolean(params.syncOptions?.neonSql);
  const flagEnabled = isTursoCatalogSyncEnabled(params.syncOptions?.envOverride);
  const enabled = canBypassFlag || Boolean(params.runSync) || flagEnabled;
  const readSource = getConfiguredCatalogReadSource(
    params.syncOptions?.envOverride,
  );

  if (!enabled) {
    return {
      triggered: false,
      skipped: true,
      mode: "disabled",
      synced: false,
      tursoSynced: false,
      confirmed: false,
      cacheInvalidated: false,
      syncEnabled: false,
      readSource,
      staleReadRisk: readSource === "turso",
      recoveryPending: false,
      reason: "sync_disabled",
    };
  }

  const animeIds = appendUniqueLimitedStrings(undefined, params.animeIds);
  const episodeIds = appendUniqueLimitedStrings(undefined, params.episodeIds);
  const deletedEpisodeIds = appendUniqueLimitedStrings(
    undefined,
    params.deletedEpisodeIds,
  );
  const deletedSeasonRefs = mergeSeasonRefsLimited(
    undefined,
    params.deletedSeasonRefs,
  );

  const redis = resolveSyncRedisClient(params.syncOptions?.redisClient);
  const deleteHints: TursoSyncDeleteHints | undefined =
    deletedEpisodeIds.length > 0 ||
    deletedSeasonRefs.length > 0 ||
    animeIds.length > 0
      ? {
          ...(animeIds.length > 0 ? { animeIds } : {}),
          ...(deletedEpisodeIds.length > 0 ? { episodeIds: deletedEpisodeIds } : {}),
          ...(deletedSeasonRefs.length > 0
            ? { seasonRefs: deletedSeasonRefs }
            : {}),
        }
      : params.syncOptions?.deleteHints;

  const effectiveSyncOptions: TursoSyncOptions = {
    ...params.syncOptions,
    ...(deletedEpisodeIds.length > 0 || deletedSeasonRefs.length > 0
      ? { reconcileDeletes: params.syncOptions?.reconcileDeletes ?? true }
      : {}),
    ...(deleteHints ? { deleteHints } : {}),
  };

  const executeAndInspect = async (baseline?: {
    baselineMarkerId?: string;
    baselineSeq?: number;
    runStartedAtIso?: string;
  }): Promise<TursoSyncRunResult> => {
    const syncRunner = params.runSync ?? syncCatalogNeonToTurso;
    const nowIso = baseline?.runStartedAtIso ?? new Date().toISOString();
    const runStartSeq = baseline?.baselineSeq ?? pendingRecoverySeqCounter;
    try {
      const result = await syncRunner(effectiveSyncOptions);

      if (result.blocked) {
        const blockReason = result.reason ?? "blocked";
        emitTursoSyncLog(
          blockReason === "lock_already_held" ? "warn" : "error",
          "turso_sync_trigger_blocked",
          {
            trigger: params.trigger,
            ok: false,
            blocked: true,
            reason: blockReason,
            animeIds,
            episodeIds,
            deletedEpisodeIds,
            errors: result.errors,
          },
          params.syncOptions?.envOverride,
        );
        await markTursoSyncPendingRecovery(redis, {
          trigger: params.trigger,
          reason: blockReason,
          animeIds,
          episodeIds,
          deletedEpisodeIds,
          deletedSeasonRefs,
          errors: result.errors,
          nowIso: new Date().toISOString(),
          envOverride: params.syncOptions?.envOverride,
        });
        return result;
      }

      if (
        !result.ok ||
        result.hasMorePending ||
        result.cacheInvalidation?.ok === false
      ) {
        const failureReason = !result.ok
          ? result.reason ?? "sync_failed"
          : result.cacheInvalidation?.ok === false
            ? "cache_invalidation_failed"
            : "partial_sync";
        emitTursoSyncLog(
          !result.ok || result.cacheInvalidation?.ok === false
            ? "error"
            : "warn",
          "turso_sync_trigger_incomplete",
          {
            trigger: params.trigger,
            ok: result.ok,
            blocked: result.blocked,
            reason: failureReason,
            hasMorePending: Boolean(result.hasMorePending),
            failed: result.failed,
            failedDomains: result.cacheInvalidation?.failedDomains ?? [],
            errors: result.errors,
            animeIds,
          },
          params.syncOptions?.envOverride,
        );
        await markTursoSyncPendingRecovery(redis, {
          trigger: params.trigger,
          reason: failureReason,
          animeIds: [...animeIds, ...(result.changedAnimeIds ?? [])],
          episodeIds,
          deletedEpisodeIds,
          deletedSeasonRefs,
          failedDomains: result.cacheInvalidation?.failedDomains,
          errors: [
            ...result.errors,
            ...(result.cacheInvalidation?.errors ?? []),
          ],
          nowIso: new Date().toISOString(),
          envOverride: params.syncOptions?.envOverride,
        });
        return result;
      }

      await clearTursoSyncPendingRecoveryIfUnchanged(
        redis,
        result.startedAt || nowIso,
        {
          baselineMarkerId: baseline?.baselineMarkerId,
          baselineSeq: baseline?.baselineSeq ?? runStartSeq,
        },
      );
      emitTursoSyncLog(
        "info",
        "turso_sync_trigger_completed",
        {
          trigger: params.trigger,
          ok: true,
          blocked: false,
          inserted: result.inserted,
          updated: result.updated,
          deleted: result.deleted,
          changedAnimeIds: result.changedAnimeIds ?? animeIds,
        },
        params.syncOptions?.envOverride,
      );
      return result;
    } catch (err) {
      const sanitizedErr = sanitizeSyncError(
        err,
        params.syncOptions?.envOverride,
      );
      emitTursoSyncLog(
        "error",
        "turso_sync_trigger_exception",
        {
          trigger: params.trigger,
          ok: false,
          blocked: false,
          reason: "unexpected_exception",
          error: sanitizedErr,
          animeIds,
        },
        params.syncOptions?.envOverride,
      );
      await markTursoSyncPendingRecovery(redis, {
        trigger: params.trigger,
        reason: "unexpected_exception",
        animeIds,
        episodeIds,
        deletedEpisodeIds,
        deletedSeasonRefs,
        errors: [sanitizedErr],
        nowIso: new Date().toISOString(),
        envOverride: params.syncOptions?.envOverride,
      });
      return {
        ok: false,
        blocked: false,
        lockAcquired: false,
        lockRenewals: 0,
        lockLost: false,
        batchesProcessed: 0,
        inserted: 0,
        updated: 0,
        deleted: 0,
        skipped: 0,
        failed: 1,
        hasMorePending: true,
        entities: createEmptyEntitiesMap(),
        errors: [sanitizedErr],
        startedAt: nowIso,
        finishedAt: new Date().toISOString(),
      };
    }
  };

  const waitUntilFn = resolveRequestWaitUntil(params.request, params.waitUntil);
  if (waitUntilFn) {
    const scheduledIso = new Date().toISOString();
    const inFlightMarker = await markTursoSyncPendingRecovery(redis, {
      trigger: params.trigger,
      reason: "wait_until_in_flight",
      animeIds,
      episodeIds,
      deletedEpisodeIds,
      deletedSeasonRefs,
      nowIso: scheduledIso,
      envOverride: params.syncOptions?.envOverride,
    });
    const taskPromise = executeAndInspect({
      baselineMarkerId: inFlightMarker?.markerId,
      baselineSeq: inFlightMarker?.seq ?? pendingRecoverySeqCounter,
      runStartedAtIso: scheduledIso,
    });
    try {
      waitUntilFn(taskPromise.then(() => undefined));
      return {
        triggered: true,
        mode: "waitUntil",
        synced: false,
        tursoSynced: false,
        confirmed: false,
        cacheInvalidated: false,
        syncEnabled: true,
        readSource,
        staleReadRisk: readSource === "turso",
        recoveryPending: true,
        reason: "scheduled_async_wait_until",
        pendingPromise: taskPromise,
      };
    } catch (waitErr) {
      emitTursoSyncLog(
        "warn",
        "turso_sync_wait_until_registration_failed",
        {
          trigger: params.trigger,
          error: sanitizeSyncError(waitErr, params.syncOptions?.envOverride),
        },
        params.syncOptions?.envOverride,
      );
      // Continua para execução delimitada com fallback durável
    }
  }

  const timeoutMs = Math.max(
    50,
    Math.min(params.noWaitUntilTimeoutMs ?? 3_000, 15_000),
  );
  const timeoutBaseline: {
    baselineMarkerId?: string;
    baselineSeq?: number;
  } = {};
  let taskSettledCleanly = false;
  const taskPromise = executeAndInspect(timeoutBaseline).then((res) => {
    taskSettledCleanly =
      Boolean(res.ok) &&
      !res.blocked &&
      !res.hasMorePending &&
      res.cacheInvalidation?.ok !== false;
    return res;
  });
  let timerId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const outcome = await Promise.race([
    taskPromise.then((res) => ({ kind: "settled" as const, res })),
    new Promise<{ kind: "timeout" }>((resolve) => {
      timerId = setTimeout(() => {
        timedOut = true;
        resolve({ kind: "timeout" });
      }, timeoutMs);
    }),
  ]);

  if (timerId !== undefined) {
    clearTimeout(timerId);
  }

  if (!timedOut && outcome.kind === "settled") {
    const res = outcome.res;
    const cacheInvalidated = res.cacheInvalidation?.ok !== false;
    const isSynced = Boolean(
      res.ok && !res.blocked && !res.hasMorePending && cacheInvalidated,
    );
    return {
      triggered: true,
      mode: "awaited",
      synced: isSynced,
      tursoSynced: isSynced,
      confirmed: isSynced,
      cacheInvalidated: isSynced && cacheInvalidated,
      syncEnabled: true,
      readSource,
      staleReadRisk: !isSynced && readSource === "turso",
      reason: res.reason,
      result: res,
      recoveryPending: !isSynced,
    };
  }

  emitTursoSyncLog(
    "warn",
    "turso_sync_trigger_bounded_timeout",
    {
      trigger: params.trigger,
      timeoutMs,
      animeIds,
      deletedEpisodeIds,
    },
    params.syncOptions?.envOverride,
  );
  const timeoutIso = new Date().toISOString();
  const timeoutMarker = await markTursoSyncPendingRecovery(redis, {
    trigger: params.trigger,
    reason: "sync_bounded_timeout",
    animeIds,
    episodeIds,
    deletedEpisodeIds,
    deletedSeasonRefs,
    nowIso: timeoutIso,
    envOverride: params.syncOptions?.envOverride,
  });
  if (timeoutMarker?.markerId) {
    timeoutBaseline.baselineMarkerId = timeoutMarker.markerId;
  }
  if (typeof timeoutMarker?.seq === "number") {
    timeoutBaseline.baselineSeq = timeoutMarker.seq;
  }
  if (taskSettledCleanly) {
    await clearTursoSyncPendingRecoveryIfUnchanged(redis, timeoutIso, {
      baselineMarkerId: timeoutMarker?.markerId,
      baselineSeq: timeoutMarker?.seq,
    });
  }
  void taskPromise.catch(() => {});

  return {
    triggered: true,
    mode: "timeout_recovery",
    synced: false,
    tursoSynced: false,
    confirmed: false,
    cacheInvalidated: false,
    syncEnabled: true,
    readSource,
    staleReadRisk: readSource === "turso",
    reason: "sync_bounded_timeout",
    recoveryPending: true,
    pendingPromise: taskPromise,
  };
}

export interface TursoCatalogRecoveryOptions {
  force?: boolean;
  syncOptions?: TursoSyncOptions;
  runSync?: (opts?: TursoSyncOptions) => Promise<TursoSyncRunResult>;
}

export interface TursoCatalogRecoveryResult {
  ok: boolean;
  triggered: boolean;
  blocked?: boolean;
  reason: string;
  neonQueried: boolean;
  pendingMarkerFound: boolean;
  incompleteEntities?: string[];
  result?: TursoSyncRunResult;
}

export async function runTursoCatalogRecoverySync(
  options?: TursoCatalogRecoveryOptions,
): Promise<TursoCatalogRecoveryResult> {
  const canBypassFlag =
    options?.syncOptions?.allowExecutionForTest === true &&
    Boolean(options?.syncOptions?.neonSql);
  const enabled =
    canBypassFlag ||
    Boolean(options?.runSync) ||
    isTursoCatalogSyncEnabled(options?.syncOptions?.envOverride);

  if (!enabled) {
    return {
      ok: true,
      triggered: false,
      reason: "sync_disabled",
      neonQueried: false,
      pendingMarkerFound: false,
    };
  }

  const recoveryUsePrimarySplit = shouldUsePrimaryCatalogSync({
    clientOverride: options?.syncOptions?.clientOverride,
    catalogClientOverride: options?.syncOptions?.catalogClientOverride,
    episodesClientOverride: options?.syncOptions?.episodesClientOverride,
    envOverride: options?.syncOptions?.envOverride,
  });
  const recoveryUseEpisodesSplit = shouldUseEpisodesSplitSync({
    clientOverride: options?.syncOptions?.clientOverride,
    catalogClientOverride: options?.syncOptions?.catalogClientOverride,
    episodesClientOverride: options?.syncOptions?.episodesClientOverride,
    envOverride: options?.syncOptions?.envOverride,
  });
  const hasTursoClient =
    (recoveryUsePrimarySplit
      ? Boolean(options?.syncOptions?.catalogClientOverride) ||
        isTursoCatalogPrimaryConfigured(options?.syncOptions?.envOverride)
      : Boolean(options?.syncOptions?.clientOverride) ||
        isTursoCatalogConfigured(options?.syncOptions?.envOverride)) ||
    (recoveryUseEpisodesSplit
      ? Boolean(options?.syncOptions?.episodesClientOverride) ||
        isTursoEpisodesConfigured(options?.syncOptions?.envOverride)
      : Boolean(options?.syncOptions?.clientOverride) ||
        isTursoCatalogConfigured(options?.syncOptions?.envOverride));
  if (!hasTursoClient) {
    return {
      ok: false,
      triggered: false,
      reason: "turso_unconfigured",
      neonQueried: false,
      pendingMarkerFound: false,
    };
  }

  const redis = resolveSyncRedisClient(options?.syncOptions?.redisClient);
  const pendingMarker = await readTursoSyncPendingRecovery(redis);
  const recoveryBaselineSeq = pendingRecoverySeqCounter;

  const incompleteEntitySet = new Set<string>();
  const collectIncompleteStates = (rows: unknown[]) => {
    for (const row of rows) {
      const r = row as Record<string, unknown>;
      const entity = String(r.entity ?? "");
      const status = String(r.status ?? "");
      const cursorId = normalizeNullableString(r.cursor_id);
      if (
        status === "failed" ||
        status === "running" ||
        status === "partial" ||
        status === "aborted_lock_lost" ||
        ((entity.startsWith("reconcile:") ||
          entity.startsWith("reconcile_delete:")) &&
          cursorId !== null)
      ) {
        incompleteEntitySet.add(entity);
      }
    }
  };
  const checkPrimaryState =
    Boolean(options?.syncOptions?.catalogClientOverride) ||
    (recoveryUsePrimarySplit &&
      isTursoCatalogPrimaryConfigured(options?.syncOptions?.envOverride));
  const checkEpisodesSplitState =
    Boolean(options?.syncOptions?.episodesClientOverride) ||
    (recoveryUseEpisodesSplit &&
      isTursoEpisodesConfigured(options?.syncOptions?.envOverride));
  const checkLegacyState =
    !recoveryUseEpisodesSplit &&
    (Boolean(options?.syncOptions?.clientOverride) ||
      isTursoCatalogConfigured(options?.syncOptions?.envOverride));
  if (checkPrimaryState) {
    try {
      const primaryStateRes = await executeTursoCatalogPrimaryQuery(
        `SELECT "entity", "status", "cursor_id" FROM "turso_sync_state"`,
        [],
        {
          clientOverride: options?.syncOptions?.catalogClientOverride,
          envOverride: options?.syncOptions?.envOverride,
        },
      );
      collectIncompleteStates(primaryStateRes.rows);
    } catch {
      // Tabela ainda não inicializada ou erro transitório; não aborta verificação via marcador Redis
    }
  }
  if (checkEpisodesSplitState) {
    try {
      const episodesStateRes = await executeTursoEpisodesQuery(
        `SELECT "entity", "status", "cursor_id" FROM "turso_sync_state"`,
        [],
        {
          clientOverride: options?.syncOptions?.episodesClientOverride,
          envOverride: options?.syncOptions?.envOverride,
        },
      );
      collectIncompleteStates(episodesStateRes.rows);
    } catch {
      // Tabela ainda não inicializada ou erro transitório; não aborta verificação via marcador Redis
    }
  }
  if (checkLegacyState) {
    try {
      const stateRes = await executeTursoCatalogQuery(
        `SELECT "entity", "status", "cursor_id" FROM "turso_sync_state"`,
        [],
        {
          clientOverride: options?.syncOptions?.clientOverride,
          envOverride: options?.syncOptions?.envOverride,
        },
      );
      collectIncompleteStates(stateRes.rows);
    } catch {
      // Tabela ainda não inicializada ou erro transitório; não aborta verificação via marcador Redis
    }
  }
  const incompleteEntities = Array.from(incompleteEntitySet);

  if (!options?.force && !pendingMarker && incompleteEntities.length === 0) {
    return {
      ok: true,
      triggered: false,
      reason: "idle",
      neonQueried: false,
      pendingMarkerFound: false,
    };
  }

  const deleteHints: TursoSyncDeleteHints | undefined =
    pendingMarker &&
    (pendingMarker.deletedEpisodeIds.length > 0 ||
      (pendingMarker.deletedSeasonRefs?.length ?? 0) > 0 ||
      pendingMarker.animeIds.length > 0)
      ? {
          ...(pendingMarker.animeIds.length > 0
            ? { animeIds: pendingMarker.animeIds }
            : {}),
          ...(pendingMarker.deletedEpisodeIds.length > 0
            ? { episodeIds: pendingMarker.deletedEpisodeIds }
            : {}),
          ...(pendingMarker.deletedSeasonRefs?.length
            ? { seasonRefs: pendingMarker.deletedSeasonRefs }
            : {}),
        }
      : options?.syncOptions?.deleteHints;

  const publicReadSplitEnabled = isTursoPublicReadSplitEnabled(
    options?.syncOptions?.envOverride,
  );
  const shouldSyncPublicReadInRecovery =
    options?.syncOptions?.syncPublicReadProjections ?? publicReadSplitEnabled;

  const recoverySyncOpts: TursoSyncOptions = {
    maxBatches: 100,
    maxDurationMs: 25_000,
    reconcileMaxBatchesPerEntity: 10,
    ...options?.syncOptions,
    ...(shouldSyncPublicReadInRecovery
      ? { syncPublicReadProjections: true }
      : {}),
    ...(deleteHints ? { deleteHints } : {}),
  };

  const syncRunner = options?.runSync ?? syncCatalogNeonToTurso;
  const result = await syncRunner(recoverySyncOpts);

  if (result.blocked) {
    const blockReason = result.reason ?? "blocked";
    emitTursoSyncLog(
      blockReason === "lock_already_held" ? "warn" : "error",
      "turso_sync_recovery_blocked",
      {
        reason: blockReason,
        pendingMarkerReason: pendingMarker?.reason,
        incompleteEntities,
      },
      options?.syncOptions?.envOverride,
    );
    return {
      ok: false,
      triggered: true,
      blocked: true,
      reason: blockReason,
      neonQueried: false,
      pendingMarkerFound: Boolean(pendingMarker),
      incompleteEntities,
      result,
    };
  }

  // Se a falha anterior foi somente na invalidação de cache pós-sync e não houve
  // novas mudanças no banco nesta passada de recuperação, reexecutar invalidação escopada.
  let finalResult = result;
  if (
    result.ok &&
    !result.hasMorePending &&
    pendingMarker?.reason === "cache_invalidation_failed" &&
    !result.cacheInvalidation
  ) {
    const retryInvalidation = await invalidateTursoCachesForSync({
      animeIds: pendingMarker.animeIds,
      animeDomainChanged: true,
      episodeDomainChanged: true,
      allowExecutionForTest: options?.syncOptions?.allowExecutionForTest,
      cacheInvalidationRedisOverride:
        options?.syncOptions?.cacheInvalidationRedisOverride,
      envOverride: options?.syncOptions?.envOverride,
    });
    finalResult = {
      ...result,
      cacheInvalidation: retryInvalidation,
    };
  }

  if (
    shouldSyncPublicReadInRecovery &&
    finalResult.ok &&
    !finalResult.hasMorePending &&
    pendingMarker?.reason === "public_read_projection_sync_failed" &&
    finalResult.inserted + finalResult.updated + finalResult.deleted === 0 &&
    (finalResult.changedAnimeIds?.length ?? 0) === 0
  ) {
    try {
      const { reconcilePublicReadProjections } = await import(
        "@/lib/turso-public-read.server"
      );
      await reconcilePublicReadProjections({
        catalogClientOverride: options?.syncOptions?.catalogClientOverride,
        episodesClientOverride: options?.syncOptions?.episodesClientOverride,
        publicReadClientOverride:
          options?.syncOptions?.publicReadClientOverride,
        envOverride: options?.syncOptions?.envOverride,
      });
    } catch (projErr) {
      const sanitizedProjErr = sanitizeSyncError(
        projErr,
        options?.syncOptions?.envOverride,
      );
      finalResult = {
        ...finalResult,
        ok: false,
        failed: finalResult.failed + 1,
        hasMorePending: true,
        errors: [
          ...finalResult.errors,
          `[hikari-public-read] ${sanitizedProjErr}`,
        ],
      };
    }
  }

  if (
    !finalResult.ok ||
    finalResult.hasMorePending ||
    finalResult.cacheInvalidation?.ok === false
  ) {
    const hasPublicReadError = finalResult.errors.some((e) =>
      e.includes("[hikari-public-read]"),
    );
    const reason = !finalResult.ok
      ? finalResult.reason ??
        (hasPublicReadError
          ? "public_read_projection_sync_failed"
          : "recovery_failed")
      : finalResult.cacheInvalidation?.ok === false
        ? "cache_invalidation_failed"
        : "recovery_partial";
    await markTursoSyncPendingRecovery(redis, {
      trigger: "automatic_recovery",
      reason,
      animeIds: [
        ...(pendingMarker?.animeIds ?? []),
        ...(finalResult.changedAnimeIds ?? []),
      ],
      episodeIds: pendingMarker?.episodeIds,
      deletedEpisodeIds: pendingMarker?.deletedEpisodeIds,
      deletedSeasonRefs: pendingMarker?.deletedSeasonRefs,
      failedDomains: finalResult.cacheInvalidation?.failedDomains,
      errors: [
        ...finalResult.errors,
        ...(finalResult.cacheInvalidation?.errors ?? []),
      ],
      incrementAttempts: true,
      nowIso: new Date().toISOString(),
      envOverride: options?.syncOptions?.envOverride,
    });
    emitTursoSyncLog(
      finalResult.cacheInvalidation?.ok === false || !finalResult.ok
        ? "error"
        : "warn",
      "turso_sync_recovery_incomplete",
      {
        reason,
        hasMorePending: Boolean(finalResult.hasMorePending),
        incompleteEntities,
        errors: finalResult.errors,
      },
      options?.syncOptions?.envOverride,
    );
    return {
      ok: false,
      triggered: true,
      reason,
      neonQueried: true,
      pendingMarkerFound: Boolean(pendingMarker),
      incompleteEntities,
      result: finalResult,
    };
  }

  await clearTursoSyncPendingRecoveryIfUnchanged(redis, finalResult.startedAt, {
    baselineMarkerId: pendingMarker?.markerId,
    baselineSeq: recoveryBaselineSeq,
  });
  emitTursoSyncLog(
    "info",
    "turso_sync_recovery_completed",
    {
      inserted: finalResult.inserted,
      updated: finalResult.updated,
      deleted: finalResult.deleted,
      changedAnimeIds: finalResult.changedAnimeIds ?? [],
    },
    options?.syncOptions?.envOverride,
  );
  return {
    ok: true,
    triggered: true,
    reason: "recovered",
    neonQueried: true,
    pendingMarkerFound: Boolean(pendingMarker),
    incompleteEntities,
    result: finalResult,
  };
}

/**
 * Valida conectividade e primitivas distribuídas (NX, EX, Lua EVAL para renovação e
 * liberação segura por token) do Upstash Redis usando chave temporária isolada e TTL curto.
 * Nunca modifica chaves de cache reais ou locks ativos de produção.
 */
export async function validateUpstashCoordination(options?: {
  redisClient?: TursoSyncRedisLike | null;
  ttlSeconds?: number;
  envOverride?: CatalogFeatureFlagEnv;
}): Promise<UpstashCoordinationValidationResult> {
  const urlPresent = Boolean(
    typeof process !== "undefined" && process.env.UPSTASH_REDIS_REST_URL_INTERNAL?.trim(),
  );
  const tokenPresent = Boolean(
    typeof process !== "undefined" && process.env.UPSTASH_REDIS_REST_TOKEN_INTERNAL?.trim(),
  );
  const redis = resolveSyncRedisClient(options?.redisClient);
  const configured = Boolean(options?.redisClient) || (urlPresent && tokenPresent);
  const limitations: string[] = [];

  if (!redis) {
    return {
      ok: false,
      configured,
      urlPresent,
      tokenPresent,
      connected: false,
      nxSupported: false,
      exSupported: false,
      evalLuaSupported: false,
      lockAcquireVerified: false,
      lockMutualExclusionVerified: false,
      lockRenewWrongTokenRejected: false,
      lockRenewOwnerVerified: false,
      lockReleaseWrongTokenRejected: false,
      lockReleaseOwnerVerified: false,
      probeCleanedUp: false,
      localMemoryFallbackAllowed: false,
      limitations: [
        configured
          ? "Cliente Redis não inicializado ou incompatível."
          : "Variáveis UPSTASH_REDIS_REST_URL_INTERNAL / UPSTASH_REDIS_REST_TOKEN_INTERNAL ausentes no ambiente.",
      ],
    };
  }

  const probeKey = `hikari:validation:turso-lock-probe:${randomUUID()}`;
  const ownerToken = `probe-owner-${randomUUID()}`;
  const intruderToken = `probe-intruder-${randomUUID()}`;
  const ttlSeconds = Math.max(5, Math.min(options?.ttlSeconds ?? 10, 30));

  let connected = false;
  let nxSupported = false;
  let exSupported = false;
  let evalLuaSupported = false;
  let lockAcquireVerified = false;
  let lockMutualExclusionVerified = false;
  let lockRenewWrongTokenRejected = false;
  let lockRenewOwnerVerified = false;
  let lockReleaseWrongTokenRejected = false;
  let lockReleaseOwnerVerified = false;
  let probeCleanedUp = false;
  let errorMsg: string | undefined;

  try {
    const acquired = await redis.set(probeKey, ownerToken, {
      nx: true,
      ex: ttlSeconds,
    });
    connected = true;
    lockAcquireVerified = Boolean(acquired);
    nxSupported = lockAcquireVerified;
    exSupported = lockAcquireVerified;

    if (!lockAcquireVerified) {
      limitations.push("SET NX EX não retornou confirmação de aquisição na chave isolada.");
    } else {
      const competing = await redis.set(probeKey, intruderToken, {
        nx: true,
        ex: ttlSeconds,
      });
      lockMutualExclusionVerified = !competing;
      if (!lockMutualExclusionVerified) {
        nxSupported = false;
        limitations.push("SET NX permitiu sobrescrever lock já detido.");
      }

      try {
        const wrongRenew = await redis.eval<[string, string], unknown>(
          RENEW_LOCK_LUA,
          [probeKey],
          [intruderToken, String(ttlSeconds)],
        );
        lockRenewWrongTokenRejected = Number(wrongRenew) === 0;

        const ownerRenew = await redis.eval<[string, string], unknown>(
          RENEW_LOCK_LUA,
          [probeKey],
          [ownerToken, String(ttlSeconds)],
        );
        lockRenewOwnerVerified = Number(ownerRenew) === 1;

        const wrongRelease = await redis.eval<[string], unknown>(
          RELEASE_LOCK_LUA,
          [probeKey],
          [intruderToken],
        );
        lockReleaseWrongTokenRejected = Number(wrongRelease) === 0;

        const ownerRelease = await redis.eval<[string], unknown>(
          RELEASE_LOCK_LUA,
          [probeKey],
          [ownerToken],
        );
        lockReleaseOwnerVerified = Number(ownerRelease) === 1;
        evalLuaSupported =
          lockRenewWrongTokenRejected &&
          lockRenewOwnerVerified &&
          lockReleaseWrongTokenRejected &&
          lockReleaseOwnerVerified;

        if (!evalLuaSupported) {
          limitations.push("Script Lua EVAL de renovação/liberação não teve o comportamento esperado.");
        }
      } catch (luaErr) {
        const msg = sanitizeSyncError(luaErr, options?.envOverride);
        limitations.push(`EVAL/Lua indisponível ou bloqueado no Upstash: ${msg}`);
      } finally {
        const leftover = await redis.get(probeKey).catch(() => null);
        if (leftover === ownerToken) {
          await redis.del(probeKey).catch(() => undefined);
          const afterDel = await redis.get(probeKey).catch(() => ownerToken);
          probeCleanedUp = afterDel === null || afterDel === undefined;
        } else {
          probeCleanedUp = leftover === null || leftover === undefined;
        }
      }
    }
  } catch (err) {
    errorMsg = sanitizeSyncError(err, options?.envOverride);
    limitations.push(`Falha de conectividade ao validar Upstash: ${errorMsg}`);
  }

  const ok =
    connected &&
    lockAcquireVerified &&
    lockMutualExclusionVerified &&
    evalLuaSupported &&
    probeCleanedUp;

  return {
    ok,
    configured,
    urlPresent,
    tokenPresent,
    connected,
    nxSupported,
    exSupported,
    evalLuaSupported,
    lockAcquireVerified,
    lockMutualExclusionVerified,
    lockRenewWrongTokenRejected,
    lockRenewOwnerVerified,
    lockReleaseWrongTokenRejected,
    lockReleaseOwnerVerified,
    probeCleanedUp,
    localMemoryFallbackAllowed: false,
    limitations,
    ...(errorMsg ? { error: errorMsg } : {}),
  };
}

/**
 * Diagnóstico seguro da integração Turso.
 * NUNCA consulta o Neon e nunca expõe credenciais, URLs ou tokens.
 */
export async function getTursoCatalogDiagnostics(options?: {
  envOverride?: CatalogFeatureFlagEnv;
  clientOverride?: Client | null;
  redisClient?: TursoSyncRedisLike | null;
  skipPing?: boolean;
}): Promise<TursoCatalogDiagnostics> {
  const checkedAt = new Date().toISOString();
  const env = options?.envOverride;
  const syncEnabled = isTursoCatalogSyncEnabled(env);
  const readSource = getConfiguredCatalogReadSource(env);
  const tursoReadEnabled = isTursoCatalogReadEnabled(env);

  const configStatus = options?.clientOverride
    ? { configured: true, reason: "ok" as const }
    : getTursoCatalogConfigStatus(env);

  const upstashCoordination = await validateUpstashCoordination({
    redisClient: options?.redisClient,
    envOverride: env,
  });
  const redisConfigured = upstashCoordination.urlPresent && upstashCoordination.tokenPresent;
  const redisLockAvailable = upstashCoordination.ok;
  const errors: string[] = [];

  if (upstashCoordination.configured && !upstashCoordination.ok) {
    errors.push(
      `Redis indisponível ou incompleto para lock distribuído: ${upstashCoordination.limitations.join("; ") || upstashCoordination.error || "falha desconhecida"}`,
    );
  }

  let tursoConnected = false;
  let tursoLatencyMs = 0;
  let tursoStatus: TursoCatalogPingResult["status"] = configStatus.configured
    ? "connection_error"
    : "unconfigured";

  const searchMode = getConfiguredTursoSearchMode(env);
  let schemaInspection: TursoSchemaInspectionResult = {
    schemaValid: false,
    connectionProfile: "production",
    searchMode,
    currentVersion: 0,
    expectedVersion: getRequiredTursoSchemaVersion(searchMode),
    latestVersion: 4,
    appliedMigrations: [],
    pendingMigrations: [],
    existingTables: [],
    missingTables: [],
    existingIndexes: [],
    missingIndexes: [],
    existingTriggers: [],
    missingSearchTables: [],
    missingTriggers: [],
    counts: {
      catalog_anime: 0,
      catalog_season: 0,
      catalog_episode: 0,
      episode_sources: 0,
      catalog_anime_id_alias: 0,
      anime_alias: 0,
    },
  };
  let syncStates: TursoSyncStateRow[] = [];

  if (configStatus.configured && !options?.skipPing) {
    const ping = await pingTursoCatalog({
      clientOverride: options?.clientOverride,
      envOverride: env,
    });
    tursoConnected = ping.ok;
    tursoLatencyMs = ping.latencyMs;
    tursoStatus = ping.status;

    if (ping.ok) {
      try {
        const queryOpts = {
          clientOverride: options?.clientOverride,
          envOverride: env,
        };
        schemaInspection = await inspectTursoCatalogSchema(queryOpts);
        if (schemaInspection.existingTables.includes("turso_sync_state")) {
          const statesRes = await executeTursoCatalogQuery(
            `SELECT "entity", "cursor_ts", "cursor_id", "status", "last_run_started_at", "last_run_finished_at",
                    "total_inserted", "total_updated", "total_skipped", "total_failed", "last_error", "updated_at"
             FROM "turso_sync_state"
             ORDER BY "entity" ASC`,
            [],
            queryOpts,
          );
          syncStates = statesRes.rows.map((row) => {
            const r = row as Record<string, unknown>;
            return {
              entity: String(r.entity ?? ""),
              cursorTs: normalizeNullableString(r.cursor_ts),
              cursorId: normalizeNullableString(r.cursor_id),
              status: String(r.status ?? "idle"),
              lastRunStartedAt: normalizeNullableString(r.last_run_started_at),
              lastRunFinishedAt: normalizeNullableString(r.last_run_finished_at),
              totalInserted: normalizeRequiredInteger(r.total_inserted, 0),
              totalUpdated: normalizeRequiredInteger(r.total_updated, 0),
              totalSkipped: normalizeRequiredInteger(r.total_skipped, 0),
              totalFailed: normalizeRequiredInteger(r.total_failed, 0),
              lastError: normalizeNullableString(r.last_error),
              updatedAt: String(r.updated_at ?? ""),
            };
          });
        }
      } catch (err) {
        errors.push(`Falha ao inspecionar schema no Turso: ${sanitizeSyncError(err, env)}`);
      }
    } else if (ping.errorMessage) {
      errors.push(sanitizeSyncError(ping.errorMessage, env));
    }
  }

  return {
    ok: errors.length === 0 && (configStatus.configured ? tursoConnected : true),
    stage: "etapa_t1",
    neonTouched: false,
    syncEnabled,
    readSource,
    tursoReadEnabled,
    tursoConfigured: configStatus.configured,
    tursoConfigReason: configStatus.reason,
    tursoConnected,
    tursoLatencyMs,
    tursoStatus,
    schemaValid: schemaInspection.schemaValid,
    schemaVersion: schemaInspection.currentVersion,
    expectedSchemaVersion: schemaInspection.expectedVersion,
    pendingMigrations: schemaInspection.pendingMigrations,
    missingTables: schemaInspection.missingTables,
    existingIndexesCount: schemaInspection.existingIndexes.length,
    expectedIndexesCount: TURSO_EXPECTED_CATALOG_INDEXES.length,
    missingIndexes: schemaInspection.missingIndexes,
    tursoCounts: schemaInspection.counts,
    syncStates,
    redisConfigured,
    redisLockAvailable,
    upstashCoordination,
    conservativeInitialSyncConfig: TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG,
    errors,
    checkedAt,
  };
}

function jsonNoStore(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

function getExpectedRequestHost(request: Request): string {
  const forwardedHost = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedHost) return forwardedHost;

  const hostHeader = request.headers.get("host")?.trim().toLowerCase();
  if (hostHeader) return hostHeader;

  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    return "";
  }
}

function createCrossSiteRequestError(): Error & { status: 403 } {
  const err = new Error("Forbidden: cross-site request blocked") as Error & {
    status: 403;
  };
  err.name = "CrossSiteRequestError";
  err.status = 403;
  return err;
}

export function assertTursoCatalogOrigin(request: Request): void {
  const secFetchSite = request.headers
    .get("sec-fetch-site")
    ?.trim()
    .toLowerCase();

  if (
    secFetchSite &&
    secFetchSite !== "same-origin" &&
    secFetchSite !== "none"
  ) {
    throw createCrossSiteRequestError();
  }

  const expectedHost = getExpectedRequestHost(request);
  const originHeader = request.headers.get("origin")?.trim();

  if (originHeader) {
    if (originHeader.toLowerCase() === "null") {
      throw createCrossSiteRequestError();
    }
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(originHeader);
    } catch {
      throw createCrossSiteRequestError();
    }
    if (!expectedHost || parsedOrigin.host.toLowerCase() !== expectedHost) {
      throw createCrossSiteRequestError();
    }
    return;
  }

  const refererHeader = request.headers.get("referer")?.trim();
  if (refererHeader) {
    let parsedReferer: URL;
    try {
      parsedReferer = new URL(refererHeader);
    } catch {
      throw createCrossSiteRequestError();
    }
    if (!expectedHost || parsedReferer.host.toLowerCase() !== expectedHost) {
      throw createCrossSiteRequestError();
    }
  }
}

const ALLOWED_SYNC_BODY_KEYS = new Set([
  "batchSize",
  "maxBatches",
  "entities",
  "resetCursor",
  "preset",
  "reconcileUpdates",
  "reconcileDeletes",
  "reconcileMaxBatchesPerEntity",
]);

function parseSafeSyncPostBody(rawText: string): {
  ok: boolean;
  error?: string;
  options?: {
    batchSize?: number;
    maxBatches?: number;
    entities?: TursoSyncEntity[];
    resetCursor?: boolean;
    preset?: "conservative_initial";
    reconcileUpdates?: boolean;
    reconcileDeletes?: boolean;
    reconcileMaxBatchesPerEntity?: number;
  };
} {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: true, options: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "Corpo da requisição deve ser um JSON válido." };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "Corpo JSON inválido para sincronização." };
  }

  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_SYNC_BODY_KEYS.has(key)) {
      return {
        ok: false,
        error: `Parâmetro não permitido na requisição: ${key}. Credenciais, URLs ou SQL do cliente são rejeitados.`,
      };
    }
  }

  const opts: {
    batchSize?: number;
    maxBatches?: number;
    entities?: TursoSyncEntity[];
    resetCursor?: boolean;
    preset?: "conservative_initial";
    reconcileUpdates?: boolean;
    reconcileDeletes?: boolean;
    reconcileMaxBatchesPerEntity?: number;
  } = {};

  if (record.preset !== undefined) {
    if (record.preset !== "conservative_initial") {
      return {
        ok: false,
        error: "preset deve ser 'conservative_initial'.",
      };
    }
    opts.preset = record.preset;
  }

  if (record.batchSize !== undefined) {
    if (
      typeof record.batchSize !== "number" ||
      !Number.isInteger(record.batchSize) ||
      record.batchSize < 1 ||
      record.batchSize > TURSO_SYNC_MAX_BATCH_SIZE
    ) {
      return {
        ok: false,
        error: `batchSize deve ser um inteiro entre 1 e ${TURSO_SYNC_MAX_BATCH_SIZE}.`,
      };
    }
    opts.batchSize = record.batchSize;
  }

  if (record.maxBatches !== undefined) {
    if (
      typeof record.maxBatches !== "number" ||
      !Number.isInteger(record.maxBatches) ||
      record.maxBatches < 1 ||
      record.maxBatches > 500
    ) {
      return {
        ok: false,
        error: "maxBatches deve ser um inteiro entre 1 e 500.",
      };
    }
    opts.maxBatches = record.maxBatches;
  }

  if (record.resetCursor !== undefined) {
    if (typeof record.resetCursor !== "boolean") {
      return { ok: false, error: "resetCursor deve ser booleano." };
    }
    opts.resetCursor = record.resetCursor;
  }

  if (record.reconcileUpdates !== undefined) {
    if (typeof record.reconcileUpdates !== "boolean") {
      return { ok: false, error: "reconcileUpdates deve ser booleano." };
    }
    opts.reconcileUpdates = record.reconcileUpdates;
  }

  if (record.reconcileDeletes !== undefined) {
    if (typeof record.reconcileDeletes !== "boolean") {
      return { ok: false, error: "reconcileDeletes deve ser booleano." };
    }
    opts.reconcileDeletes = record.reconcileDeletes;
  }

  if (record.reconcileMaxBatchesPerEntity !== undefined) {
    if (
      typeof record.reconcileMaxBatchesPerEntity !== "number" ||
      !Number.isInteger(record.reconcileMaxBatchesPerEntity) ||
      record.reconcileMaxBatchesPerEntity < 1 ||
      record.reconcileMaxBatchesPerEntity > 500
    ) {
      return {
        ok: false,
        error: "reconcileMaxBatchesPerEntity deve ser um inteiro entre 1 e 500.",
      };
    }
    opts.reconcileMaxBatchesPerEntity = record.reconcileMaxBatchesPerEntity;
  }

  if (record.entities !== undefined) {
    if (
      !Array.isArray(record.entities) ||
      record.entities.some(
        (e) =>
          typeof e !== "string" ||
          !(TURSO_SYNC_ENTITY_ORDER as readonly string[]).includes(e),
      )
    ) {
      return {
        ok: false,
        error: "entities contém entidade desconhecida.",
      };
    }
    opts.entities = record.entities as TursoSyncEntity[];
  }

  return { ok: true, options: opts };
}

export interface TursoCatalogHandlerDeps {
  checkSameSite?: () => void | Promise<void>;
  verifyAdmin?: (request: Request) => Promise<AdminUserSession>;
  getDiagnostics?: () => Promise<TursoCatalogDiagnostics>;
  runSync?: (options?: TursoSyncOptions) => Promise<TursoSyncRunResult>;
  isSyncEnabled?: () => boolean;
}

export function createTursoCatalogApiHandlers(deps?: TursoCatalogHandlerDeps) {
  const checkSameSite =
    deps?.checkSameSite ??
    (async () => {
      const { assertSameSiteRequest } = await import(
        "@/lib/auth/isolation.server"
      );
      assertSameSiteRequest();
    });
  const verifyAdmin =
    deps?.verifyAdmin ??
    (async (req: Request) => {
      const { verifyAdminRequest } = await import("@/lib/auth/admin.server");
      return verifyAdminRequest(req);
    });
  const getDiagnostics =
    deps?.getDiagnostics ?? (() => getTursoCatalogDiagnostics());
  const runSync = deps?.runSync ?? ((opts) => syncCatalogNeonToTurso(opts));
  const checkSyncEnabled =
    deps?.isSyncEnabled ?? (() => isTursoCatalogSyncEnabled());

  async function guardAdmin(
    request: Request,
  ): Promise<{ admin: AdminUserSession } | { response: Response }> {
    try {
      await checkSameSite();
      assertTursoCatalogOrigin(request);
    } catch (err) {
      if (err instanceof Error && err.name === "CrossSiteRequestError") {
        return {
          response: jsonNoStore(
            { ok: false, error: "Origem cruzada não permitida." },
            403,
          ),
        };
      }
      return {
        response: jsonNoStore(
          { ok: false, error: "Validação de origem falhou." },
          403,
        ),
      };
    }

    try {
      const admin = await verifyAdmin(request);
      return { admin };
    } catch (err) {
      if (
        err instanceof Error &&
        err.name === "AdminAuthError" &&
        "status" in err &&
        typeof (err as { status?: unknown }).status === "number"
      ) {
        return {
          response: jsonNoStore(
            { ok: false, error: err.message },
            (err as { status: number }).status,
          ),
        };
      }
      return {
        response: jsonNoStore(
          { ok: false, error: "Acesso administrativo não autorizado." },
          403,
        ),
      };
    }
  }

  async function GET(request: Request): Promise<Response> {
    const authResult = await guardAdmin(request);
    if ("response" in authResult) {
      return authResult.response;
    }

    try {
      const diagnostics = await getDiagnostics();
      return jsonNoStore(
        {
          ok: diagnostics.ok,
          adminId: authResult.admin.id,
          diagnostics,
        },
        200,
      );
    } catch (err) {
      return jsonNoStore(
        {
          ok: false,
          error: "Falha ao coletar diagnóstico do Turso.",
          detail: sanitizeSyncError(err),
        },
        500,
      );
    }
  }

  async function POST(request: Request): Promise<Response> {
    const authResult = await guardAdmin(request);
    if ("response" in authResult) {
      return authResult.response;
    }

    const rawText = await request.text().catch(() => "");
    const parsedBody = parseSafeSyncPostBody(rawText);
    if (!parsedBody.ok) {
      return jsonNoStore(
        { ok: false, error: parsedBody.error ?? "Requisição inválida." },
        400,
      );
    }

    if (!checkSyncEnabled()) {
      return jsonNoStore(
        {
          ok: false,
          blocked: true,
          reason: "sync_disabled",
          error:
            "Sincronização Neon -> Turso está desabilitada: defina TURSO_CATALOG_SYNC_ENABLED=true (precedência: TURSO_CATALOG_SYNC_ENABLED > HIKARI_CATALOG_WRITE_SYNC > HIKARI_ENABLE_TURSO_SYNC).",
        },
        403,
      );
    }

    try {
      const result = await runSync(parsedBody.options);
      const status = result.blocked
        ? result.reason === "sync_disabled"
          ? 403
          : result.reason === "lock_already_held"
            ? 409
            : 503
        : result.ok
          ? 200
          : 502;

      return jsonNoStore(
        {
          adminId: authResult.admin.id,
          ...result,
        },
        status,
      );
    } catch (err) {
      return jsonNoStore(
        {
          ok: false,
          error: "Falha na sincronização Neon -> Turso.",
          detail: sanitizeSyncError(err),
        },
        500,
      );
    }
  }

  return { GET, POST };
}

const defaultHandlers = createTursoCatalogApiHandlers();
export const handleTursoCatalogGet = defaultHandlers.GET;
export const handleTursoCatalogPost = defaultHandlers.POST;

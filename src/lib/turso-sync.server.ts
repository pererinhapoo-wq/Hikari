import { randomUUID } from "node:crypto";
import type { Client, InStatement, InValue } from "@libsql/client/web";
import { getSql, type Sql } from "@/lib/db";
import { getRedisClient } from "@/lib/redis";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import {
  AdminAuthError,
  verifyAdminRequest,
  type AdminUserSession,
} from "@/lib/auth/admin.server";
import {
  executeTursoBatch,
  executeTursoQuery,
  getTursoConfigStatus,
  isTursoConfigured,
  pingTurso,
  sanitizeTursoErrorMessage,
  type TursoConfigReason,
  type TursoEnvInput,
  type TursoPingResult,
} from "@/lib/turso";
import {
  getConfiguredCatalogReadSource,
  isTursoCatalogReadEnabled,
  isTursoCatalogSyncEnabled,
  type CatalogFeatureFlagEnv,
  type CatalogReadSource,
} from "@/lib/turso-catalog-config";
import {
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
  type TursoSchemaInspectionResult,
} from "@/lib/turso-schema.server";

export const TURSO_SYNC_LOCK_KEY = "hikari:lock:turso-catalog-sync:v1";
export const TURSO_SYNC_LOCK_TTL_SECONDS = 60;
export const TURSO_SYNC_DEFAULT_BATCH_SIZE = 100;
export const TURSO_SYNC_MAX_BATCH_SIZE = 500;

export const TURSO_SYNC_ENTITY_ORDER = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "episode_sources",
  "catalog_anime_id_alias",
  "anime_alias",
] as const;

export type TursoSyncEntity = (typeof TURSO_SYNC_ENTITY_ORDER)[number];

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

export interface TursoSyncEntityReport {
  entity: TursoSyncEntity;
  status: "completed" | "partial" | "failed" | "aborted_lock_lost" | "skipped";
  batchesProcessed: number;
  inserted: number;
  updated: number;
  skipped: number;
  failed: number;
  cursorTs: string | null;
  cursorId: string | null;
  lastError?: string;
}

export type TursoSyncBlockReason =
  | "sync_disabled"
  | "turso_unconfigured"
  | "redis_lock_unavailable"
  | "lock_already_held"
  | "lock_lost";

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
  skipped: number;
  failed: number;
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
  lockTtlSeconds?: number;
  lockRenewThresholdMs?: number;
  envOverride?: CatalogFeatureFlagEnv;
  clientOverride?: Client | null;
  neonSql?: Sql;
  redisClient?: TursoSyncRedisLike | null;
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
  tursoStatus: TursoPingResult["status"];
  schemaValid: boolean;
  schemaVersion: number;
  expectedSchemaVersion: number;
  missingTables: string[];
  tursoCounts: TursoSchemaInspectionResult["counts"];
  syncStates: TursoSyncStateRow[];
  redisConfigured: boolean;
  redisLockAvailable: boolean;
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
    skipped: 0,
    failed: 0,
    cursorTs: null,
    cursorId: null,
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
  env?: TursoEnvInput,
): string {
  const { errorMessage } = sanitizeTursoErrorMessage(err, {
    url: env?.TURSO_DATABASE_URL,
    authToken: env?.TURSO_AUTH_TOKEN,
  });

  const dbUrl =
    typeof process !== "undefined" ? process.env.DATABASE_URL?.trim() : "";
  const redisToken =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN?.trim()
      : "";
  const redisUrl =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL?.trim()
      : "";

  let cleaned = errorMessage;
  for (const secret of [dbUrl, redisToken, redisUrl]) {
    if (secret) {
      cleaned = cleaned.split(secret).join("[REDACTED]");
    }
  }

  return cleaned
    .replace(/(?:postgres(?:ql)?|redis|rediss):\/\/[^\s"'`]+/gi, "[REDACTED_URL]")
    .slice(0, 240);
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
  const raw = override !== undefined ? override : getRedisClient();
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
): Promise<boolean> {
  if (session.lost) return false;
  if (nowMs - session.lastRenewedAt < session.renewThresholdMs) {
    return true;
  }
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

async function readEntitySyncState(
  entity: TursoSyncEntity,
  tursoOpts: { clientOverride?: Client | null; envOverride?: TursoEnvInput },
): Promise<TursoSyncStateRow | null> {
  const rs = await executeTursoQuery(
    `SELECT "entity", "cursor_ts", "cursor_id", "status", "last_run_started_at", "last_run_finished_at",
            "total_inserted", "total_updated", "total_skipped", "total_failed", "last_error", "updated_at"
     FROM "turso_sync_state"
     WHERE "entity" = ?`,
    [entity],
    tursoOpts,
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
  entity: TursoSyncEntity;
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
  "createdAt",
  "updatedAt",
] as const;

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
    createdAt: normalizeRequiredIsoTimestamp(raw.createdAt, fallbackIso),
    updatedAt: normalizeRequiredIsoTimestamp(raw.updatedAt, fallbackIso),
  };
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
  tursoOpts: { clientOverride?: Client | null; envOverride?: TursoEnvInput };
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
                    "archived_at", "episode_history", "country_of_origin", "duplicate_of_id", "createdAt", "updatedAt"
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
                    "archived_at", "episode_history", "country_of_origin", "duplicate_of_id", "createdAt", "updatedAt"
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

    const normalized = rows.map((r) => normalizeCatalogAnimeRow(r, fallbackIso));
    const ids = normalized.map((r) => String(r.id));
    const existingRes = await executeTursoQuery(
      `SELECT ${CATALOG_ANIME_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")}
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
    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    for (const item of normalized) {
      const prev = existingMap.get(String(item.id));
      if (prev && recordsEqual(item, prev, CATALOG_ANIME_COMPARE_FIELDS)) {
        skipped += 1;
        continue;
      }
      if (prev) {
        updated += 1;
      } else {
        inserted += 1;
      }
      statements.push({
        sql: `INSERT INTO "catalog_anime" (${CATALOG_ANIME_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")})
              VALUES (${makePlaceholders(CATALOG_ANIME_COMPARE_FIELDS.length)})
              ON CONFLICT ("id") DO UPDATE SET
              ${CATALOG_ANIME_COMPARE_FIELDS.filter((c) => c !== "id" && c !== "createdAt")
                .map((c) => `"${c}" = excluded."${c}"`)
                .join(", ")}`,
        args: CATALOG_ANIME_COMPARE_FIELDS.map((c) => item[c] ?? null),
      });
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
    const existingRes = await executeTursoQuery(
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
    const existingRes = await executeTursoQuery(
      `SELECT ${CATALOG_EPISODE_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")}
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

      if (prev && recordsEqual(item, prev, CATALOG_EPISODE_COMPARE_FIELDS)) {
        skipped += 1;
        continue;
      }

      if (prev) {
        updated += 1;
      } else {
        inserted += 1;
      }

      statements.push({
        sql: `INSERT INTO "catalog_episode" (${CATALOG_EPISODE_COMPARE_FIELDS.map((c) => `"${c}"`).join(", ")})
              VALUES (${makePlaceholders(CATALOG_EPISODE_COMPARE_FIELDS.length)})
              ON CONFLICT ("id") DO UPDATE SET
              ${CATALOG_EPISODE_COMPARE_FIELDS.filter((c) => c !== "id" && c !== "createdAt")
                .map((c) => `"${c}" = excluded."${c}"`)
                .join(", ")}`,
        args: CATALOG_EPISODE_COMPARE_FIELDS.map((c) => item[c] ?? null),
      });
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
    };
  }

  if (entity === "episode_sources") {
    const rows =
      cursorTs && cursorId
        ? await neonSql.query<Record<string, unknown>>(
            `SELECT es."id", es."episode_id", es."provider", es."external_id", es."lang", es."quality",
                    es."priority", es."status", es."fail_count", es."last_checked_at", es."name_path",
                    es."url_path", es."img_url", es."page_url", es."direct_url", es."resolved_at", es."created_at"
             FROM "episode_sources" es
             INNER JOIN "catalog_episode" ce ON ce."id" = es."episode_id"
             WHERE ce."published" = true
               AND ((es."created_at" > $1::timestamptz) OR (es."created_at" = $1::timestamptz AND es."id"::text > $2))
             ORDER BY es."created_at" ASC, es."id" ASC
             LIMIT $3`,
            [cursorTs, cursorId, batchSize],
          )
        : await neonSql.query<Record<string, unknown>>(
            `SELECT es."id", es."episode_id", es."provider", es."external_id", es."lang", es."quality",
                    es."priority", es."status", es."fail_count", es."last_checked_at", es."name_path",
                    es."url_path", es."img_url", es."page_url", es."direct_url", es."resolved_at", es."created_at"
             FROM "episode_sources" es
             INNER JOIN "catalog_episode" ce ON ce."id" = es."episode_id"
             WHERE ce."published" = true
             ORDER BY es."created_at" ASC, es."id" ASC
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

    const normalized = rows.map((r) => normalizeEpisodeSourceRow(r, fallbackIso));
    const ids = normalized.map((r) => String(r.id));
    const existingRes = await executeTursoQuery(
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

    const last = normalized[normalized.length - 1]!;
    return {
      fetchedCount: rows.length,
      nextCursorTs: String(last.created_at),
      nextCursorId: String(last.id),
      statements,
      inserted,
      updated,
      skipped,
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
    const existingRes = await executeTursoQuery(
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
  const existingRes = await executeTursoQuery(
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
  };
}

/**
 * Sincronizador incremental, idempotente e retomável (Neon -> Turso).
 * Na Etapa T1 permanece DESABILITADO por padrão (TURSO_CATALOG_SYNC_ENABLED !== "true"):
 * retorna imediatamente com `blocked: true` e zero consultas ao Neon.
 */
export async function syncCatalogNeonToTurso(
  options?: TursoSyncOptions,
): Promise<TursoSyncRunResult> {
  const now = options?.now ?? (() => Date.now());
  const startedAt = new Date(now()).toISOString();
  const entitiesMap = createEmptyEntitiesMap();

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
      skipped: 0,
      failed: 0,
      entities: entitiesMap,
      errors: [
        "Sincronização Neon -> Turso desabilitada nesta etapa (TURSO_CATALOG_SYNC_ENABLED !== 'true').",
      ],
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  }

  const hasTursoClient =
    Boolean(options?.clientOverride) || isTursoConfigured(options?.envOverride);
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
      skipped: 0,
      failed: 0,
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
      skipped: 0,
      failed: 0,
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
      skipped: 0,
      failed: 0,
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
  const tursoOpts = {
    clientOverride: options?.clientOverride,
    envOverride: options?.envOverride,
  };
  const errors: string[] = [];
  let batchesProcessed = 0;
  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;

  try {
    await ensureTursoCatalogSchema(tursoOpts);
    const neonSql = options?.neonSql ?? (await getSql());

    const batchSize = Math.max(
      1,
      Math.min(
        options?.batchSize ?? TURSO_SYNC_DEFAULT_BATCH_SIZE,
        TURSO_SYNC_MAX_BATCH_SIZE,
      ),
    );
    const maxBatches = Math.max(1, options?.maxBatches ?? 500);
    const startEpochMs = now();
    const maxDurationMs = Math.max(100, options?.maxDurationMs ?? 45_000);
    const targetEntities =
      options?.entities && options.entities.length > 0
        ? options.entities
        : [...TURSO_SYNC_ENTITY_ORDER];

    let totalBatchesThisRun = 0;
    let budgetExhausted = false;

    for (const entity of targetEntities) {
      const entityReport = entitiesMap[entity];
      const existingState = options?.resetCursor
        ? null
        : await readEntitySyncState(entity, tursoOpts);

      let cursorTs = existingState?.cursorTs ?? null;
      let cursorId = existingState?.cursorId ?? null;
      entityReport.cursorTs = cursorTs;
      entityReport.cursorId = cursorId;

      if (budgetExhausted) {
        entityReport.status = "partial";
        continue;
      }

      try {
        while (true) {
          if (totalBatchesThisRun >= maxBatches || now() - startEpochMs >= maxDurationMs) {
            budgetExhausted = true;
            entityReport.status = "partial";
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
              skipped,
              failed,
              entities: entitiesMap,
              errors,
              startedAt,
              finishedAt: new Date(now()).toISOString(),
            };
          }

          const prepared = await prepareEntityBatch({
            entity,
            neonSql,
            batchSize,
            cursorTs,
            cursorId,
            tursoOpts,
            fallbackIso: startedAt,
          });

          if (prepared.fetchedCount === 0) {
            if (entityReport.batchesProcessed === 0) {
              entityReport.status = "completed";
            } else {
              entityReport.status = "completed";
            }
            const finishIso = new Date(now()).toISOString();
            await executeTursoBatch(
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
            break;
          }

          const reachedEnd = prepared.fetchedCount < batchSize;
          const batchFinishIso = new Date(now()).toISOString();
          const stateStmt = buildSyncStateUpsertStatement({
            entity,
            cursorTs: prepared.nextCursorTs,
            cursorId: prepared.nextCursorId,
            status: reachedEnd ? "completed" : "running",
            startedAt,
            finishedAt: reachedEnd ? batchFinishIso : null,
            insertedDelta: prepared.inserted,
            updatedDelta: prepared.updated,
            skippedDelta: prepared.skipped,
            failedDelta: 0,
            lastError: null,
            nowIso: batchFinishIso,
          });

          await executeTursoBatch(
            [...prepared.statements, stateStmt],
            tursoOpts,
          );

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
            break;
          }
        }
      } catch (err) {
        const sanitizedErr = sanitizeSyncError(err, options?.envOverride);
        entityReport.status = "failed";
        entityReport.failed += 1;
        entityReport.lastError = sanitizedErr;
        failed += 1;
        errors.push(`[${entity}] ${sanitizedErr}`);

        const errIso = new Date(now()).toISOString();
        try {
          await executeTursoBatch(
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
        break;
      }
    }

    return {
      ok: errors.length === 0 && failed === 0 && !lockSession.lost,
      blocked: false,
      lockAcquired: true,
      lockRenewals: lockSession.renewals,
      lockLost: lockSession.lost,
      batchesProcessed,
      inserted,
      updated,
      skipped,
      failed,
      entities: entitiesMap,
      errors,
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  } catch (err) {
    const sanitized = sanitizeSyncError(err, options?.envOverride);
    errors.push(sanitized);
    return {
      ok: false,
      blocked: false,
      lockAcquired: true,
      lockRenewals: lockSession.renewals,
      lockLost: lockSession.lost,
      batchesProcessed,
      inserted,
      updated,
      skipped,
      failed: Math.max(failed, 1),
      entities: entitiesMap,
      errors,
      startedAt,
      finishedAt: new Date(now()).toISOString(),
    };
  } finally {
    await releaseTursoSyncLock(redis, lockSession);
  }
}

/**
 * Diagnóstico seguro da integração Turso na Etapa T1.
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
    : getTursoConfigStatus(env);

  const redisConfigured = Boolean(
    typeof process !== "undefined" &&
      process.env.UPSTASH_REDIS_REST_URL?.trim() &&
      process.env.UPSTASH_REDIS_REST_TOKEN?.trim(),
  );

  const redis = resolveSyncRedisClient(options?.redisClient);
  let redisLockAvailable = false;
  const errors: string[] = [];

  if (redis) {
    try {
      const probeKey = "hikari:lock:turso-diag-probe:v1";
      const probeToken = `diag-${randomUUID()}`;
      const acquired = await redis.set(probeKey, probeToken, {
        nx: true,
        ex: 10,
      });
      if (acquired) {
        redisLockAvailable = true;
        await redis.eval<[string], unknown>(
          RELEASE_LOCK_LUA,
          [probeKey],
          [probeToken],
        );
      } else {
        // Outra sonda em andamento ainda indica Redis funcional
        redisLockAvailable = true;
      }
    } catch (err) {
      errors.push(`Redis indisponível para lock: ${sanitizeSyncError(err, env)}`);
    }
  }

  let tursoConnected = false;
  let tursoLatencyMs = 0;
  let tursoStatus: TursoPingResult["status"] = configStatus.configured
    ? "connection_error"
    : "unconfigured";

  let schemaInspection: TursoSchemaInspectionResult = {
    schemaValid: false,
    currentVersion: 0,
    expectedVersion: 2,
    appliedMigrations: [],
    existingTables: [],
    missingTables: [],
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
    const ping = await pingTurso({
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
          const statesRes = await executeTursoQuery(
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
    missingTables: schemaInspection.missingTables,
    tursoCounts: schemaInspection.counts,
    syncStates,
    redisConfigured,
    redisLockAvailable,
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
    throw new CrossSiteRequestError();
  }

  const expectedHost = getExpectedRequestHost(request);
  const originHeader = request.headers.get("origin")?.trim();

  if (originHeader) {
    if (originHeader.toLowerCase() === "null") {
      throw new CrossSiteRequestError();
    }
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(originHeader);
    } catch {
      throw new CrossSiteRequestError();
    }
    if (!expectedHost || parsedOrigin.host.toLowerCase() !== expectedHost) {
      throw new CrossSiteRequestError();
    }
    return;
  }

  const refererHeader = request.headers.get("referer")?.trim();
  if (refererHeader) {
    let parsedReferer: URL;
    try {
      parsedReferer = new URL(refererHeader);
    } catch {
      throw new CrossSiteRequestError();
    }
    if (!expectedHost || parsedReferer.host.toLowerCase() !== expectedHost) {
      throw new CrossSiteRequestError();
    }
  }
}

const ALLOWED_SYNC_BODY_KEYS = new Set([
  "batchSize",
  "maxBatches",
  "entities",
  "resetCursor",
]);

function parseSafeSyncPostBody(rawText: string): {
  ok: boolean;
  error?: string;
  options?: {
    batchSize?: number;
    maxBatches?: number;
    entities?: TursoSyncEntity[];
    resetCursor?: boolean;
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
  } = {};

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
  checkSameSite?: () => void;
  verifyAdmin?: (request: Request) => Promise<AdminUserSession>;
  getDiagnostics?: () => Promise<TursoCatalogDiagnostics>;
  runSync?: (options?: TursoSyncOptions) => Promise<TursoSyncRunResult>;
  isSyncEnabled?: () => boolean;
}

export function createTursoCatalogApiHandlers(deps?: TursoCatalogHandlerDeps) {
  const checkSameSite = deps?.checkSameSite ?? assertSameSiteRequest;
  const verifyAdmin = deps?.verifyAdmin ?? ((req) => verifyAdminRequest(req));
  const getDiagnostics =
    deps?.getDiagnostics ?? (() => getTursoCatalogDiagnostics());
  const runSync = deps?.runSync ?? ((opts) => syncCatalogNeonToTurso(opts));
  const checkSyncEnabled =
    deps?.isSyncEnabled ?? (() => isTursoCatalogSyncEnabled());

  async function guardAdmin(
    request: Request,
  ): Promise<{ admin: AdminUserSession } | { response: Response }> {
    try {
      checkSameSite();
      assertTursoCatalogOrigin(request);
    } catch (err) {
      if (err instanceof CrossSiteRequestError) {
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
      if (err instanceof AdminAuthError) {
        return {
          response: jsonNoStore({ ok: false, error: err.message }, err.status),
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
            "Sincronização Neon -> Turso está bloqueada por padrão na Etapa T1 (TURSO_CATALOG_SYNC_ENABLED !== 'true').",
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

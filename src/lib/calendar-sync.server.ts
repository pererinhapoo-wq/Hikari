import { dbSource, getSql, type DbSource, type Sql } from "@/lib/db";
import {
  getRedisPublic2Client,
  getRedisPublic3Client,
  getRedisPublicClient,
  invalidateRedisCalendar,
  invalidateRedisNewsCalendar,
  type RedisEvalClient,
} from "@/lib/redis";
import { invalidateLocalCalendarCaches } from "@/lib/calendar-schedule.server";
import { invalidateServerCatalogCachesAsync } from "@/lib/api";
import {
  triggerReliableTursoCatalogSync,
  type TriggerReliableTursoSyncResult,
  type TursoSyncOptions,
} from "@/lib/turso-sync.server";
import {
  EXTERNAL_ANILIST_DISABLED_MESSAGE,
  isExternalAniListEnabled,
} from "@/lib/anilist-mode";

export type CalendarSyncMode = "schedule" | "incremental" | "full" | "announcements";

export interface DryRunCursor {
  mode: string;
  stage: string;
  page: number;
  seasonIndex: number;
  startedAt: number;
  updatedAt?: number;
}

export interface ReadOnlyAudit {
  selectQueriesCount: number;
  blockedWritesCount: number;
  redisWritesCount: number;
  tursoSyncCallsCount: number;
}

export interface DryRunAnimeUpdateItem {
  id: string;
  anilistId: number;
  malId: number | null;
  title: string;
  format: string | null;
  year: number | null;
  stage: string;
  manualFieldsPreserved: string[];
  customImagesPreserved: {
    cover: boolean;
    banner: boolean;
  };
  hasExistingSeason: boolean | null;
}

export interface DryRunAnimeInsertItem {
  id: string;
  anilistId: number;
  malId: number | null;
  title: string;
  format: string | null;
  year: number | null;
  season: string | null;
  status: string | null;
  stage: string;
}

export interface DryRunIgnoredItem {
  anilistId: number;
  existingId: string | null;
  title: string;
  reason: string;
  stage: string;
}

export interface DryRunAmbiguousItem {
  anilistId: number;
  title: string;
  reason: string;
  candidateIds: string[];
  stage: string;
}

export interface DryRunSeasonItem {
  season: string;
  year: number;
  pagesFetched: number;
  mediaCount: number;
  hasNextPage: boolean;
}

export interface DryRunScheduleItem {
  id: string;
  anilistId: number;
  animeId: string;
  title: string;
  episode: number;
  airingAt: string;
}

export interface DryRunApiErrorItem {
  stage: string;
  page?: number;
  season?: string;
  status: number | null;
  message: string;
  at: string;
}

export interface DryRunApiDiagnostics {
  httpRequestsCount: number;
  rateLimitLimit: number | null;
  rateLimitRemaining: number | null;
  rateLimitReset: number | null;
  rateLimitHits: number;
  retriesCount: number;
  graphqlWarnings: string[];
  limitWarnings: string[];
  errors: DryRunApiErrorItem[];
}

export interface DryRunReport {
  readOnlyVerified: boolean;
  summary: {
    totalProcessed: number;
    uniqueAnimeCount: number;
    wouldUpdateCount: number;
    wouldInsertCount: number;
    ignoredCount: number;
    ambiguousCount: number;
    identifiedSeasonsCount: number;
    wouldCreateDefaultSeasonCount: number;
    existingSeasonsPreservedCount: number;
    identifiedSchedulesCount: number;
  };
  items: {
    toUpdate: DryRunAnimeUpdateItem[];
    toInsert: DryRunAnimeInsertItem[];
    ignored: DryRunIgnoredItem[];
    ambiguous: DryRunAmbiguousItem[];
    seasons: DryRunSeasonItem[];
    schedules: DryRunScheduleItem[];
  };
  apiDiagnostics: DryRunApiDiagnostics;
  stageProgress: {
    currentStage: string;
    stageList: string[];
    seasonCombosTotal: number;
  };
}

export interface CalendarSyncResult {
  status: string;
  mode?: string;
  dryRun?: boolean;
  readOnlyVerified?: boolean;
  paused?: boolean;
  completed?: boolean;
  incomplete?: boolean;
  nextCursor?: DryRunCursor | null;
  httpRequestsCount?: number;
  totalProcessed?: number;
  totalInserted?: number;
  totalUpdated?: number;
  importedSchedulesCount?: number;
  ambiguousMatchesCount?: number;
  ambiguousMatches?: Array<{
    anilistId: number;
    reason: string;
    candidateIds: string[];
  }>;
  skippedArchivedCount?: number;
  relationsSummary?: {
    mediaWithRelations: number;
    totalRelationsEdges: number;
    prequelLinksCount: number;
    sequelLinksCount: number;
    ambiguousContinuityCount: number;
  };
  touchedAnimeIds?: string[];
  tursoSync?: TriggerReliableTursoSyncResult;
  timestampUpdated?: boolean;
  dryRunReport?: DryRunReport;
  readOnlyAudit?: ReadOnlyAudit;
}

export interface CalendarSyncStatus {
  dbSource: DbSource;
  counts: {
    scheduleCount: number;
    animeCount: number;
    seasonCount: number;
  };
  scheduleRange: {
    minAiringAt: string | null;
    maxAiringAt: string | null;
  };
  settings: {
    initialCompleted: boolean;
    lastScheduleTimestamp: number | null;
    lastCatalogTimestamp: number | null;
    checkpoint: Record<string, unknown> | null;
    lastSummary: Record<string, unknown> | null;
  };
}

export class ReadOnlyGuardError extends Error {
  status = 403;

  constructor(message = "Operação bloqueada pelo modo somente leitura (apenas SELECT permitido).") {
    super(message);
    this.name = "ReadOnlyGuardError";
  }
}

export function sanitizeCalendarSyncErrorMessage(raw: string): string {
  return String(raw || "Erro desconhecido na sincronização.")
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[REDACTED_DATABASE_URL]")
    .replace(/rediss?:\/\/[^\s"'`]+/gi, "[REDACTED_REDIS_URL]")
    .replace(/libsql:\/\/[^\s"'`]+/gi, "[REDACTED_TURSO_URL]")
    .replace(/https?:\/\/[^@\s"'`]+@[^\s"'`]+/gi, "[REDACTED_CREDENTIAL_URL]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(
      /([?&](?:token|key|secret|password|auth|apikey|api_key)=)[^&\s"'`]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b(?:password|passwd|secret|token|api_key|apikey)\s*[:=]\s*[^\s,;]+/gi,
      "[REDACTED_SECRET]",
    )
    .slice(0, 400);
}

function stripSqlCommentsAndLiterals(sqlText: string): string {
  let out = "";
  let i = 0;
  const len = sqlText.length;

  while (i < len) {
    const ch = sqlText[i];
    const next = sqlText[i + 1];

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(sqlText[i] === "*" && sqlText[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sqlText[i] !== "\n") {
        i += 1;
      }
      out += " ";
      continue;
    }

    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sqlText[i] === "'" && sqlText[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sqlText[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += " '' ";
      continue;
    }

    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (sqlText[i] === '"' && sqlText[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sqlText[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      out += " IDENT ";
      continue;
    }

    if (ch === "$") {
      const rest = sqlText.slice(i);
      const tagMatch = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = sqlText.indexOf(tag, i + tag.length);
        if (closeIdx !== -1) {
          i = closeIdx + tag.length;
          out += " '' ";
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

const FORBIDDEN_WRITE_KEYWORDS_REGEX =
  /\b(?:insert|update|delete|merge|upsert|replace|create|alter|drop|truncate|grant|revoke|begin|commit|rollback|savepoint|release|lock|set|reset|do|call|execute|prepare|deallocate|copy|vacuum|analyze|reindex|cluster|comment|discard|listen|notify|unlisten|load)\b/i;

const FORBIDDEN_SELECT_INTO_REGEX = /\binto\b/i;
const FORBIDDEN_ROW_LOCK_REGEX =
  /\bfor\s+(?:update|no\s+key\s+update|share|key\s+share)\b/i;
const FORBIDDEN_ADVISORY_LOCK_REGEX =
  /\bpg_(?:try_)?advisory_(?:xact_)?lock(?:_shared)?\b|\bpg_advisory_unlock(?:_all)?\b/i;

export function assertReadOnlySelectSql(sqlText: string): void {
  if (typeof sqlText !== "string") {
    throw new ReadOnlyGuardError("Consulta SQL inválida no modo somente leitura.");
  }

  const stripped = stripSqlCommentsAndLiterals(sqlText)
    .replace(/\s+/g, " ")
    .trim();

  if (!stripped) {
    throw new ReadOnlyGuardError("Consulta SQL vazia não permitida no modo somente leitura.");
  }

  const withoutTrailingSemicolon = stripped.replace(/;\s*$/, "").trim();
  if (!withoutTrailingSemicolon || withoutTrailingSemicolon.includes(";")) {
    throw new ReadOnlyGuardError(
      "Múltiplas instruções SQL não são permitidas no modo somente leitura.",
    );
  }

  if (!/^select\b/i.test(withoutTrailingSemicolon)) {
    throw new ReadOnlyGuardError(
      "Apenas consultas SELECT são permitidas na simulação somente leitura.",
    );
  }

  if (FORBIDDEN_WRITE_KEYWORDS_REGEX.test(withoutTrailingSemicolon)) {
    throw new ReadOnlyGuardError(
      "Instrução SQL com comando de gravação ou transação bloqueada no modo somente leitura.",
    );
  }

  if (FORBIDDEN_SELECT_INTO_REGEX.test(withoutTrailingSemicolon)) {
    throw new ReadOnlyGuardError(
      "Cláusula SELECT INTO bloqueada no modo somente leitura.",
    );
  }

  if (FORBIDDEN_ROW_LOCK_REGEX.test(withoutTrailingSemicolon)) {
    throw new ReadOnlyGuardError(
      "Bloqueio de linha (FOR UPDATE/SHARE) não permitido no modo somente leitura.",
    );
  }

  if (FORBIDDEN_ADVISORY_LOCK_REGEX.test(withoutTrailingSemicolon)) {
    throw new ReadOnlyGuardError(
      "Advisory locks não são executados na simulação somente leitura.",
    );
  }
}

export function createReadOnlySql(sql: Sql, audit?: ReadOnlyAudit): Sql {
  const executeGuarded = async <T>(text: string, params: unknown[]): Promise<T[]> => {
    try {
      assertReadOnlySelectSql(text);
    } catch (err) {
      if (audit) audit.blockedWritesCount += 1;
      throw err;
    }
    if (audit) audit.selectQueriesCount += 1;
    return sql.query<T>(text, params);
  };

  const wrapped = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1]}`;
    }
    return executeGuarded<T>(text, values);
  }) as unknown as Sql;

  wrapped.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    executeGuarded<T>(text, params);

  return wrapped;
}

interface PoolClientLike {
  query: (textOrConfig: string | { text: string; values?: unknown[] }, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  release: () => void;
}

interface PoolLike {
  connect: () => Promise<PoolClientLike>;
  query?: (textOrConfig: string | { text: string; values?: unknown[] }, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  end?: () => Promise<void>;
}

export function createReadOnlyPool<T extends PoolLike>(
  pool: T,
  audit?: ReadOnlyAudit,
): PoolLike {
  const guardAndRun = async (
    runner: (
      textOrConfig: string | { text: string; values?: unknown[] },
      params?: unknown[],
    ) => Promise<{ rows: unknown[] }>,
    textOrConfig: string | { text: string; values?: unknown[] },
    params?: unknown[],
  ) => {
    const sqlText =
      typeof textOrConfig === "string"
        ? textOrConfig
        : textOrConfig && typeof textOrConfig === "object"
          ? textOrConfig.text
          : "";
    try {
      assertReadOnlySelectSql(sqlText);
    } catch (err) {
      if (audit) audit.blockedWritesCount += 1;
      throw err;
    }
    if (audit) audit.selectQueriesCount += 1;
    return runner(textOrConfig, params);
  };

  return {
    async connect() {
      const client = await pool.connect();
      return {
        async query(
          textOrConfig: string | { text: string; values?: unknown[] },
          params?: unknown[],
        ) {
          return guardAndRun(
            (t, p) => client.query(t, p),
            textOrConfig,
            params,
          );
        },
        release() {
          client.release();
        },
      };
    },
    ...(typeof pool.query === "function"
      ? {
          async query(
            textOrConfig: string | { text: string; values?: unknown[] },
            params?: unknown[],
          ) {
            return guardAndRun(
              (t, p) => pool.query!(t, p),
              textOrConfig,
              params,
            );
          },
        }
      : {}),
    async end() {
      if (typeof pool.end === "function") {
        await pool.end();
      }
    },
  };
}

const activePgliteLocks = new Set<number>();

function parseSettingJsonOrText(raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

function toOptionalEpochMs(raw: unknown): number | null {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : null;
}

function createSqlPoolAdapter(sql: Sql) {
  const client = {
    async query(
      sqlTextOrConfig: string | { text: string; values?: unknown[] },
      params: unknown[] = [],
    ) {
      const sqlText =
        typeof sqlTextOrConfig === "string" ? sqlTextOrConfig : sqlTextOrConfig.text;
      const effectiveParams =
        typeof sqlTextOrConfig === "string"
          ? params
          : (sqlTextOrConfig.values ?? params);
      const normalized = sqlText.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT pg_try_advisory_lock")) {
        const lockId = Number(effectiveParams[0] ?? 849201);
        if (activePgliteLocks.has(lockId)) {
          return { rows: [{ locked: false }] };
        }
        activePgliteLocks.add(lockId);
        return { rows: [{ locked: true }] };
      }
      if (normalized.startsWith("SELECT pg_advisory_unlock")) {
        const lockId = Number(effectiveParams[0] ?? 849201);
        activePgliteLocks.delete(lockId);
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      const rows = await sql.query(sqlText, effectiveParams);
      return { rows };
    },
    release() {},
  };

  return {
    async connect() {
      return client;
    },
    async end() {},
  };
}

export async function getCalendarSyncStatus(deps?: {
  sql?: Sql;
}): Promise<CalendarSyncStatus> {
  const sql = deps?.sql ?? (await getSql());

  const [
    [scheduleRow],
    [animeRow],
    [seasonRow],
    [rangeRow],
    settingsRows,
  ] = await Promise.all([
    sql
      .query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM "catalog_airing_schedule";`,
      )
      .catch(() => [{ count: "0" }]),
    sql
      .query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM "catalog_anime";`,
      )
      .catch(() => [{ count: "0" }]),
    sql
      .query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM "catalog_season";`,
      )
      .catch(() => [{ count: "0" }]),
    sql
      .query<{ min_at: string | null; max_at: string | null }>(
        `SELECT
           MIN("airingAt")::text AS min_at,
           MAX("airingAt")::text AS max_at
         FROM "catalog_airing_schedule";`,
      )
      .catch(() => [{ min_at: null, max_at: null }]),
    sql
      .query<{ key: string; value: string }>(
        `SELECT "key", "value"
         FROM "admin_settings"
         WHERE "key" IN (
           'anilist_sync_initial_completed',
           'anilist_sync_schedule_last_timestamp',
           'anilist_sync_last_timestamp',
           'anilist_sync_checkpoint',
           'anilist_sync_last_summary'
         );`,
      )
      .catch(() => [] as Array<{ key: string; value: string }>),
  ]);

  const settingsMap = new Map<string, unknown>();
  for (const row of settingsRows) {
    settingsMap.set(row.key, parseSettingJsonOrText(row.value));
  }

  const rawInitial = settingsMap.get("anilist_sync_initial_completed");
  const rawCheckpoint = settingsMap.get("anilist_sync_checkpoint");
  const rawSummary = settingsMap.get("anilist_sync_last_summary");

  return {
    dbSource,
    counts: {
      scheduleCount: parseInt(scheduleRow?.count || "0", 10) || 0,
      animeCount: parseInt(animeRow?.count || "0", 10) || 0,
      seasonCount: parseInt(seasonRow?.count || "0", 10) || 0,
    },
    scheduleRange: {
      minAiringAt: rangeRow?.min_at ?? null,
      maxAiringAt: rangeRow?.max_at ?? null,
    },
    settings: {
      initialCompleted: rawInitial === true || String(rawInitial) === "true",
      lastScheduleTimestamp: toOptionalEpochMs(
        settingsMap.get("anilist_sync_schedule_last_timestamp"),
      ),
      lastCatalogTimestamp: toOptionalEpochMs(
        settingsMap.get("anilist_sync_last_timestamp"),
      ),
      checkpoint:
        rawCheckpoint &&
        typeof rawCheckpoint === "object" &&
        !Array.isArray(rawCheckpoint)
          ? (rawCheckpoint as Record<string, unknown>)
          : null,
      lastSummary:
        rawSummary && typeof rawSummary === "object" && !Array.isArray(rawSummary)
          ? (rawSummary as Record<string, unknown>)
          : null,
    },
  };
}

export async function runAdminCalendarSync(options?: {
  mode?: CalendarSyncMode;
  dryRun?: boolean;
  dryRunCursor?: DryRunCursor | null;
  scheduleDaysForward?: number;
  timeBudgetMs?: number;
  fullLimits?: Record<string, number>;
  sql?: Sql;
  pool?: unknown;
  redis?: unknown;
  fetchImpl?: typeof fetch;
  rateLimitDelayMs?: number;
  retries?: number;
  now?: () => Date;
  request?: Request;
  waitUntil?: (promise: Promise<unknown>) => void;
  tursoSyncOptions?: TursoSyncOptions;
}): Promise<CalendarSyncResult> {
  if (!isExternalAniListEnabled() && !options?.fetchImpl) {
    throw new Error(EXTERNAL_ANILIST_DISABLED_MESSAGE);
  }
  const mode: CalendarSyncMode = options?.mode ?? "schedule";
  const isDryRun = options?.dryRun === true;
  const scheduleDaysForward = options?.scheduleDaysForward ?? 90;
  const timeBudgetMs = options?.timeBudgetMs ?? (isDryRun ? 18000 : 25000);

  const readOnlyAudit: ReadOnlyAudit | undefined = isDryRun
    ? {
        selectQueriesCount: 0,
        blockedWritesCount: 0,
        redisWritesCount: 0,
        tursoSyncCallsCount: 0,
      }
    : undefined;

  let rawPool = options?.pool as PoolLike | undefined;
  let ownsPool = false;

  if (!rawPool) {
    if (!options?.sql && dbSource === "neon" && process.env.DATABASE_URL) {
      const { default: pg } = await import("pg");
      rawPool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 2,
        connectionTimeoutMillis: 8000,
      });
      ownsPool = true;
    } else {
      const baseSql = options?.sql ?? (await getSql());
      const effectiveSql =
        isDryRun && readOnlyAudit
          ? createReadOnlySql(baseSql, readOnlyAudit)
          : baseSql;
      rawPool = createSqlPoolAdapter(effectiveSql);
    }
  }

  const poolToUse =
    isDryRun && readOnlyAudit
      ? createReadOnlyPool(rawPool, readOnlyAudit)
      : rawPool;

  try {
    const syncMod = (await import("../../scripts/anilist-sync.mjs")) as {
      runSync: (opts: Record<string, unknown>) => Promise<CalendarSyncResult>;
    };

    const result = await syncMod.runSync({
      pool: poolToUse,
      ...(isDryRun
        ? {
            dryRun: true,
            dryRunCursor: options?.dryRunCursor ?? null,
            redis: null,
            redisPublic1: null,
            redisPublic2: null,
            redisPublic3: null,
          }
        : options?.redis !== undefined
          ? { redis: options.redis }
          : {
              redisPublic1: getRedisPublicClient({ silent: true }),
              redisPublic2: getRedisPublic2Client({ silent: true }),
              redisPublic3: getRedisPublic3Client(),
            }),
      mode,
      scheduleDaysForward,
      timeBudgetMs,
      ...(options?.fullLimits ? { fullLimits: options.fullLimits } : {}),
      scheduleLimits: { maxSchedulePages: 60 },
      ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options?.rateLimitDelayMs !== undefined
        ? { rateLimitDelayMs: options.rateLimitDelayMs }
        : {}),
      ...(options?.retries !== undefined ? { retries: options.retries } : {}),
      ...(options?.now ? { now: options.now } : {}),
    });

    if (isDryRun || result.dryRun) {
      return {
        ...result,
        dryRun: true,
        readOnlyVerified: true,
        timestampUpdated: false,
        ...(readOnlyAudit ? { readOnlyAudit } : {}),
      };
    }

    if (result.status !== "skipped_locked" && !result.dryRun) {
      const touchedIds = Array.isArray(result.touchedAnimeIds)
        ? result.touchedAnimeIds
        : [];
      const hasCatalogWrites =
        (result.totalInserted ?? 0) > 0 ||
        (result.totalUpdated ?? 0) > 0 ||
        touchedIds.length > 0;

      if (hasCatalogWrites) {
        try {
          result.tursoSync = await triggerReliableTursoCatalogSync({
            trigger: `admin_calendar_sync:${mode}`,
            animeIds: touchedIds,
            request: options?.request,
            waitUntil: options?.waitUntil,
            syncOptions: options?.tursoSyncOptions,
          });
        } catch (tursoErr) {
          console.warn(
            "[calendar-sync] Aviso ao propagar alterações para o Turso:",
            sanitizeCalendarSyncErrorMessage(
              tursoErr instanceof Error ? tursoErr.message : String(tursoErr),
            ),
          );
        }
      }

      invalidateLocalCalendarCaches();
      const redisOverride =
        options?.redis === null
          ? null
          : options?.redis &&
              typeof (options.redis as { eval?: unknown }).eval === "function"
            ? (options.redis as unknown as RedisEvalClient)
            : undefined;
      await Promise.allSettled([
        invalidateServerCatalogCachesAsync(
          undefined,
          touchedIds.length > 0 ? { extraIds: touchedIds } : undefined,
          redisOverride,
          { sourceScope: "all" },
        ),
        invalidateRedisCalendar(
          options?.redis === null
            ? null
            : options?.redis &&
                typeof (options.redis as { eval?: unknown }).eval === "function"
              ? (options.redis as unknown as Parameters<typeof invalidateRedisCalendar>[0])
              : undefined,
        ),
        invalidateRedisNewsCalendar(
          options?.redis === null
            ? null
            : options?.redis &&
                typeof (options.redis as { eval?: unknown }).eval === "function"
              ? (options.redis as unknown as Parameters<typeof invalidateRedisNewsCalendar>[0])
              : undefined,
        ),
      ]);
    }

    return result;
  } catch (err) {
    if (err instanceof ReadOnlyGuardError) {
      throw err;
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(sanitizeCalendarSyncErrorMessage(rawMsg));
  } finally {
    if (
      ownsPool &&
      rawPool &&
      typeof rawPool.end === "function"
    ) {
      await rawPool.end().catch(() => {});
    }
  }
}

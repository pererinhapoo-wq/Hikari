import { RequestScopedPromiseCache } from "@/lib/request-scoped-promise-cache.server";
import { getSql, type Sql } from "@/lib/db";
import {
  getOperationsSql,
  isOperationsMaintenanceKey,
} from "@/lib/operations-db";
import {
  emitCacheDiagnostic,
  getRedisPublicSettingsWithFence,
  invalidateRedisPublicSettings,
  resolveRedisReadDiagnosticStatus,
  scheduleRedisBackgroundWrite,
  setRedisPublicSettings,
  type RedisEvalClient,
  type RedisInvalidationResult,
} from "@/lib/redis";
import {
  type HikariAdminSettings,
  type HikariPublicSettings,
  DEFAULT_ADMIN_SETTINGS,
  DEFAULT_PUBLIC_SETTINGS,
  adminSettingsSchema,
  buildUnavailablePublicSettings,
  toPublicSettings,
} from "./settings-types";

export class OperationsMaintenanceUnavailableError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "OperationsMaintenanceUnavailableError";
    this.cause = options?.cause;
  }
}

export interface SettingsDbOverrides {
  coreSqlOverride?: Sql;
  operationsSqlOverride?: Sql;
}

const ALL_ADMIN_SETTING_KEYS = Object.keys(DEFAULT_ADMIN_SETTINGS);
const OPERATIONS_SETTING_KEYS = ALL_ADMIN_SETTING_KEYS.filter((k) =>
  isOperationsMaintenanceKey(k),
);
const CORE_SETTING_KEYS = ALL_ADMIN_SETTING_KEYS.filter(
  (k) => !isOperationsMaintenanceKey(k),
);

let cachedCorePublicSettings: HikariPublicSettings | null = null;
let lastPublicCacheTime = 0;
const corePublicSettingsInFlight = new RequestScopedPromiseCache<HikariPublicSettings>();
let publicSettingsCacheEpoch = 0;
const PUBLIC_CACHE_TTL_MS = 60 * 1000; // 60s cache

export function invalidatePublicSettingsCache(options?: {
  skipRedis?: boolean;
  redisOverride?: RedisEvalClient | null;
}): void {
  publicSettingsCacheEpoch += 1;
  cachedCorePublicSettings = null;
  lastPublicCacheTime = 0;
  corePublicSettingsInFlight.clear();
  if (!options?.skipRedis) {
    void invalidateRedisPublicSettings(options?.redisOverride).catch(() => {});
  }
}

export async function invalidatePublicSettingsCacheAsync(options?: {
  skipRedis?: boolean;
  redisOverride?: RedisEvalClient | null;
}): Promise<RedisInvalidationResult> {
  invalidatePublicSettingsCache({ skipRedis: true });
  if (options?.skipRedis) {
    emitCacheDiagnostic({
      domain: "public_settings",
      event: "invalidation",
      status: "local_only",
    });
    return { ok: true, skipped: true };
  }
  const res = await invalidateRedisPublicSettings(options?.redisOverride);
  emitCacheDiagnostic({
    domain: "public_settings",
    event: res.ok ? "invalidation" : "redis_failure",
    status: res.ok ? "ok" : "invalidation_failed",
    ...(res.error ? { error: res.error } : {}),
  });
  return res;
}

function parseSettingRows(
  rows: Array<{ key: string; value: string }>,
  allowedKeyFilter: (key: string) => boolean,
): Map<string, unknown> {
  const dbMap = new Map<string, unknown>();
  for (const r of rows) {
    if (!allowedKeyFilter(r.key)) continue;
    try {
      dbMap.set(r.key, JSON.parse(r.value));
    } catch {
      dbMap.set(r.key, r.value);
    }
  }
  return dbMap;
}

function parseMaintenanceModeStrict(rawValue: unknown): boolean {
  if (typeof rawValue === "boolean") {
    return rawValue;
  }
  if (typeof rawValue === "string") {
    const normalized = rawValue.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  throw new OperationsMaintenanceUnavailableError(
    "Valor inválido para maintenance_mode no OPERATIONS.",
  );
}

function parseMaintenanceBypassStrict(rawValue: unknown): boolean {
  if (rawValue === undefined || rawValue === null) {
    return DEFAULT_ADMIN_SETTINGS.maintenance_allow_admin_bypass;
  }
  if (typeof rawValue === "boolean") {
    return rawValue;
  }
  if (typeof rawValue === "string") {
    const normalized = rawValue.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  throw new OperationsMaintenanceUnavailableError(
    "Valor inválido para maintenance_allow_admin_bypass no OPERATIONS.",
  );
}

function extractMaintenanceSettingsFromRows(
  rows: Array<{ key: string; value: string }>,
): {
  maintenance_mode: boolean;
  maintenance_message: string;
  maintenance_allow_admin_bypass: boolean;
} {
  const dbMap = parseSettingRows(rows, isOperationsMaintenanceKey);
  const modeRaw = dbMap.get("maintenance_mode");
  const messageRaw = dbMap.get("maintenance_message");
  const bypassRaw = dbMap.get("maintenance_allow_admin_bypass");

  return {
    maintenance_mode:
      modeRaw === undefined || modeRaw === null
        ? DEFAULT_ADMIN_SETTINGS.maintenance_mode
        : parseMaintenanceModeStrict(modeRaw),
    maintenance_message:
      typeof messageRaw === "string"
        ? messageRaw
        : DEFAULT_ADMIN_SETTINGS.maintenance_message,
    maintenance_allow_admin_bypass: parseMaintenanceBypassStrict(bypassRaw),
  };
}

function neutralizeMaintenanceFields(
  settings: HikariPublicSettings,
): HikariPublicSettings {
  return {
    ...settings,
    maintenance: {
      active: DEFAULT_PUBLIC_SETTINGS.maintenance.active,
      message: DEFAULT_PUBLIC_SETTINGS.maintenance.message,
      allow_admin_bypass: DEFAULT_PUBLIC_SETTINGS.maintenance.allow_admin_bypass,
      unavailable: false,
      failClosed: false,
      status: "ok",
    },
  };
}

async function upsertAdminSettingsEntries(
  sql: Sql,
  entries: Array<[string, unknown]>,
): Promise<void> {
  if (entries.length === 0) return;

  if (entries.length === 1) {
    const [key, value] = entries[0];
    await sql.query(
      `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE
       SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP;`,
      [key, JSON.stringify(value)],
    );
    return;
  }

  const keys = entries.map(([k]) => k);
  const values = entries.map(([, v]) => JSON.stringify(v));
  await sql.query(
    `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
     SELECT k, v, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
     FROM UNNEST($1::text[], $2::text[]) AS t(k, v)
     ON CONFLICT ("key") DO UPDATE
     SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP;`,
    [keys, values],
  );
}

export async function loadMaintenanceSettingsFromOperations(
  operationsSqlOverride?: Sql,
): Promise<{
  maintenance_mode: boolean;
  maintenance_message: string;
  maintenance_allow_admin_bypass: boolean;
}> {
  try {
    const operationsSql = operationsSqlOverride ?? (await getOperationsSql());
    const rows = await operationsSql.query<{ key: string; value: string }>(
      `SELECT "key", "value" FROM "admin_settings" WHERE "key" = ANY($1::text[]);`,
      [OPERATIONS_SETTING_KEYS],
    );
    if (!Array.isArray(rows)) {
      throw new OperationsMaintenanceUnavailableError(
        "Resposta inválida ao consultar manutenção no OPERATIONS.",
      );
    }
    return extractMaintenanceSettingsFromRows(rows);
  } catch (err) {
    if (err instanceof OperationsMaintenanceUnavailableError) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new OperationsMaintenanceUnavailableError(
      `OPERATIONS indisponível ao consultar manutenção: ${detail}`,
      { cause: err },
    );
  }
}

async function fetchCoreSettingRowsSafe(
  coreSqlOverride?: Sql,
  dbStart = performance.now(),
): Promise<Array<{ key: string; value: string }>> {
  try {
    const coreSql = coreSqlOverride ?? (await getSql());
    const rows = await coreSql.query<{ key: string; value: string }>(
      `SELECT "key", "value" FROM "admin_settings" WHERE "key" = ANY($1::text[]);`,
      [CORE_SETTING_KEYS],
    );
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.warn(
      "[settings.server] CORE indisponível ao consultar chaves não-OPERATIONS; mantendo defaults do CORE e valores reais do OPERATIONS:",
      err,
    );
    emitCacheDiagnostic({
      domain: "public_settings",
      event: "neon_query_error",
      durationMs: performance.now() - dbStart,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

function mergeCoreRowsWithMaintenance(
  coreRows: Array<{ key: string; value: string }>,
  maintenance: {
    maintenance_mode: boolean;
    maintenance_message: string;
    maintenance_allow_admin_bypass: boolean;
  },
): HikariAdminSettings {
  const mergedCore: Record<string, unknown> = {
    ...DEFAULT_ADMIN_SETTINGS,
  };
  const coreMap = parseSettingRows(
    coreRows,
    (k) => k in DEFAULT_ADMIN_SETTINGS && !isOperationsMaintenanceKey(k),
  );
  for (const [k, v] of coreMap.entries()) {
    if (v !== undefined && v !== null) {
      mergedCore[k] = v;
    }
  }

  const candidate: Record<string, unknown> = {
    ...mergedCore,
    ...maintenance,
  };

  const parseResult = adminSettingsSchema.safeParse(candidate);
  if (parseResult.success) {
    return parseResult.data;
  }

  console.warn(
    "[settings.server] Schema validation fallback apenas para campos CORE; preservando estado real de manutenção do OPERATIONS:",
    parseResult.error,
  );
  return {
    ...DEFAULT_ADMIN_SETTINGS,
    ...maintenance,
  };
}

export async function fetchAllSettingsFromDbStrict(
  options?: SettingsDbOverrides,
): Promise<HikariAdminSettings> {
  const dbStart = performance.now();

  const [coreResult, opsResult] = await Promise.allSettled([
    fetchCoreSettingRowsSafe(options?.coreSqlOverride, dbStart),
    loadMaintenanceSettingsFromOperations(options?.operationsSqlOverride),
  ]);

  if (opsResult.status === "rejected") {
    emitCacheDiagnostic({
      domain: "public_settings",
      event: "neon_query_error",
      durationMs: performance.now() - dbStart,
      error:
        opsResult.reason instanceof Error
          ? opsResult.reason.message
          : String(opsResult.reason),
    });
    throw opsResult.reason;
  }

  const coreRows = coreResult.status === "fulfilled" ? coreResult.value : [];
  emitCacheDiagnostic({
    domain: "public_settings",
    event: "neon_query",
    count: coreRows.length,
    durationMs: performance.now() - dbStart,
  });

  return mergeCoreRowsWithMaintenance(coreRows, opsResult.value);
}

/**
 * Carrega todas as configurações mesclando CORE (com fallback para defaults caso o CORE esteja indisponível)
 * e OPERATIONS (fail-closed: nunca mascara indisponibilidade do OPERATIONS como maintenance_mode = false).
 */
export async function loadAllSettingsFromDb(
  options?: SettingsDbOverrides,
): Promise<HikariAdminSettings> {
  return fetchAllSettingsFromDbStrict(options);
}

export async function saveSettingsWithInvalidation(
  updates: Partial<HikariAdminSettings>,
  options?: { redisOverride?: RedisEvalClient | null } & SettingsDbOverrides,
): Promise<{
  settings: HikariAdminSettings;
  cacheInvalidation: RedisInvalidationResult;
}> {
  const entries = Object.entries(updates).filter(
    ([k, v]) => k in DEFAULT_ADMIN_SETTINGS && v !== undefined,
  );

  const coreEntries = entries.filter(([k]) => !isOperationsMaintenanceKey(k));
  const operationsEntries = entries.filter(([k]) => isOperationsMaintenanceKey(k));

  if (coreEntries.length === 0 && operationsEntries.length === 0) {
    const settings = await loadAllSettingsFromDb(options);
    return { settings, cacheInvalidation: { ok: true, skipped: true } };
  }

  const writeTasks: Array<Promise<void>> = [];
  if (coreEntries.length > 0) {
    writeTasks.push(
      (async () => {
        const coreSql = options?.coreSqlOverride ?? (await getSql());
        await upsertAdminSettingsEntries(coreSql, coreEntries);
      })(),
    );
  }
  if (operationsEntries.length > 0) {
    writeTasks.push(
      (async () => {
        const operationsSql =
          options?.operationsSqlOverride ?? (await getOperationsSql());
        await upsertAdminSettingsEntries(operationsSql, operationsEntries);
      })(),
    );
  }

  await Promise.all(writeTasks);

  const cacheInvalidation = await invalidatePublicSettingsCacheAsync({
    redisOverride: options?.redisOverride,
  });
  const settings = await loadAllSettingsFromDb(options);
  return { settings, cacheInvalidation };
}

export async function saveSettingsToDb(
  updates: Partial<HikariAdminSettings>,
  options?: SettingsDbOverrides,
): Promise<HikariAdminSettings> {
  const { settings } = await saveSettingsWithInvalidation(updates, options);
  return settings;
}

const corePublicSettingsRequestCache = new WeakMap<
  Request,
  Promise<HikariPublicSettings>
>();

async function loadCorePublicSettingsCached(
  options?: {
    redisOverride?: RedisEvalClient | null;
  } & Pick<SettingsDbOverrides, "coreSqlOverride">,
): Promise<HikariPublicSettings> {
  // Quando coreSqlOverride é fornecido sem redisOverride, consulta diretamente o override do CORE
  // sem ler/poluir os caches globais L1/L2/request.
  if (options?.coreSqlOverride && options.redisOverride === undefined) {
    const coreRows = await fetchCoreSettingRowsSafe(options.coreSqlOverride);
    return neutralizeMaintenanceFields(
      toPublicSettings(
        mergeCoreRowsWithMaintenance(coreRows, {
          maintenance_mode: DEFAULT_ADMIN_SETTINGS.maintenance_mode,
          maintenance_message: DEFAULT_ADMIN_SETTINGS.maintenance_message,
          maintenance_allow_admin_bypass:
            DEFAULT_ADMIN_SETTINGS.maintenance_allow_admin_bypass,
        }),
      ),
    );
  }

  const { getCurrentRequestSafe } = await import("@/lib/ssr-cache-headers.server");
  const req = getCurrentRequestSafe();
  if (req && !options?.redisOverride) {
    const cached = corePublicSettingsRequestCache.get(req);
    if (cached) {
      return cached;
    }
  }

  const promise = (async (): Promise<HikariPublicSettings> => {
    const now = Date.now();
    if (cachedCorePublicSettings && now - lastPublicCacheTime < PUBLIC_CACHE_TTL_MS) {
      emitCacheDiagnostic({
        domain: "public_settings",
        event: "l1_hit",
        status: "l1_hit",
      });
      return cachedCorePublicSettings;
    }

    const existingFlight = corePublicSettingsInFlight.get("public");
    if (existingFlight) {
      return existingFlight;
    }

    const requestEpoch = publicSettingsCacheEpoch;
    let flightRef: Promise<HikariPublicSettings> | null = null;

    const currentFlight = (async (): Promise<HikariPublicSettings> => {
      const startedAt = performance.now();
      try {
        const redisRead = await getRedisPublicSettingsWithFence(options?.redisOverride);
        if (redisRead.status === "hit" && redisRead.data) {
          const coreSnapshot = neutralizeMaintenanceFields(redisRead.data);
          if (requestEpoch === publicSettingsCacheEpoch) {
            cachedCorePublicSettings = coreSnapshot;
            lastPublicCacheTime = Date.now();
          }
          emitCacheDiagnostic({
            domain: "public_settings",
            event: "l2_hit",
            status: "redis_hit",
            durationMs: performance.now() - startedAt,
          });
          return coreSnapshot;
        }

        emitCacheDiagnostic({
          domain: "public_settings",
          event: "miss",
          status: resolveRedisReadDiagnosticStatus(redisRead),
        });

        const fetchStartedAt = Date.now();
        const coreRows = await fetchCoreSettingRowsSafe(
          options?.coreSqlOverride,
          startedAt,
        );
        const coreSnapshot = neutralizeMaintenanceFields(
          toPublicSettings(
            mergeCoreRowsWithMaintenance(coreRows, {
              maintenance_mode: DEFAULT_ADMIN_SETTINGS.maintenance_mode,
              maintenance_message: DEFAULT_ADMIN_SETTINGS.maintenance_message,
              maintenance_allow_admin_bypass:
                DEFAULT_ADMIN_SETTINGS.maintenance_allow_admin_bypass,
            }),
          ),
        );

        if (requestEpoch === publicSettingsCacheEpoch) {
          cachedCorePublicSettings = coreSnapshot;
          lastPublicCacheTime = Date.now();
          if (redisRead.fence) {
            scheduleRedisBackgroundWrite(
              setRedisPublicSettings(
                coreSnapshot,
                redisRead.fence,
                fetchStartedAt,
                options?.redisOverride,
              ),
              "setRedisPublicSettings",
            );
          }
        }
        emitCacheDiagnostic({
          domain: "public_settings",
          event: "rebuild",
          status: "ok",
          durationMs: performance.now() - startedAt,
        });
        return coreSnapshot;
      } catch (err) {
        console.warn(
          "[settings.server] Falha ao carregar configurações CORE; usando defaults CORE:",
          err,
        );
        emitCacheDiagnostic({
          domain: "public_settings",
          event: "rebuild_failure",
          error: err instanceof Error ? err.message : String(err),
          durationMs: performance.now() - startedAt,
        });
        return DEFAULT_PUBLIC_SETTINGS;
      } finally {
        if (corePublicSettingsInFlight.get("public") === flightRef) {
          corePublicSettingsInFlight.delete("public");
        }
      }
    })();

    flightRef = currentFlight;
    corePublicSettingsInFlight.set("public", currentFlight);
    return currentFlight;
  })();

  if (req && !options?.redisOverride) {
    corePublicSettingsRequestCache.set(req, promise);
  }

  return promise;
}

/**
 * Carrega configurações públicas combinando:
 * - Configurações CORE via cache L1 / Redis L2 / request-scoped (com defaults seguros se o CORE cair).
 * - Estado de manutenção SEMPRE consultado diretamente no OPERATIONS (zero cache L1/L2/request),
 *   falhando fechado com `unavailable: true, failClosed: true, status: "unavailable", active: true`
 *   caso o OPERATIONS esteja indisponível ou retorne valor inválido.
 */
export async function loadPublicSettingsFromDb(
  options?: {
    redisOverride?: RedisEvalClient | null;
  } & SettingsDbOverrides,
): Promise<HikariPublicSettings> {
  const startedAt = performance.now();
  const [corePublic, maintenanceResult] = await Promise.all([
    loadCorePublicSettingsCached(options),
    loadMaintenanceSettingsFromOperations(options?.operationsSqlOverride).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ]);

  if (!maintenanceResult.ok) {
    console.warn(
      "[settings.server] OPERATIONS indisponível ao carregar configurações públicas (fail-closed ativo):",
      maintenanceResult.error instanceof Error
        ? maintenanceResult.error.message
        : String(maintenanceResult.error),
    );
    emitCacheDiagnostic({
      domain: "public_settings",
      event: "rebuild_failure",
      error:
        maintenanceResult.error instanceof Error
          ? maintenanceResult.error.message
          : String(maintenanceResult.error),
      durationMs: performance.now() - startedAt,
    });
    return buildUnavailablePublicSettings(corePublic);
  }

  const m = maintenanceResult.value;
  return {
    ...corePublic,
    maintenance: {
      active: Boolean(m.maintenance_mode),
      message:
        m.maintenance_message || DEFAULT_PUBLIC_SETTINGS.maintenance.message,
      allow_admin_bypass: m.maintenance_allow_admin_bypass !== false,
      unavailable: false,
      failClosed: false,
      status: "ok",
    },
  };
}

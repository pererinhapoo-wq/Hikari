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
  toPublicSettings,
} from "./settings-types";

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

let cachedPublicSettings: HikariPublicSettings | null = null;
let lastPublicCacheTime = 0;
const publicSettingsInFlight = new RequestScopedPromiseCache<HikariPublicSettings>();
let publicSettingsCacheEpoch = 0;
const PUBLIC_CACHE_TTL_MS = 60 * 1000; // 60s cache

export function invalidatePublicSettingsCache(options?: {
  skipRedis?: boolean;
  redisOverride?: RedisEvalClient | null;
}): void {
  publicSettingsCacheEpoch += 1;
  cachedPublicSettings = null;
  lastPublicCacheTime = 0;
  publicSettingsInFlight.clear();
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
  const operationsSql = operationsSqlOverride ?? (await getOperationsSql());
  const rows = await operationsSql.query<{ key: string; value: string }>(
    `SELECT "key", "value" FROM "admin_settings" WHERE "key" = ANY($1::text[]);`,
    [OPERATIONS_SETTING_KEYS],
  );
  const dbMap = parseSettingRows(rows ?? [], isOperationsMaintenanceKey);

  const modeRaw = dbMap.get("maintenance_mode");
  const messageRaw = dbMap.get("maintenance_message");
  const bypassRaw = dbMap.get("maintenance_allow_admin_bypass");

  return {
    maintenance_mode:
      modeRaw === undefined || modeRaw === null
        ? DEFAULT_ADMIN_SETTINGS.maintenance_mode
        : Boolean(modeRaw),
    maintenance_message:
      typeof messageRaw === "string"
        ? messageRaw
        : DEFAULT_ADMIN_SETTINGS.maintenance_message,
    maintenance_allow_admin_bypass:
      bypassRaw === undefined || bypassRaw === null
        ? DEFAULT_ADMIN_SETTINGS.maintenance_allow_admin_bypass
        : bypassRaw !== false,
  };
}

export async function fetchAllSettingsFromDbStrict(
  options?: SettingsDbOverrides,
): Promise<HikariAdminSettings> {
  const dbStart = performance.now();

  const corePromise = (async () => {
    const coreSql = options?.coreSqlOverride ?? (await getSql());
    return coreSql.query<{ key: string; value: string }>(
      `SELECT "key", "value" FROM "admin_settings" WHERE "key" = ANY($1::text[]);`,
      [CORE_SETTING_KEYS],
    );
  })();

  const opsPromise = (async () => {
    const operationsSql =
      options?.operationsSqlOverride ?? (await getOperationsSql());
    return operationsSql.query<{ key: string; value: string }>(
      `SELECT "key", "value" FROM "admin_settings" WHERE "key" = ANY($1::text[]);`,
      [OPERATIONS_SETTING_KEYS],
    );
  })();

  const [coreResult, opsResult] = await Promise.allSettled([
    corePromise,
    opsPromise,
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

  let coreRows: Array<{ key: string; value: string }> = [];
  if (coreResult.status === "fulfilled") {
    coreRows = coreResult.value ?? [];
  } else {
    console.warn(
      "[settings.server] CORE indisponível ao consultar chaves não-OPERATIONS; mantendo defaults do CORE e valores reais do OPERATIONS:",
      coreResult.reason,
    );
    emitCacheDiagnostic({
      domain: "public_settings",
      event: "neon_query_error",
      durationMs: performance.now() - dbStart,
      error:
        coreResult.reason instanceof Error
          ? coreResult.reason.message
          : String(coreResult.reason),
    });
  }

  const opsRows = opsResult.value ?? [];
  emitCacheDiagnostic({
    domain: "public_settings",
    event: "neon_query",
    count: coreRows.length + opsRows.length,
    durationMs: performance.now() - dbStart,
  });

  const merged: Record<string, unknown> = { ...DEFAULT_ADMIN_SETTINGS };

  const coreMap = parseSettingRows(
    coreRows,
    (k) => k in DEFAULT_ADMIN_SETTINGS && !isOperationsMaintenanceKey(k),
  );
  for (const [k, v] of coreMap.entries()) {
    if (v !== undefined && v !== null) {
      merged[k] = v;
    }
  }

  const opsMap = parseSettingRows(opsRows, isOperationsMaintenanceKey);
  for (const [k, v] of opsMap.entries()) {
    if (v !== undefined && v !== null) {
      merged[k] = v;
    }
  }

  const parseResult = adminSettingsSchema.safeParse(merged);
  if (parseResult.success) {
    return parseResult.data;
  }

  console.warn(
    "[settings.server] Schema validation fallback na leitura de admin_settings:",
    parseResult.error,
  );
  return DEFAULT_ADMIN_SETTINGS;
}

export async function loadAllSettingsFromDb(
  options?: SettingsDbOverrides,
): Promise<HikariAdminSettings> {
  try {
    return await fetchAllSettingsFromDbStrict(options);
  } catch (err) {
    console.warn("[settings.server] Erro ao consultar admin_settings do PostgreSQL:", err);
    return DEFAULT_ADMIN_SETTINGS;
  }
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

const publicSettingsRequestCache = new WeakMap<Request, Promise<HikariPublicSettings>>();

export async function loadPublicSettingsFromDb(
  options?: {
    redisOverride?: RedisEvalClient | null;
  } & SettingsDbOverrides,
): Promise<HikariPublicSettings> {
  const hasDbOverride = Boolean(
    options?.coreSqlOverride || options?.operationsSqlOverride,
  );

  if (hasDbOverride) {
    try {
      const all = await fetchAllSettingsFromDbStrict(options);
      return toPublicSettings(all);
    } catch (err) {
      console.warn(
        "[settings.server] Falha ao montar configurações públicas com override de banco:",
        err,
      );
      return DEFAULT_PUBLIC_SETTINGS;
    }
  }

  const { getCurrentRequestSafe } = await import("@/lib/ssr-cache-headers.server");
  const req = getCurrentRequestSafe();
  if (req && !options?.redisOverride) {
    const cached = publicSettingsRequestCache.get(req);
    if (cached) {
      return cached;
    }
  }

  const promise = (async (): Promise<HikariPublicSettings> => {
    const now = Date.now();
    if (cachedPublicSettings && now - lastPublicCacheTime < PUBLIC_CACHE_TTL_MS) {
      emitCacheDiagnostic({
        domain: "public_settings",
        event: "l1_hit",
        status: "l1_hit",
      });
      return cachedPublicSettings;
    }

    const existingFlight = publicSettingsInFlight.get("public");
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
          if (requestEpoch === publicSettingsCacheEpoch) {
            cachedPublicSettings = redisRead.data;
            lastPublicCacheTime = Date.now();
          }
          emitCacheDiagnostic({
            domain: "public_settings",
            event: "l2_hit",
            status: "redis_hit",
            durationMs: performance.now() - startedAt,
          });
          return redisRead.data;
        }

        emitCacheDiagnostic({
          domain: "public_settings",
          event: "miss",
          status: resolveRedisReadDiagnosticStatus(redisRead),
        });

        const fetchStartedAt = Date.now();
        const all = await fetchAllSettingsFromDbStrict(options);
        const publicSettings = toPublicSettings(all);

        if (requestEpoch === publicSettingsCacheEpoch) {
          cachedPublicSettings = publicSettings;
          lastPublicCacheTime = Date.now();
          if (redisRead.fence) {
            scheduleRedisBackgroundWrite(
              setRedisPublicSettings(
                publicSettings,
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
        return publicSettings;
      } catch (err) {
        console.warn("[settings.server] Falha ao montar configurações públicas:", err);
        emitCacheDiagnostic({
          domain: "public_settings",
          event: "rebuild_failure",
          error: err instanceof Error ? err.message : String(err),
          durationMs: performance.now() - startedAt,
        });
        return DEFAULT_PUBLIC_SETTINGS;
      } finally {
        if (publicSettingsInFlight.get("public") === flightRef) {
          publicSettingsInFlight.delete("public");
        }
      }
    })();

    flightRef = currentFlight;
    publicSettingsInFlight.set("public", currentFlight);
    return currentFlight;
  })();

  if (req && !options?.redisOverride) {
    publicSettingsRequestCache.set(req, promise);
  }

  return promise;
}

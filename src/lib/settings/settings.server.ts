import { RequestScopedPromiseCache } from "@/lib/request-scoped-promise-cache.server";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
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

async function fetchAllSettingsFromDbStrict(): Promise<HikariAdminSettings> {
  const dbStart = performance.now();
  const sql = await getHikariAdminSql();

  const allowedKeys = Object.keys(DEFAULT_ADMIN_SETTINGS);
  let rows: Array<{ key: string; value: string }>;
  try {
    rows = await sql.query<{ key: string; value: string }>(
      `SELECT "key", "value" FROM "admin_settings" WHERE "key" = ANY($1::text[]);`,
      [allowedKeys],
    );
    emitCacheDiagnostic({
      domain: "public_settings",
      event: "neon_query",
      count: Array.isArray(rows) ? rows.length : 0,
      durationMs: performance.now() - dbStart,
    });
  } catch (err) {
    emitCacheDiagnostic({
      domain: "public_settings",
      event: "neon_query_error",
      durationMs: performance.now() - dbStart,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  const dbMap = new Map<string, unknown>();
  for (const r of rows) {
    try {
      dbMap.set(r.key, JSON.parse(r.value));
    } catch {
      dbMap.set(r.key, r.value);
    }
  }

  const merged: Record<string, unknown> = { ...DEFAULT_ADMIN_SETTINGS };
  for (const [k, v] of dbMap.entries()) {
    if (k in DEFAULT_ADMIN_SETTINGS && v !== undefined && v !== null) {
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

export async function loadAllSettingsFromDb(): Promise<HikariAdminSettings> {
  try {
    return await fetchAllSettingsFromDbStrict();
  } catch (err) {
    console.warn("[settings.server] Erro ao consultar admin_settings do PostgreSQL:", err);
    return DEFAULT_ADMIN_SETTINGS;
  }
}

export async function saveSettingsWithInvalidation(
  updates: Partial<HikariAdminSettings>,
  options?: { redisOverride?: RedisEvalClient | null },
): Promise<{
  settings: HikariAdminSettings;
  cacheInvalidation: RedisInvalidationResult;
}> {
  const sql = await getHikariAdminSql();

  const entries = Object.entries(updates).filter(
    ([k, v]) => k in DEFAULT_ADMIN_SETTINGS && v !== undefined,
  );

  if (entries.length === 0) {
    const settings = await loadAllSettingsFromDb();
    return { settings, cacheInvalidation: { ok: true, skipped: true } };
  }

  if (entries.length === 1) {
    const [key, value] = entries[0];
    await sql.query(
      `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE
       SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP;`,
      [key, JSON.stringify(value)],
    );
  } else {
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

  const cacheInvalidation = await invalidatePublicSettingsCacheAsync({
    redisOverride: options?.redisOverride,
  });
  const settings = await loadAllSettingsFromDb();
  return { settings, cacheInvalidation };
}

export async function saveSettingsToDb(
  updates: Partial<HikariAdminSettings>,
): Promise<HikariAdminSettings> {
  const { settings } = await saveSettingsWithInvalidation(updates);
  return settings;
}

const publicSettingsRequestCache = new WeakMap<Request, Promise<HikariPublicSettings>>();

export async function loadPublicSettingsFromDb(options?: {
  redisOverride?: RedisEvalClient | null;
}): Promise<HikariPublicSettings> {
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
        const all = await fetchAllSettingsFromDbStrict();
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

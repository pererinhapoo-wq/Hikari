export type CacheDomain =
  | "home"
  | "hero"
  | "trending"
  | "catalog"
  | "search"
  | "recent"
  | "calendar_daily"
  | "calendar_weekly"
  | "visibility"
  | "anime_detail"
  | "sitemap"
  | "home_episodes"
  | "public_settings"
  | "invalidation"
  | "adult_news";

export interface CacheMetricsCounters {
  l1Hits: number;
  l1Misses: number;
  l1Expirations: number;
  l1Errors: number;
  l2Hits: number;
  l2Misses: number;
  l2Unavailable: number;
  l2Cooldowns: number;
  l2Expirations: number;
  l2Errors: number;
  l2Timeouts: number;
  rebuilds: number;
  fallbacks: number;
  repeatedQueriesCount: number;
  dbQueryErrors: number;
  dbQueriesByDomain: Record<CacheDomain, { count: number; totalDurationMs: number }>;
  dbQueriesByOrigin: Record<string, number>;
  dbQueryErrorsByOrigin: Record<string, number>;
}

// Janela curta de rastreamento de consultas repetidas (dedup/sliding window por fingerprint hash)
const recentQueryWindow = new Map<string, number>();
const REPEATED_QUERY_WINDOW_MS = 600;

export function createDefaultCacheMetrics(): CacheMetricsCounters {
  return {
    l1Hits: 0,
    l1Misses: 0,
    l1Expirations: 0,
    l1Errors: 0,
    l2Hits: 0,
    l2Misses: 0,
    l2Unavailable: 0,
    l2Cooldowns: 0,
    l2Expirations: 0,
    l2Errors: 0,
    l2Timeouts: 0,
    rebuilds: 0,
    fallbacks: 0,
    repeatedQueriesCount: 0,
    dbQueryErrors: 0,
    dbQueriesByDomain: {
      home: { count: 0, totalDurationMs: 0 },
      hero: { count: 0, totalDurationMs: 0 },
      trending: { count: 0, totalDurationMs: 0 },
      catalog: { count: 0, totalDurationMs: 0 },
      search: { count: 0, totalDurationMs: 0 },
      recent: { count: 0, totalDurationMs: 0 },
      calendar_daily: { count: 0, totalDurationMs: 0 },
      calendar_weekly: { count: 0, totalDurationMs: 0 },
      visibility: { count: 0, totalDurationMs: 0 },
      anime_detail: { count: 0, totalDurationMs: 0 },
      sitemap: { count: 0, totalDurationMs: 0 },
      home_episodes: { count: 0, totalDurationMs: 0 },
      public_settings: { count: 0, totalDurationMs: 0 },
      invalidation: { count: 0, totalDurationMs: 0 },
      adult_news: { count: 0, totalDurationMs: 0 },
    },
    dbQueriesByOrigin: {
      neon: 0,
      turso: 0,
      pglite: 0,
    },
    dbQueryErrorsByOrigin: {
      neon: 0,
      turso: 0,
      pglite: 0,
    },
  };
}

let metricsStore: CacheMetricsCounters = createDefaultCacheMetrics();

export function normalizeCacheDomain(
  rawDomain: string,
  meta?: Record<string, unknown>,
): CacheDomain {
  const d = (rawDomain || "").toLowerCase();
  if (d.includes("invalidat")) return "invalidation";
  if (d.includes("calendar")) {
    if (meta?.kind === "weekly") return "calendar_weekly";
    return "calendar_daily";
  }
  if (d.includes("hero")) return "hero";
  if (d.includes("trend")) return "trending";
  if (d.includes("recent")) return "recent";
  if (d.includes("home_episode")) return "home_episodes";
  if (d.includes("sitemap")) return "sitemap";
  if (d.includes("public_setting") || d.includes("setting")) return "public_settings";
  if (d.includes("adult")) return "adult_news";
  if (
    d.includes("anime_detail") ||
    d.includes("anime_info") ||
    d.includes("detail")
  ) {
    return "anime_detail";
  }
  if (d.includes("search") || d.includes("browse")) return "search";
  if (
    d.includes("catalog") ||
    d.includes("overlay") ||
    d.includes("episode")
  ) {
    return "catalog";
  }
  if (d.includes("visib")) return "visibility";
  return "home";
}

export function recordCacheEvent(
  event:
    | "l1_hit"
    | "l1_miss"
    | "l1_expiration"
    | "l1_error"
    | "l2_hit"
    | "l2_miss"
    | "l2_unavailable"
    | "l2_cooldown"
    | "l2_expiration"
    | "l2_error"
    | "l2_timeout"
    | "rebuild"
    | "fallback",
): void {
  try {
    switch (event) {
      case "l1_hit":
        metricsStore.l1Hits++;
        break;
      case "l1_miss":
        metricsStore.l1Misses++;
        break;
      case "l1_expiration":
        metricsStore.l1Expirations++;
        break;
      case "l1_error":
        metricsStore.l1Errors++;
        break;
      case "l2_hit":
        metricsStore.l2Hits++;
        break;
      case "l2_miss":
        metricsStore.l2Misses++;
        break;
      case "l2_unavailable":
        metricsStore.l2Unavailable++;
        break;
      case "l2_cooldown":
        metricsStore.l2Cooldowns++;
        break;
      case "l2_expiration":
        metricsStore.l2Expirations++;
        break;
      case "l2_error":
        metricsStore.l2Errors++;
        break;
      case "l2_timeout":
        metricsStore.l2Timeouts++;
        break;
      case "rebuild":
        metricsStore.rebuilds++;
        break;
      case "fallback":
        metricsStore.fallbacks++;
        break;
    }
  } catch {
    // Fail-open: métricas nunca derrubam a aplicação
  }
}

export function recordDbQuery(
  domain: CacheDomain,
  origin: string,
  durationMs: number,
  queryKey?: string,
): void {
  try {
    const safeDuration =
      typeof durationMs === "number" && Number.isFinite(durationMs)
        ? Math.max(0, durationMs)
        : 0;
    if (metricsStore.dbQueriesByDomain[domain]) {
      metricsStore.dbQueriesByDomain[domain].count++;
      metricsStore.dbQueriesByDomain[domain].totalDurationMs += safeDuration;
    } else {
      metricsStore.dbQueriesByDomain.home.count++;
      metricsStore.dbQueriesByDomain.home.totalDurationMs += safeDuration;
    }
    const cleanOrigin = (origin || "neon").toLowerCase();
    metricsStore.dbQueriesByOrigin[cleanOrigin] =
      (metricsStore.dbQueriesByOrigin[cleanOrigin] || 0) + 1;

    // Detecção não intrusiva de consultas repetidas na mesma janela temporal
    if (queryKey) {
      const now = Date.now();
      const last = recentQueryWindow.get(queryKey);
      if (last && now - last <= REPEATED_QUERY_WINDOW_MS) {
        metricsStore.repeatedQueriesCount++;
      }
      recentQueryWindow.set(queryKey, now);

      // Limpeza suave de entradas antigas se o mapa crescer
      if (recentQueryWindow.size > 200) {
        for (const [k, t] of recentQueryWindow.entries()) {
          if (now - t > REPEATED_QUERY_WINDOW_MS * 2) {
            recentQueryWindow.delete(k);
          }
        }
      }
    }
  } catch {
    // Fail-open
  }
}

export function recordDbQueryError(origin = "neon"): void {
  try {
    metricsStore.dbQueryErrors++;
    const cleanOrigin = (origin || "neon").toLowerCase();
    metricsStore.dbQueryErrorsByOrigin[cleanOrigin] =
      (metricsStore.dbQueryErrorsByOrigin[cleanOrigin] || 0) + 1;
  } catch {
    // Fail-open
  }
}

export function ingestCacheDiagnosticEvent(input: {
  domain: string;
  event: string;
  key?: string;
  status?: string;
  durationMs?: number;
  count?: number;
  error?: string;
  meta?: Record<string, unknown>;
}): void {
  try {
    const domain = normalizeCacheDomain(input.domain, input.meta);
    const cleanStatus = (input.status || "").toLowerCase();

    switch (input.event) {
      case "l1_hit":
        recordCacheEvent("l1_hit");
        break;
      case "l1_miss":
        recordCacheEvent("l1_miss");
        break;
      case "l2_hit":
        // Regra 1 & 6: L2 hit ocorre após L1 miss, exceto em re-leituras pós-lock que já registraram o miss inicial
        if (
          cleanStatus !== "double_check" &&
          cleanStatus !== "after_lock_wait" &&
          input.meta?.l1Checked !== false
        ) {
          recordCacheEvent("l1_miss");
        }
        recordCacheEvent("l2_hit");
        break;
      case "miss":
        if (input.meta?.l1Checked !== false) {
          recordCacheEvent("l1_miss");
        }
        // Regra 2 & 3: Redis indisponível, cooldown, erro ou timeout não são contados como miss real de Redis
        if (cleanStatus === "timeout") {
          recordCacheEvent("l2_timeout");
          recordCacheEvent("fallback");
        } else if (cleanStatus === "unavailable") {
          recordCacheEvent("l2_unavailable");
        } else if (cleanStatus === "cooldown") {
          recordCacheEvent("l2_cooldown");
          recordCacheEvent("fallback");
        } else if (cleanStatus === "failed" || cleanStatus === "error") {
          recordCacheEvent("l2_error");
          recordCacheEvent("fallback");
        } else {
          recordCacheEvent("l2_miss");
        }
        break;
      case "l2_timeout":
        if (input.meta?.l1Miss === true) {
          recordCacheEvent("l1_miss");
        }
        recordCacheEvent("l2_timeout");
        if (input.meta?.countsAsFallback !== false) {
          recordCacheEvent("fallback");
        }
        break;
      case "rebuild":
        // Regra 4 & 5: rebuild normal após expiração de TTL não incrementa fallbacks
        if (
          cleanStatus === "fallback" ||
          cleanStatus === "rebuild_fallback" ||
          cleanStatus === "rebuild_jikan" ||
          cleanStatus === "rebuild_kitsu" ||
          cleanStatus === "stale" ||
          cleanStatus === "degraded"
        ) {
          recordCacheEvent("fallback");
        } else {
          recordCacheEvent("rebuild");
        }
        break;
      case "fallback":
        recordCacheEvent("fallback");
        break;
      case "neon_query":
        // Regra 7: consulta SQL com falha não pode ser contabilizada como bem-sucedida
        if (cleanStatus === "error" || cleanStatus === "failed") {
          recordDbQueryError(
            typeof input.meta?.origin === "string" ? input.meta.origin : "neon",
          );
        } else {
          recordDbQuery(
            domain,
            typeof input.meta?.origin === "string" ? input.meta.origin : "neon",
            input.durationMs ?? 0,
            input.key,
          );
        }
        break;
      case "turso_query":
        if (cleanStatus === "error" || cleanStatus === "failed") {
          recordDbQueryError("turso");
        } else {
          recordDbQuery(domain, "turso", input.durationMs ?? 0, input.key);
        }
        break;
      case "db_query_error":
      case "neon_query_error":
      case "turso_query_error": {
        const errorOrigin =
          input.event === "turso_query_error"
            ? "turso"
            : input.event === "neon_query_error"
              ? "neon"
              : typeof input.meta?.origin === "string"
                ? input.meta.origin
                : "neon";
        recordDbQueryError(errorOrigin);
        break;
      }
      case "redis_failure":
        // Resumo agregado de invalidação não duplica erros já emitidos pelas sub-tarefas
        if (domain === "invalidation" && cleanStatus === "partial_failure") {
          break;
        }
        if (cleanStatus === "timeout" || cleanStatus === "invalidation_timeout") {
          recordCacheEvent("l2_timeout");
        } else {
          recordCacheEvent("l2_error");
        }
        if (
          cleanStatus !== "invalidation_failed" &&
          cleanStatus !== "invalidation_timeout" &&
          cleanStatus !== "partial_failure" &&
          input.meta?.countsAsFallback !== false
        ) {
          recordCacheEvent("fallback");
        }
        break;
      case "rebuild_failure":
        recordCacheEvent("l1_error");
        if (input.meta?.usedFallback === true) {
          recordCacheEvent("fallback");
        }
        break;
      case "invalidation":
        // Regra 6: evita incremento duplo em resumos agregados ou invalidação somente local/Redis
        if (domain === "invalidation") {
          break;
        }
        if (cleanStatus === "local_cleared" || cleanStatus === "local_only") {
          recordCacheEvent("l1_expiration");
        } else if (cleanStatus === "ok") {
          recordCacheEvent("l2_expiration");
        } else {
          recordCacheEvent("l1_expiration");
          recordCacheEvent("l2_expiration");
        }
        break;
      default:
        break;
    }
  } catch {
    // Fail-open
  }
}

export function getCacheMetricsSnapshot(): CacheMetricsCounters {
  return JSON.parse(JSON.stringify(metricsStore));
}

export function resetCacheMetricsForTests(): void {
  metricsStore = createDefaultCacheMetrics();
  recentQueryWindow.clear();
}

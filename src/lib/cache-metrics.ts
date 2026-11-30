export type CacheDomain =
  | "home"
  | "hero"
  | "trending"
  | "catalog"
  | "search"
  | "recent"
  | "calendar_daily"
  | "calendar_weekly"
  | "visibility";

export interface CacheMetricsCounters {
  l1Hits: number;
  l1Misses: number;
  l1Expirations: number;
  l1Errors: number;
  l2Hits: number;
  l2Misses: number;
  l2Expirations: number;
  l2Errors: number;
  l2Timeouts: number;
  fallbacks: number;
  repeatedQueriesCount: number;
  dbQueriesByDomain: Record<CacheDomain, { count: number; totalDurationMs: number }>;
  dbQueriesByOrigin: Record<string, number>;
}

// Janela curta de rastreamento de consultas repetidas (dedup/sliding window por fingerprint hash)
const recentQueryWindow = new Map<string, number>();
const REPEATED_QUERY_WINDOW_MS = 600;

function createDefaultMetrics(): CacheMetricsCounters {
  return {
    l1Hits: 0,
    l1Misses: 0,
    l1Expirations: 0,
    l1Errors: 0,
    l2Hits: 0,
    l2Misses: 0,
    l2Expirations: 0,
    l2Errors: 0,
    l2Timeouts: 0,
    fallbacks: 0,
    repeatedQueriesCount: 0,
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
    },
    dbQueriesByOrigin: {
      neon: 0,
      turso: 0,
      pglite: 0,
    },
  };
}

let metricsStore: CacheMetricsCounters = createDefaultMetrics();

export function normalizeCacheDomain(
  rawDomain: string,
  meta?: Record<string, unknown>,
): CacheDomain {
  const d = (rawDomain || "").toLowerCase();
  if (d.includes("calendar")) {
    if (meta?.kind === "weekly") return "calendar_weekly";
    return "calendar_daily";
  }
  if (d.includes("hero")) return "hero";
  if (d.includes("trend")) return "trending";
  if (d.includes("recent")) return "recent";
  if (d.includes("search") || d.includes("browse")) return "search";
  if (
    d.includes("catalog") ||
    d.includes("anime_info") ||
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
    | "l2_expiration"
    | "l2_error"
    | "l2_timeout"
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
      case "l2_expiration":
        metricsStore.l2Expirations++;
        break;
      case "l2_error":
        metricsStore.l2Errors++;
        break;
      case "l2_timeout":
        metricsStore.l2Timeouts++;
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
    if (metricsStore.dbQueriesByDomain[domain]) {
      metricsStore.dbQueriesByDomain[domain].count++;
      metricsStore.dbQueriesByDomain[domain].totalDurationMs += Math.max(0, durationMs);
    } else {
      metricsStore.dbQueriesByDomain.home.count++;
      metricsStore.dbQueriesByDomain.home.totalDurationMs += Math.max(0, durationMs);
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

    switch (input.event) {
      case "l1_hit":
        recordCacheEvent("l1_hit");
        break;
      case "l2_hit":
        recordCacheEvent("l2_hit");
        break;
      case "miss":
        recordCacheEvent("l1_miss");
        if (input.status === "timeout") {
          recordCacheEvent("l2_timeout");
          recordCacheEvent("fallback");
        } else {
          recordCacheEvent("l2_miss");
        }
        break;
      case "rebuild":
        recordCacheEvent("fallback");
        break;
      case "neon_query":
        recordDbQuery(domain, "neon", input.durationMs ?? 0, input.key);
        break;
      case "turso_query":
        recordDbQuery(domain, "turso", input.durationMs ?? 0, input.key);
        break;
      case "redis_failure":
        recordCacheEvent("l2_error");
        recordCacheEvent("fallback");
        break;
      case "rebuild_failure":
        recordCacheEvent("l1_error");
        break;
      case "invalidation":
        recordCacheEvent("l1_expiration");
        recordCacheEvent("l2_expiration");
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
  metricsStore = createDefaultMetrics();
  recentQueryWindow.clear();
}

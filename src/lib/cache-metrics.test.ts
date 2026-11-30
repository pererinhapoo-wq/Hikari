import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  recordCacheEvent,
  recordDbQuery,
  recordDbQueryError,
  ingestCacheDiagnosticEvent,
  getCacheMetricsSnapshot,
  resetCacheMetricsForTests,
  normalizeCacheDomain,
} from "./cache-metrics";
import {
  emitCacheDiagnostic,
  isRedisTimeoutError,
  resolveRedisReadDiagnosticStatus,
  setRedisPublicVisibilityWithFence,
  type RedisEvalClient,
} from "./redis";
import {
  buildServerVisibilityContextFromRows,
  getServerPublicVisibilityContext,
  invalidatePublicVisibilityCache,
  serializeVisibilityContext,
} from "./public-visibility-server";
import { getSitemapAnimeCatalog, invalidateSitemapCache } from "./seo";

class MockMetricsRedis implements RedisEvalClient {
  store = new Map<string, string>();
  shouldTimeout = false;

  async del(...keys: string[]): Promise<number> {
    let count = 0;
    for (const key of keys) {
      if (this.store.delete(key)) count += 1;
    }
    return count;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    if (this.shouldTimeout) {
      throw new Error("Redis command timed out after 2500ms");
    }

    const strArgs = (args ?? []).map((a) => String(a));

    if (
      script.includes('redis.call("GET", KEYS[1])') &&
      script.includes("out = { v")
    ) {
      const v = this.store.get(keys[0]) ?? null;
      const out: string[] = [v ? `:${v}` : ""];
      for (let i = 1; i < keys.length; i += 1) {
        const g = this.store.get(keys[i]) ?? "0";
        out.push(`:${g}`);
      }
      return out as TData;
    }

    if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
      for (let i = 1; i < keys.length; i += 1) {
        const curGen = this.store.get(keys[i]) ?? "0";
        const expectedGen = strArgs[i + 1];
        if (curGen !== expectedGen) {
          return ["fenced"] as TData;
        }
      }
      this.store.set(keys[0], strArgs[0]);
      return ["inserted"] as TData;
    }

    if (script.includes('"NX", "EX"')) {
      const lockKey = keys[0];
      const ownerToken = strArgs[0];
      if (this.store.has(lockKey)) {
        const gens = keys.slice(1).map((k) => `:${this.store.get(k) ?? "0"}`);
        return ["busy", ...gens] as TData;
      }
      this.store.set(lockKey, ownerToken);
      const gens = keys.slice(1).map((k) => `:${this.store.get(k) ?? "0"}`);
      return ["acquired", ...gens] as TData;
    }

    if (script.includes('return {"not_owner"}')) {
      const lockKey = keys[0];
      if (this.store.get(lockKey) === strArgs[0]) {
        this.store.delete(lockKey);
        return ["released"] as TData;
      }
      return ["not_owner"] as TData;
    }

    if (script.includes("local newGen = redis.call")) {
      const next = (Number(this.store.get(keys[0]) ?? "0") || 0) + 1;
      this.store.set(keys[0], String(next));
      if (keys[1]) this.store.delete(keys[1]);
      return `:${next}` as TData;
    }

    return null as TData;
  }
}

describe("T7.4 — Precisão e Semântica da Telemetria de Cache e Bancos", () => {
  const originalFetch = globalThis.fetch;
  const originalDiagEnv = process.env.HIKARI_CACHE_DIAGNOSTICS;

  beforeEach(() => {
    invalidatePublicVisibilityCache();
    invalidateSitemapCache();
    resetCacheMetricsForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalDiagEnv === undefined) {
      delete process.env.HIKARI_CACHE_DIAGNOSTICS;
    } else {
      process.env.HIKARI_CACHE_DIAGNOSTICS = originalDiagEnv;
    }
  });

  it("1. L1 hit incrementa l1Hits sem consultar L2 ou bancos SQL", () => {
    emitCacheDiagnostic({ domain: "home", event: "l1_hit" });
    emitCacheDiagnostic({ domain: "catalog_index", event: "l1_hit" });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.l1Hits, 2);
    assert.equal(snapshot.l1Misses, 0);
    assert.equal(snapshot.l2Hits, 0);
    assert.equal(snapshot.l2Misses, 0);
    assert.equal(snapshot.dbQueriesByOrigin.neon, 0);
    assert.equal(snapshot.dbQueriesByOrigin.turso, 0);
  });

  it("2. L1 miss seguido de L2 hit registra ambos sem duplicação pós-lock", () => {
    // Fluxo normal: miss em L1 -> hit em L2
    ingestCacheDiagnosticEvent({
      domain: "catalog",
      event: "l2_hit",
      key: "catalog:index",
    });

    // Fluxo com lock: miss inicial -> double_check hit em L2 (não deve duplicar l1Misses)
    ingestCacheDiagnosticEvent({
      domain: "visibility",
      event: "miss",
      status: "miss",
    });
    ingestCacheDiagnosticEvent({
      domain: "visibility",
      event: "l2_hit",
      status: "double_check",
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.l1Misses, 2);
    assert.equal(snapshot.l2Hits, 2);
    assert.equal(snapshot.l2Misses, 1);
  });

  it("3. Miss real de Redis incrementa l2Misses sem inflar timeouts, erros ou fallbacks", () => {
    ingestCacheDiagnosticEvent({
      domain: "hero",
      event: "miss",
      status: "miss",
      key: "hero:active",
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.l1Misses, 1);
    assert.equal(snapshot.l2Misses, 1);
    assert.equal(snapshot.l2Timeouts, 0);
    assert.equal(snapshot.l2Unavailable, 0);
    assert.equal(snapshot.l2Cooldowns, 0);
    assert.equal(snapshot.l2Errors, 0);
    assert.equal(snapshot.fallbacks, 0);
  });

  it("4. Redis indisponível incrementa l2Unavailable e nunca conta como l2Misses", () => {
    ingestCacheDiagnosticEvent({
      domain: "home",
      event: "miss",
      status: "unavailable",
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.l1Misses, 1);
    assert.equal(snapshot.l2Unavailable, 1);
    assert.equal(snapshot.l2Misses, 0);
    assert.equal(snapshot.fallbacks, 0);
  });

  it("5. Redis em cooldown incrementa l2Cooldowns e nunca conta como l2Misses", () => {
    ingestCacheDiagnosticEvent({
      domain: "public_search",
      event: "miss",
      status: "cooldown",
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.l1Misses, 1);
    assert.equal(snapshot.l2Cooldowns, 1);
    assert.equal(snapshot.l2Misses, 0);
    assert.equal(snapshot.fallbacks, 1);
  });

  it("6. Falha de Redis incrementa l2Errors e nunca conta como l2Misses; erro de invalidação não infla fallbacks", () => {
    ingestCacheDiagnosticEvent({
      domain: "browse",
      event: "miss",
      status: "failed",
    });
    ingestCacheDiagnosticEvent({
      domain: "catalog",
      event: "redis_failure",
      status: "invalidation_failed",
      meta: { countsAsFallback: false },
    });
    // Resumo agregado de invalidação parcial não deve duplicar l2Errors
    ingestCacheDiagnosticEvent({
      domain: "invalidation",
      event: "redis_failure",
      status: "partial_failure",
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.l2Errors, 2);
    assert.equal(snapshot.l2Misses, 0);
    assert.equal(snapshot.fallbacks, 1);
  });

  it("7. Timeout do Upstash possui evento/status identificável e incrementa l2Timeouts corretamente", () => {
    assert.equal(isRedisTimeoutError(new Error("Request timed out")), true);
    assert.equal(isRedisTimeoutError(new Error("AbortError: signal timed out")), true);
    assert.equal(isRedisTimeoutError(new Error("ECONNRESET")), false);

    assert.equal(
      resolveRedisReadDiagnosticStatus({ status: "failed", timedOut: true }),
      "timeout",
    );
    assert.equal(
      resolveRedisReadDiagnosticStatus({ status: "failed", timedOut: false }),
      "failed",
    );
    assert.equal(resolveRedisReadDiagnosticStatus(undefined), "unavailable");

    ingestCacheDiagnosticEvent({
      domain: "calendar",
      event: "miss",
      status: "timeout",
      error: "Timeout após 2500 ms",
    });
    ingestCacheDiagnosticEvent({
      domain: "catalog",
      event: "l2_timeout",
      status: "invalidation_timeout",
      meta: { countsAsFallback: false },
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.l2Timeouts, 2);
    assert.equal(snapshot.l2Misses, 0);
    assert.equal(snapshot.fallbacks, 1);
  });

  it("8. Rebuild normal após expiração de TTL incrementa rebuilds e NÃO incrementa fallbacks", () => {
    ingestCacheDiagnosticEvent({
      domain: "home",
      event: "rebuild",
      status: "rebuild",
      durationMs: 120,
    });
    ingestCacheDiagnosticEvent({
      domain: "catalog_index",
      event: "rebuild",
      durationMs: 45,
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.rebuilds, 2);
    assert.equal(snapshot.fallbacks, 0);
  });

  it("9. Fallback real por degradação incrementa fallbacks sem inflar rebuilds normais", () => {
    ingestCacheDiagnosticEvent({
      domain: "home",
      event: "rebuild",
      status: "rebuild_jikan",
    });
    ingestCacheDiagnosticEvent({
      domain: "public_search",
      event: "fallback",
      status: "rebuild_fallback",
    });
    ingestCacheDiagnosticEvent({
      domain: "anime_detail",
      event: "fallback",
      status: "external_fallback",
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.fallbacks, 3);
    assert.equal(snapshot.rebuilds, 0);
  });

  it("10. Consultas Neon e Turso são atribuídas corretamente por origem e domínio", () => {
    ingestCacheDiagnosticEvent({
      domain: "calendar",
      event: "neon_query",
      durationMs: 15,
      meta: { kind: "weekly" },
    });
    ingestCacheDiagnosticEvent({
      domain: "calendar",
      event: "neon_query",
      durationMs: 10,
      meta: { kind: "today" },
    });
    ingestCacheDiagnosticEvent({
      domain: "home_hero",
      event: "turso_query",
      durationMs: 25,
    });
    ingestCacheDiagnosticEvent({
      domain: "catalog_episodes",
      event: "turso_query",
      durationMs: 8,
    });
    ingestCacheDiagnosticEvent({
      domain: "home_episodes",
      event: "turso_query",
      durationMs: 11,
    });

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.dbQueriesByOrigin.neon, 2);
    assert.equal(snapshot.dbQueriesByOrigin.turso, 3);
    assert.equal(snapshot.dbQueriesByDomain.calendar_weekly.count, 1);
    assert.equal(snapshot.dbQueriesByDomain.calendar_daily.count, 1);
    assert.equal(snapshot.dbQueriesByDomain.hero.count, 1);
    assert.equal(snapshot.dbQueriesByDomain.catalog.count, 1);
    assert.equal(snapshot.dbQueriesByDomain.home_episodes.count, 1);
    assert.equal(snapshot.rebuilds, 0);
  });

  it("11. Consulta SQL com falha incrementa dbQueryErrors e NÃO conta como consulta bem-sucedida", () => {
    ingestCacheDiagnosticEvent({
      domain: "catalog_episodes",
      event: "neon_query_error",
      error: "connection terminated unexpectedly",
    });
    ingestCacheDiagnosticEvent({
      domain: "home_episodes",
      event: "turso_query_error",
      error: "HRANA_WEBSOCKET_ERROR",
    });
    ingestCacheDiagnosticEvent({
      domain: "public_settings",
      event: "neon_query",
      status: "error",
    });
    recordDbQueryError("pglite");

    const snapshot = getCacheMetricsSnapshot();
    assert.equal(snapshot.dbQueryErrors, 4);
    assert.equal(snapshot.dbQueryErrorsByOrigin.neon, 2);
    assert.equal(snapshot.dbQueryErrorsByOrigin.turso, 1);
    assert.equal(snapshot.dbQueryErrorsByOrigin.pglite, 1);
    assert.equal(snapshot.dbQueriesByOrigin.neon, 0);
    assert.equal(snapshot.dbQueriesByOrigin.turso, 0);
    assert.equal(snapshot.dbQueriesByDomain.catalog.count, 0);
    assert.equal(snapshot.dbQueriesByDomain.home_episodes.count, 0);
    assert.equal(snapshot.dbQueriesByDomain.public_settings.count, 0);
  });

  it("12. normalizeCacheDomain roteia todos os domínios do projeto sem cair em home por engano", () => {
    assert.equal(normalizeCacheDomain("anime_detail"), "anime_detail");
    assert.equal(normalizeCacheDomain("anime_info"), "anime_detail");
    assert.equal(normalizeCacheDomain("sitemap"), "sitemap");
    assert.equal(normalizeCacheDomain("home_episodes"), "home_episodes");
    assert.equal(normalizeCacheDomain("public_settings"), "public_settings");
    assert.equal(normalizeCacheDomain("invalidation"), "invalidation");
    assert.equal(normalizeCacheDomain("adult_catalog"), "adult_news");
    assert.equal(normalizeCacheDomain("home_trending"), "trending");
    assert.equal(normalizeCacheDomain("hero_banner"), "hero");
    assert.equal(normalizeCacheDomain("home_recently_added"), "recent");
    assert.equal(normalizeCacheDomain("public_search"), "search");
    assert.equal(normalizeCacheDomain("browse"), "search");
    assert.equal(normalizeCacheDomain("catalog_episodes"), "catalog");
    assert.equal(normalizeCacheDomain("visibility"), "visibility");
    assert.equal(normalizeCacheDomain("calendar", { kind: "today" }), "calendar_daily");
    assert.equal(normalizeCacheDomain("calendar", { kind: "weekly" }), "calendar_weekly");
    assert.equal(normalizeCacheDomain("home"), "home");
  });

  it("13. Integração real: sitemap registra L1 hit sem depender de HIKARI_CACHE_DIAGNOSTICS=1", async () => {
    delete process.env.HIKARI_CACHE_DIAGNOSTICS;
    const mockRedis = new MockMetricsRedis();
    const visCtx = buildServerVisibilityContextFromRows([], []);
    await setRedisPublicVisibilityWithFence(serializeVisibilityContext(visCtx), ["0"], {
      redisOverride: mockRedis,
    });

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: {
            Page: {
              media: [{ id: 101, countryOfOrigin: "JP", episodes: 12, updatedAt: 1700000000 }],
            },
          },
        }),
        { status: 200 },
      )) as typeof fetch;

    const first = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(first.length > 0);
    const snapAfterBuild = getCacheMetricsSnapshot();
    assert.equal(snapAfterBuild.rebuilds, 1);

    const second = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.equal(second.length, first.length);
    const snapAfterL1 = getCacheMetricsSnapshot();
    assert.equal(snapAfterL1.l1Hits, 1);
  });

  it("14. Integração real: getServerPublicVisibilityContext não duplica rebuild e separa L1/L2", async () => {
    const mockRedis = new MockMetricsRedis();

    await getServerPublicVisibilityContext(undefined, {
      redisOverride: mockRedis,
      queryRows: async () => ({
        catalogRows: [
          {
            id: "a1",
            anilistId: 9999,
            malId: null,
            kitsuId: null,
            countryOfOrigin: "JP",
            duplicateOfId: null,
          },
        ],
        aliasRows: [],
      }),
    });

    const afterMiss = getCacheMetricsSnapshot();
    assert.equal(afterMiss.l2Misses, 1);
    assert.equal(afterMiss.rebuilds, 1, "Deve registrar apenas 1 rebuild no fluxo normal");
    assert.equal(afterMiss.fallbacks, 0);

    await getServerPublicVisibilityContext(undefined, { redisOverride: mockRedis });
    const afterL1 = getCacheMetricsSnapshot();
    assert.equal(afterL1.l1Hits, 1);

    invalidatePublicVisibilityCache();
    await getServerPublicVisibilityContext(undefined, { redisOverride: mockRedis });
    const afterL2 = getCacheMetricsSnapshot();
    assert.equal(afterL2.l2Hits, 1);
  });

  it("15. Segurança, fail-open, imutabilidade e janela de consultas repetidas", () => {
    // Fail-open com entradas inválidas e NaN
    assert.doesNotThrow(() => {
      ingestCacheDiagnosticEvent({
        domain: (null as unknown) as string,
        event: (undefined as unknown) as string,
        durationMs: -50,
      });
      recordDbQuery((null as unknown) as "home", (null as unknown) as string, NaN);
      recordCacheEvent("l1_expiration");
      recordCacheEvent("l2_expiration");
    });

    // Nenhum segredo/PII vaza para o snapshot
    emitCacheDiagnostic({
      domain: "public_search",
      event: "neon_query",
      key: "user_token=secret_12345&password=supersecret&email=test@example.com",
      durationMs: 20,
    });

    // Consultas repetidas na janela de 600ms
    recordDbQuery("catalog", "neon", 30, "select_catalog_all");
    recordDbQuery("catalog", "neon", 25, "select_catalog_all");

    const snapshot = getCacheMetricsSnapshot();
    const serialized = JSON.stringify(snapshot);
    assert.ok(!serialized.includes("secret_12345"));
    assert.ok(!serialized.includes("supersecret"));
    assert.ok(!serialized.includes("test@example.com"));
    assert.equal(snapshot.repeatedQueriesCount, 1);
    assert.equal(snapshot.l1Expirations, 1);
    assert.equal(snapshot.l2Expirations, 1);

    // Imutabilidade do snapshot retornado
    snapshot.l1Hits = 999;
    assert.equal(getCacheMetricsSnapshot().l1Hits, 0);
  });
});

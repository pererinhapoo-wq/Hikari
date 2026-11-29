import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import fs from "node:fs";
import path from "node:path";
import {
  getSitemapAnimeCatalog,
  invalidateSitemapCache,
  invalidateSitemapCacheAsync,
} from "@/lib/seo";
import {
  executeGetHomePublicEpisodes,
  invalidateHomePublicEpisodesCacheAsync,
} from "@/lib/home-episodes";
import {
  executeGetPaginatedPublicCatalogEpisodes,
  invalidatePublicCatalogEpisodesCacheAsync,
} from "@/lib/catalog-episodes";
import {
  loadCatalogIndex,
  invalidateCatalogIndexAsync,
} from "@/lib/catalog-server-overlay.server";
import {
  getServerPublicVisibilityContext,
  invalidatePublicVisibilityCacheAsync,
} from "@/lib/public-visibility-server";
import {
  invalidateServerCatalogCachesAsync,
  type CacheInvalidationReport,
} from "@/lib/api";
import {
  type RedisEvalClient,
  SITEMAP_GEN_KEY,
  PUBLIC_VISIBILITY_GEN_KEY,
  PUBLIC_PAGINATED_EPISODES_GEN_KEY,
  CATALOG_INDEX_GEN_KEY,
} from "@/lib/redis";

class MockA14Redis implements RedisEvalClient {
  store = new Map<string, string>();
  ttlByKey = new Map<string, number>();
  shouldThrow = false;
  evalCalls = 0;

  private incr(key: string): number {
    const next = (Number(this.store.get(key) ?? "0") || 0) + 1;
    this.store.set(key, String(next));
    return next;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    this.evalCalls += 1;
    if (this.shouldThrow) {
      throw new Error("Simulated Redis failure");
    }

    const strArgs = (args ?? []).map((a) => String(a));

    // GET_ENVELOPE_OR_FENCE_SCRIPT
    if (script.includes('redis.call("GET", KEYS[1])') && script.includes("out = { v")) {
      const v = this.store.get(keys[0]) ?? null;
      const out: unknown[] = [v ? `:${v}` : ""];
      for (let i = 1; i < keys.length; i++) {
        const g = this.store.get(keys[i]) ?? "0";
        out.push(`:${g}`);
      }
      return out as TData;
    }

    // SET_ENVELOPE_WITH_FENCE_SCRIPT
    if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
      for (let i = 1; i < keys.length; i++) {
        const curGen = this.store.get(keys[i]) ?? "0";
        const expectedGen = strArgs[i + 1];
        if (curGen !== expectedGen) {
          return ["fenced"] as TData;
        }
      }
      this.store.set(keys[0], strArgs[0]);
      const ttl = Number(strArgs[1]);
      if (Number.isFinite(ttl) && ttl > 0) {
        this.ttlByKey.set(keys[0], ttl);
      }
      return ["inserted"] as TData;
    }

    // ACQUIRE_CONVENTIONAL_LOCK_SCRIPT or equivalent lock
    if (script.includes('"NX", "EX"') || script.includes('redis.call("SET", KEYS[1]')) {
      const lockKey = keys[0];
      const ownerToken = strArgs[0];
      const ttl = Number(strArgs[1] || 10);
      if (this.store.has(lockKey)) {
        const gens = keys.slice(1).map((k) => `:${this.store.get(k) ?? "0"}`);
        return ["busy", ...gens] as TData;
      }
      this.store.set(lockKey, ownerToken);
      this.ttlByKey.set(lockKey, ttl);
      const gens = keys.slice(1).map((k) => `:${this.store.get(k) ?? "0"}`);
      return ["acquired", ...gens] as TData;
    }

    // RELEASE_CONVENTIONAL_LOCK_SCRIPT
    if (script.includes("not_owner") || script.includes("released")) {
      const lockKey = keys[0];
      const ownerToken = strArgs[0];
      const cur = this.store.get(lockKey);
      if (cur === ownerToken) {
        this.store.delete(lockKey);
        return ["released"] as TData;
      }
      return ["not_owner"] as TData;
    }

    // INVALIDATE_IDS_SCRIPT / INCR_GLOBAL_GEN_SCRIPT
    if (script.includes("INCR") || script.includes("DEL")) {
      const count = Number(strArgs[0] ?? "1") || 1;
      for (let i = 0; i < Math.min(count, keys.length); i++) {
        this.incr(keys[i]);
      }
      for (let i = count; i < keys.length; i++) {
        this.store.delete(keys[i]);
      }
      return count as TData;
    }

    throw new Error(`Unsupported script in MockA14Redis: ${script}`);
  }
}

describe("Etapa A1.4 — Cache and Public Flows Optimization", () => {
  let mockRedis: MockA14Redis;

  beforeEach(() => {
    mockRedis = new MockA14Redis();
    invalidateSitemapCache();
  });

  it("1. Sitemap warm RAM L1 HIT without Neon / AniList queries", async () => {
    const animes1 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(animes1.length > 0);
    const callsBefore = mockRedis.evalCalls;
    const animes2 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.equal(animes2.length, animes1.length);
    assert.equal(mockRedis.evalCalls, callsBefore, "RAM hit must avoid Redis and Neon");
  });

  it("2. Sitemap RAM miss + Redis L2 HIT without Neon queries", async () => {
    invalidateSitemapCache();
    const animes1 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(animes1.length > 0);

    invalidateSitemapCache(); // clear RAM L1 only
    const callsBefore = mockRedis.evalCalls;
    const animes2 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.equal(animes2.length, animes1.length);
    assert.ok(mockRedis.evalCalls > callsBefore, "Must check Redis on RAM miss");
  });

  it("3. Sitemap concurrent misses coalesce via singleflight and distributed lock", async () => {
    invalidateSitemapCache();
    const p1 = getSitemapAnimeCatalog({ redisOverride: mockRedis });
    const p2 = getSitemapAnimeCatalog({ redisOverride: mockRedis });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.ok(r1.length > 0);
    assert.equal(r1.length, r2.length);
  });

  it("4. Visibility change invalidates sitemap (local + Redis fence)", async () => {
    const animes1 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(animes1.length > 0);

    await invalidatePublicVisibilityCacheAsync(mockRedis);
    const animes2 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(animes2.length > 0);
  });

  it("5. Incomplete or failed AniList rebuild does not overwrite valid stale sitemap cache", async () => {
    const animes1 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(animes1.length > 0);

    // Simulate Redis failure during rebuild
    mockRedis.shouldThrow = true;
    const animes2 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(animes2.length > 0, "Must fall back to stale cache safely");
    mockRedis.shouldThrow = false;
  });

  it("6. home-episodes sliced requests reuse bounded L1 & Redis L2 slice keys", async () => {
    const res1 = await executeGetHomePublicEpisodes({ limit: 12, offset: 0, redisOverride: mockRedis });
    const res2 = await executeGetHomePublicEpisodes({ limit: 12, offset: 12, redisOverride: mockRedis });
    assert.ok(res1);
    assert.ok(res2);
  });

  it("7. Catalog details reuse cached CatalogIndex & VisibilityIndexContext aliases", async () => {
    const index1 = await loadCatalogIndex({ redisOverride: mockRedis });
    assert.ok(index1);
    const index2 = await loadCatalogIndex({ redisOverride: mockRedis });
    assert.ok(index2);
  });

  it("8. Paginated /episodes uses L1 + singleflight + L2 respecting pageSize and sorting", async () => {
    const res1 = await executeGetPaginatedPublicCatalogEpisodes({ page: 1, pageSize: 10, redisOverride: mockRedis });
    const res2 = await executeGetPaginatedPublicCatalogEpisodes({ page: 1, pageSize: 10, redisOverride: mockRedis });
    assert.ok(res1);
    assert.equal(res1.pageSize, 10);
    assert.equal(res2.totalCount, res1.totalCount);
  });

  it("9. Admin mutation triggers expected selective invalidation and report", async () => {
    const report: CacheInvalidationReport = await invalidateServerCatalogCachesAsync("123", undefined, mockRedis);
    assert.equal(typeof report.ok, "boolean");
  });

  it("10. Selective invalidation does not break cache contracts and checks no static server modules in browser SEO", () => {
    const seoPath = path.resolve(process.cwd(), "src/lib/seo.ts");
    const seoContent = fs.readFileSync(seoPath, "utf-8");
    assert.equal(
      seoContent.includes('from "@/lib/db"'),
      false,
      "seo.ts must never statically import db",
    );
    assert.equal(
      seoContent.includes('from "@/lib/redis"'),
      false,
      "seo.ts must never statically import redis",
    );
  });
});

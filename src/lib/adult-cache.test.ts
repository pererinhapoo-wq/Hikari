import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  acquireAdultCacheLock,
  ADULT_CATALOG_GEN_KEY,
  ADULT_NEWS_REDIS_KEY_PREFIX,
  ADULT_TAGS_GEN_KEY,
  ADULT_TAGS_REDIS_KEY,
  buildAdultLockRedisKey,
  getRedisAdultEnvelopeWithFence,
  invalidateRedisAdultCatalogAndTags,
  releaseAdultCacheLock,
  resetAdultRedisCooldown,
  setRedisAdultEnvelopeWithFence,
  type AdultRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";
import {
  type AdultL1CacheRecord,
  type AdultL1Store,
  type CoordinatedAdultCacheResult,
} from "@/lib/adult-cache";
import {
  createAdultDomainL1Store,
  executeFetchAdultCatalog,
  executeFetchAdultTags,
  invalidateServerCatalogCachesAsync,
  type AdultCatalogResult,
  type AdultTagCatalog,
} from "@/lib/api";
import {
  executeFetchAdultNews,
  resetAdultNewsCacheForTests,
  type AutomaticNewsItem,
} from "@/lib/news-api-adulto-separado";
import {
  filterRelatedNewsByIsolation,
  resolveNewsDetailLoader,
} from "@/lib/news-detail-loader";
import {
  BLOCKED_ANILIST_IDS,
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import {
  getPublicVisibilityEpoch,
  invalidatePublicVisibilityCache,
} from "@/lib/public-visibility-server";

class MockAdultRedis implements RedisEvalClient {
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
      throw new Error("Simulated Redis unavailability");
    }

    const strArgs = (args ?? []).map((a) => String(a));

    // GET_ENVELOPE_OR_FENCE_SCRIPT
    if (
      script.includes('redis.call("GET", KEYS[1])') &&
      script.includes("out = { v")
    ) {
      const v = this.store.get(keys[0]) ?? null;
      const g = this.store.get(keys[1]) ?? "0";
      return [v ? `:${v}` : "", `:${g}`] as TData;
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

    // ACQUIRE_ADULT_LOCK_SCRIPT
    if (script.includes('"NX", "EX"')) {
      const lockKey = keys[0];
      const genKey = keys[1];
      const ownerToken = strArgs[0];
      const ttl = Number(strArgs[1]);
      const gen = this.store.get(genKey) ?? "0";
      if (this.store.has(lockKey)) {
        return ["busy", `:${gen}`] as TData;
      }
      this.store.set(lockKey, ownerToken);
      if (Number.isFinite(ttl) && ttl > 0) {
        this.ttlByKey.set(lockKey, ttl);
      }
      return ["acquired", `:${gen}`] as TData;
    }

    // RELEASE_ADULT_LOCK_SCRIPT
    if (script.includes('return {"not_owner"}')) {
      const lockKey = keys[0];
      const ownerToken = strArgs[0];
      const current = this.store.get(lockKey);
      if (current === ownerToken) {
        this.store.delete(lockKey);
        this.ttlByKey.delete(lockKey);
        return ["released"] as TData;
      }
      return ["not_owner"] as TData;
    }

    // INVALIDATE_IDS_SCRIPT
    if (
      script.includes("tonumber(ARGV[1])") &&
      script.includes('redis.call("DEL"')
    ) {
      const n = Number(strArgs[0] ?? 0) || 0;
      for (let i = 0; i < n; i++) {
        this.incr(keys[i]);
      }
      for (let i = n; i < keys.length; i++) {
        this.store.delete(keys[i]);
      }
      return n as TData;
    }

    throw new Error(`Unsupported Lua script in MockAdultRedis: ${script}`);
  }

  async keys(pattern: string): Promise<string[]> {
    if (this.shouldThrow) throw new Error("Simulated Redis unavailability");
    const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
    return Array.from(this.store.keys()).filter((k) =>
      pattern.endsWith("*") ? k.startsWith(prefix) : k === pattern,
    );
  }

  async del(...keys: string[]): Promise<number> {
    if (this.shouldThrow) throw new Error("Simulated Redis unavailability");
    let removed = 0;
    for (const k of keys) {
      if (this.store.delete(k)) removed += 1;
    }
    return removed;
  }
}

function createIsolatedL1Store<T>(): {
  store: AdultL1Store<T>;
  map: Map<string, AdultL1CacheRecord<T>>;
} {
  const map = new Map<string, AdultL1CacheRecord<T>>();
  return {
    map,
    store: {
      get: (key) => map.get(key),
      set: (key, entry) => {
        map.set(key, entry);
      },
      delete: (key) => {
        map.delete(key);
      },
    },
  };
}

function makeAniMedia(
  id: number,
  overrides?: {
    title?: string;
    genres?: string[];
    tags?: { name: string }[];
    countryOfOrigin?: string;
    isAdult?: boolean;
  },
) {
  return {
    id,
    idMal: id + 10000,
    isAdult: overrides?.isAdult ?? true,
    countryOfOrigin: overrides?.countryOfOrigin ?? "JP",
    title: {
      romaji: overrides?.title ?? `Hentai ${id}`,
      english: overrides?.title ?? `Hentai ${id}`,
      native: overrides?.title ?? `Hentai ${id}`,
    },
    coverImage: {
      extraLarge: `https://cdn.example.com/${id}.jpg`,
      large: `https://cdn.example.com/${id}.jpg`,
    },
    genres: overrides?.genres ?? ["Hentai"],
    tags: overrides?.tags ?? [{ name: "MILF" }],
    episodes: 2,
    status: "FINISHED",
    format: "OVA",
    seasonYear: 2025,
    averageScore: 72,
    popularity: 5000,
  };
}

function makeAdultNewsItem(
  idSuffix: string,
  overrides?: Partial<AutomaticNewsItem>,
): AutomaticNewsItem {
  return {
    id: `auto-adult-eroero-${idSuffix}`,
    type: "NOVO HENTAI",
    title: `Notícia Adulta ${idSuffix}`,
    description: `Descrição adulta ${idSuffix}`,
    date: "10/03/2026",
    publishedAt: "2026-03-10T12:00:00.000Z",
    image: `https://cdn.example.com/news-${idSuffix}.jpg`,
    animeId: "",
    isAdult: true,
    url: `https://eroeronews.com/post/${idSuffix}`,
    source: "EroEro News",
    ...overrides,
  };
}

describe("A1.2 Cache Hentai e Notícias Adultas", () => {
  beforeEach(() => {
    resetAdultRedisCooldown();
    resetAdultNewsCacheForTests();
  });

  it("1. Cache HIT no Redis para catálogo Hentai não chama fonte externa", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };
    const inst1L1 = createIsolatedL1Store<AdultCatalogResult>();
    const inst2L1 = createIsolatedL1Store<AdultCatalogResult>();

    let pageCalls = 0;
    let recentCalls = 0;

    await executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store: inst1L1.store,
      inFlightMap: new Map(),
      getVisibilityState: async () => ({
        ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        healthy: true,
        epoch: 1,
      }),
      fetchPage: async () => {
        pageCalls += 1;
        return { media: [makeAniMedia(101)], hasNextPage: true };
      },
      fetchRecent: async () => {
        recentCalls += 1;
        return [];
      },
    });

    assert.equal(pageCalls, 1);
    assert.equal(recentCalls, 1);

    const evalBefore = redis.evalCalls;
    const hit = await executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store: inst2L1.store,
      inFlightMap: new Map(),
      getVisibilityState: async () => ({
        ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        healthy: true,
        epoch: 1,
      }),
      fetchPage: async () => {
        pageCalls += 1;
        return { media: [makeAniMedia(999)], hasNextPage: false };
      },
      fetchRecent: async () => {
        recentCalls += 1;
        return [];
      },
    });

    assert.equal(pageCalls, 1);
    assert.equal(recentCalls, 1);
    assert.ok(redis.evalCalls > evalBefore);
    assert.equal(hit.items.length, 1);
    assert.equal(hit.items[0].id, "101");
  });

  it("2. Cache HIT na RAM L1 não consulta Redis nem fonte externa", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AdultCatalogResult>();
    const inFlightMap = new Map<
      string,
      Promise<CoordinatedAdultCacheResult<AdultCatalogResult>>
    >();
    let pageCalls = 0;

    const visGetter = async () => ({
      ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      healthy: true,
      epoch: 1,
    });

    await executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap,
      getVisibilityState: visGetter,
      fetchPage: async () => {
        pageCalls += 1;
        return { media: [makeAniMedia(202)], hasNextPage: false };
      },
      fetchRecent: async () => [],
    });

    const evalsAfterWarmup = redis.evalCalls;
    const res = await executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap,
      getVisibilityState: visGetter,
      fetchPage: async () => {
        pageCalls += 1;
        return { media: [makeAniMedia(999)], hasNextPage: false };
      },
      fetchRecent: async () => [],
    });

    assert.equal(pageCalls, 1);
    assert.equal(redis.evalCalls, evalsAfterWarmup);
    assert.equal(res.items[0].id, "202");
  });

  it("3. Cache MISS consulta fonte externa uma vez e grava em L1 e L2", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AdultCatalogResult>();
    let pageCalls = 0;

    const result = await executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap: new Map(),
      getVisibilityState: async () => ({
        ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        healthy: true,
        epoch: 1,
      }),
      fetchPage: async () => {
        pageCalls += 1;
        return { media: [makeAniMedia(303)], hasNextPage: false };
      },
      fetchRecent: async () => [],
    });

    assert.equal(pageCalls, 1);
    assert.equal(result.items[0].id, "303");
    assert.equal(l1.map.size, 1);
    const catalogKeys = Array.from(redis.store.keys()).filter((k) =>
      k.startsWith("hikari:adult:catalog:v1:"),
    );
    assert.equal(catalogKeys.length, 1);
    assert.ok((redis.ttlByKey.get(catalogKeys[0]) ?? 0) > 0);
  });

  it("4. Cache HIT no Redis para tags Hentai evita coleta paginada", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };
    const inst1L1 = createIsolatedL1Store<AdultTagCatalog>();
    const inst2L1 = createIsolatedL1Store<AdultTagCatalog>();

    let firstPageCalls = 0;
    let batchCalls = 0;
    let tagPageCalls = 0;

    const visGetter = async () => ({
      ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      healthy: true,
      epoch: 1,
    });

    const first = await executeFetchAdultTags({
      redis,
      cooldownState,
      l1Store: inst1L1.store,
      inFlightMap: new Map(),
      getVisibilityState: visGetter,
      sleep: async () => {},
      fetchFirstPage: async () => {
        firstPageCalls += 1;
        return {
          hasNextPage: true,
          media: [makeAniMedia(401, { tags: [{ name: "MILF" }] })],
        };
      },
      fetchBatchPages: async (pages) => {
        batchCalls += 1;
        return {
          [`page${pages[0]}`]: {
            pageInfo: { hasNextPage: false },
            media: [makeAniMedia(402, { tags: [{ name: "Anal Sex" }] })],
          },
        };
      },
      fetchTagPage: async () => {
        tagPageCalls += 1;
        return [];
      },
    });

    assert.equal(firstPageCalls, 1);
    assert.equal(batchCalls, 1);
    assert.ok(tagPageCalls > 20);
    assert.equal(first.items.length, 2);

    const prevFirst = firstPageCalls;
    const prevBatch = batchCalls;
    const prevTag = tagPageCalls;

    const second = await executeFetchAdultTags({
      redis,
      cooldownState,
      l1Store: inst2L1.store,
      inFlightMap: new Map(),
      getVisibilityState: visGetter,
      sleep: async () => {},
      fetchFirstPage: async () => {
        firstPageCalls += 1;
        return { hasNextPage: false, media: [] };
      },
      fetchBatchPages: async () => {
        batchCalls += 1;
        return {};
      },
      fetchTagPage: async () => {
        tagPageCalls += 1;
        return [];
      },
    });

    assert.equal(firstPageCalls, prevFirst);
    assert.equal(batchCalls, prevBatch);
    assert.equal(tagPageCalls, prevTag);
    assert.equal(second.items.length, 2);
    assert.equal(
      second.tags.find((t) => t.name === "Milf")?.animeIds.includes("401"),
      true,
    );
    assert.equal(
      second.tags.find((t) => t.name === "Anal")?.animeIds.includes("402"),
      true,
    );
  });

  it("5. Concorrência simultânea (2 instâncias em MISS) executa apenas 1 rebuild externo e a outra lê do cache", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };
    const inst1L1 = createIsolatedL1Store<AdultCatalogResult>();
    const inst2L1 = createIsolatedL1Store<AdultCatalogResult>();

    let pageCalls = 0;
    let releaseFirstBuild: (() => void) | null = null;
    const firstBuildStarted = new Promise<void>((resolve) => {
      releaseFirstBuild = resolve;
    });

    const visGetter = async () => ({
      ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      healthy: true,
      epoch: 1,
    });

    const p1 = executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store: inst1L1.store,
      inFlightMap: new Map(),
      getVisibilityState: visGetter,
      lockPollAttempts: 15,
      lockPollIntervalMs: 5,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      fetchPage: async () => {
        pageCalls += 1;
        await new Promise((r) => setTimeout(r, 35));
        releaseFirstBuild?.();
        return { media: [makeAniMedia(505)], hasNextPage: false };
      },
      fetchRecent: async () => [],
    });

    const p2 = (async () => {
      await new Promise((r) => setTimeout(r, 10));
      return executeFetchAdultCatalog(undefined, {
        redis,
        cooldownState,
        l1Store: inst2L1.store,
        inFlightMap: new Map(),
        getVisibilityState: visGetter,
        lockPollAttempts: 15,
        lockPollIntervalMs: 10,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        fetchPage: async () => {
          pageCalls += 1;
          return { media: [makeAniMedia(999)], hasNextPage: false };
        },
        fetchRecent: async () => [],
      });
    })();

    const [res1, res2] = await Promise.all([p1, p2]);
    await firstBuildStarted;

    assert.equal(pageCalls, 1);
    assert.equal(res1.items[0].id, "505");
    assert.equal(res2.items[0].id, "505");
    const activeLocks = Array.from(redis.store.keys()).filter((k) =>
      k.startsWith("hikari:adult:lock:v1:"),
    );
    assert.deepEqual(activeLocks, []);
  });

  it("6. Segurança de lock: token diferente não remove lock de outro dono", async () => {
    const redis = new MockAdultRedis();
    const lockKey = buildAdultLockRedisKey("test-owner-lock");

    const acquiredA = await acquireAdultCacheLock(
      lockKey,
      ADULT_CATALOG_GEN_KEY,
      "owner-token-A",
      20,
      { redisOverride: redis },
    );
    assert.equal(acquiredA.status, "acquired");

    const acquiredB = await acquireAdultCacheLock(
      lockKey,
      ADULT_CATALOG_GEN_KEY,
      "owner-token-B",
      20,
      { redisOverride: redis },
    );
    assert.equal(acquiredB.status, "busy");

    const badRelease = await releaseAdultCacheLock(lockKey, "owner-token-B", {
      redisOverride: redis,
    });
    assert.equal(badRelease, "not_owner");
    assert.equal(redis.store.get(lockKey), "owner-token-A");

    const goodRelease = await releaseAdultCacheLock(lockKey, "owner-token-A", {
      redisOverride: redis,
    });
    assert.equal(goodRelease, "released");
    assert.equal(redis.store.has(lockKey), false);
  });

  it("7. Fencing por geração impede escrita atrasada de sobrescrever geração mais nova", async () => {
    const redis = new MockAdultRedis();
    const key = "hikari:adult:catalog:v1:fence-test";
    const validator = (v: unknown): v is { tag: string } =>
      v !== null && typeof v === "object" && "tag" in v;

    const initialRead = await getRedisAdultEnvelopeWithFence(
      key,
      ADULT_CATALOG_GEN_KEY,
      validator,
      { redisOverride: redis },
    );
    assert.equal(initialRead.status, "miss");
    const oldGen = initialRead.gen;

    // Invalidação concorrente avança geração e grava dado novo
    await invalidateRedisAdultCatalogAndTags(redis);
    const newerRead = await getRedisAdultEnvelopeWithFence(
      key,
      ADULT_CATALOG_GEN_KEY,
      validator,
      { redisOverride: redis },
    );
    assert.equal(newerRead.status, "miss");
    assert.notEqual(newerRead.gen, oldGen);

    const newWrite = await setRedisAdultEnvelopeWithFence(
      key,
      ADULT_CATALOG_GEN_KEY,
      { tag: "newer-gen" },
      600,
      newerRead.gen,
      validator,
      { redisOverride: redis },
    );
    assert.equal(newWrite, "inserted");

    // Escrita atrasada com geração antiga deve ser bloqueada por fencing
    const staleWrite = await setRedisAdultEnvelopeWithFence(
      key,
      ADULT_CATALOG_GEN_KEY,
      { tag: "stale-gen" },
      600,
      oldGen,
      validator,
      { redisOverride: redis },
    );
    assert.equal(staleWrite, "fenced");

    const finalRead = await getRedisAdultEnvelopeWithFence(
      key,
      ADULT_CATALOG_GEN_KEY,
      validator,
      { redisOverride: redis },
    );
    assert.equal(finalRead.status, "hit");
    assert.deepEqual(finalRead.data, { tag: "newer-gen" });
  });

  it("8. Redis indisponível ativa cooldown, evita loop de falhas e mantém singleflight local", async () => {
    const redis = new MockAdultRedis();
    redis.shouldThrow = true;
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AdultCatalogResult>();
    const inFlightMap = new Map<
      string,
      Promise<CoordinatedAdultCacheResult<AdultCatalogResult>>
    >();
    const nowMs = 1_000_000;
    let pageCalls = 0;

    const visGetter = async () => ({
      ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      healthy: true,
      epoch: 1,
    });

    // Duas chamadas concorrentes no mesmo instante
    const [r1, r2] = await Promise.all([
      executeFetchAdultCatalog(undefined, {
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap,
        now: () => nowMs,
        getVisibilityState: visGetter,
        fetchPage: async () => {
          pageCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return { media: [makeAniMedia(801)], hasNextPage: false };
        },
        fetchRecent: async () => [],
      }),
      executeFetchAdultCatalog(undefined, {
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap,
        now: () => nowMs,
        getVisibilityState: visGetter,
        fetchPage: async () => {
          pageCalls += 1;
          return { media: [makeAniMedia(801)], hasNextPage: false };
        },
        fetchRecent: async () => [],
      }),
    ]);

    assert.equal(pageCalls, 1);
    assert.equal(r1.items[0].id, "801");
    assert.equal(r2.items[0].id, "801");
    assert.ok(cooldownState.cooldownUntil > nowMs);
    const evalsRightAfterTrip = redis.evalCalls;
    assert.equal(evalsAfterTripWithinBounds(evalsRightAfterTrip), true);

    // Nova chamada em outro scope durante cooldown não tenta Redis novamente
    await executeFetchAdultCatalog(
      { page: 2 },
      {
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap,
        now: () => nowMs + 5_000,
        getVisibilityState: visGetter,
        fetchPage: async () => {
          pageCalls += 1;
          return { media: [makeAniMedia(802)], hasNextPage: false };
        },
        fetchRecent: async () => [],
      },
    );

    assert.equal(redis.evalCalls, evalsRightAfterTrip);
    assert.equal(pageCalls, 2);
  });

  it("9. Falha na fonte externa não grava resultado vazio inválido no L1 nem no L2", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };

    // Catálogo Hentai
    const catL1 = createIsolatedL1Store<AdultCatalogResult>();
    const catFallback = await executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store: catL1.store,
      inFlightMap: new Map(),
      getVisibilityState: async () => ({
        ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        healthy: true,
        epoch: 1,
      }),
      fetchPage: async () => {
        throw new Error("AniList down");
      },
      fetchRecent: async () => [],
    });
    assert.deepEqual(catFallback.items, []);
    assert.equal(catL1.map.size, 0);
    assert.equal(
      Array.from(redis.store.keys()).some((k) =>
        k.startsWith("hikari:adult:catalog:v1:"),
      ),
      false,
    );

    // Tags Hentai
    const tagsL1 = createIsolatedL1Store<AdultTagCatalog>();
    const tagsFallback = await executeFetchAdultTags({
      redis,
      cooldownState,
      l1Store: tagsL1.store,
      inFlightMap: new Map(),
      getVisibilityState: async () => ({
        ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        healthy: true,
        epoch: 1,
      }),
      sleep: async () => {},
      fetchFirstPage: async () => {
        throw new Error("AniList tags down");
      },
    });
    assert.deepEqual(tagsFallback.items, []);
    assert.equal(tagsL1.map.size, 0);
    assert.equal(redis.store.has(ADULT_TAGS_REDIS_KEY), false);

    // Notícias adultas
    const newsL1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const newsFallback = await executeFetchAdultNews({
      redis,
      cooldownState,
      l1Store: newsL1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      feedUrls: ["https://eroeronews.com/categorias/estrenos/feed/"],
      fetchFeed: async () => {
        throw new Error("RSS feed timeout");
      },
    });
    assert.deepEqual(newsFallback, []);
    assert.equal(newsL1.map.size, 0);
    assert.equal(
      Array.from(redis.store.keys()).some((k) =>
        k.startsWith(ADULT_NEWS_REDIS_KEY_PREFIX),
      ),
      false,
    );

    // Recuperação após falha deve reconstruir normalmente
    const recoveredNews = await executeFetchAdultNews({
      redis,
      cooldownState,
      l1Store: newsL1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      feedUrls: ["https://eroeronews.com/categorias/estrenos/feed/"],
      fetchFeed: async () => [makeAdultNewsItem("ok-1")],
    });
    assert.equal(recoveredNews.length, 1);
    assert.equal(newsL1.map.size, 1);
  });

  it("10. Notícias adultas usam cache independente sem misturar com notícias normais", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };
    const inst1L1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const inst2L1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    let rssCalls = 0;

    const news1 = await executeFetchAdultNews({
      redis,
      cooldownState,
      l1Store: inst1L1.store,
      inFlightMap: new Map(),
      season: { season: "FALL", year: 2026 },
      feedUrls: ["https://eroeronews.com/categorias/estrenos/feed/"],
      fetchFeed: async () => {
        rssCalls += 1;
        return [makeAdultNewsItem("indep-1")];
      },
    });

    assert.equal(rssCalls, 1);
    assert.equal(news1.length, 1);
    assert.equal(
      redis.store.has(`${ADULT_NEWS_REDIS_KEY_PREFIX}FALL:2026`),
      true,
    );

    const evalsBeforeL2 = redis.evalCalls;
    const news2 = await executeFetchAdultNews({
      redis,
      cooldownState,
      l1Store: inst2L1.store,
      inFlightMap: new Map(),
      season: { season: "FALL", year: 2026 },
      feedUrls: ["https://eroeronews.com/categorias/estrenos/feed/"],
      fetchFeed: async () => {
        rssCalls += 1;
        return [makeAdultNewsItem("should-not-run")];
      },
    });

    assert.equal(rssCalls, 1);
    assert.ok(redis.evalCalls > evalsBeforeL2);
    assert.equal(news2[0].id, "auto-adult-eroero-indep-1");
    assert.equal(news2[0].isAdult, true);

    // L1 hit na instância 2 não chama Redis
    const evalsBeforeL1 = redis.evalCalls;
    const news2L1 = await executeFetchAdultNews({
      redis,
      cooldownState,
      l1Store: inst2L1.store,
      inFlightMap: new Map(),
      season: { season: "FALL", year: 2026 },
      feedUrls: ["https://eroeronews.com/categorias/estrenos/feed/"],
      fetchFeed: async () => {
        rssCalls += 1;
        return [];
      },
    });
    assert.equal(redis.evalCalls, evalsBeforeL1);
    assert.equal(news2L1[0].id, "auto-adult-eroero-indep-1");
  });

  it("11. Abertura de notícia normal nunca chama fetchAdultNews", async () => {
    let adultCalls = 0;
    let normalCalls = 0;

    // Notícia estática
    const staticRes = await resolveNewsDetailLoader(
      { id: "frieren-trailer" },
      {
        fetchAdultNewsFn: async () => {
          adultCalls += 1;
          return [];
        },
        fetchAutomaticNewsFn: async () => {
          normalCalls += 1;
          return [];
        },
        fetchAnimeInfoFn: async () => null,
      },
    );
    assert.equal(adultCalls, 0);
    assert.equal(normalCalls, 0);
    assert.equal(staticRes.isAdultNews, false);

    // Notícia automática normal
    const normalRes = await resolveNewsDetailLoader(
      { id: "auto-season-777" },
      {
        staticNewsList: [],
        fetchAdultNewsFn: async () => {
          adultCalls += 1;
          return [makeAdultNewsItem("should-not-fetch")];
        },
        fetchAutomaticNewsFn: async () => {
          normalCalls += 1;
          return [
            {
              id: "auto-season-777",
              type: "NOVA TEMPORADA",
              title: "Anime Normal",
              description: "Desc",
              date: "10/03/2026",
              image: "https://cdn.example.com/normal.jpg",
              animeId: "777",
              isAdult: false,
            },
          ];
        },
        fetchAnimeInfoFn: async () => null,
      },
    );

    assert.equal(adultCalls, 0);
    assert.equal(normalCalls, 1);
    assert.equal(normalRes.isAdultNews, false);
    assert.equal(normalRes.automaticNews.length, 1);
    assert.equal(normalRes.automaticNews[0].id, "auto-season-777");
  });

  it("12. Abertura de notícia adulta usa apenas contexto adulto sem mistura", async () => {
    let adultCalls = 0;
    let normalCalls = 0;

    const adultRes = await resolveNewsDetailLoader(
      { id: "auto-adult-eroero-42" },
      {
        staticNewsList: [],
        fetchAdultNewsFn: async () => {
          adultCalls += 1;
          return [
            makeAdultNewsItem("42"),
            makeAdultNewsItem("43"),
            // Item não adulto injetado por acidente deve ser barrado pelo isolamento
            {
              ...makeAdultNewsItem("intruder"),
              id: "auto-season-999",
              isAdult: false,
            },
          ];
        },
        fetchAutomaticNewsFn: async () => {
          normalCalls += 1;
          return [];
        },
        fetchAnimeInfoFn: async () => null,
      },
    );

    assert.equal(adultCalls, 1);
    assert.equal(normalCalls, 0);
    assert.equal(adultRes.isAdultNews, true);
    assert.equal(adultRes.automaticNews.length, 2);
    assert.ok(adultRes.automaticNews.every((item) => item.isAdult === true));

    const related = filterRelatedNewsByIsolation(
      [
        { id: "frieren-trailer", isAdult: false },
        { id: "auto-adult-eroero-42", isAdult: true },
        { id: "auto-adult-eroero-43", isAdult: true },
      ],
      "auto-adult-eroero-42",
      true,
    );
    assert.deepEqual(
      related.map((r) => r.id),
      ["auto-adult-eroero-43"],
    );
  });

  it("13. Visibilidade pública A1.1 bloqueia animes ocultos/arquivados/CN no catálogo e tags Hentai", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };
    const blockedStaticId = Array.from(BLOCKED_ANILIST_IDS)[0] ?? 198356;

    const visCtx: VisibilityIndexContext = {
      ...EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      blockedCatalogIds: new Set(["7002", "anilist-7002"]),
      blockedAnilistIds: new Set([7002]),
      blockedMalIds: new Set(),
      blockedKitsuIds: new Set(),
    };

    const visGetter = async () => ({
      ctx: visCtx,
      healthy: true,
      epoch: 1,
    });

    const cat = await executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store: createIsolatedL1Store<AdultCatalogResult>().store,
      inFlightMap: new Map(),
      getVisibilityState: visGetter,
      fetchPage: async () => ({
        hasNextPage: false,
        media: [
          makeAniMedia(7001),
          makeAniMedia(7002), // oculto no Neon
          makeAniMedia(7003, { countryOfOrigin: "CN" }), // donghua CN
          makeAniMedia(blockedStaticId), // bloqueado estático A1.1
        ],
      }),
      fetchRecent: async () =>
        [makeAniMedia(7001), makeAniMedia(7002)].map((m) => ({
          id: String(m.id),
          anilistId: m.id,
          titles: {
            romaji: m.title.romaji,
            english: m.title.english,
            native: m.title.native,
          },
          cover: m.coverImage.large,
          banner: "",
          synopsis: "",
          score: 72,
          popularity: 5000,
          genres: ["Hentai"],
          format: "OVA",
          status: "FINISHED",
          episodesCount: 2,
          season: null,
          year: 2025,
          trailerId: null,
          source: "anilist" as const,
          isAdult: true,
        })),
    });

    assert.deepEqual(
      cat.items.map((i) => i.id),
      ["7001"],
    );
    assert.deepEqual(
      (cat.recentItems ?? []).map((i) => i.id),
      ["7001"],
    );

    const tagsRes = await executeFetchAdultTags({
      redis,
      cooldownState,
      l1Store: createIsolatedL1Store<AdultTagCatalog>().store,
      inFlightMap: new Map(),
      getVisibilityState: visGetter,
      sleep: async () => {},
      fetchFirstPage: async () => ({
        hasNextPage: false,
        media: [
          makeAniMedia(7001, { tags: [{ name: "MILF" }] }),
          makeAniMedia(7002, { tags: [{ name: "MILF" }] }),
          makeAniMedia(7003, {
            countryOfOrigin: "CN",
            tags: [{ name: "MILF" }],
          }),
          makeAniMedia(blockedStaticId, { tags: [{ name: "MILF" }] }),
        ],
      }),
      fetchTagPage: async () => [],
    });

    assert.deepEqual(
      tagsRes.items.map((i) => i.id),
      ["7001"],
    );
    const milfTag = tagsRes.tags.find((t) => t.name === "Milf");
    assert.deepEqual(milfTag?.animeIds, ["7001"]);
    assert.equal(milfTag?.count, 1);
  });

  it("14. Invalidação de visibilidade limpa L1, incrementa gerações no Redis e impede exposição antiga", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };

    let isItemBlocked = false;
    const dynamicVisGetter = async () => {
      const epoch = getPublicVisibilityEpoch();
      const ctx: VisibilityIndexContext = isItemBlocked
        ? {
            ...EMPTY_PUBLIC_VISIBILITY_CONTEXT,
            blockedCatalogIds: new Set(["999001", "anilist-999001"]),
            blockedAnilistIds: new Set([999001]),
            blockedMalIds: new Set(),
            blockedKitsuIds: new Set(),
          }
        : EMPTY_PUBLIC_VISIBILITY_CONTEXT;
      return { ctx, healthy: true, epoch, getEpoch: getPublicVisibilityEpoch };
    };

    const l1Store = createAdultDomainL1Store<AdultCatalogResult>();
    const otherInstanceL1 = createIsolatedL1Store<AdultCatalogResult>();
    const inFlightMap = new Map<
      string,
      Promise<CoordinatedAdultCacheResult<AdultCatalogResult>>
    >();

    // Aquecimento antes da ocultação em duas instâncias
    const before = await executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store,
      inFlightMap,
      getVisibilityState: dynamicVisGetter,
      fetchPage: async () => ({
        hasNextPage: false,
        media: [makeAniMedia(999001), makeAniMedia(999002)],
      }),
      fetchRecent: async () => [],
    });
    await executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store: otherInstanceL1.store,
      inFlightMap: new Map(),
      getVisibilityState: dynamicVisGetter,
      fetchPage: async () => {
        throw new Error("Should hit Redis");
      },
      fetchRecent: async () => [],
    });
    assert.deepEqual(
      before.items.map((i) => i.id),
      ["999001", "999002"],
    );
    assert.equal(otherInstanceL1.map.size, 1);

    const catGenBefore = redis.store.get(ADULT_CATALOG_GEN_KEY) ?? "0";
    const tagsGenBefore = redis.store.get(ADULT_TAGS_GEN_KEY) ?? "0";

    // Simula ocultação administrativa + invalidação distribuída A1.1/A1.2
    isItemBlocked = true;
    invalidatePublicVisibilityCache();
    await invalidateServerCatalogCachesAsync("999001", { anilistId: 999001 }, redis);

    const catGenAfter = redis.store.get(ADULT_CATALOG_GEN_KEY) ?? "0";
    const tagsGenAfter = redis.store.get(ADULT_TAGS_GEN_KEY) ?? "0";
    assert.notEqual(catGenAfter, catGenBefore);
    assert.notEqual(tagsGenAfter, tagsGenBefore);

    // Outra instância que ainda tinha L1 de época anterior descarta a entrada antiga e não vaza 999001
    const afterOther = await executeFetchAdultCatalog(undefined, {
      redis,
      cooldownState,
      l1Store: otherInstanceL1.store,
      inFlightMap: new Map(),
      getVisibilityState: dynamicVisGetter,
      fetchPage: async () => ({
        hasNextPage: false,
        media: [makeAniMedia(999001), makeAniMedia(999002)],
      }),
      fetchRecent: async () => [],
    });

    assert.deepEqual(
      afterOther.items.map((i) => i.id),
      ["999002"],
    );
  });

  it("15. Isolamento de filtros e paginação mantém chaves e resultados separados", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AdultCatalogResult>();
    const inFlightMap = new Map<
      string,
      Promise<CoordinatedAdultCacheResult<AdultCatalogResult>>
    >();
    const visGetter = async () => ({
      ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      healthy: true,
      epoch: 1,
    });

    let calls = 0;
    const fetchPage = async (params: {
      page: number;
      tag?: string;
      sort: string;
    }) => {
      calls += 1;
      if (params.tag === "MILF") {
        return { hasNextPage: false, media: [makeAniMedia(1503)] };
      }
      if (params.page === 2) {
        return { hasNextPage: false, media: [makeAniMedia(1502)] };
      }
      return { hasNextPage: true, media: [makeAniMedia(1501)] };
    };

    const p1 = await executeFetchAdultCatalog(
      { page: 1 },
      {
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap,
        getVisibilityState: visGetter,
        fetchPage,
        fetchRecent: async () => [],
      },
    );
    const p2 = await executeFetchAdultCatalog(
      { page: 2 },
      {
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap,
        getVisibilityState: visGetter,
        fetchPage,
        fetchRecent: async () => [],
      },
    );
    const filtered = await executeFetchAdultCatalog(
      { page: 1, tag: "MILF", sort: "SCORE_DESC" },
      {
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap,
        getVisibilityState: visGetter,
        fetchPage,
        fetchRecent: async () => [],
      },
    );

    assert.equal(calls, 3);
    assert.equal(p1.items[0].id, "1501");
    assert.equal(p2.items[0].id, "1502");
    assert.equal(filtered.items[0].id, "1503");

    const catalogKeys = Array.from(redis.store.keys()).filter((k) =>
      k.startsWith("hikari:adult:catalog:v1:"),
    );
    assert.equal(catalogKeys.length, 3);

    // Releitura confirma que os 3 escopos continuam isolados sem mistura
    const p2Again = await executeFetchAdultCatalog(
      { page: 2 },
      {
        redis,
        cooldownState,
        l1Store: createIsolatedL1Store<AdultCatalogResult>().store,
        inFlightMap: new Map(),
        getVisibilityState: visGetter,
        fetchPage,
        fetchRecent: async () => [],
      },
    );
    assert.equal(calls, 3);
    assert.equal(p2Again.items[0].id, "1502");
    assert.equal(p2Again.page, 2);
  });

  it("16. Notícias adultas preservam deduplicação e ordenação decrescente por data", async () => {
    const redis = new MockAdultRedis();
    const cooldownState: AdultRedisCooldownState = { cooldownUntil: 0 };

    const items = await executeFetchAdultNews({
      redis,
      cooldownState,
      l1Store: createIsolatedL1Store<AutomaticNewsItem[]>().store,
      inFlightMap: new Map(),
      season: { season: "SUMMER", year: 2026 },
      feedUrls: [
        "https://eroeronews.com/categorias/estrenos/feed/",
        "https://www.lune-soft.jp/feed",
      ],
      fetchFeed: async (feedUrl) => {
        if (feedUrl.includes("eroeronews")) {
          return [
            makeAdultNewsItem("oldest", {
              url: "https://eroeronews.com/a",
              date: "10/01/2026",
              publishedAt: "2026-01-10T10:00:00.000Z",
            }),
            makeAdultNewsItem("newest", {
              url: "https://eroeronews.com/c",
              date: "05/03/2026",
              publishedAt: "2026-03-05T10:00:00.000Z",
            }),
          ];
        }
        return [
          // Duplicada pela mesma URL
          makeAdultNewsItem("dup-newest", {
            url: "https://eroeronews.com/c",
            date: "05/03/2026",
            publishedAt: "2026-03-05T10:00:00.000Z",
          }),
          makeAdultNewsItem("middle", {
            url: "https://www.lune-soft.jp/b",
            date: "20/02/2026",
            publishedAt: "2026-02-20T10:00:00.000Z",
          }),
        ];
      },
    });

    assert.deepEqual(
      items.map((item) => item.id),
      [
        "auto-adult-eroero-newest",
        "auto-adult-eroero-middle",
        "auto-adult-eroero-oldest",
      ],
    );
  });
});

function evalsAfterTripWithinBounds(evals: number): boolean {
  return evals >= 1 && evals <= 2;
}

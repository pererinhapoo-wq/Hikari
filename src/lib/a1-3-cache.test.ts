import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  ANIME_INFO_GLOBAL_GEN_KEY,
  ANIME_INFO_ID_GEN_PREFIX,
  ANIME_INFO_REDIS_KEY_PREFIX,
  ADULT_CATALOG_GEN_KEY,
  ADULT_NEWS_GEN_KEY,
  CONVENTIONAL_NEWS_GEN_KEY,
  CONVENTIONAL_NEWS_REDIS_KEY_PREFIX,
  NEWS_CALENDAR_GEN_KEY,
  NEWS_CALENDAR_REDIS_KEY_PREFIX,
  RECOMMENDATIONS_GEN_KEY,
  RECOMMENDATIONS_REDIS_KEY_PREFIX,
  acquireConventionalCacheLock,
  buildAnimeInfoRedisKey,
  buildConventionalLockRedisKey,
  buildConventionalNewsRedisKey,
  getRedisConventionalEnvelopeWithFence,
  invalidateRedisAutomaticNews,
  isConventionalRedisInCooldown,
  releaseConventionalCacheLock,
  resetConventionalRedisCooldown,
  setRedisConventionalEnvelopeWithFence,
  type ConventionalRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";
import {
  runCoordinatedConventionalCache,
  type ConventionalL1CacheRecord,
  type ConventionalL1Store,
  type CoordinatedConventionalCacheResult,
} from "@/lib/conventional-cache";
import {
  executeFetchAutomaticNews,
  isValidConventionalNewsList,
  resetConventionalNewsCacheForTests,
  type AutomaticNewsItem,
} from "@/lib/news-api";
import {
  buildNewsCalendarScopeKey,
  executeFetchAnimeCalendar,
  executeFetchAnimeRecommendations,
  resetNewsCalendarCacheForTests,
  resetRecommendationsCacheForTests,
  type AniListCalendarScheduleRaw,
  type AniListRecommendationNodeRaw,
  type AnimeCalendarItem,
  type AnimeRecommendationItem,
} from "@/lib/news-calendar-rec";
import {
  executeFetchAnimeInfo,
  isValidAnimeInfo,
  NEWS,
  resetAnimeInfoCacheForTests,
  type AnimeInfo,
} from "@/lib/news-detail-data";
import {
  filterRelatedNewsByIsolation,
  resolveNewsDetailLoader,
} from "@/lib/news-detail-loader";
import { invalidateServerCatalogCachesAsync } from "@/lib/api";
import {
  BLOCKED_ANILIST_IDS,
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import {
  getPublicVisibilityEpoch,
  invalidatePublicVisibilityCache,
} from "@/lib/public-visibility-server";
import { CALENDAR_TIMEZONE } from "@/lib/calendar-timezone";

class MockConventionalRedis implements RedisEvalClient {
  store = new Map<string, string>();
  ttlByKey = new Map<string, number>();
  expiresAtByKey = new Map<string, number>();
  shouldThrow = false;
  evalCalls = 0;
  nowFn: () => number;

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  private pruneIfExpired(key: string): void {
    const exp = this.expiresAtByKey.get(key);
    if (exp !== undefined && this.nowFn() >= exp) {
      this.store.delete(key);
      this.ttlByKey.delete(key);
      this.expiresAtByKey.delete(key);
    }
  }

  private incr(key: string): number {
    this.pruneIfExpired(key);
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

    // GET_ENVELOPE_OR_FENCE_SCRIPT (1 valueKey + 1..N genKeys)
    if (
      script.includes('redis.call("GET", KEYS[1])') &&
      script.includes("out = { v")
    ) {
      this.pruneIfExpired(keys[0]);
      const v = this.store.get(keys[0]) ?? null;
      const out: string[] = [v ? `:${v}` : ""];
      for (let i = 1; i < keys.length; i++) {
        this.pruneIfExpired(keys[i]);
        out.push(`:${this.store.get(keys[i]) ?? "0"}`);
      }
      return out as TData;
    }

    // SET_ENVELOPE_WITH_FENCE_SCRIPT
    if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
      for (let i = 1; i < keys.length; i++) {
        this.pruneIfExpired(keys[i]);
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
        this.expiresAtByKey.set(keys[0], this.nowFn() + ttl * 1000);
      }
      return ["inserted"] as TData;
    }

    // ACQUIRE_CONVENTIONAL_LOCK_SCRIPT / ACQUIRE_ADULT_LOCK_SCRIPT
    if (script.includes('"NX", "EX"')) {
      const lockKey = keys[0];
      this.pruneIfExpired(lockKey);
      const ownerToken = strArgs[0];
      const ttl = Number(strArgs[1]);
      const acquired = !this.store.has(lockKey);
      if (acquired) {
        this.store.set(lockKey, ownerToken);
        if (Number.isFinite(ttl) && ttl > 0) {
          this.ttlByKey.set(lockKey, ttl);
          this.expiresAtByKey.set(lockKey, this.nowFn() + ttl * 1000);
        }
      }
      const out: string[] = [acquired ? "acquired" : "busy"];
      for (let i = 1; i < keys.length; i++) {
        this.pruneIfExpired(keys[i]);
        out.push(`:${this.store.get(keys[i]) ?? "0"}`);
      }
      return out as TData;
    }

    // RELEASE_CONVENTIONAL_LOCK_SCRIPT
    if (script.includes('return {"not_owner"}')) {
      const lockKey = keys[0];
      this.pruneIfExpired(lockKey);
      const ownerToken = strArgs[0];
      const current = this.store.get(lockKey);
      if (current === ownerToken) {
        this.store.delete(lockKey);
        this.ttlByKey.delete(lockKey);
        this.expiresAtByKey.delete(lockKey);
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
        this.ttlByKey.delete(keys[i]);
        this.expiresAtByKey.delete(keys[i]);
      }
      return n as TData;
    }

    throw new Error(`Unsupported Lua script in MockConventionalRedis: ${script}`);
  }

  async keys(pattern: string): Promise<string[]> {
    if (this.shouldThrow) throw new Error("Simulated Redis unavailability");
    const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
    return Array.from(this.store.keys()).filter((k) => {
      this.pruneIfExpired(k);
      if (!this.store.has(k)) return false;
      return pattern.endsWith("*") ? k.startsWith(prefix) : k === pattern;
    });
  }

  async del(...keys: string[]): Promise<number> {
    if (this.shouldThrow) throw new Error("Simulated Redis unavailability");
    let removed = 0;
    for (const k of keys) {
      if (this.store.delete(k)) {
        this.ttlByKey.delete(k);
        this.expiresAtByKey.delete(k);
        removed += 1;
      }
    }
    return removed;
  }
}

function createIsolatedL1Store<T>(): {
  store: ConventionalL1Store<T>;
  map: Map<string, ConventionalL1CacheRecord<T>>;
} {
  const map = new Map<string, ConventionalL1CacheRecord<T>>();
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

function makeNormalMedia(
  id: number,
  overrides?: {
    title?: string;
    isAdult?: boolean;
    day?: number;
  },
) {
  return {
    id,
    isAdult: overrides?.isAdult ?? false,
    title: {
      english: overrides?.title ?? `Anime ${id}`,
      romaji: overrides?.title ?? `Anime ${id}`,
      native: overrides?.title ?? `Anime ${id}`,
    },
    coverImage: {
      extraLarge: `https://cdn.example.com/anime-${id}.jpg`,
      large: `https://cdn.example.com/anime-${id}.jpg`,
    },
    description: `Sinopse de teste para Anime ${id}.`,
    season: "SPRING",
    seasonYear: 2026,
    startDate: {
      year: 2026,
      month: 4,
      day: overrides?.day ?? 10,
    },
  };
}

function makeNormalNewsItem(
  id: string,
  animeId: string,
  overrides?: Partial<AutomaticNewsItem>,
): AutomaticNewsItem {
  return {
    id,
    type: "NOTÍCIA",
    title: `Notícia ${id}`,
    description: `Descrição ${id}`,
    date: "10/04/2026",
    publishedAt: "2026-04-10T12:00:00.000Z",
    image: `https://cdn.example.com/${id}.jpg`,
    animeId,
    isAdult: false,
    ...overrides,
  };
}

function makeVisContext(opts?: {
  hiddenIds?: string[];
  archivedIds?: string[];
  aliases?: Array<[string, string]>;
}): VisibilityIndexContext {
  const blockedCatalogIds = new Set<string>([
    ...(opts?.hiddenIds ?? []),
    ...(opts?.archivedIds ?? []),
  ]);
  const blockedAnilistIds = new Set<number>(BLOCKED_ANILIST_IDS);
  for (const raw of blockedCatalogIds) {
    const num = Number(raw);
    if (Number.isInteger(num) && num > 0) {
      blockedAnilistIds.add(num);
    }
  }
  return {
    blockedCatalogIds,
    blockedAnilistIds,
    blockedMalIds: new Set<number>(),
    blockedKitsuIds: new Set<number>(),
    aliasToCanonicalId: new Map(opts?.aliases ?? []),
  };
}

describe("A1.3 Cache Notícias Convencionais, Calendário, Recomendações e Anime Info", () => {
  beforeEach(() => {
    resetConventionalRedisCooldown();
    resetConventionalNewsCacheForTests();
    resetNewsCalendarCacheForTests();
    resetRecommendationsCacheForTests();
    resetAnimeInfoCacheForTests();
  });

  it("1. Notícias convencionais: Cache L1 HIT evita Redis e fontes externas", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    let seasonCalls = 0;
    let episodesCalls = 0;
    let externalCalls = 0;

    const deps = {
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchSeasonFn: async () => {
        seasonCalls += 1;
        return [makeNormalMedia(101)];
      },
      fetchLatestEpisodesFn: async () => {
        episodesCalls += 1;
        return new Map();
      },
      fetchExternalNewsFn: async () => {
        externalCalls += 1;
        return [makeNormalNewsItem("ext-101", "101")];
      },
      buildNewsFn: async (media: { id: number }[]) =>
        media.map((m) => makeNormalNewsItem(`season-${m.id}`, String(m.id))),
    };

    const first = await executeFetchAutomaticNews(deps);
    assert.equal(first.length, 2);
    assert.equal(seasonCalls, 1);
    assert.equal(episodesCalls, 1);
    assert.equal(externalCalls, 1);
    const evalsAfterBuild = redis.evalCalls;
    assert.ok(evalsAfterBuild > 0);

    const second = await executeFetchAutomaticNews(deps);
    assert.equal(second.length, 2);
    assert.equal(seasonCalls, 1);
    assert.equal(episodesCalls, 1);
    assert.equal(externalCalls, 1);
    assert.equal(redis.evalCalls, evalsAfterBuild);
  });

  it("2. Notícias convencionais: Redis L2 HIT entre instâncias não chama fontes externas e aquece L1", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const inst1L1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const inst2L1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    let externalCalls = 0;

    await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: inst1L1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchSeasonFn: async () => [makeNormalMedia(201)],
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => {
        externalCalls += 1;
        return [makeNormalNewsItem("ext-201", "201")];
      },
      buildNewsFn: async (media) =>
        media.map((m) => makeNormalNewsItem(`cat-${m.id}`, String(m.id))),
    });
    assert.equal(externalCalls, 1);

    const inst2Result = await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: inst2L1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchSeasonFn: async () => {
        throw new Error("Não deveria chamar AniList no L2 HIT");
      },
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => {
        externalCalls += 1;
        return [];
      },
    });

    assert.equal(externalCalls, 1);
    assert.equal(inst2Result.length, 2);
    assert.ok(inst2L1.map.size > 0, "Instância 2 deve aquecer a RAM L1");

    const evalsBeforeL1Hit = redis.evalCalls;
    const inst2Warm = await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: inst2L1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchSeasonFn: async () => [],
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => [],
    });
    assert.equal(inst2Warm.length, 2);
    assert.equal(redis.evalCalls, evalsBeforeL1Hit);
  });

  it("3. Notícias convencionais: grava chave versionada, TTL, geração, deduplicação e ordenação", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AutomaticNewsItem[]>();

    const items = await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap: new Map(),
      season: { season: "FALL", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchSeasonFn: async () => [makeNormalMedia(301)],
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => [
        makeNormalNewsItem("dup-1", "301", {
          title: "Mais Antiga",
          publishedAt: "2026-04-01T10:00:00.000Z",
          date: "01/04/2026",
        }),
        makeNormalNewsItem("dup-1", "301", {
          title: "Duplicada Ignorada",
          publishedAt: "2026-04-05T10:00:00.000Z",
          date: "05/04/2026",
        }),
        makeNormalNewsItem("newest", "301", {
          title: "Mais Recente",
          publishedAt: "2026-04-12T10:00:00.000Z",
          date: "12/04/2026",
        }),
      ],
      buildNewsFn: async () => [],
    });

    assert.equal(items.length, 2);
    assert.equal(items[0].id, "newest");
    assert.equal(items[1].id, "dup-1");
    assert.equal(items[1].title, "Mais Antiga");

    const redisKey = buildConventionalNewsRedisKey("FALL", 2026);
    assert.ok(redisKey.startsWith(CONVENTIONAL_NEWS_REDIS_KEY_PREFIX));
    const raw = redis.store.get(redisKey);
    assert.ok(raw);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.v, 1);
    assert.deepEqual(parsed.gens, ["0"]);
    assert.equal(redis.ttlByKey.get(redisKey), 900);
  });

  it("4. Notícias convencionais: singleflight local evita builds concorrentes na mesma instância", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const inFlightMap = new Map<
      string,
      Promise<CoordinatedConventionalCacheResult<AutomaticNewsItem[]>>
    >();
    let buildCalls = 0;

    const deps = {
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap,
      season: { season: "WINTER", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchSeasonFn: async () => [makeNormalMedia(401)],
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => {
        buildCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return [makeNormalNewsItem("sf-401", "401")];
      },
      buildNewsFn: async () => [],
    };

    const results = await Promise.all([
      executeFetchAutomaticNews(deps),
      executeFetchAutomaticNews(deps),
      executeFetchAutomaticNews(deps),
      executeFetchAutomaticNews(deps),
    ]);

    assert.equal(buildCalls, 1);
    for (const list of results) {
      assert.equal(list.length, 1);
      assert.equal(list[0].id, "sf-401");
    }
    assert.equal(inFlightMap.size, 0);
  });

  it("5. Lock distribuído ocupado faz segunda instância aguardar e ler redis-after-wait sem reconstruir", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1B = createIsolatedL1Store<AutomaticNewsItem[]>();
    const redisKey = buildConventionalNewsRedisKey("SPRING", 2026);
    const lockKey = buildConventionalLockRedisKey("news:SPRING:2026");

    const acquired = await acquireConventionalCacheLock(
      lockKey,
      CONVENTIONAL_NEWS_GEN_KEY,
      "worker-A",
      30,
      { redisOverride: redis, cooldownState },
    );
    assert.equal(acquired.status, "acquired");

    let workerBBuilds = 0;
    const workerB = runCoordinatedConventionalCache<AutomaticNewsItem[]>({
      l1Key: "automatic-news:v4:SPRING:2026",
      redisKey,
      genKeys: CONVENTIONAL_NEWS_GEN_KEY,
      lockKey,
      l1Store: l1B.store,
      inFlightMap: new Map(),
      l1FreshTtlMs: 60_000,
      l1StaleMaxAgeMs: 600_000,
      redisTtlSec: 900,
      validate: isValidConventionalNewsList,
      redisOverride: redis,
      cooldownState,
      lockPollAttempts: 6,
      lockPollIntervalMs: 10,
      sleep: async (ms) => {
        await new Promise((r) => setTimeout(r, ms));
      },
      build: async () => {
        workerBBuilds += 1;
        return [makeNormalNewsItem("should-not-build", "501")];
      },
    });

    await new Promise((r) => setTimeout(r, 18));
    await setRedisConventionalEnvelopeWithFence(
      redisKey,
      CONVENTIONAL_NEWS_GEN_KEY,
      [makeNormalNewsItem("from-worker-A", "500")],
      900,
      acquired.generations,
      isValidConventionalNewsList,
      { redisOverride: redis, cooldownState },
    );
    await releaseConventionalCacheLock(lockKey, "worker-A", {
      redisOverride: redis,
      cooldownState,
    });

    const resultB = await workerB;
    assert.equal(workerBBuilds, 0);
    assert.equal(resultB.source, "redis-after-wait");
    assert.equal(resultB.data[0].id, "from-worker-A");
  });

  it("6. Token de propriedade do lock, liberação atômica Lua e liberação garantida em falha", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const lockKey = buildConventionalLockRedisKey("news:SUMMER:2026");

    const acq = await acquireConventionalCacheLock(
      lockKey,
      CONVENTIONAL_NEWS_GEN_KEY,
      "owner-token-1",
      30,
      { redisOverride: redis, cooldownState },
    );
    assert.equal(acq.status, "acquired");

    const wrongRelease = await releaseConventionalCacheLock(
      lockKey,
      "intruder-token",
      { redisOverride: redis, cooldownState },
    );
    assert.equal(wrongRelease, "not_owner");
    assert.equal(redis.store.get(lockKey), "owner-token-1");

    const rightRelease = await releaseConventionalCacheLock(
      lockKey,
      "owner-token-1",
      { redisOverride: redis, cooldownState },
    );
    assert.equal(rightRelease, "released");
    assert.equal(redis.store.has(lockKey), false);

    // Mesmo quando build falha, o lock deve ser liberado no finally
    const failLockKey = buildConventionalLockRedisKey("news:AUTUMN:2026");
    await assert.rejects(() =>
      runCoordinatedConventionalCache<AutomaticNewsItem[]>({
        l1Key: "fail-lock-test",
        redisKey: buildConventionalNewsRedisKey("AUTUMN", 2026),
        genKeys: CONVENTIONAL_NEWS_GEN_KEY,
        lockKey: failLockKey,
        l1Store: createIsolatedL1Store<AutomaticNewsItem[]>().store,
        inFlightMap: new Map(),
        l1FreshTtlMs: 60_000,
        l1StaleMaxAgeMs: 600_000,
        redisTtlSec: 900,
        validate: isValidConventionalNewsList,
        redisOverride: redis,
        cooldownState,
        build: async () => {
          assert.equal(redis.store.has(failLockKey), true);
          throw new Error("External down");
        },
      }),
    );
    assert.equal(redis.store.has(failLockKey), false);
  });

  it("7. Fencing por geração impede que gravação obsoleta sobrescreva invalidação mais recente", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const redisKey = buildConventionalNewsRedisKey("SPRING", 2026);
    const lockKey = buildConventionalLockRedisKey("news:fencing:2026");

    const result = await runCoordinatedConventionalCache<AutomaticNewsItem[]>({
      l1Key: "fencing-test",
      redisKey,
      genKeys: CONVENTIONAL_NEWS_GEN_KEY,
      lockKey,
      l1Store: l1.store,
      inFlightMap: new Map(),
      l1FreshTtlMs: 60_000,
      l1StaleMaxAgeMs: 600_000,
      redisTtlSec: 900,
      validate: isValidConventionalNewsList,
      redisOverride: redis,
      cooldownState,
      build: async () => {
        // Invalidação ocorre no meio da reconstrução
        await invalidateRedisAutomaticNews("SPRING", 2026, redis);
        return [makeNormalNewsItem("stale-rebuilt", "700")];
      },
    });

    assert.equal(result.source, "built-fenced");
    assert.equal(redis.store.has(redisKey), false);
    assert.equal(l1.map.size, 0, "Resultado fenced não deve poluir L1");
  });

  it("8. Falha ou timeout do Redis ativa cooldown e singleflight evita tempestade na fonte externa", async () => {
    const redis = new MockConventionalRedis();
    redis.shouldThrow = true;
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const inFlightMap = new Map<
      string,
      Promise<CoordinatedConventionalCacheResult<AutomaticNewsItem[]>>
    >();
    let nowMs = 1_000_000;
    let externalBuilds = 0;

    const first = await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap,
      season: { season: "SPRING", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      now: () => nowMs,
      fetchSeasonFn: async () => [makeNormalMedia(801)],
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => {
        externalBuilds += 1;
        return [makeNormalNewsItem("fallback-801", "801")];
      },
      buildNewsFn: async () => [],
    });

    assert.equal(first.length, 1);
    assert.equal(isConventionalRedisInCooldown(nowMs, cooldownState), true);
    const evalsAfterTrip = redis.evalCalls;

    // Durante cooldown, L1 expirada -> reconstroi concorrentemente com singleflight sem tocar no Redis
    l1.map.clear();
    nowMs += 5_000;
    const secondCalls = await Promise.all([
      executeFetchAutomaticNews({
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap,
        season: { season: "SPRING", year: 2026 },
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        now: () => nowMs,
        fetchSeasonFn: async () => [makeNormalMedia(801)],
        fetchLatestEpisodesFn: async () => new Map(),
        fetchExternalNewsFn: async () => {
          externalBuilds += 1;
          await new Promise((r) => setTimeout(r, 15));
          return [makeNormalNewsItem("fallback-801", "801")];
        },
        buildNewsFn: async () => [],
      }),
      executeFetchAutomaticNews({
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap,
        season: { season: "SPRING", year: 2026 },
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        now: () => nowMs,
        fetchSeasonFn: async () => [makeNormalMedia(801)],
        fetchLatestEpisodesFn: async () => new Map(),
        fetchExternalNewsFn: async () => {
          externalBuilds += 1;
          return [makeNormalNewsItem("fallback-801", "801")];
        },
        buildNewsFn: async () => [],
      }),
    ]);

    assert.equal(redis.evalCalls, evalsAfterTrip);
    assert.equal(externalBuilds, 2);
    assert.equal(secondCalls[0][0].id, "fallback-801");
    assert.equal(secondCalls[1][0].id, "fallback-801");
  });

  it("9. Falha externa / lista vazia não grava Redis/L1 e usa fallback controlado (stale ou [])", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const redisKey = buildConventionalNewsRedisKey("SPRING", 2026);

    // Sem stale: devolve [] sem persistir nada
    const emptyRes = await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchSeasonFn: async () => {
        throw new Error("AniList 503");
      },
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => [],
    });
    assert.deepEqual(emptyRes, []);
    assert.equal(redis.store.has(redisKey), false);
    assert.equal(l1.map.size, 0);

    // Com stale saudável dentro de l1StaleMaxAgeMs quando Redis e fonte falham
    let nowMs = 1_000_000;
    l1.store.set("automatic-news:v4:SPRING:2026", {
      at: nowMs,
      data: [makeNormalNewsItem("stale-901", "901")],
      visibilityEpoch: 0,
    });
    nowMs += 20 * 60 * 1000; // além do L1 fresh, dentro de 24h

    const staleFallback = await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      getVisibilityEpoch: () => 0,
      now: () => nowMs,
      fetchSeasonFn: async () => {
        throw new Error("AniList down");
      },
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => [],
    });
    assert.equal(staleFallback.length, 1);
    assert.equal(staleFallback[0].id, "stale-901");
  });

  it("10. JSON corrompido ou envelope inválido no Redis é tratado como miss e reconstruído", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const redisKey = buildConventionalNewsRedisKey("SPRING", 2026);

    redis.store.set(redisKey, "{corrupted-json!!!");

    const readCorrupt = await getRedisConventionalEnvelopeWithFence(
      redisKey,
      CONVENTIONAL_NEWS_GEN_KEY,
      isValidConventionalNewsList,
      { redisOverride: redis, cooldownState },
    );
    assert.equal(readCorrupt.status, "miss");

    const rebuilt = await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchSeasonFn: async () => [makeNormalMedia(1001)],
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => [makeNormalNewsItem("rebuilt-1001", "1001")],
      buildNewsFn: async () => [],
    });
    assert.equal(rebuilt.length, 1);
    assert.equal(rebuilt[0].id, "rebuilt-1001");
    assert.ok(redis.store.get(redisKey)?.includes("rebuilt-1001"));
  });

  it("11. Visibilidade A1.1 em notícias bloqueia ocultos/arquivados/aliases/BLOCKED_ANILIST_IDS na build e após Redis + invalidação", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const inst1L1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const inst2L1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const blockedId = Array.from(BLOCKED_ANILIST_IDS)[0] ?? 999999;

    const visCtxBuild = makeVisContext({
      hiddenIds: ["1111"],
      archivedIds: ["2222"],
      aliases: [["3333-alias", "1111"]],
    });

    const built = await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: inst1L1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      visibilityContext: visCtxBuild,
      fetchSeasonFn: async () => [
        makeNormalMedia(1111),
        makeNormalMedia(2222),
        makeNormalMedia(blockedId),
        makeNormalMedia(4444),
      ],
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => [
        makeNormalNewsItem("n-hidden", "1111"),
        makeNormalNewsItem("n-archived", "2222"),
        makeNormalNewsItem("n-alias", "3333-alias"),
        makeNormalNewsItem("n-blocked", String(blockedId)),
        makeNormalNewsItem("n-ok", "4444"),
      ],
      buildNewsFn: async (media) =>
        media.map((m) => makeNormalNewsItem(`cat-${m.id}`, String(m.id))),
    });

    assert.deepEqual(
      built.map((item) => item.animeId),
      ["4444", "4444"],
    );

    // Agora 4444 é ocultado após o cache já estar no Redis: leitura L2 deve filtrá-lo mesmo antes de invalidar Redis
    const visCtxAfterHide = makeVisContext({
      hiddenIds: ["1111", "4444"],
      archivedIds: ["2222"],
    });
    const filteredAfterRedis = await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: inst2L1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      visibilityContext: visCtxAfterHide,
      fetchSeasonFn: async () => [],
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => [],
    });
    assert.deepEqual(filteredAfterRedis, []);

    // Invalidação de visibilidade A1.1 + catálogo limpa caches locais e incrementa geração no Redis
    const epochBefore = getPublicVisibilityEpoch();
    invalidatePublicVisibilityCache();
    assert.equal(getPublicVisibilityEpoch(), epochBefore + 1);

    const genBefore = Number(redis.store.get(CONVENTIONAL_NEWS_GEN_KEY) ?? "0");
    await invalidateServerCatalogCachesAsync("4444", { anilistId: 4444 }, redis);
    const genAfter = Number(redis.store.get(CONVENTIONAL_NEWS_GEN_KEY) ?? "0");
    assert.equal(genAfter, genBefore + 1);
  });

  it("12. Isolamento adulto rigoroso: notícias normais excluem isAdult e auto-adult-*, e detail loader separa feeds", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AutomaticNewsItem[]>();
    const redisKey = buildConventionalNewsRedisKey("SPRING", 2026);

    // Contamina Redis propositalmente com payload misto
    await setRedisConventionalEnvelopeWithFence(
      redisKey,
      CONVENTIONAL_NEWS_GEN_KEY,
      [
        makeNormalNewsItem("auto-adult-ero-1", "9001", { isAdult: false }),
        makeNormalNewsItem("normal-adult-flag", "9002", { isAdult: true }),
        makeNormalNewsItem("normal-safe-1", "9003", { isAdult: false }),
      ],
      900,
      ["0"],
      (v): v is AutomaticNewsItem[] => Array.isArray(v) && v.length > 0,
      { redisOverride: redis, cooldownState },
    );

    const filtered = await executeFetchAutomaticNews({
      redis,
      cooldownState,
      l1Store: l1.store,
      inFlightMap: new Map(),
      season: { season: "SPRING", year: 2026 },
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchSeasonFn: async () => [makeNormalMedia(9003)],
      fetchLatestEpisodesFn: async () => new Map(),
      fetchExternalNewsFn: async () => [
        makeNormalNewsItem("auto-adult-leak", "9001"),
        makeNormalNewsItem("adult-flag-leak", "9002", { isAdult: true }),
        makeNormalNewsItem("normal-safe-1", "9003", { isAdult: false }),
      ],
      buildNewsFn: async () => [],
    });

    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, "normal-safe-1");

    // Isolamento em resolveNewsDetailLoader
    let adultLoaderCalled = 0;
    const detail = await resolveNewsDetailLoader(
      { id: "normal-safe-1" },
      {
        staticNewsList: [],
        fetchAdultNewsFn: async () => {
          adultLoaderCalled += 1;
          return [];
        },
        fetchAutomaticNewsFn: async () => [
          makeNormalNewsItem("normal-safe-1", "9003"),
          makeNormalNewsItem("auto-adult-leak", "9001", { isAdult: true }),
        ],
        fetchAnimeInfoFn: async () => null,
      },
    );
    assert.equal(adultLoaderCalled, 0);
    assert.equal(detail.isAdultNews, false);
    assert.deepEqual(
      detail.automaticNews.map((n) => n.id),
      ["normal-safe-1"],
    );

    const relatedNormal = filterRelatedNewsByIsolation(
      [
        makeNormalNewsItem("normal-safe-1", "9003"),
        makeNormalNewsItem("normal-safe-2", "9004"),
        makeNormalNewsItem("auto-adult-1", "9001", { isAdult: true }),
      ],
      "normal-safe-1",
      false,
    );
    assert.deepEqual(
      relatedNormal.map((n) => n.id),
      ["normal-safe-2"],
    );
  });

  it("13. Calendário de animes: L1 HIT e Redis L2 HIT executam ZERO AniList e ZERO scraping Crunchyroll", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const inst1L1 = createIsolatedL1Store<AnimeCalendarItem[]>();
    const inst2L1 = createIsolatedL1Store<AnimeCalendarItem[]>();
    let anilistCalls = 0;
    let crunchyrollCalls = 0;

    const schedules: AniListCalendarScheduleRaw[] = [
      {
        airingAt: 1_775_826_000,
        episode: 3,
        media: {
          id: 1301,
          isAdult: false,
          countryOfOrigin: "JP",
          title: { english: "Frieren Beyond", romaji: "Sousou no Frieren" },
          coverImage: { extraLarge: "https://cdn.example.com/1301.jpg" },
        },
      },
    ];

    const first = await executeFetchAnimeCalendar(
      { dayKey: "2026-04-10" },
      {
        redis,
        cooldownState,
        l1Store: inst1L1.store,
        inFlightMap: new Map(),
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        fetchSchedulesFn: async () => {
          anilistCalls += 1;
          return schedules;
        },
        fetchCrunchyrollFn: async () => {
          crunchyrollCalls += 1;
          return [
            { slug: "frieren-beyond", episode: 3, airingAt: 1_775_829_600 },
          ];
        },
      },
    );

    assert.equal(first.length, 1);
    assert.equal(first[0].airingAt, 1_775_829_600);
    assert.equal(anilistCalls, 1);
    assert.equal(crunchyrollCalls, 1);

    // L1 HIT na instância 1
    await executeFetchAnimeCalendar(
      { dayKey: "2026-04-10" },
      {
        redis,
        cooldownState,
        l1Store: inst1L1.store,
        inFlightMap: new Map(),
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        fetchSchedulesFn: async () => {
          anilistCalls += 1;
          return [];
        },
        fetchCrunchyrollFn: async () => {
          crunchyrollCalls += 1;
          return [];
        },
      },
    );
    assert.equal(anilistCalls, 1);
    assert.equal(crunchyrollCalls, 1);

    // Redis L2 HIT na instância 2
    const secondInst = await executeFetchAnimeCalendar(
      { dayKey: "2026-04-10" },
      {
        redis,
        cooldownState,
        l1Store: inst2L1.store,
        inFlightMap: new Map(),
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        fetchSchedulesFn: async () => {
          anilistCalls += 1;
          return [];
        },
        fetchCrunchyrollFn: async () => {
          crunchyrollCalls += 1;
          return [];
        },
      },
    );
    assert.equal(secondInst.length, 1);
    assert.equal(secondInst[0].airingAt, 1_775_829_600);
    assert.equal(anilistCalls, 1);
    assert.equal(crunchyrollCalls, 1);
  });

  it("14. Calendário: chaves separadas por parâmetros/data, fuso America/Sao_Paulo e fallback quando Crunchyroll falha", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AnimeCalendarItem[]>();

    // 2026-04-11T01:30:00Z é 2026-04-10 22:30 em America/Sao_Paulo (-03:00)
    const utcLateNight = Date.parse("2026-04-11T01:30:00.000Z");
    const scopeA = buildNewsCalendarScopeKey({ days: 7, limit: 12, filter: "premium" }, utcLateNight);
    const scopeB = buildNewsCalendarScopeKey({ days: 3, limit: 6, filter: "free" }, utcLateNight);

    assert.equal(scopeA.timezone, CALENDAR_TIMEZONE);
    assert.equal(scopeA.dayKey, "2026-04-10");
    assert.notEqual(scopeA.scopeKey, scopeB.scopeKey);

    const resA = await executeFetchAnimeCalendar(
      { days: 7, limit: 12, filter: "premium", dayKey: "2026-04-10" },
      {
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap: new Map(),
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        fetchSchedulesFn: async () => [
          {
            airingAt: 1_775_820_000,
            episode: 1,
            media: {
              id: 1401,
              title: { english: "Show A" },
              coverImage: { large: "https://cdn.example.com/1401.jpg" },
            },
          },
        ],
        fetchCrunchyrollFn: async () => {
          throw new Error("Crunchyroll HTML timeout");
        },
      },
    );

    const resB = await executeFetchAnimeCalendar(
      { days: 3, limit: 6, filter: "free", dayKey: "2026-04-10" },
      {
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap: new Map(),
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        fetchSchedulesFn: async () => [
          {
            airingAt: 1_775_825_000,
            episode: 2,
            media: {
              id: 1402,
              title: { english: "Show B" },
              coverImage: { large: "https://cdn.example.com/1402.jpg" },
            },
          },
        ],
        fetchCrunchyrollFn: async () => [],
      },
    );

    assert.equal(resA[0].id, 1401);
    assert.equal(resA[0].airingAt, 1_775_820_000);
    assert.equal(resB[0].id, 1402);

    const calendarKeys = Array.from(redis.store.keys()).filter((k) =>
      k.startsWith(NEWS_CALENDAR_REDIS_KEY_PREFIX),
    );
    assert.equal(calendarKeys.length, 2);
  });

  it("15. Calendário: singleflight concorrente, falha do AniList não grava cache e A1.1 filtra build e leitura Redis", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const l1 = createIsolatedL1Store<AnimeCalendarItem[]>();
    const inFlightMap = new Map<
      string,
      Promise<CoordinatedConventionalCacheResult<AnimeCalendarItem[]>>
    >();
    const blockedId = Array.from(BLOCKED_ANILIST_IDS)[0] ?? 999999;

    // Falha AniList não persiste
    const failed = await executeFetchAnimeCalendar(
      { dayKey: "2026-04-10" },
      {
        redis,
        cooldownState,
        l1Store: l1.store,
        inFlightMap,
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        fetchSchedulesFn: async () => {
          throw new Error("AniList 500");
        },
        fetchCrunchyrollFn: async () => [],
      },
    );
    assert.deepEqual(failed, []);
    assert.equal(redis.store.size, 0);

    // Concorrência + A1.1
    let anilistCalls = 0;
    const visCtx = makeVisContext({ hiddenIds: ["1501"] });
    const [r1, r2] = await Promise.all([
      executeFetchAnimeCalendar(
        { dayKey: "2026-04-10" },
        {
          redis,
          cooldownState,
          l1Store: l1.store,
          inFlightMap,
          visibilityContext: visCtx,
          fetchSchedulesFn: async () => {
            anilistCalls += 1;
            await new Promise((r) => setTimeout(r, 15));
            return [
              {
                airingAt: 1_775_820_000,
                episode: 1,
                media: {
                  id: 1501,
                  title: { english: "Oculto" },
                  coverImage: { large: "https://cdn.example.com/1501.jpg" },
                },
              },
              {
                airingAt: 1_775_821_000,
                episode: 1,
                media: {
                  id: blockedId,
                  title: { english: "Bloqueado" },
                  coverImage: { large: "https://cdn.example.com/blk.jpg" },
                },
              },
              {
                airingAt: 1_775_822_000,
                episode: 1,
                media: {
                  id: 1502,
                  countryOfOrigin: "CN",
                  title: { english: "Donghua CN" },
                  coverImage: { large: "https://cdn.example.com/1502.jpg" },
                },
              },
              {
                airingAt: 1_775_823_000,
                episode: 4,
                media: {
                  id: 1503,
                  countryOfOrigin: "JP",
                  title: { english: "Anime Válido" },
                  coverImage: { large: "https://cdn.example.com/1503.jpg" },
                },
              },
            ];
          },
          fetchCrunchyrollFn: async () => [],
        },
      ),
      executeFetchAnimeCalendar(
        { dayKey: "2026-04-10" },
        {
          redis,
          cooldownState,
          l1Store: l1.store,
          inFlightMap,
          visibilityContext: visCtx,
          fetchSchedulesFn: async () => {
            anilistCalls += 1;
            return [];
          },
          fetchCrunchyrollFn: async () => [],
        },
      ),
    ]);

    assert.equal(anilistCalls, 1);
    assert.deepEqual(
      r1.map((x) => x.id),
      [1503],
    );
    assert.deepEqual(
      r2.map((x) => x.id),
      [1503],
    );

    // Pós-leitura Redis filtra item recém-ocultado
    const inst2L1 = createIsolatedL1Store<AnimeCalendarItem[]>();
    const afterHide = await executeFetchAnimeCalendar(
      { dayKey: "2026-04-10" },
      {
        redis,
        cooldownState,
        l1Store: inst2L1.store,
        inFlightMap: new Map(),
        visibilityContext: makeVisContext({ archivedIds: ["1503"] }),
        fetchSchedulesFn: async () => [],
        fetchCrunchyrollFn: async () => [],
      },
    );
    assert.deepEqual(afterHide, []);
  });

  it("16. Recomendações de animes: L1/L2 HIT, chaves parametrizadas, visibilidade A1.1 e proteção contra resposta vazia", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const inst1L1 = createIsolatedL1Store<AnimeRecommendationItem[]>();
    const inst2L1 = createIsolatedL1Store<AnimeRecommendationItem[]>();
    let fetchCalls = 0;

    const visCtx = makeVisContext({ hiddenIds: ["1602"] });
    const mockNodes: Record<string, AniListRecommendationNodeRaw[]> = {
      media0: [
        {
          mediaRecommendation: {
            id: 1602,
            isAdult: false,
            countryOfOrigin: "JP",
            title: { english: "Oculta" },
            coverImage: { large: "https://cdn.example.com/1602.jpg" },
          },
        },
        {
          mediaRecommendation: {
            id: 1603,
            isAdult: true,
            countryOfOrigin: "JP",
            title: { english: "Adulta" },
            coverImage: { large: "https://cdn.example.com/1603.jpg" },
          },
        },
        {
          mediaRecommendation: {
            id: 1604,
            isAdult: false,
            countryOfOrigin: "JP",
            title: { english: "Recomendação Boa" },
            coverImage: { large: "https://cdn.example.com/1604.jpg" },
          },
        },
      ],
    };

    const first = await executeFetchAnimeRecommendations(
      { animeIds: [1600], limit: 8, perSource: 6 },
      {
        redis,
        cooldownState,
        l1Store: inst1L1.store,
        inFlightMap: new Map(),
        visibilityContext: visCtx,
        fetchRecommendationsFn: async () => {
          fetchCalls += 1;
          return mockNodes;
        },
      },
    );

    assert.equal(fetchCalls, 1);
    assert.deepEqual(
      first.map((r) => r.id),
      [1604],
    );

    // L2 HIT na instância 2 com zero chamadas externas
    const second = await executeFetchAnimeRecommendations(
      { animeIds: [1600], limit: 8, perSource: 6 },
      {
        redis,
        cooldownState,
        l1Store: inst2L1.store,
        inFlightMap: new Map(),
        visibilityContext: visCtx,
        fetchRecommendationsFn: async () => {
          fetchCalls += 1;
          return {};
        },
      },
    );
    assert.equal(fetchCalls, 1);
    assert.deepEqual(
      second.map((r) => r.id),
      [1604],
    );

    // Combinação diferente gera nova chave no Redis
    await executeFetchAnimeRecommendations(
      { animeIds: [2600], limit: 4, perSource: 3 },
      {
        redis,
        cooldownState,
        l1Store: inst1L1.store,
        inFlightMap: new Map(),
        visibilityContext: visCtx,
        fetchRecommendationsFn: async () => {
          fetchCalls += 1;
          return {
            media0: [
              {
                mediaRecommendation: {
                  id: 2604,
                  title: { english: "Outro Set" },
                  coverImage: { large: "https://cdn.example.com/2604.jpg" },
                },
              },
            ],
          };
        },
      },
    );
    const recKeys = Array.from(redis.store.keys()).filter((k) =>
      k.startsWith(RECOMMENDATIONS_REDIS_KEY_PREFIX),
    );
    assert.equal(recKeys.length, 2);

    // Falha / resposta vazia não persiste no Redis
    const emptyRec = await executeFetchAnimeRecommendations(
      { animeIds: [3600] },
      {
        redis,
        cooldownState,
        l1Store: inst1L1.store,
        inFlightMap: new Map(),
        visibilityContext: visCtx,
        fetchRecommendationsFn: async () => ({ media0: [] }),
      },
    );
    assert.deepEqual(emptyRec, []);
    const recKeysAfter = Array.from(redis.store.keys()).filter((k) =>
      k.startsWith(RECOMMENDATIONS_REDIS_KEY_PREFIX),
    );
    assert.equal(recKeysAfter.length, 2);
  });

  it("17. Anime Info para detalhes de notícia: L1/L2 HIT, não grava null/erro e respeita visibilidade A1.1", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };
    const inst1L1 = createIsolatedL1Store<AnimeInfo>();
    const inst2L1 = createIsolatedL1Store<AnimeInfo>();
    let mediaCalls = 0;
    let translateCalls = 0;

    const info1 = await executeFetchAnimeInfo(1701, {
      redis,
      cooldownState,
      l1Store: inst1L1.store,
      inFlightMap: new Map(),
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchMediaFn: async (id) => {
        mediaCalls += 1;
        return {
          id,
          countryOfOrigin: "JP",
          title: { english: "Dandadan" },
          coverImage: { extraLarge: "https://cdn.example.com/1701.jpg" },
          description: "Aliens and ghosts.",
          episodes: 12,
          season: "FALL",
          seasonYear: 2024,
          startDate: { year: 2024, month: 10, day: 4 },
        };
      },
      translateFn: async (txt) => {
        translateCalls += 1;
        return `PT: ${txt}`;
      },
    });

    assert.ok(info1 && isValidAnimeInfo(info1));
    assert.equal(info1.synopsis, "PT: Aliens and ghosts.");
    assert.equal(mediaCalls, 1);
    assert.equal(translateCalls, 1);

    // Redis L2 HIT na instância 2
    const info2 = await executeFetchAnimeInfo(1701, {
      redis,
      cooldownState,
      l1Store: inst2L1.store,
      inFlightMap: new Map(),
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchMediaFn: async () => {
        mediaCalls += 1;
        return null;
      },
      translateFn: async (t) => {
        translateCalls += 1;
        return t;
      },
    });
    assert.equal(info2?.id, "1701");
    assert.equal(mediaCalls, 1);
    assert.equal(translateCalls, 1);

    // Bloqueado pela A1.1 retorna null mesmo com dado no Redis
    const blockedRead = await executeFetchAnimeInfo(1701, {
      redis,
      cooldownState,
      l1Store: createIsolatedL1Store<AnimeInfo>().store,
      inFlightMap: new Map(),
      visibilityContext: makeVisContext({ hiddenIds: ["1701"] }),
      fetchMediaFn: async () => {
        mediaCalls += 1;
        return null;
      },
    });
    assert.equal(blockedRead, null);

    // Falha/null não grava Redis
    const missingInfo = await executeFetchAnimeInfo(1709, {
      redis,
      cooldownState,
      l1Store: inst1L1.store,
      inFlightMap: new Map(),
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchMediaFn: async () => null,
    });
    assert.equal(missingInfo, null);
    assert.equal(redis.store.has(buildAnimeInfoRedisKey(1709)), false);
  });

  it("18. resolveNewsDetailLoader: notícia estática não faz chamadas externas e animeInfo pré-carregado evita fetchAnimeInfoFn", async () => {
    let normalCalls = 0;
    let adultCalls = 0;
    let infoCalls = 0;

    // Notícia estática: 0 chamadas externas
    const staticId = NEWS[0].id;
    const staticRes = await resolveNewsDetailLoader(
      { id: staticId },
      {
        staticNewsList: NEWS,
        fetchAutomaticNewsFn: async () => {
          normalCalls += 1;
          return [];
        },
        fetchAdultNewsFn: async () => {
          adultCalls += 1;
          return [];
        },
        fetchAnimeInfoFn: async () => {
          infoCalls += 1;
          return null;
        },
      },
    );
    assert.equal(normalCalls, 0);
    assert.equal(adultCalls, 0);
    assert.equal(infoCalls, 0);
    assert.equal(staticRes.automaticAnime, null);

    // Notícia automática com animeInfo completo já presente: não chama fetchAnimeInfoFn
    const preloadedItem = {
      ...makeNormalNewsItem("auto-preloaded", "1801"),
      animeInfo: {
        id: "1801",
        name: "Pré-carregado",
        image: "https://cdn.example.com/1801.jpg",
        synopsis: "Sinopse completa já em cache.",
        season: "Verão de 2026",
        releaseDate: "01/07/2026",
        episodes: 12,
      },
    };
    const preloadedRes = await resolveNewsDetailLoader(
      { id: "auto-preloaded" },
      {
        staticNewsList: [],
        fetchAutomaticNewsFn: async () => [preloadedItem],
        fetchAdultNewsFn: async () => [],
        fetchAnimeInfoFn: async () => {
          infoCalls += 1;
          return null;
        },
      },
    );
    assert.equal(infoCalls, 0);
    assert.equal(preloadedRes.automaticAnime?.id, "1801");

    // Notícia automática sem animeInfo completo: chama fetchAnimeInfoFn
    const needsFetchRes = await resolveNewsDetailLoader(
      { id: "auto-fetch-needed" },
      {
        staticNewsList: [],
        fetchAutomaticNewsFn: async () => [
          makeNormalNewsItem("auto-fetch-needed", "1802"),
        ],
        fetchAdultNewsFn: async () => [],
        fetchAnimeInfoFn: async (id) => {
          infoCalls += 1;
          return {
            id: String(id),
            name: "Carregado",
            image: "https://cdn.example.com/1802.jpg",
            synopsis: "Sinopse carregada via cache/Redis.",
            season: "Primavera de 2026",
            releaseDate: "10/04/2026",
            episodes: 24,
          };
        },
      },
    );
    assert.equal(infoCalls, 1);
    assert.equal(needsFetchRes.automaticAnime?.id, "1802");
  });

  it("19. Gerações independentes e invalidação seletiva por animeId sem limpar outros domínios ou IDs não relacionados", async () => {
    const redis = new MockConventionalRedis();
    const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };

    // Popula animeInfo 12345 e 99999
    await executeFetchAnimeInfo(12345, {
      redis,
      cooldownState,
      l1Store: createIsolatedL1Store<AnimeInfo>().store,
      inFlightMap: new Map(),
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchMediaFn: async (id) => ({
        id,
        title: { english: `Anime ${id}` },
        coverImage: { large: `https://cdn.example.com/${id}.jpg` },
        description: "Desc",
        episodes: 12,
        season: "SPRING",
        seasonYear: 2026,
        startDate: { year: 2026, month: 4, day: 1 },
      }),
      translateFn: async (t) => t,
    });

    await executeFetchAnimeInfo(99999, {
      redis,
      cooldownState,
      l1Store: createIsolatedL1Store<AnimeInfo>().store,
      inFlightMap: new Map(),
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchMediaFn: async (id) => ({
        id,
        title: { english: `Anime ${id}` },
        coverImage: { large: `https://cdn.example.com/${id}.jpg` },
        description: "Desc",
        episodes: 12,
        season: "SPRING",
        seasonYear: 2026,
        startDate: { year: 2026, month: 4, day: 1 },
      }),
      translateFn: async (t) => t,
    });

    assert.ok(redis.store.has(buildAnimeInfoRedisKey(12345)));
    assert.ok(redis.store.has(buildAnimeInfoRedisKey(99999)));

    await invalidateServerCatalogCachesAsync("12345", { anilistId: 12345 }, redis);

    // 12345 invalidado seletivamente; 99999 preservado no Redis com geração intocada
    assert.equal(redis.store.has(buildAnimeInfoRedisKey(12345)), false);
    assert.equal(redis.store.get(`${ANIME_INFO_ID_GEN_PREFIX}12345`), "1");
    assert.equal(redis.store.has(buildAnimeInfoRedisKey(99999)), true);
    assert.equal(redis.store.get(`${ANIME_INFO_ID_GEN_PREFIX}99999`) ?? "0", "0");
    assert.equal(redis.store.get(ANIME_INFO_GLOBAL_GEN_KEY) ?? "0", "0");

    // Gerações independentes entre domínios
    assert.equal(redis.store.get(CONVENTIONAL_NEWS_GEN_KEY), "1");
    assert.equal(redis.store.get(NEWS_CALENDAR_GEN_KEY), "1");
    assert.equal(redis.store.get(RECOMMENDATIONS_GEN_KEY), "1");
    assert.equal(redis.store.get(ADULT_CATALOG_GEN_KEY), "1");
    assert.equal(redis.store.get(ADULT_NEWS_GEN_KEY) ?? "0", "0");

    // Instância seguinte ainda acerta L2 para 99999 sem consultar AniList
    let calls99999 = 0;
    const hit99999 = await executeFetchAnimeInfo(99999, {
      redis,
      cooldownState,
      l1Store: createIsolatedL1Store<AnimeInfo>().store,
      inFlightMap: new Map(),
      visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      fetchMediaFn: async () => {
        calls99999 += 1;
        return null;
      },
    });
    assert.equal(calls99999, 0);
    assert.equal(hit99999?.id, "99999");
  });

  it("20. TTLs configuráveis por ambiente e recuperação limpa após expiração de lock órfão", async () => {
    const prevNewsTtl = process.env.HIKARI_NEWS_REDIS_TTL_SEC;
    const prevCalTtl = process.env.HIKARI_CALENDAR_REDIS_TTL_SEC;
    const prevRecTtl = process.env.HIKARI_RECOMMENDATIONS_REDIS_TTL_SEC;
    const prevInfoTtl = process.env.HIKARI_ANIME_INFO_REDIS_TTL_SEC;

    process.env.HIKARI_NEWS_REDIS_TTL_SEC = "1234";
    process.env.HIKARI_CALENDAR_REDIS_TTL_SEC = "654";
    process.env.HIKARI_RECOMMENDATIONS_REDIS_TTL_SEC = "2345";
    process.env.HIKARI_ANIME_INFO_REDIS_TTL_SEC = "7200";

    try {
      let nowMs = 5_000_000;
      const redis = new MockConventionalRedis(() => nowMs);
      const cooldownState: ConventionalRedisCooldownState = { cooldownUntil: 0 };

      await executeFetchAutomaticNews({
        redis,
        cooldownState,
        l1Store: createIsolatedL1Store<AutomaticNewsItem[]>().store,
        inFlightMap: new Map(),
        season: { season: "SPRING", year: 2026 },
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        now: () => nowMs,
        fetchSeasonFn: async () => [makeNormalMedia(2001)],
        fetchLatestEpisodesFn: async () => new Map(),
        fetchExternalNewsFn: async () => [makeNormalNewsItem("ttl-news", "2001")],
        buildNewsFn: async () => [],
      });
      assert.equal(
        redis.ttlByKey.get(buildConventionalNewsRedisKey("SPRING", 2026)),
        1234,
      );

      await executeFetchAnimeCalendar(
        { dayKey: "2026-04-10" },
        {
          redis,
          cooldownState,
          l1Store: createIsolatedL1Store<AnimeCalendarItem[]>().store,
          inFlightMap: new Map(),
          visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
          now: () => nowMs,
          fetchSchedulesFn: async () => [
            {
              airingAt: 1_775_820_000,
              episode: 1,
              media: {
                id: 2002,
                title: { english: "TTL Cal" },
                coverImage: { large: "https://cdn.example.com/2002.jpg" },
              },
            },
          ],
          fetchCrunchyrollFn: async () => [],
        },
      );
      const calKey = Array.from(redis.store.keys()).find((k) =>
        k.startsWith(NEWS_CALENDAR_REDIS_KEY_PREFIX),
      )!;
      assert.equal(redis.ttlByKey.get(calKey), 654);

      await executeFetchAnimeRecommendations(
        { animeIds: [2003] },
        {
          redis,
          cooldownState,
          l1Store: createIsolatedL1Store<AnimeRecommendationItem[]>().store,
          inFlightMap: new Map(),
          visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
          now: () => nowMs,
          fetchRecommendationsFn: async () => ({
            media0: [
              {
                mediaRecommendation: {
                  id: 2004,
                  title: { english: "TTL Rec" },
                  coverImage: { large: "https://cdn.example.com/2004.jpg" },
                },
              },
            ],
          }),
        },
      );
      const recKey = Array.from(redis.store.keys()).find((k) =>
        k.startsWith(RECOMMENDATIONS_REDIS_KEY_PREFIX),
      )!;
      assert.equal(redis.ttlByKey.get(recKey), 2345);

      await executeFetchAnimeInfo(2005, {
        redis,
        cooldownState,
        l1Store: createIsolatedL1Store<AnimeInfo>().store,
        inFlightMap: new Map(),
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        now: () => nowMs,
        fetchMediaFn: async (id) => ({
          id,
          title: { english: "TTL Info" },
          coverImage: { large: "https://cdn.example.com/2005.jpg" },
          description: "TTL desc",
          episodes: 10,
          season: "SPRING",
          seasonYear: 2026,
          startDate: { year: 2026, month: 4, day: 1 },
        }),
        translateFn: async (t) => t,
      });
      assert.equal(
        redis.ttlByKey.get(`${ANIME_INFO_REDIS_KEY_PREFIX}2005`),
        7200,
      );

      // Lock órfão expira após TTL sem deadlock e permite reconstrução limpa
      const orphanLockKey = buildConventionalLockRedisKey("anime-info:2006");
      await acquireConventionalCacheLock(
        orphanLockKey,
        [ANIME_INFO_GLOBAL_GEN_KEY, `${ANIME_INFO_ID_GEN_PREFIX}2006`],
        "dead-worker",
        2,
        { redisOverride: redis, cooldownState, now: () => nowMs },
      );

      const recovered = await executeFetchAnimeInfo(2006, {
        redis,
        cooldownState,
        l1Store: createIsolatedL1Store<AnimeInfo>().store,
        inFlightMap: new Map(),
        visibilityContext: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
        now: () => nowMs,
        lockPollAttempts: 2,
        lockPollIntervalMs: 5,
        sleep: async () => {
          nowMs += 1500; // 2 tentativas x 1.5s = 3s > lock TTL 2s -> expira
        },
        fetchMediaFn: async (id) => ({
          id,
          title: { english: "Recovered After Orphan Lock" },
          coverImage: { large: "https://cdn.example.com/2006.jpg" },
          description: "Ok",
          episodes: 12,
          season: "SPRING",
          seasonYear: 2026,
          startDate: { year: 2026, month: 4, day: 1 },
        }),
        translateFn: async (t) => t,
      });
      assert.equal(recovered?.name, "Recovered After Orphan Lock");
      assert.deepEqual(await redis.keys(orphanLockKey), []);
    } finally {
      if (prevNewsTtl === undefined) delete process.env.HIKARI_NEWS_REDIS_TTL_SEC;
      else process.env.HIKARI_NEWS_REDIS_TTL_SEC = prevNewsTtl;
      if (prevCalTtl === undefined) delete process.env.HIKARI_CALENDAR_REDIS_TTL_SEC;
      else process.env.HIKARI_CALENDAR_REDIS_TTL_SEC = prevCalTtl;
      if (prevRecTtl === undefined) delete process.env.HIKARI_RECOMMENDATIONS_REDIS_TTL_SEC;
      else process.env.HIKARI_RECOMMENDATIONS_REDIS_TTL_SEC = prevRecTtl;
      if (prevInfoTtl === undefined) delete process.env.HIKARI_ANIME_INFO_REDIS_TTL_SEC;
      else process.env.HIKARI_ANIME_INFO_REDIS_TTL_SEC = prevInfoTtl;
    }
  });
});

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import fs from "node:fs";
import path from "node:path";
import {
  getSitemapAnimeCatalog,
  invalidateSitemapCache,
  invalidateSitemapCacheAsync,
  generateSitemapIndexXml,
  generateAnimeSitemapXml,
  generateEpisodeSitemapXml,
} from "@/lib/seo";
import {
  executeGetHomePublicEpisodes,
  invalidateHomePublicEpisodesLocalCache,
} from "@/lib/home-episodes";
import {
  executeGetPaginatedPublicCatalogEpisodes,
  invalidatePublicCatalogEpisodesLocalCache,
} from "@/lib/catalog-episodes.server";
import {
  applyDbCatalogOverlayToDetail,
  invalidateCatalogIndexAsync,
  invalidateLocalCatalogSearchCache,
  resolveCatalogDetailAliasesForId,
  searchLocalCatalogAnime,
  type CatalogIndex,
  type DbCatalogAnimeRow,
} from "@/lib/catalog-server-overlay.server";
import {
  buildServerVisibilityContextFromRows,
  getServerPublicVisibilityContext,
  invalidatePublicVisibilityCache,
  invalidatePublicVisibilityCacheAsync,
  serializeVisibilityContext,
} from "@/lib/public-visibility-server";
import {
  executeBrowseCatalog,
  executeSearchCatalog,
  invalidateSelectiveCatalogCachesAsync,
  invalidateServerCatalogCaches,
  invalidateServerCatalogCachesAsync,
  mergeCacheInvalidationReports,
  type CacheInvalidationReport,
} from "@/lib/api";
import {
  getTodayScheduleFromDbAndRedis,
  getWeeklyScheduleFromDbAndRedis,
  invalidateCalendarAndTodayCaches,
  invalidateLocalCalendarCaches,
  type WeeklyScheduleItem,
} from "@/lib/calendar-schedule.server";
import {
  getHomeHeroItemsWithDeps,
  invalidateHomeHeroCacheAsync,
  invalidateHomeHeroLocalCache,
  resetHomeHeroTestState,
  type HeroCatalogAnimeCandidateRow,
} from "@/lib/home-hero.server";
import {
  getHomeTrendingPayloadWithDeps,
  invalidateHomeTrendingCacheAsync,
  invalidateHomeTrendingLocalCache,
  resetHomeTrendingTestState,
  type TrendingCatalogAnimeCandidateRow,
} from "@/lib/home-trending.server";
import {
  invalidatePublicSettingsCache,
  invalidatePublicSettingsCacheAsync,
  loadPublicSettingsFromDb,
} from "@/lib/settings/settings.server";
import { DEFAULT_PUBLIC_SETTINGS } from "@/lib/settings/settings-types";
import {
  CALENDAR_TIMEZONE,
  getTodayRangeSaoPaulo,
  getWeekdaySaoPaulo,
  getWeekInfoSaoPaulo,
} from "@/lib/calendar-timezone";
import { invalidateHomeRecentlyAddedLocalCache } from "@/lib/home-recently-added.server";
import type { Sql } from "@/lib/db";
import type { Anime, SearchResult, SlimAnime } from "@/lib/types";
import {
  BROWSE_GEN_KEY,
  CALENDAR_GEN_KEY,
  CATALOG_INDEX_GEN_KEY,
  PUBLIC_PAGINATED_EPISODES_GEN_KEY,
  PUBLIC_VISIBILITY_GEN_KEY,
  SEARCH_PUBLIC_GEN_KEY,
  SITEMAP_GEN_KEY,
  browseRedisCooldownState,
  buildBrowseRedisKey,
  calendarRedisCooldownState,
  catalogEpisodesRedisCooldownState,
  catalogIndexRedisCooldownState,
  catalogSearchRedisCooldownState,
  emitCacheDiagnostic,
  getRedisBrowseWithFence,
  getRedisCalendarTodayWithFence,
  getRedisCatalogSearchWithFence,
  getRedisPublicSettingsWithFence,
  getRedisSitemapCatalogWithFence,
  paginatedEpisodesRedisCooldownState,
  publicSearchRedisCooldownState,
  setRedisBrowseWithFence,
  setRedisCalendarTodayWithFence,
  setRedisCatalogIndexWithFence,
  setRedisCatalogSearchWithFence,
  setRedisPublicSettings,
  setRedisPublicVisibilityWithFence,
  setRedisSitemapCatalogWithFence,
  sitemapRedisCooldownState,
  visibilityRedisCooldownState,
  type CalendarRedisInvalidationClient,
  type RedisEvalClient,
} from "@/lib/redis";

const PUBLIC_SETTINGS_GEN_KEY = "hikari:settings:public:gen:v1";
const SEARCH_REDIS_GEN_KEY = "hikari:catalog:search:gen:v1";

class MockA14Redis implements RedisEvalClient {
  store = new Map<string, string>();
  ttlByKey = new Map<string, number>();
  shouldThrow = false;
  failKeyMatchers: RegExp[] = [];
  evalCalls = 0;

  private shouldFailKeys(keys: string[]): boolean {
    if (this.shouldThrow) return true;
    return this.failKeyMatchers.some((re) => keys.some((k) => re.test(k)));
  }

  private bumpGen(key: string): number {
    const next = (Number(this.store.get(key) ?? "0") || 0) + 1;
    this.store.set(key, String(next));
    return next;
  }

  async del(...keys: string[]): Promise<number> {
    if (this.shouldFailKeys(keys)) {
      throw new Error("Simulated Redis failure on DEL");
    }
    let count = 0;
    for (const key of keys) {
      if (this.store.delete(key)) {
        this.ttlByKey.delete(key);
        count += 1;
      }
    }
    return count;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    this.evalCalls += 1;
    if (this.shouldFailKeys(keys)) {
      throw new Error("Simulated Redis failure");
    }

    const strArgs = (args ?? []).map((a) => String(a));

    // 1. GET_ENVELOPE_OR_FENCE_SCRIPT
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

    // 2. SET_ENVELOPE_WITH_FENCE_SCRIPT
    if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
      for (let i = 1; i < keys.length; i += 1) {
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

    // 3. GET_PUBLIC_EPISODES_OR_FENCE_SCRIPT
    if (script.includes('string.match(v, "^v1|(%d+)|")')) {
      const curGen = this.store.get(keys[1]) ?? "0";
      const v = this.store.get(keys[0]);
      if (v) {
        const match = /^v1\|(\d+)\|/.exec(v);
        if (match && match[1] === curGen) {
          return ["hit", `:${v}`] as TData;
        }
      }
      return ["miss", `:${curGen}`] as TData;
    }

    // 4. SET_PUBLIC_EPISODES_WITH_FENCE_SCRIPT
    if (script.includes("local curGenInVal, curTsStr = string.match")) {
      const curGen = this.store.get(keys[1]) ?? "0";
      if (curGen !== strArgs[1]) {
        return ["fenced"] as TData;
      }
      const cur = this.store.get(keys[0]);
      const ttl = Number(strArgs[3]);
      if (!cur) {
        this.store.set(keys[0], strArgs[0]);
        if (Number.isFinite(ttl) && ttl > 0) this.ttlByKey.set(keys[0], ttl);
        return ["inserted"] as TData;
      }
      const match = /^v1\|(\d+)\|(\d+)\|/.exec(cur);
      const curTs = match ? Number(match[2]) : NaN;
      const nextTs = Number(strArgs[2]);
      if (match?.[1] === curGen && Number.isFinite(curTs) && Number.isFinite(nextTs) && nextTs <= curTs) {
        return ["kept"] as TData;
      }
      this.store.set(keys[0], strArgs[0]);
      if (Number.isFinite(ttl) && ttl > 0) this.ttlByKey.set(keys[0], ttl);
      return ["updated"] as TData;
    }

    // 5. INVALIDATE_PUBLIC_EPISODES_SCRIPT
    if (script.includes("local newGen = redis.call") && script.includes('redis.call("DEL", KEYS[2])')) {
      const newGen = this.bumpGen(keys[0]);
      this.store.delete(keys[1]);
      return `:${newGen}` as TData;
    }

    // 6. GET_HOME_CACHE_SCRIPT
    if (script.includes("return nil") && script.includes('return ":" .. v')) {
      const v = this.store.get(keys[0]);
      return (v ? `:${v}` : null) as TData;
    }

    // 7. SET_NEWER_HOME_CACHE_SCRIPT
    if (script.includes('tonumber(string.match(cur, "^v1|(%d+)|"))')) {
      const cur = this.store.get(keys[0]);
      const ttl = Number(strArgs[2]);
      if (!cur) {
        this.store.set(keys[0], strArgs[0]);
        if (Number.isFinite(ttl) && ttl > 0) this.ttlByKey.set(keys[0], ttl);
        return ["inserted"] as TData;
      }
      const m = /^v1\|(\d+)\|/.exec(cur);
      const curTs = m ? Number(m[1]) : NaN;
      const nextTs = Number(strArgs[1]);
      if (Number.isFinite(curTs) && Number.isFinite(nextTs) && nextTs <= curTs) {
        return ["kept"] as TData;
      }
      this.store.set(keys[0], strArgs[0]);
      if (Number.isFinite(ttl) && ttl > 0) this.ttlByKey.set(keys[0], ttl);
      return ["updated"] as TData;
    }

    // 8. ACQUIRE_CONVENTIONAL_LOCK_SCRIPT / ACQUIRE_ADULT_LOCK_SCRIPT
    if (script.includes('"NX", "EX"')) {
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

    // 9. RELEASE_CONVENTIONAL_LOCK_SCRIPT
    if (script.includes('return {"not_owner"}')) {
      const lockKey = keys[0];
      const ownerToken = strArgs[0];
      if (this.store.get(lockKey) === ownerToken) {
        this.store.delete(lockKey);
        return ["released"] as TData;
      }
      return ["not_owner"] as TData;
    }

    // 10. GET_DETAIL_OR_FENCE_SCRIPT
    if (script.includes('return {"hit", ":" .. v, ":" .. g}')) {
      const v = this.store.get(keys[0]);
      const g = this.store.get(keys[1]) ?? "0";
      if (v) return ["hit", `:${v}`, `:${g}`] as TData;
      const out = ["miss", `:${g}`];
      for (let i = 2; i < keys.length; i += 1) {
        out.push(`:${this.store.get(keys[i]) ?? "0"}`);
      }
      return out as TData;
    }

    // 11. INVALIDATE_IDS_SCRIPT
    if (script.includes('tonumber(ARGV[1])') && script.includes('redis.call("DEL"')) {
      const n = Number(strArgs[0] ?? "0") || 0;
      for (let i = 0; i < Math.min(n, keys.length); i += 1) {
        this.bumpGen(keys[i]);
      }
      for (let i = n; i < keys.length; i += 1) {
        this.store.delete(keys[i]);
      }
      return n as TData;
    }

    // 12. INCR_GLOBAL_GEN_SCRIPT
    if (script.trim() === 'return ":" .. tostring(redis.call("INCR", KEYS[1]))') {
      const next = this.bumpGen(keys[0]);
      return `:${next}` as TData;
    }

    throw new Error(`Unsupported script in MockA14Redis: ${script.slice(0, 120)}`);
  }
}

class MockSql {
  queries: Array<{ sql: string; params: unknown[] }> = [];
  handler: (sqlText: string, params: unknown[]) => unknown[];

  constructor(handler: (sqlText: string, params: unknown[]) => unknown[]) {
    this.handler = handler;
  }

  get calls(): number {
    return this.queries.length;
  }

  async query<T = Record<string, unknown>>(
    sqlText: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    this.queries.push({ sql: sqlText, params });
    return this.handler(sqlText, params) as T[];
  }
}

function resetAllCooldowns() {
  sitemapRedisCooldownState.cooldownUntil = 0;
  visibilityRedisCooldownState.cooldownUntil = 0;
  paginatedEpisodesRedisCooldownState.cooldownUntil = 0;
  browseRedisCooldownState.cooldownUntil = 0;
  publicSearchRedisCooldownState.cooldownUntil = 0;
  calendarRedisCooldownState.cooldownUntil = 0;
  catalogSearchRedisCooldownState.cooldownUntil = 0;
  catalogIndexRedisCooldownState.cooldownUntil = 0;
  catalogEpisodesRedisCooldownState.cooldownUntil = 0;
}

function resetAllCaches() {
  resetAllCooldowns();
  invalidateSitemapCache();
  invalidatePublicVisibilityCache();
  invalidateHomePublicEpisodesLocalCache();
  invalidatePublicCatalogEpisodesLocalCache();
  invalidateHomeRecentlyAddedLocalCache();
  invalidateLocalCalendarCaches();
  invalidateHomeHeroLocalCache();
  invalidateHomeTrendingLocalCache();
  invalidatePublicSettingsCache({ skipRedis: true });
  invalidateLocalCatalogSearchCache();
  invalidateServerCatalogCaches();
  resetHomeHeroTestState();
  resetHomeTrendingTestState();
}

function seedWarmVisibility(redis: MockA14Redis, blockedCatalogIds: string[] = ["cn-donghua-999"]) {
  const ctx = buildServerVisibilityContextFromRows(
    blockedCatalogIds.map((id) => ({
      id,
      anilistId: null,
      malId: null,
      kitsuId: null,
      countryOfOrigin: "CN",
      duplicateOfId: null,
    })),
    [{ oldId: "alias-100", currentId: "100", anilistId: 100, malId: null, kitsuId: null }],
  );
  return { ctx, serialized: serializeVisibilityContext(ctx) };
}

function makeSlimAnime(id: string, overrides?: Partial<SlimAnime>): SlimAnime {
  return {
    id,
    anilistId: /^\d+$/.test(id) ? Number(id) : undefined,
    titles: {
      romaji: `Anime ${id}`,
      english: `Anime ${id}`,
      native: `アニメ ${id}`,
    },
    cover: `https://cdn.hikari.test/${id}-cover.jpg`,
    banner: `https://cdn.hikari.test/${id}-banner.jpg`,
    synopsis: "Sinopse de teste.",
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: null,
    year: 2026,
    genres: ["Action"],
    score: 85,
    trailerId: null,
    hasEpisode: true,
    isDubbed: false,
    source: "anilist",
    ...overrides,
  };
}

describe("Etapa A1.4 — Sitemap e Otimização dos Fluxos Públicos", () => {
  let mockRedis: MockA14Redis;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    mockRedis = new MockA14Redis();
    resetAllCaches();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("1. Sitemap warm RAM L1 HIT sem consultas a Redis, Neon ou AniList", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          data: {
            Page: {
              media: [
                { id: 101, countryOfOrigin: "JP", episodes: 12, updatedAt: 1700000000 },
              ],
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const { serialized } = seedWarmVisibility(mockRedis);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });

    const animes1 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(animes1.some((a) => a.id === "101"));
    assert.equal(fetchCalls, 10);

    const evalBefore = mockRedis.evalCalls;
    const animes2 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.equal(animes2.length, animes1.length);
    assert.equal(mockRedis.evalCalls, evalBefore, "RAM hit não deve tocar Redis");
    assert.equal(fetchCalls, 10, "RAM hit não deve disparar fetch externo");
  });

  it("2. Sitemap RAM miss + Redis L2 HIT evita rebuild no AniList/Neon", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          data: {
            Page: {
              media: [{ id: 202, countryOfOrigin: "JP", episodes: 24, updatedAt: 1700000000 }],
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const { serialized } = seedWarmVisibility(mockRedis);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });

    const animes1 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(animes1.some((a) => a.id === "202"));
    assert.equal(fetchCalls, 10);

    // Limpa somente RAM L1 do sitemap
    invalidateSitemapCache();
    const evalBefore = mockRedis.evalCalls;
    const animes2 = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.equal(animes2.length, animes1.length);
    assert.ok(mockRedis.evalCalls > evalBefore, "RAM miss deve consultar Redis L2");
    assert.equal(fetchCalls, 10, "Redis L2 hit não deve reconstruir sitemap");
  });

  it("3. Sitemap misses concorrentes coalescem via singleflight e lock distribuído", async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          data: {
            Page: {
              media: [{ id: 303, countryOfOrigin: "JP", episodes: 12, updatedAt: 1700000000 }],
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const { serialized } = seedWarmVisibility(mockRedis);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });

    const [r1, r2, r3] = await Promise.all([
      getSitemapAnimeCatalog({ redisOverride: mockRedis }),
      getSitemapAnimeCatalog({ redisOverride: mockRedis }),
      getSitemapAnimeCatalog({ redisOverride: mockRedis }),
    ]);

    assert.equal(r1.length, r2.length);
    assert.equal(r2.length, r3.length);
    assert.equal(fetchCalls, 10, "Três chamadas concorrentes devem executar apenas 1 rebuild (10 páginas)");
  });

  it("4. Mudança de visibilidade A1.1 invalida época do sitemap e impede hit obsoleto no Redis", async () => {
    globalThis.fetch = (async () => {
      return new Response(
        JSON.stringify({
          data: {
            Page: {
              media: [
                { id: 404, countryOfOrigin: "JP", episodes: 12, updatedAt: 1700000000 },
                { id: 405, countryOfOrigin: "JP", episodes: 12, updatedAt: 1700000000 },
              ],
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const { serialized } = seedWarmVisibility(mockRedis, []);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });
    const first = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(first.some((a) => a.id === "405"));

    // Simula nova regra de visibilidade bloqueando 405 + invalidação A1.1
    const updatedCtx = buildServerVisibilityContextFromRows(
      [{ id: "405", anilistId: 405, malId: null, kitsuId: null, countryOfOrigin: "CN", duplicateOfId: null }],
      [],
    );
    const inv = await invalidatePublicVisibilityCacheAsync(mockRedis);
    assert.equal(inv.ok, true);

    // Pre-popula visibilidade atualizada no Redis L2
    const visRead = await getServerPublicVisibilityContext(undefined, {
      redisOverride: mockRedis,
      queryRows: async () => ({
        catalogRows: [
          { id: "405", anilistId: 405, malId: null, kitsuId: null, countryOfOrigin: "CN", duplicateOfId: null },
        ],
        aliasRows: [],
      }),
    });
    assert.equal(visRead.blockedAnilistIds.has(405), true);

    const after = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.equal(after.some((a) => a.id === "405"), false, "Sitemap não pode expor anime bloqueado após invalidação de visibilidade");
    assert.ok(after.some((a) => a.id === "404"));
    assert.equal(updatedCtx.blockedAnilistIds.has(405), true);
  });

  it("5. Rebuild incompleto/falho não sobrescreve sitemap válido no Redis e preserva XML", async () => {
    let failAniList = false;
    globalThis.fetch = (async () => {
      if (failAniList) {
        return new Response("upstream error", { status: 500 });
      }
      return new Response(
        JSON.stringify({
          data: {
            Page: {
              media: [{ id: 505, countryOfOrigin: "JP", episodes: 12, updatedAt: 1700000000 }],
            },
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const { serialized } = seedWarmVisibility(mockRedis);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });

    const valid = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(valid.some((a) => a.id === "505"));

    // Força miss de L1 + limpa chave L2 do sitemap e falha no AniList
    failAniList = true;
    await invalidateSitemapCacheAsync(mockRedis);
    const fallbackResult = await getSitemapAnimeCatalog({ redisOverride: mockRedis });
    assert.ok(fallbackResult.length > 0);

    const l2AfterIncomplete = await getRedisSitemapCatalogWithFence({ redisOverride: mockRedis });
    assert.equal(l2AfterIncomplete.status, "miss", "Rebuild incompleto com 0 páginas nunca deve gravar L2 no Redis");

    const indexXml = generateSitemapIndexXml(valid.length, 100);
    const animeXml = generateAnimeSitemapXml(valid.slice(0, 2));
    const epXml = generateEpisodeSitemapXml([{ id: "505", episodesCount: 2, lastmod: "2026-11-29" }]);
    assert.match(indexXml, /<sitemapindex xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
    assert.match(animeXml, /<loc>https:\/\/hikaritv\.cc\.cd\/anime\//);
    assert.match(epXml, /<loc>https:\/\/hikaritv\.cc\.cd\/watch\/505\/ep-2<\/loc>/);
  });

  it("6. home-episodes respeita paginação fatiada sem forçar 10000 registros nem bypass SQL", async () => {
    const { serialized } = seedWarmVisibility(mockRedis);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });

    const mockSql = new MockSql((_sql, params) => {
      const limit = Number(params[0] ?? 12);
      const offset = Number(params[1] ?? 0);
      return Array.from({ length: 2 }, (_, idx) => ({
        id: `ep-${offset + idx + 1}`,
        animeId: `anime-${offset + idx + 1}`,
        seasonNumber: 1,
        number: offset + idx + 1,
        title: `Episódio ${offset + idx + 1}`,
        thumbnail: null,
        duration: null,
        synopsis: null,
        videoUrl: `https://cdn.hikari.test/${offset + idx + 1}.m3u8`,
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        hikariPlayerEpisodeId: null,
        audio: "sub",
        hasValidDubSource: false,
        published: true,
        publishedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        badgeLancamento: false,
        badgeNovo: false,
        badgeFinal: false,
        animeTitle: `Anime ${offset + idx + 1}`,
        animeTitleRomaji: null,
        animeTitleEnglish: null,
        animeTitleNative: null,
        animeCover: null,
        animeBanner: null,
        animeStatus: "RELEASING",
        animeEpisodesCount: 12,
        animeCreatedAt: null,
        animeUpdatedAt: null,
        animeAnilistId: offset + idx + 1000,
        animeMalId: null,
        animeKitsuId: null,
        animeCountryOfOrigin: "JP",
        animeDuplicateOfId: null,
        seasonTitle: "Temporada 1",
      })).slice(0, limit);
    });

    const page1 = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis,
      sqlOverride: mockSql as unknown as Sql,
    });
    assert.equal(page1.status, "success");
    assert.equal(mockSql.calls, 1);
    assert.deepEqual(mockSql.queries[0].params.slice(0, 2), [12, 0]);
    assert.equal(mockSql.queries[0].sql.includes("anime_alias"), false);

    // Hit L1 RAM para mesma fatia
    const page1L1 = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis,
      sqlOverride: mockSql as unknown as Sql,
    });
    assert.equal(page1L1.episodes.length, page1.episodes.length);
    assert.equal(mockSql.calls, 1, "Fatia quente em RAM não pode reconsultar Neon");

    // Limpa RAM -> deve atingir L2 Redis sem ir ao Neon
    invalidateHomePublicEpisodesLocalCache();
    await new Promise((r) => setTimeout(r, 10));
    const page1L2 = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis,
      sqlOverride: mockSql as unknown as Sql,
    });
    assert.equal(page1L2.episodes[0].id, "ep-1");
    assert.equal(mockSql.calls, 1, "Fatia quente em Redis L2 não pode reconsultar Neon");

    // Fatia diferente (offset 12) tem chave separada
    const page2 = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 12,
      redisOverride: mockRedis,
      sqlOverride: mockSql as unknown as Sql,
    });
    assert.equal(page2.episodes[0].id, "ep-13");
    assert.equal(mockSql.calls, 2);
  });

  it("7. Home Settings usa RAM L1 + Redis L2 com fencing e invalidação honesta", async () => {
    const firstFence = await getRedisPublicSettingsWithFence(mockRedis);
    assert.equal(firstFence.status, "miss");
    const customSettings = {
      ...DEFAULT_PUBLIC_SETTINGS,
      site_name: "HIKARI CACHE TEST",
    };
    const writeStatus = await setRedisPublicSettings(
      customSettings,
      firstFence.fence,
      Date.now(),
      mockRedis,
    );
    assert.equal(writeStatus, "inserted");

    const fromL2 = await loadPublicSettingsFromDb({ redisOverride: mockRedis });
    assert.equal(fromL2.site_name, "HIKARI CACHE TEST");

    const evalsBeforeL1 = mockRedis.evalCalls;
    const fromL1 = await loadPublicSettingsFromDb({ redisOverride: mockRedis });
    assert.equal(fromL1.site_name, "HIKARI CACHE TEST");
    assert.equal(mockRedis.evalCalls, evalsBeforeL1, "L1 hit de public_settings não deve chamar Redis");

    const invRes = await invalidatePublicSettingsCacheAsync({ redisOverride: mockRedis });
    assert.equal(invRes.ok, true);
    assert.equal(Number(mockRedis.store.get(PUBLIC_SETTINGS_GEN_KEY) ?? "0") >= 1, true);
  });

  it("Browse sazonal usa namespace Redis separado para não reutilizar resultados AniList/MAL antigos", () => {
    const params = { section: "season", season: "FALL", year: 2026, page: 1 };
    const seasonalKey = buildBrowseRedisKey(params);
    const popularKey = buildBrowseRedisKey({ ...params, section: "popular" });

    assert.ok(
      seasonalKey.startsWith("hikari:browse:season-kitsu:v1:"),
      "Temporada deve usar namespace próprio da fonte Kitsu",
    );
    assert.ok(
      popularKey.startsWith("hikari:browse:v1:"),
      "Outras categorias devem preservar o namespace existente",
    );
  });

  it("8. Browse respeita filtros distintos (section/season/year/genre/page) sem misturar chaves", async () => {
    const { serialized } = seedWarmVisibility(mockRedis);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });

    // Pre-aquece catalog_index no Redis para evitar ida ao Neon no overlay
    await setRedisCatalogIndexWithFence(
      [
        {
          id: "700",
          title: "Anime 700",
          anilistId: 700,
          malId: null,
          kitsuId: null,
          titleRomaji: "Anime 700",
          titleEnglish: "Anime 700",
          titleNative: null,
          cover: null,
          banner: null,
          synopsis: null,
          format: "TV",
          status: "RELEASING",
          episodesCount: 12,
          year: 2026,
          season: "FALL",
          genres: ["Action"],
          trailerId: null,
          hidden: false,
          score: 80,
          updatedAt: new Date().toISOString(),
          countryOfOrigin: "JP",
          duplicateOfId: null,
          hasEpisode: true,
        },
      ],
      ["0", "0"],
      { redisOverride: mockRedis },
    );

    let fetchCount = 0;
    const fetchFreshFn = async (params: {
      section: string;
      season: string;
      year: number;
      genre?: string;
      page: number;
    }): Promise<SearchResult> => {
      fetchCount += 1;
      return {
        items: [makeSlimAnime(params.genre === "Drama" ? "702" : "701", { genres: [params.genre ?? "Action"] })],
        page: params.page,
        hasNext: false,
        source: "anilist",
      };
    };

    const actionRes = await executeBrowseCatalog(
      { section: "popular", genre: "Action", page: 1 },
      { redisOverride: mockRedis, fetchFreshFn },
    );
    const dramaRes = await executeBrowseCatalog(
      { section: "popular", genre: "Drama", page: 1 },
      { redisOverride: mockRedis, fetchFreshFn },
    );
    assert.equal(actionRes.items[0].id, "701");
    assert.equal(dramaRes.items[0].id, "702");
    assert.equal(fetchCount, 2);

    // Mesma consulta novamente bate L1 RAM
    const actionAgain = await executeBrowseCatalog(
      { section: "popular", genre: "Action", page: 1 },
      { redisOverride: mockRedis, fetchFreshFn },
    );
    assert.equal(actionAgain.items[0].id, "701");
    assert.equal(fetchCount, 2);

    // Limpa RAM local -> deve bater L2 Redis sem chamar fetchFreshFn
    invalidateServerCatalogCaches();
    await new Promise((r) => setTimeout(r, 15));
    const actionFromL2 = await executeBrowseCatalog(
      { section: "popular", genre: "Action", page: 1 },
      { redisOverride: mockRedis, fetchFreshFn },
    );
    assert.equal(actionFromL2.items[0].id, "701");
    assert.equal(fetchCount, 2, "Browse L2 Redis HIT não deve executar fetch externo");
  });

  it("9. Search verifica Redis L2 antes de upstream/Neon e filtra bloqueados pela A1.1", async () => {
    const { serialized } = seedWarmVisibility(mockRedis, ["802"]);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });

    await setRedisCatalogIndexWithFence(
      [
        {
          id: "801",
          title: "Frieren",
          anilistId: 801,
          malId: null,
          kitsuId: null,
          titleRomaji: "Sousou no Frieren",
          titleEnglish: "Frieren",
          titleNative: null,
          cover: null,
          banner: null,
          synopsis: null,
          format: "TV",
          status: "FINISHED",
          episodesCount: 28,
          year: 2023,
          season: "FALL",
          genres: ["Fantasy"],
          trailerId: null,
          hidden: false,
          score: 92,
          updatedAt: new Date().toISOString(),
          countryOfOrigin: "JP",
          duplicateOfId: null,
          hasEpisode: true,
        },
      ],
      ["0", "0"],
      { redisOverride: mockRedis },
    );

    let queryCalls = 0;
    const queryFn = async () => {
      queryCalls += 1;
      return {
        items: [makeSlimAnime("801"), makeSlimAnime("802", { countryOfOrigin: "CN" })],
        page: 1,
        hasNext: false,
        source: "anilist" as const,
      };
    };

    const s1 = await executeSearchCatalog(
      { q: "Frieren", page: 1 },
      { redisOverride: mockRedis, queryFn },
    );
    assert.equal(queryCalls, 1);
    assert.deepEqual(s1.items.map((i) => i.id), ["801"], "Anime bloqueado não pode vazar na busca pública");

    // Limpa RAM -> deve ler L2 Redis sem rechamar queryFn
    invalidateServerCatalogCaches();
    await new Promise((r) => setTimeout(r, 15));
    const s2 = await executeSearchCatalog(
      { q: "Frieren", page: 1 },
      { redisOverride: mockRedis, queryFn },
    );
    assert.equal(queryCalls, 1);
    assert.deepEqual(s2.items.map((i) => i.id), ["801"]);

    // Busca local fenced no Redis (searchLocalCatalogAnime)
    const preRead = await getRedisCatalogSearchWithFence("frieren", 12, { redisOverride: mockRedis });
    assert.equal(preRead.status, "miss");
    await setRedisCatalogSearchWithFence("frieren", 12, [makeSlimAnime("801")], preRead.gens!, {
      redisOverride: mockRedis,
    });
    const localHits = await searchLocalCatalogAnime("Frieren", 12, { redisOverride: mockRedis });
    assert.deepEqual(localHits.map((x) => x.id), ["801"]);
  });

  it("10. Calendar preserva America/Sao_Paulo, recorrências, hasEpisode vs programado e usa fencing A1.4", async () => {
    const nowDate = new Date();
    const { todayKey, startTimestamp } = getTodayRangeSaoPaulo(nowDate);
    const todayWeekday = getWeekdaySaoPaulo(todayKey);
    const weekInfo = getWeekInfoSaoPaulo(0, nowDate);
    const { serialized } = seedWarmVisibility(mockRedis);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });

    const mockSql = new MockSql((sqlText) => {
      if (sqlText.includes("catalog_airing_schedule")) {
        return [
          {
            entryType: "specific",
            recurrenceId: null,
            dayOfWeek: null,
            timezone: null,
            active: true,
            anilistId: 901,
            animeId: "901",
            episode: 5,
            airingAtEpoch: startTimestamp + 3600,
            timeUntilAiring: 1200,
            malId: null,
            kitsuId: null,
            title: "Anime Hoje",
            titleRomaji: "Anime Hoje",
            titleEnglish: "Anime Today",
            titleNative: null,
            cover: "https://cdn.hikari.test/901.jpg",
            banner: null,
            synopsis: "Sinopse",
            score: 82,
            genres: ["Action"],
            format: "TV",
            status: "RELEASING",
            episodesCount: 12,
            season: "FALL",
            year: 2026,
            trailerId: null,
            updatedAt: new Date().toISOString(),
            countryOfOrigin: "JP",
            duplicateOfId: null,
            hasEpisode: false,
            hasDubbedEpisode: false,
          },
          {
            entryType: "recurring",
            recurrenceId: "rec-1",
            dayOfWeek: todayWeekday,
            timezone: CALENDAR_TIMEZONE,
            active: true,
            anilistId: 902,
            animeId: "902",
            episode: 0,
            airingAtEpoch: 0,
            timeUntilAiring: null,
            malId: null,
            kitsuId: null,
            title: "Anime Recorrente",
            titleRomaji: "Anime Recorrente",
            titleEnglish: null,
            titleNative: null,
            cover: "https://cdn.hikari.test/902.jpg",
            banner: null,
            synopsis: null,
            score: 80,
            genres: ["Fantasy"],
            format: "TV",
            status: "RELEASING",
            episodesCount: 24,
            season: "FALL",
            year: 2026,
            trailerId: null,
            updatedAt: new Date().toISOString(),
            countryOfOrigin: "JP",
            duplicateOfId: null,
            hasEpisode: true,
            hasDubbedEpisode: true,
          },
        ];
      }
      return [];
    });

    const todayItems = await getTodayScheduleFromDbAndRedis({
      sql: mockSql as unknown as Sql,
      redisOverride: mockRedis,
      now: nowDate,
    });
    assert.equal(todayItems.length, 2);
    const scheduledOnly = todayItems.find((i) => i.id === "901");
    const publishedRecurring = todayItems.find((i) => i.id === "902");
    assert.equal(scheduledOnly?.hasEpisode, false, "Lançamento programado não deve ser confundido com episódio publicado");
    assert.equal(publishedRecurring?.hasEpisode, true);
    assert.equal(publishedRecurring?.isDubbed, true);

    // Verifica que gravou no Redis com fence A1.4
    const todayL2 = await getRedisCalendarTodayWithFence<SlimAnime[]>(todayKey, {
      redisOverride: mockRedis,
    });
    assert.equal(todayL2.status, "hit");
    assert.equal(todayL2.data?.length, 2);

    // Semanal via L1 + L2 sem requery desnecessário
    const weekly1: WeeklyScheduleItem[] = await getWeeklyScheduleFromDbAndRedis(
      {
        startTimestamp: weekInfo.startTimestamp,
        endTimestamp: weekInfo.endTimestamp,
        weekKey: weekInfo.weekKey,
        days: weekInfo.days.map((d) => ({ dateKey: d.dateKey, index: d.index })),
      },
      { sql: mockSql as unknown as Sql, redisOverride: mockRedis },
    );
    assert.ok(weekly1.some((w) => w.isRecurring && w.recurrenceId === "rec-1"));

    // Leitura sem sqlOverride deve acertar L2 do Redis sem tocar no banco
    const weeklyFromL2 = await getWeeklyScheduleFromDbAndRedis(
      {
        startTimestamp: weekInfo.startTimestamp,
        endTimestamp: weekInfo.endTimestamp,
        weekKey: weekInfo.weekKey,
        days: weekInfo.days.map((d) => ({ dateKey: d.dateKey, index: d.index })),
      },
      { redisOverride: mockRedis },
    );
    assert.equal(weeklyFromL2.length, weekly1.length);
    assert.equal(CALENDAR_TIMEZONE, "America/Sao_Paulo");
  });

  it("11. Hero & Trending consultam Redis antes do Neon, respeitam visEpoch e retornam RedisInvalidationResult", async () => {
    const nowMs = Date.now();
    const { serialized } = seedWarmVisibility(mockRedis);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });

    let trendingNeonCalls = 0;
    const trendingRow: TrendingCatalogAnimeCandidateRow = {
      id: "1001",
      title: "Trending 1001",
      anilistId: 1001,
      malId: null,
      kitsuId: null,
      titleRomaji: "Trending 1001",
      titleEnglish: "Trending 1001",
      titleNative: null,
      cover: "https://cdn.hikari.test/1001.jpg",
      format: "TV",
      status: "RELEASING",
      episodesCount: 12,
      year: 2026,
      season: "FALL",
      genres: ["Action"],
      countryOfOrigin: "JP",
      duplicateOfId: null,
      hidden: false,
      score: 88,
      popularity: 50000,
      trending: 900,
      updatedAt: new Date(nowMs).toISOString(),
      publishedEpisodeCount: 4,
      hasDubbedEpisode: false,
      latestEpisodePublishedAt: new Date(nowMs).toISOString(),
      epSources: [{ videoUrl: "https://cdn.hikari.test/1001-ep1.m3u8" }],
    };

    const trending1 = await getHomeTrendingPayloadWithDeps(
      {
        getRedisTrending: async () => ({ status: "miss", payload: null, fence: "0" }),
        setRedisTrending: async () => "inserted",
        scheduleWrite: (p) => { void p; },
        queryCatalog: async () => {
          trendingNeonCalls += 1;
          return [trendingRow];
        },
        queryBadges: async () => ({
          byId: new Map(),
          byAnilistId: new Map(),
          byMalId: new Map(),
          byKitsuId: new Map(),
        }),
        queryAudienceSignals: async () => [],
      },
      nowMs,
      { redisOverride: mockRedis },
    );
    assert.ok(trending1 && trending1.items.length === 1);
    assert.equal(trendingNeonCalls, 1);

    // L1 hit deve evitar Neon mesmo após troca de época se mantida visEpoch igual
    const trending2 = await getHomeTrendingPayloadWithDeps(
      {
        getRedisTrending: async () => ({ status: "miss", payload: null, fence: "0" }),
        setRedisTrending: async () => "inserted",
        scheduleWrite: (p) => { void p; },
        queryCatalog: async () => {
          trendingNeonCalls += 1;
          return [trendingRow];
        },
        queryBadges: async () => ({
          byId: new Map(),
          byAnilistId: new Map(),
          byMalId: new Map(),
          byKitsuId: new Map(),
        }),
        queryAudienceSignals: async () => [],
      },
      nowMs + 1000,
      { redisOverride: mockRedis },
    );
    assert.ok(trending2);
    assert.equal(trendingNeonCalls, 1, "Trending L1 hit deve evitar nova ida ao Neon");

    let heroNeonCalls = 0;
    const heroCandidate: HeroCatalogAnimeCandidateRow = {
      id: "1001",
      title: "Hero 1001",
      anilistId: 1001,
      malId: null,
      kitsuId: null,
      titleRomaji: "Hero 1001",
      titleEnglish: "Hero 1001",
      titleNative: null,
      cover: "https://cdn.hikari.test/1001-cover.jpg",
      banner: "https://cdn.hikari.test/1001-banner.jpg",
      synopsis: "Hero synopsis",
      format: "TV",
      status: "RELEASING",
      episodesCount: 12,
      year: 2026,
      season: "FALL",
      genres: ["Action"],
      countryOfOrigin: "JP",
      duplicateOfId: null,
      trailerId: null,
      hidden: false,
      archivedAt: null,
      score: 90,
      popularity: 60000,
      trending: 900,
      createdAt: new Date(nowMs - 86400_000).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      publishedEpisodeCount: 4,
      firstEpisodePublishedAt: new Date(nowMs - 86400_000).toISOString(),
      latestEpisodePublishedAt: new Date(nowMs).toISOString(),
      ep1Sources: [{ number: 1, seasonNumber: 1, videoUrl: "https://cdn.hikari.test/ep1.m3u8" }],
      epSources: [{ number: 1, seasonNumber: 1, videoUrl: "https://cdn.hikari.test/ep1.m3u8" }],
      hasTodayAiringSchedule: true,
      hasTodayWeeklyRecurrence: false,
      todayAiringAtEpoch: Math.floor(nowMs / 1000),
    };

    const heroItems = await getHomeHeroItemsWithDeps(
      {
        getRedisPool: async () => ({ status: "miss", payload: null, fence: "0" }),
        setRedisPool: async () => "inserted",
        scheduleWrite: (p) => { void p; },
        queryCatalog: async () => {
          heroNeonCalls += 1;
          return [heroCandidate];
        },
        getTrendingItems: async () => [makeSlimAnime("1001")],
      },
      nowMs,
      { redisOverride: mockRedis, trendingItems: [makeSlimAnime("1001")] },
    );
    assert.equal(heroItems.length, 1);
    assert.equal(heroNeonCalls, 1);

    // Invalidadores retornam RedisInvalidationResult estruturado
    const [invHero, invTrending] = await Promise.all([
      invalidateHomeHeroCacheAsync(mockRedis),
      invalidateHomeTrendingCacheAsync(mockRedis),
    ]);
    assert.equal(invHero.ok, true);
    assert.equal(invTrending.ok, true);
  });

  it("12. Detalhes públicos reutilizam aliases de VisibilityContext & CatalogIndex sem reconsultar Neon", async () => {
    const { ctx } = seedWarmVisibility(mockRedis);
    const row: DbCatalogAnimeRow = {
      id: "100",
      title: "Canonical 100",
      anilistId: 100,
      malId: 1100,
      kitsuId: null,
      titleRomaji: "Canonical 100",
      titleEnglish: "Canonical 100 EN",
      titleNative: null,
      cover: "https://cdn.hikari.test/100-cover.jpg",
      banner: "https://cdn.hikari.test/100-banner.jpg",
      synopsis: "Sinopse",
      format: "TV",
      status: "FINISHED",
      episodesCount: 12,
      year: 2025,
      season: "SPRING",
      genres: ["Action"],
      trailerId: null,
      hidden: false,
      score: 88,
      updatedAt: new Date().toISOString(),
      countryOfOrigin: "JP",
      duplicateOfId: null,
      hasEpisode: true,
      hasDubbedEpisode: false,
    };
    const index: CatalogIndex = {
      byId: new Map([[row.id, row]]),
      byAnilistId: new Map([[100, row]]),
      byMalId: new Map([[1100, row]]),
      byKitsuId: new Map(),
    };

    const aliases = await resolveCatalogDetailAliasesForId("alias-100", {
      visCtx: ctx,
      catalogIndex: index,
      redisOverride: mockRedis,
    });
    assert.ok(aliases.includes("alias-100"));
    assert.ok(aliases.includes("100"));

    const detail: Anime = {
      ...makeSlimAnime("100"),
      studios: ["Studio Test"],
      streamingEpisodes: [],
      seasons: [],
      images: [],
      recommendations: [makeSlimAnime("999"), makeSlimAnime("cn-donghua-999")],
      characters: [],
      staff: [],
    };
    const overlaid = await applyDbCatalogOverlayToDetail(detail, "alias-100", {
      visCtx: ctx,
      catalogIndex: index,
      redisOverride: mockRedis,
    });
    assert.ok(overlaid);
    assert.equal(overlaid.serverCatalogId, "100");
    assert.equal(
      overlaid.recommendations.some((r) => r.id === "cn-donghua-999"),
      false,
      "Recomendações dentro do detalhe devem respeitar visibilidade pública",
    );
  });

  it("13. /episodes paginado usa L1 + singleflight + L2, filtra bloqueados e invalida cleanly", async () => {
    const { serialized } = seedWarmVisibility(mockRedis, ["blocked-anime"]);
    await setRedisPublicVisibilityWithFence(serialized, ["0"], { redisOverride: mockRedis });

    const mockSql = new MockSql((sqlText) => {
      if (sqlText.includes('COUNT(*)')) {
        return [{ totalCount: 2 }];
      }
      return [
        {
          id: "ep-pub-1",
          animeId: "ok-anime",
          seasonNumber: 1,
          number: 1,
          title: "Episódio Público 1",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.hikari.test/ok/ep1.m3u8",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          hikariPlayerEpisodeId: null,
          audio: "sub",
          hasValidDubSource: false,
          published: true,
          publishedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          badgeLancamento: false,
          badgeNovo: true,
          badgeFinal: false,
          animeTitle: "OK Anime",
          animeTitleRomaji: "OK Anime",
          animeTitleEnglish: null,
          animeTitleNative: null,
          animeCover: null,
          animeBanner: null,
          animeStatus: "RELEASING",
          animeEpisodesCount: 12,
          animeCreatedAt: null,
          animeUpdatedAt: null,
          animeAnilistId: 1234,
          animeMalId: null,
          animeKitsuId: null,
          animeCountryOfOrigin: "JP",
          animeDuplicateOfId: null,
          seasonTitle: "Temporada 1",
        },
        {
          id: "ep-blocked",
          animeId: "blocked-anime",
          seasonNumber: 1,
          number: 1,
          title: "Bloqueado",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.hikari.test/blocked/ep1.m3u8",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          hikariPlayerEpisodeId: null,
          audio: "sub",
          hasValidDubSource: false,
          published: true,
          publishedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          badgeLancamento: false,
          badgeNovo: false,
          badgeFinal: false,
          animeTitle: "Blocked",
          animeTitleRomaji: null,
          animeTitleEnglish: null,
          animeTitleNative: null,
          animeCover: null,
          animeBanner: null,
          animeStatus: "RELEASING",
          animeEpisodesCount: 12,
          animeCreatedAt: null,
          animeUpdatedAt: null,
          animeAnilistId: 99999,
          animeMalId: null,
          animeKitsuId: null,
          animeCountryOfOrigin: "CN",
          animeDuplicateOfId: null,
          seasonTitle: "Temporada 1",
        },
      ];
    });

    const [p1, p2] = await Promise.all([
      executeGetPaginatedPublicCatalogEpisodes({
        page: 1,
        pageSize: 10,
        redisOverride: mockRedis,
        sqlOverride: mockSql as unknown as Sql,
      }),
      executeGetPaginatedPublicCatalogEpisodes({
        page: 1,
        pageSize: 10,
        redisOverride: mockRedis,
        sqlOverride: mockSql as unknown as Sql,
      }),
    ]);

    assert.equal(p1.status, "success");
    assert.equal(p1.episodes.length, 1);
    assert.equal(p1.episodes[0].id, "ep-pub-1");
    assert.equal(p2.episodes.length, 1);
    assert.equal(mockSql.calls, 2, "Singleflight deve fazer apenas 1 par COUNT + SELECT mesmo com 2 chamadas concorrentes");

    invalidatePublicCatalogEpisodesLocalCache();
    await new Promise((r) => setTimeout(r, 15));
    const fromL2 = await executeGetPaginatedPublicCatalogEpisodes({
      page: 1,
      pageSize: 10,
      redisOverride: mockRedis,
      sqlOverride: mockSql as unknown as Sql,
    });
    assert.equal(fromL2.episodes[0].id, "ep-pub-1");
    assert.equal(mockSql.calls, 2, "Paginated L2 HIT não deve consultar Neon");
  });

  it("14. Fencing descarta gravação obsoleta quando geração muda entre miss e write", async () => {
    const read1 = await getRedisSitemapCatalogWithFence({ redisOverride: mockRedis });
    assert.equal(read1.status, "miss");
    await invalidateSitemapCacheAsync(mockRedis);

    const staleWrite = await setRedisSitemapCatalogWithFence(
      [{ id: "999", episodesCount: 12, lastmod: "2026-11-29" }],
      read1.gens!,
      { redisOverride: mockRedis },
    );
    assert.equal(staleWrite, "fenced", "Sitemap antigo deve ser descartado pelo fence");

    const calRead = await getRedisCalendarTodayWithFence("2026-11-29", { redisOverride: mockRedis });
    assert.equal(calRead.status, "miss");
    await invalidateCalendarAndTodayCaches(mockRedis as unknown as CalendarRedisInvalidationClient);
    const staleCalWrite = await setRedisCalendarTodayWithFence(
      "2026-11-29",
      [makeSlimAnime("901")],
      calRead.gens!,
      { redisOverride: mockRedis },
    );
    assert.equal(staleCalWrite, "fenced", "Calendário antigo deve ser descartado pelo fence");

    const searchRead = await getRedisCatalogSearchWithFence("frieren", 12, { redisOverride: mockRedis });
    assert.equal(searchRead.status, "miss");
    await invalidateCatalogIndexAsync(mockRedis);
    const staleSearchWrite = await setRedisCatalogSearchWithFence(
      "frieren",
      12,
      [makeSlimAnime("801")],
      searchRead.gens!,
      { redisOverride: mockRedis },
    );
    assert.equal(staleSearchWrite, "fenced", "Busca antiga após troca de catalog_index deve ser descartada");

    const browseParams = { section: "popular", season: "FALL", year: 2026, page: 1 };
    const browseRead = await getRedisBrowseWithFence(browseParams, { redisOverride: mockRedis });
    assert.equal(browseRead.status, "miss");
    await invalidatePublicVisibilityCacheAsync(mockRedis);
    const staleBrowseWrite = await setRedisBrowseWithFence(
      browseParams,
      { items: [makeSlimAnime("1")], page: 1, hasNext: false, source: "anilist" },
      browseRead.gens!,
      { redisOverride: mockRedis },
    );
    assert.equal(staleBrowseWrite, "fenced", "Browse antigo após troca de visibilidade deve ser descartado");
  });

  it("15. Falha do Redis degrada fail-open para fallback/banco sem quebrar leitura", async () => {
    mockRedis.shouldThrow = true;
    const mockSql = new MockSql(() => []);

    const [homeRes, pagRes, settingsRes] = await Promise.all([
      executeGetHomePublicEpisodes({
        limit: 6,
        offset: 0,
        redisOverride: mockRedis,
        sqlOverride: mockSql as unknown as Sql,
      }),
      executeGetPaginatedPublicCatalogEpisodes({
        page: 1,
        pageSize: 10,
        redisOverride: mockRedis,
        sqlOverride: mockSql as unknown as Sql,
      }),
      loadPublicSettingsFromDb({ redisOverride: mockRedis }),
    ]);

    assert.equal(homeRes.status, "empty");
    assert.equal(pagRes.status, "empty");
    assert.ok(settingsRes.site_name);
  });

  it("16. Falha parcial de invalidação no Redis reporta ok=false, failedDomains e warnings honestamente", async () => {
    mockRedis.failKeyMatchers = [/sitemap|browse/];

    const report: CacheInvalidationReport = await invalidateSelectiveCatalogCachesAsync(
      "all",
      "anime-1",
      undefined,
      mockRedis,
    );
    assert.equal(report.ok, false);
    assert.equal(report.clearedLocal, true);
    assert.ok(report.failedDomains?.includes("sitemap"));
    assert.ok(report.failedDomains?.includes("browse"));
    assert.ok((report.warnings?.length ?? 0) >= 2);

    const merged = mergeCacheInvalidationReports(report, [
      { domain: "public_settings", result: { ok: false, error: "timeout" } },
      { domain: "ok_domain", result: { ok: true } },
    ]);
    assert.equal(merged.ok, false);
    assert.ok(merged.failedDomains?.includes("public_settings"));
    assert.equal(merged.failedDomains?.includes("ok_domain"), false);
  });

  it("17. Invalidação seletiva ('episodes', 'calendar', 'all') limpa L1 sem race e incrementa gerações corretas no Redis", async () => {
    const epReport = await invalidateSelectiveCatalogCachesAsync(
      "episodes",
      "anime-99",
      { anilistId: 99 },
      mockRedis,
    );
    assert.equal(epReport.ok, true);
    assert.equal(mockRedis.store.get(PUBLIC_PAGINATED_EPISODES_GEN_KEY), "1");
    assert.equal(mockRedis.store.get(CATALOG_INDEX_GEN_KEY), "1");
    assert.equal(mockRedis.store.get(SITEMAP_GEN_KEY), "1");

    const calReport = await invalidateSelectiveCatalogCachesAsync(
      "calendar",
      undefined,
      undefined,
      mockRedis,
    );
    assert.equal(calReport.ok, true);
    assert.equal(mockRedis.store.get(CALENDAR_GEN_KEY), "1");

    const allReport = await invalidateServerCatalogCachesAsync("anime-99", { anilistId: 99 }, mockRedis);
    assert.equal(allReport.ok, true);
    assert.equal(mockRedis.store.get(BROWSE_GEN_KEY), "1");
    assert.equal(mockRedis.store.get(SEARCH_PUBLIC_GEN_KEY), "1");
    assert.equal(mockRedis.store.get(SEARCH_REDIS_GEN_KEY), "1");
    assert.equal(mockRedis.store.get(PUBLIC_VISIBILITY_GEN_KEY), "1");
  });

  it("18. Browser safety em seo.ts + redação de segredos/tokens/URLs em emitCacheDiagnostic", () => {
    const seoPath = path.resolve(process.cwd(), "src/lib/seo.ts");
    const seoContent = fs.readFileSync(seoPath, "utf-8");
    assert.equal(seoContent.includes('from "@/lib/db"'), false);
    assert.equal(seoContent.includes('from "@/lib/redis"'), false);

    const capturedWarnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      capturedWarnings.push(args.map(String).join(" "));
    };
    try {
      emitCacheDiagnostic({
        domain: "security_check",
        event: "redis_failure",
        error: "Bearer secret_tok_123 failed at https://user:pass@upstash.io/v1 email=admin@hikari.test",
        meta: {
          token: "must-strip",
          secretUrl: "https://secret.example.com",
          safeCount: 5,
        },
      });
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(capturedWarnings.length, 1);
    const logged = capturedWarnings[0];
    assert.equal(logged.includes("secret_tok_123"), false);
    assert.equal(logged.includes("upstash.io"), false);
    assert.equal(logged.includes("admin@hikari.test"), false);
    assert.equal(logged.includes("must-strip"), false);
    assert.equal(logged.includes("secret.example.com"), false);
    assert.ok(logged.includes("safeCount"));
  });
});

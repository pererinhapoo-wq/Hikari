import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fetchAniSkipTimestamps } from "@/lib/aniskip";
import { runAdminCalendarSync } from "@/lib/calendar-sync.server";
import { resolveExternalAnimeIds } from "@/lib/opening-external-ids";
import { fetchOpeningSuggestionsCascade } from "@/lib/opening-providers";
import {
  ADULT_CATALOG_GEN_KEY,
  ANIME_INFO_GLOBAL_GEN_KEY,
  CONVENTIONAL_NEWS_GEN_KEY,
  RECOMMENDATIONS_GEN_KEY,
  acquireAdultCacheLock,
  acquireConventionalCacheLock,
  acquireEpisodeResolutionLock,
  acquireHomeCacheLock,
  acquireHomeTrendingCommentSignalsLock,
  acquirePublicVisibilityLock,
  acquireSitemapLock,
  buildAdultCatalogRedisKey,
  buildAnimeInfoRedisKey,
  buildConventionalNewsRedisKey,
  buildRecommendationsRedisKey,
  bumpRedisRoomVersion,
  getRedisAdultEnvelopeWithFence,
  getRedisAnimeDetail,
  getRedisCalendarScheduleWithFence,
  getRedisCalendarToday,
  getRedisCatalogBadges,
  getRedisCatalogIndexWithFence,
  getRedisCatalogSearch,
  getRedisCircuitBreaker,
  getRedisClient,
  getRedisConventionalEnvelopeWithFence,
  getRedisEpisodeSource,
  getRedisHeroBannerPoolWithFence,
  getRedisHomeCatalogWithStatus,
  getRedisHomeSeason,
  getRedisHomeTrendingAudienceSignalsWithFence,
  getRedisHomeTrendingWithFence,
  getRedisInternalClient,
  getRedisPlaylistCache,
  getRedisPublicClient,
  getRedisPublicCommentsListWithFence,
  getRedisPublicSettingsWithFence,
  getRedisPublicVisibilityWithFence,
  getRedisSegMode,
  getRedisSitemapCatalogWithFence,
  getRedisTypingStatus,
  incrementRedisCircuitBreaker,
  invalidateRedisCalendar,
  invalidateRedisCatalogBadges,
  invalidateRedisCatalogIndex,
  invalidateRedisEpisodeSource,
  pingRedisHealth,
  pingRedisPublicHealth,
  releaseAdultCacheLock,
  releaseConventionalCacheLock,
  releaseEpisodeResolutionLock,
  releaseHomeCacheLock,
  releaseHomeTrendingCommentSignalsLock,
  releasePublicVisibilityLock,
  releaseSitemapLock,
  resetAdultRedisCooldown,
  resetCommentsPublicRedisCooldown,
  resetConventionalRedisCooldown,
  resetHomeTrendingCommentSignalsRedisCooldown,
  resetRedisCircuitBreaker,
  resetRedisClientInstancesForTests,
  setRedisCalendarScheduleWithFence,
  setRedisCalendarToday,
  setRedisCatalogBadges,
  setRedisCatalogIndexWithFence,
  setRedisCatalogSearch,
  setRedisEpisodeSource,
  setRedisEpisodeSourceWithFence,
  setRedisHomeCatalog,
  setRedisHomeSeason,
  setRedisPlaylistCache,
  setRedisSegMode,
  setRedisTypingStatus,
  updateRedisAnimeDetailAtomic,
} from "@/lib/redis";
import { getSupabaseMirrorDiagnostics } from "@/lib/supabase-sync.server";
import {
  checkTursoCheckRateLimit,
  resetTursoCheckRateLimitForTests,
} from "@/lib/turso-check-temp.server";
import { TURSO_SYNC_LOCK_KEY } from "@/lib/turso-sync.server";
import type { Anime, HomeCatalog, SlimAnime } from "@/lib/types";
import type { Sql } from "@/lib/db";

const ENV_KEYS = [
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "UPSTASH_REDIS_REST_URL_PUBLIC_2",
  "UPSTASH_REDIS_REST_TOKEN_PUBLIC_2",
  "UPSTASH_REDIS_REST_URL_PUBLIC_3",
  "UPSTASH_REDIS_REST_TOKEN_PUBLIC_3",
  "UPSTASH_REDIS_REST_URL_INTERNAL",
  "UPSTASH_REDIS_REST_TOKEN_INTERNAL",
  "DATABASE_URL",
  "SUPABASE_DB_URL",
  "NODE_ENV",
] as const;

const PUBLIC_URL = "https://public-etapa3.upstash.test";
const PUBLIC_TOKEN = "pub_etapa3_secret_token_alpha";
const PUBLIC_2_URL = "https://public2-etapa3.upstash.test";
const PUBLIC_2_TOKEN = "pub2_etapa3_token_beta";
const PUBLIC_3_URL = "https://public3-etapa3.upstash.test";
const PUBLIC_3_TOKEN = "pub3_etapa3_token_gamma";
const INTERNAL_URL = "https://internal-etapa3.upstash.test";
const INTERNAL_TOKEN = "int_etapa3_secret_token_omega";

async function withTempEnv<T>(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const snapshot: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    snapshot[key] = process.env[key];
  }
  const mergedOverrides: Record<string, string | undefined> = {
    UPSTASH_REDIS_REST_URL_PUBLIC_2: PUBLIC_2_URL,
    UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: PUBLIC_2_TOKEN,
    UPSTASH_REDIS_REST_URL_PUBLIC_3: PUBLIC_3_URL,
    UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: PUBLIC_3_TOKEN,
    ...overrides,
  };
  for (const [key, value] of Object.entries(mergedOverrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      const prev = snapshot[key];
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  }
}

class FakeUpstashInstance {
  kv = new Map<string, string>();
  ttl = new Map<string, number>();
  zsets = new Map<string, Map<string, number>>();
  calls: Array<{ cmd: string; args: unknown[]; url: string; auth: string | null }> = [];

  execCommand(rawCmd: unknown[], url: string, auth: string | null): unknown {
    const cmd = String(rawCmd[0] ?? "").toUpperCase();
    const args = rawCmd.slice(1);
    this.calls.push({ cmd, args, url, auth });

    switch (cmd) {
      case "PING":
        return "PONG";
      case "GET": {
        const key = String(args[0] ?? "");
        return this.kv.get(key) ?? null;
      }
      case "SET": {
        const key = String(args[0] ?? "");
        const value = String(args[1] ?? "");
        const upperFlags = args.slice(2).map((a) => String(a).toUpperCase());
        const hasNx = upperFlags.includes("NX");
        if (hasNx && this.kv.has(key)) {
          return null;
        }
        const exIdx = upperFlags.indexOf("EX");
        if (exIdx >= 0 && args[2 + exIdx + 1] !== undefined) {
          this.ttl.set(key, Number(args[2 + exIdx + 1]) || 0);
        }
        this.kv.set(key, value);
        return "OK";
      }
      case "INCR": {
        const key = String(args[0] ?? "");
        const next = (Number(this.kv.get(key) ?? "0") || 0) + 1;
        this.kv.set(key, String(next));
        return next;
      }
      case "EXPIRE": {
        const key = String(args[0] ?? "");
        const sec = Number(args[1] ?? 0);
        if (!this.kv.has(key) && !this.zsets.has(key)) return 0;
        this.ttl.set(key, sec);
        return 1;
      }
      case "TTL": {
        const key = String(args[0] ?? "");
        return this.ttl.get(key) ?? -1;
      }
      case "DEL": {
        let count = 0;
        for (const k of args) {
          const key = String(k);
          const delKv = this.kv.delete(key);
          const delZs = this.zsets.delete(key);
          this.ttl.delete(key);
          if (delKv || delZs) count += 1;
        }
        return count;
      }
      case "SCAN":
        return ["0", []];
      case "ZADD": {
        const key = String(args[0] ?? "");
        let zset = this.zsets.get(key);
        if (!zset) {
          zset = new Map<string, number>();
          this.zsets.set(key, zset);
        }
        let added = 0;
        for (let i = 1; i + 1 < args.length; i += 2) {
          const score = Number(args[i]);
          const member = String(args[i + 1]);
          if (!zset.has(member)) added += 1;
          zset.set(member, score);
        }
        return added;
      }
      case "ZREM": {
        const key = String(args[0] ?? "");
        const zset = this.zsets.get(key);
        if (!zset) return 0;
        let removed = 0;
        for (const m of args.slice(1)) {
          if (zset.delete(String(m))) removed += 1;
        }
        return removed;
      }
      case "ZREMRANGEBYSCORE": {
        const key = String(args[0] ?? "");
        const min = Number(args[1]);
        const max = Number(args[2]);
        const zset = this.zsets.get(key);
        if (!zset) return 0;
        let removed = 0;
        for (const [member, score] of zset.entries()) {
          if (score >= min && score <= max) {
            zset.delete(member);
            removed += 1;
          }
        }
        return removed;
      }
      case "ZRANGE": {
        const key = String(args[0] ?? "");
        const withScores = args.some(
          (a) => String(a).toUpperCase() === "WITHSCORES",
        );
        const zset = this.zsets.get(key);
        if (!zset) return [];
        const sorted = Array.from(zset.entries()).sort((a, b) => a[1] - b[1]);
        if (!withScores) return sorted.map(([member]) => member);
        const flat: Array<string | number> = [];
        for (const [member, score] of sorted) {
          flat.push(member, String(score));
        }
        return flat;
      }
      case "EVAL": {
        const script = String(args[0] ?? "");
        const numKeys = Number(args[1] ?? 0);
        const keys = args.slice(2, 2 + numKeys).map(String);
        const scriptArgs = args.slice(2 + numKeys).map(String);

        // GET_HOME_CACHE_SCRIPT
        if (script.includes('return ":" .. v') && script.includes('return nil')) {
          const v = this.kv.get(keys[0]!);
          return v !== undefined ? `:${v}` : null;
        }

        // SET_NEWER_HOME_CACHE_SCRIPT
        if (script.includes('return {"kept"}')) {
          const key = keys[0]!;
          const cur = this.kv.get(key);
          if (!cur) {
            this.kv.set(key, String(scriptArgs[0] ?? ""));
            this.ttl.set(key, Number(scriptArgs[2] ?? 60));
            return ["inserted"];
          }
          const match = cur.match(/^v1\|(\d+)\|/);
          const curTs = match ? Number(match[1]) : 0;
          const nextTs = Number(scriptArgs[1] ?? 0);
          if (curTs && nextTs && nextTs <= curTs) {
            return ["kept"];
          }
          this.kv.set(key, String(scriptArgs[0] ?? ""));
          this.ttl.set(key, Number(scriptArgs[2] ?? 60));
          return ["updated"];
        }

        // GET_PUBLIC_EPISODES_OR_FENCE_SCRIPT
        if (script.includes('local storedGen = string.match(v, "^v1|(%d+)|")')) {
          const curGen = this.kv.get(keys[1]!) ?? "0";
          const val = this.kv.get(keys[0]!);
          if (val !== undefined) {
            const match = val.match(/^v1\|(\d+)\|/);
            if (match && match[1] === curGen) {
              return ["hit", `:${val}`];
            }
          }
          return ["miss", `:${curGen}`];
        }

        // GET_DETAIL_OR_FENCE_SCRIPT
        if (script.includes('return {"hit", ":" .. v, ":" .. g}')) {
          const val = this.kv.get(keys[0]!);
          const g = this.kv.get(keys[1]!) ?? "0";
          if (val !== undefined) {
            return ["hit", `:${val}`, `:${g}`];
          }
          const out: string[] = ["miss", `:${g}`];
          for (let i = 2; i < keys.length; i += 1) {
            out.push(`:${this.kv.get(keys[i]!) ?? "0"}`);
          }
          return out;
        }

        // READ_RAW_AND_FENCE_SCRIPT (deve ficar ANTES de GET_ENVELOPE_OR_FENCE_SCRIPT pois ambos contêm 'local v = redis.call("GET", KEYS[1])')
        if (script.includes('return {"missing"}') && script.includes('return {"ok"')) {
          const val = this.kv.get(keys[0]!);
          if (val === undefined) return ["missing"];
          const out: string[] = ["ok", `:${val}`];
          for (let i = 1; i < keys.length; i += 1) {
            out.push(`:${this.kv.get(keys[i]!) ?? "0"}`);
          }
          return out;
        }

        // GET_ENVELOPE_OR_FENCE_SCRIPT
        if (script.includes('local v = redis.call("GET", KEYS[1])')) {
          const val = this.kv.get(keys[0]!);
          const out: string[] = [val !== undefined ? `:${val}` : ""];
          for (let i = 1; i < keys.length; i += 1) {
            out.push(`:${this.kv.get(keys[i]!) ?? "0"}`);
          }
          return out;
        }

        // SET_ENVELOPE_WITH_FENCE_SCRIPT
        if (!script.includes("curGenInVal") && script.includes('return {"inserted"}')) {
          for (let i = 1; i < keys.length; i += 1) {
            const cur = this.kv.get(keys[i]!) ?? "0";
            if (cur !== String(scriptArgs[i + 1] ?? "0")) {
              return ["fenced"];
            }
          }
          this.kv.set(keys[0]!, String(scriptArgs[0] ?? ""));
          this.ttl.set(keys[0]!, Number(scriptArgs[1] ?? 60));
          return ["inserted"];
        }

        // CAS_UPDATE_WITH_FENCE_SCRIPT
        if (script.includes('return {"updated"}') && script.includes('return {"conflict"')) {
          const key = keys[0]!;
          const curVal = this.kv.get(key);
          if (curVal === undefined) return ["missing"];
          for (let i = 1; i < keys.length; i += 1) {
            const curGen = this.kv.get(keys[i]!) ?? "0";
            if (curGen !== String(scriptArgs[i + 1] ?? "0")) {
              return ["fenced"];
            }
          }
          if (curVal !== String(scriptArgs[0] ?? "")) {
            return ["conflict", `:${curVal}`];
          }
          this.kv.set(key, String(scriptArgs[1] ?? ""));
          return ["updated"];
        }

        // INVALIDATE_IDS_SCRIPT
        if (script.includes("local n = tonumber(ARGV[1])")) {
          const n = Number(scriptArgs[0] ?? 0);
          for (let i = 0; i < n; i += 1) {
            const k = keys[i]!;
            const next = (Number(this.kv.get(k) ?? "0") || 0) + 1;
            this.kv.set(k, String(next));
          }
          for (let i = n; i < keys.length; i += 1) {
            this.kv.delete(keys[i]!);
          }
          return n;
        }

        // ACQUIRE_EPISODE_LOCK_SCRIPT
        if (script.includes('"NX", "PX"')) {
          const lockKey = keys[0]!;
          const genKey = keys[1]!;
          const acquired = !this.kv.has(lockKey);
          if (acquired) {
            this.kv.set(lockKey, String(scriptArgs[0] ?? ""));
          }
          let gen = this.kv.get(genKey);
          if (!gen) {
            gen = "1";
            this.kv.set(genKey, gen);
          }
          return [acquired ? "acquired" : "busy", gen];
        }

        // SET_EPISODE_SOURCE_WITH_FENCE_SCRIPT
        if (script.includes('return {"updated"}') && script.includes('curGen ~= tostring(ARGV[2])')) {
          const curGen = this.kv.get(keys[1]!) ?? "1";
          if (curGen !== String(scriptArgs[1] ?? "1")) {
            return ["fenced"];
          }
          this.kv.set(keys[0]!, String(scriptArgs[0] ?? ""));
          this.ttl.set(keys[0]!, Number(scriptArgs[2] ?? 60));
          return ["updated"];
        }

        // INVALIDATE_EPISODE_SOURCE_SCRIPT
        if (script.includes('local newGen = redis.call("INCR", KEYS[2])')) {
          this.kv.delete(keys[0]!);
          const next = (Number(this.kv.get(keys[1]!) ?? "0") || 0) + 1;
          this.kv.set(keys[1]!, String(next));
          return String(next);
        }

        // ACQUIRE_CONVENTIONAL_LOCK_SCRIPT / ACQUIRE_ADULT_LOCK_SCRIPT
        if (
          script.includes('locked and "acquired" or "busy"') ||
          script.includes('return {"acquired"') ||
          script.includes('return {"busy"')
        ) {
          const lockKey = keys[0]!;
          const acquired = !this.kv.has(lockKey);
          if (acquired) {
            this.kv.set(lockKey, String(scriptArgs[0] ?? ""));
            this.ttl.set(lockKey, Number(scriptArgs[1] ?? 15));
          }
          const out: string[] = [acquired ? "acquired" : "busy"];
          for (let i = 1; i < keys.length; i += 1) {
            out.push(`:${this.kv.get(keys[i]!) ?? "0"}`);
          }
          return out;
        }

        // RELEASE_CONVENTIONAL_LOCK_SCRIPT / RELEASE_ADULT_LOCK_SCRIPT / RELEASE_EPISODE_LOCK_SCRIPT
        if (script.includes('return {"released"}') || script.includes('return {"not_owner"}')) {
          const lockKey = keys[0]!;
          if (this.kv.get(lockKey) === String(scriptArgs[0] ?? "")) {
            this.kv.delete(lockKey);
            return ["released"];
          }
          return ["not_owner"];
        }

        // SUPABASE_LOCK_RELEASE_LUA
        if (script.includes('redis.call("GET", KEYS[1]) == ARGV[1]') && script.includes("DEL")) {
          const lockKey = keys[0]!;
          if (this.kv.get(lockKey) === String(scriptArgs[0] ?? "")) {
            this.kv.delete(lockKey);
            return 1;
          }
          return 0;
        }

        // HOME_CACHE_RELEASE_LOCK_SCRIPT
        if (script.includes('redis.call("get", KEYS[1]) == ARGV[1]')) {
          const lockKey = keys[0]!;
          if (this.kv.get(lockKey) === String(scriptArgs[0] ?? "")) {
            this.kv.delete(lockKey);
            return 1;
          }
          return 0;
        }

        // INCR_GLOBAL_GEN_SCRIPT
        if (script.includes('redis.call("INCR", KEYS[1])')) {
          const next = (Number(this.kv.get(keys[0]!) ?? "0") || 0) + 1;
          this.kv.set(keys[0]!, String(next));
          return `:${next}`;
        }

        return null;
      }
      default:
        throw new Error(`Unsupported mocked Redis command: ${cmd}`);
    }
  }
}

async function withDualRedisMock<T>(
  fn: (ctx: {
    publicRedis: FakeUpstashInstance;
    internalRedis: FakeUpstashInstance;
  }) => Promise<T>,
  extraHttpHandler?: (url: string, init?: RequestInit) => Response | null,
): Promise<T> {
  const publicRedis = new FakeUpstashInstance();
  const internalRedis = new FakeUpstashInstance();

  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");

    let target: FakeUpstashInstance | null = null;
    if (url.startsWith(PUBLIC_URL)) {
      assert.equal(auth, `Bearer ${PUBLIC_TOKEN}`);
      target = publicRedis;
    } else if (url.startsWith(PUBLIC_2_URL)) {
      assert.equal(auth, `Bearer ${PUBLIC_2_TOKEN}`);
      target = publicRedis;
    } else if (url.startsWith(PUBLIC_3_URL)) {
      assert.equal(auth, `Bearer ${PUBLIC_3_TOKEN}`);
      target = publicRedis;
    } else if (url.startsWith(INTERNAL_URL)) {
      assert.equal(auth, `Bearer ${INTERNAL_TOKEN}`);
      target = internalRedis;
    } else if (extraHttpHandler) {
      const handled = extraHttpHandler(url, init);
      if (handled) return handled;
    }

    if (!target) {
      throw new Error(`Unexpected endpoint called: ${url}`);
    }

    const rawBody = typeof init?.body === "string" ? init.body : "[]";
    const parsed = JSON.parse(rawBody) as unknown;

    if (url.includes("/pipeline")) {
      const cmds = Array.isArray(parsed) ? (parsed as unknown[][]) : [];
      const results = cmds.map((cmdArr) => ({
        result: target!.execCommand(cmdArr, url, auth),
      }));
      return new Response(JSON.stringify(results), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const cmdArr = Array.isArray(parsed) ? (parsed as unknown[]) : [];
    const result = target.execCommand(cmdArr, url, auth);
    return new Response(JSON.stringify({ result }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;

  try {
    return await fn({ publicRedis, internalRedis });
  } finally {
    globalThis.fetch = prevFetch;
  }
}

function makeSlimAnime(id: string): SlimAnime {
  return {
    id,
    titles: {
      romaji: `Anime ${id}`,
      english: `Anime ${id}`,
      native: `アニメ ${id}`,
    },
    cover: "https://cdn.example.test/cover.jpg",
    banner: "https://cdn.example.test/banner.jpg",
    synopsis: "Sinopse",
    genres: ["Action"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    score: 85,
    popularity: 1000,
    year: 2026,
    season: "SPRING",
    trailerId: null,
    source: "anilist",
    isAdult: false,
  };
}

function makeHomeCatalog(id: string): HomeCatalog {
  const item = makeSlimAnime(id);
  return {
    source: "anilist",
    trending: [item],
    popular: [item],
    top: [item],
    season: [item],
    releases: [item],
    todaySchedule: [],
    seasonYear: 2026,
    seasonName: "SPRING",
    seasonCode: "SPRING",
  };
}

describe("Etapa 3 — Migração dos Caches Públicos para Redis PUBLIC", () => {
  beforeEach(() => {
    resetRedisClientInstancesForTests();
    resetConventionalRedisCooldown();
    resetAdultRedisCooldown();
    resetHomeTrendingCommentSignalsRedisCooldown();
    resetCommentsPublicRedisCooldown();
    resetTursoCheckRateLimitForTests();
  });

  afterEach(() => {
    resetRedisClientInstancesForTests();
    resetConventionalRedisCooldown();
    resetAdultRedisCooldown();
    resetHomeTrendingCommentSignalsRedisCooldown();
    resetCommentsPublicRedisCooldown();
    resetTursoCheckRateLimitForTests();
  });

  it("1. Isolamento PUBLIC/INTERNAL: caches da Home, Catálogo, Episódios, Busca, Settings, Sitemap, Recomendações, Notícias e Adulto usam exclusivamente PUBLIC", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withDualRedisMock(
          async ({ publicRedis, internalRedis }) => {
            // 1) Home
            const homeWrite = await setRedisHomeCatalog("2026-12-08", makeHomeCatalog("anime-home-1"), Date.now());
            assert.equal(homeWrite, "inserted");
            const homeRead = await getRedisHomeCatalogWithStatus("2026-12-08");
            assert.equal(homeRead.status, "hit");
            await setRedisHomeSeason(2026, "SPRING", [makeSlimAnime("anime-season-1")], Date.now());
            assert.ok(await getRedisHomeSeason(2026, "SPRING"));
            await getRedisHeroBannerPoolWithFence();

            // 2) Catálogo e detalhes de animes
            await setRedisCatalogBadges([{ key: "badge_1", value: "new" }]);
            assert.deepEqual(await getRedisCatalogBadges(), [{ key: "badge_1", value: "new" }]);
            await getRedisCatalogIndexWithFence();
            await getRedisAnimeDetail("anime-det-1");
            const atomicDetail = await updateRedisAnimeDetailAtomic("anime-det-1", (d: Anime) => d);
            assert.equal(atomicDetail.status, "missing");

            // 3) Episódios, fontes, HLS/segmode/circuit-breaker e opening providers/external-ids/aniskip
            await setRedisEpisodeSource("ep-pub-1", {
              directUrl: "https://stream.example.test/1.m3u8",
              iframeUrl: null,
              provider: "test-provider",
              resolvedAt: new Date().toISOString(),
            }, 60);
            assert.ok(await getRedisEpisodeSource("ep-pub-1"));
            await setRedisSegMode("cdn.example.test", "hls", 60);
            assert.equal(await getRedisSegMode("cdn.example.test"), "hls");
            await setRedisPlaylistCache("https://cdn.example.test/p.m3u8", "#EXTM3U", 60);
            assert.equal(await getRedisPlaylistCache("https://cdn.example.test/p.m3u8"), "#EXTM3U");
            assert.equal(await incrementRedisCircuitBreaker("ep-pub-1", 60), 1);
            assert.equal(await getRedisCircuitBreaker("ep-pub-1"), 1);
            await resetRedisCircuitBreaker("ep-pub-1");

            const extIds = await resolveExternalAnimeIds({
              malId: 9991,
              anilistId: 8881,
              kitsuId: null,
            });
            assert.equal(extIds.malId, 9991);
            const aniRes = await fetchAniSkipTimestamps(9991, 1);
            assert.equal(aniRes.found, false);
            const cascadeRes = await fetchOpeningSuggestionsCascade(
              { malId: 9991, anilistId: 8881 },
              [{ seasonNumber: 1, episodeNumber: 1 }],
            );
            assert.equal(cascadeRes.suggestions.length, 1);

            // 4) Busca e navegação pública
            await setRedisCatalogSearch("naruto", 10, [makeSlimAnime("naruto-1")]);
            await getRedisCatalogSearch("naruto", 10);
            await getRedisPublicVisibilityWithFence();

            // 5) Configurações públicas, Sitemap, Recomendações, Info, Notícias & Adulto
            await getRedisPublicSettingsWithFence();
            await getRedisSitemapCatalogWithFence();
            await getRedisConventionalEnvelopeWithFence(
              buildRecommendationsRedisKey("rec-1"),
              RECOMMENDATIONS_GEN_KEY,
              (v): v is unknown => Boolean(v),
            );
            await getRedisConventionalEnvelopeWithFence(
              buildAnimeInfoRedisKey("anime-info-1"),
              ANIME_INFO_GLOBAL_GEN_KEY,
              (v): v is unknown => Boolean(v),
            );
            await getRedisConventionalEnvelopeWithFence(
              buildConventionalNewsRedisKey("SPRING", 2026),
              CONVENTIONAL_NEWS_GEN_KEY,
              (v): v is unknown => Boolean(v),
            );
            await getRedisAdultEnvelopeWithFence(
              buildAdultCatalogRedisKey("adult-1"),
              ADULT_CATALOG_GEN_KEY,
              (v): v is unknown => Boolean(v),
            );

            assert.equal(
              internalRedis.calls.length,
              0,
              "Nenhuma operação pública deve tocar no Redis INTERNAL",
            );
            assert.ok(publicRedis.calls.length > 0, "PUBLIC deve receber todas as chamadas públicas");
            assert.ok(publicRedis.kv.has("hikari:catalog:badges:v1"));
            assert.ok(publicRedis.kv.has("ep:src:ep-pub-1"));
            assert.ok(publicRedis.kv.has("segmode:cdn.example.test"));
            assert.ok(publicRedis.kv.has("p:https://cdn.example.test/p.m3u8"));
          },
          (url) => {
            if (url.includes("relations.yuna.moe") || url.includes("arm.haglund.dev")) {
              return new Response(JSON.stringify({}), { status: 404 });
            }
            if (url.includes("api.aniskip.com") || url.includes("theintrodb") || url.includes("introdb")) {
              return new Response(JSON.stringify({ found: false }), { status: 404 });
            }
            return null;
          },
        );
      },
    );
  });

  it("2. Calendário (incluindo calendar-sync.server), Trending e Audiência utilizam exclusivamente PUBLIC", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withDualRedisMock(async ({ publicRedis, internalRedis }) => {
          // Calendário semanal e diário
          const schedRead = await getRedisCalendarScheduleWithFence("2026-W50");
          assert.equal(schedRead.status, "miss");
          const schedWrite = await setRedisCalendarScheduleWithFence(
            "2026-W50",
            { items: [{ id: "cal-1" }] },
            schedRead.gens!,
          );
          assert.equal(schedWrite, "inserted");

          await setRedisCalendarToday("2026-12-08", { items: [{ id: "today-1" }] });
          const todayRead = await getRedisCalendarToday("2026-12-08");
          assert.deepEqual(todayRead, { items: [{ id: "today-1" }] });

          // Trending e audiência
          await getRedisHomeTrendingWithFence();
          await getRedisHomeTrendingAudienceSignalsWithFence();

          // calendar-sync.server passa getRedisPublicClient() para scripts/anilist-sync.mjs
          const callsBeforeSync = publicRedis.calls.length;
          const sqlStub = {
            query: async () => [],
          } as unknown as Sql;
          const syncRes = await runAdminCalendarSync({
            mode: "schedule",
            sql: sqlStub,
            rateLimitDelayMs: 0,
            retries: 1,
            fetchImpl: (async () =>
              new Response(
                JSON.stringify({
                  data: {
                    Page: {
                      pageInfo: { hasNextPage: false },
                      airingSchedules: [],
                    },
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              )) as typeof fetch,
          });
          assert.notEqual(syncRes.status, "skipped_locked");
          assert.ok(publicRedis.calls.length > callsBeforeSync, "calendar-sync deve invalidar no PUBLIC");
          assert.ok(publicRedis.kv.has("hikari:calendar:gen:v1"));

          assert.equal(
            internalRedis.calls.length,
            0,
            "Calendário, Trending e calendar-sync não devem tocar no Redis INTERNAL",
          );
          assert.ok(publicRedis.calls.length > 0);
        });
      },
    );
  });

  it("3. Fencing e invalidações preservados no Redis PUBLIC (catálogo, episódios, calendário e badges)", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withDualRedisMock(async ({ publicRedis, internalRedis }) => {
          // A) Fencing no Catálogo Index
          const catMiss = await getRedisCatalogIndexWithFence();
          assert.equal(catMiss.status, "miss");
          await invalidateRedisCatalogIndex();
          const staleCatWrite = await setRedisCatalogIndexWithFence(
            [{
              id: "an-1",
              slug: "an-1",
              hasEpisode: true,
              countryOfOrigin: "JP",
            } as never],
            catMiss.gens!,
          );
          assert.equal(staleCatWrite, "fenced");
          const freshCatRead = await getRedisCatalogIndexWithFence();
          assert.equal(freshCatRead.status, "miss");
          assert.notDeepEqual(freshCatRead.gens, catMiss.gens);
          const freshCatWrite = await setRedisCatalogIndexWithFence(
            [{
              id: "an-1",
              slug: "an-1",
              hasEpisode: true,
              countryOfOrigin: "JP",
            } as never],
            freshCatRead.gens!,
          );
          assert.equal(freshCatWrite, "inserted");

          // B) Fencing em Episódios (lock + generation + invalidateRedisEpisodeSource)
          const epLock = await acquireEpisodeResolutionLock("ep-fence-1", "tok-ep-1");
          assert.equal(epLock.acquired, true);
          await invalidateRedisEpisodeSource("ep-fence-1");
          const staleEpWrite = await setRedisEpisodeSourceWithFence(
            "ep-fence-1",
            {
              directUrl: "https://cdn.example.test/stale.m3u8",
              iframeUrl: null,
              provider: "test-provider",
              resolvedAt: new Date().toISOString(),
            },
            60,
            epLock.generation,
          );
          assert.equal(staleEpWrite, "fenced");
          await releaseEpisodeResolutionLock("ep-fence-1", "tok-ep-1");

          // C) Fencing e invalidação no Calendário
          const calMiss = await getRedisCalendarScheduleWithFence("2026-W51");
          assert.equal(calMiss.status, "miss");
          const invCal = await invalidateRedisCalendar();
          assert.equal(invCal.ok, true);
          const staleCalWrite = await setRedisCalendarScheduleWithFence(
            "2026-W51",
            { ok: true },
            calMiss.gens!,
          );
          assert.equal(staleCalWrite, "fenced");

          // D) Invalidação de badges
          await setRedisCatalogBadges([{ key: "b", value: "1" }]);
          assert.ok(publicRedis.kv.has("hikari:catalog:badges:v1"));
          await invalidateRedisCatalogBadges();
          assert.equal(publicRedis.kv.has("hikari:catalog:badges:v1"), false);

          assert.equal(internalRedis.calls.length, 0);
        });
      },
    );
  });

  it("4. Locks públicos funcionam corretamente no PUBLIC (concorrência, exclusão mútua e liberação atômica)", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withDualRedisMock(async ({ publicRedis, internalRedis }) => {
          // Lock de episódio
          const l1 = await acquireEpisodeResolutionLock("ep-conc-1", "owner-1");
          assert.equal(l1.acquired, true);
          const l2 = await acquireEpisodeResolutionLock("ep-conc-1", "owner-2");
          assert.equal(l2.acquired, false);
          await releaseEpisodeResolutionLock("ep-conc-1", "owner-2"); // token errado não libera
          const l3 = await acquireEpisodeResolutionLock("ep-conc-1", "owner-3");
          assert.equal(l3.acquired, false);
          await releaseEpisodeResolutionLock("ep-conc-1", "owner-1");
          const l4 = await acquireEpisodeResolutionLock("ep-conc-1", "owner-4");
          assert.equal(l4.acquired, true);

          // Locks de home, visibilidade, sitemap, trending, convencional e adulto
          assert.equal(await acquireHomeCacheLock("hikari:cache:lock:v1:home:p3", "t-h1", 10), true);
          assert.equal(await acquireHomeCacheLock("hikari:cache:lock:v1:home:p3", "t-h2", 10), false);
          assert.equal(await releaseHomeCacheLock("hikari:cache:lock:v1:home:p3", "t-h1"), true);

          assert.equal((await acquirePublicVisibilityLock("t-v1")).acquired, true);
          assert.equal((await acquirePublicVisibilityLock("t-v2")).acquired, false);
          assert.equal(await releasePublicVisibilityLock("t-v1"), "released");

          assert.equal((await acquireSitemapLock("t-s1")).acquired, true);
          assert.equal(await releaseSitemapLock("t-s1"), "released");

          assert.equal((await acquireHomeTrendingCommentSignalsLock("t-t1", 10)).acquired, true);
          assert.equal(await releaseHomeTrendingCommentSignalsLock("t-t1"), "released");

          assert.equal(
            (await acquireConventionalCacheLock("hikari:cache:lock:v1:pub3", "hikari:cache:gen:v1:pub3", "t-c1", 10)).acquired,
            true,
          );
          assert.equal(await releaseConventionalCacheLock("hikari:cache:lock:v1:pub3", "t-c1"), "released");

          assert.equal(
            (await acquireAdultCacheLock("hikari:adult:lock:v1:pub3", "hikari:adult:gen:v1", "t-a1", 10)).acquired,
            true,
          );
          assert.equal(await releaseAdultCacheLock("hikari:adult:lock:v1:pub3", "t-a1"), "released");

          assert.equal(internalRedis.calls.length, 0);
          assert.ok(publicRedis.calls.length > 0);
        });
      },
    );
  });

  it("5. Comentários e operações internas da Etapa 2 continuam isolados no INTERNAL enquanto caches públicos usam PUBLIC", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
        DATABASE_URL: "postgres://neon.test/db",
        SUPABASE_DB_URL: "postgres://supabase.test/db",
      },
      async () => {
        await withDualRedisMock(async ({ publicRedis, internalRedis }) => {
          // Operação pública
          await setRedisCatalogBadges([{ key: "k", value: "v" }]);
          const pubCallsBeforeInternal = publicRedis.calls.length;
          assert.ok(pubCallsBeforeInternal > 0);

          // Operações internas da Etapa 2
          await setRedisTypingStatus("an-int-1", "ep-1", "u-1", true);
          const typing = await getRedisTypingStatus("an-int-1", "ep-1", "u-2");
          assert.equal(typing?.isTyping, true);

          await bumpRedisRoomVersion("an-int-1", "ep-1");
          await new Promise((r) => setTimeout(r, 20));
          await getRedisPublicCommentsListWithFence({
            animeId: "an-int-1",
            episodeId: "ep-1",
            limit: 10,
            sortBy: "recent",
            cursor: null,
            targetCommentId: null,
          });
          await getSupabaseMirrorDiagnostics({
            neonSql: { query: async () => [{ count: "0" }] } as unknown as Sql,
            supabaseSql: { query: async () => [{ count: "0" }] } as unknown as Sql,
          });
          await checkTursoCheckRateLimit("admin-etapa3", Date.now());

          assert.equal(
            publicRedis.calls.length,
            pubCallsBeforeInternal,
            "Operações internas não devem gerar chamadas extras ao PUBLIC",
          );
          assert.ok(internalRedis.calls.length > 0);
          assert.equal(TURSO_SYNC_LOCK_KEY, "hikari:lock:turso-catalog-sync:v1");
          assert.equal(getRedisClient(), getRedisPublicClient());
          assert.notEqual(getRedisClient(), getRedisInternalClient());
        });
      },
    );
  });

  it("6. Ausência do PUBLIC nunca faz fallback silencioso para INTERNAL (e vice-versa)", async () => {
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      await withTempEnv(
        {
          UPSTASH_REDIS_REST_URL: undefined,
          UPSTASH_REDIS_REST_TOKEN: undefined,
          UPSTASH_REDIS_REST_URL_PUBLIC_2: undefined,
          UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: undefined,
          UPSTASH_REDIS_REST_URL_PUBLIC_3: undefined,
          UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: undefined,
          UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
          UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
        },
        async () => {
          await withDualRedisMock(async ({ internalRedis }) => {
            assert.equal(getRedisPublicClient(), null);
            assert.ok(getRedisInternalClient());

            // Operações públicas devem retornar indisponível/null sem chamar INTERNAL
            const homeStatus = await getRedisHomeCatalogWithStatus("2026-12-08");
            assert.equal(homeStatus.status, "unavailable");
            assert.equal(await setRedisHomeCatalog("2026-12-08", makeHomeCatalog("x"), Date.now()), "unavailable");
            assert.equal(await getRedisCatalogBadges(), null);
            assert.equal((await getRedisCatalogIndexWithFence()).status, "unavailable");
            assert.equal((await getRedisCalendarScheduleWithFence("2026-W50")).status, "unavailable");
            assert.equal(await getRedisEpisodeSource("ep-1"), null);
            assert.equal((await pingRedisHealth()).status, "unconfigured");
            const pubHealth = await pingRedisPublicHealth();
            assert.equal(pubHealth.configured, false);
            assert.ok(pubHealth.error?.includes("UPSTASH_REDIS_REST_URL"));

            assert.equal(
              internalRedis.calls.length,
              0,
              "Ausência de PUBLIC nunca pode fazer fallback silencioso para INTERNAL",
            );

            // INTERNAL continua funcionando normalmente
            assert.equal(await setRedisTypingStatus("an-only-int", "ep-1", "u-1", true), true);
            assert.ok(internalRedis.calls.length > 0);
          });
        },
      );
    } finally {
      console.warn = origWarn;
    }
  });
});

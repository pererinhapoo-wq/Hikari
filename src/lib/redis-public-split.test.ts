import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  CALENDAR_GEN_KEY,
  HERO_BANNER_PAYLOAD_VERSION,
  HOME_TRENDING_PAYLOAD_VERSION,
  NEWS_CALENDAR_GEN_KEY,
  acquireConventionalCacheLock,
  acquirePublicVisibilityLock,
  acquireSitemapLock,
  buildNewsCalendarRedisKey,
  bumpRedisRoomVersion,
  captureRedisAnimeDetailFence,
  getActiveRedisCatalogSource,
  getRedisAnimeDetail,
  getRedisAnimeDetailWithFence,
  getRedisCalendarGen,
  getRedisCalendarSchedule,
  getRedisCalendarScheduleWithFence,
  getRedisCalendarToday,
  getRedisCalendarTodayWithFence,
  getRedisCatalogBadges,
  getRedisCatalogIndexWithFence,
  getRedisCatalogSearchWithFence,
  getRedisClient,
  getRedisClientByRole,
  getRedisConventionalEnvelopeWithFence,
  getRedisHeroBannerPoolWithFence,
  getRedisHomeHeroCatalogCandidatesWithFence,
  getRedisHomePublicEpisodesWithFence,
  getRedisHomeRecentlyAddedWithFence,
  getRedisHomeTrendingWithFence,
  getRedisInternalClient,
  getRedisInternalConfigStatus,
  getRedisPaginatedPublicEpisodesWithFence,
  getRedisPublic2Client,
  getRedisPublic2ConfigStatus,
  getRedisPublic3Client,
  getRedisPublic3ConfigStatus,
  getRedisPublicCatalogAnimeOptionsWithFence,
  getRedisPublicClient,
  getRedisPublicCommentsListWithFence,
  getRedisPublicConfigStatus,
  getRedisPublicVisibilityWithFence,
  getRedisSitemapCatalogWithFence,
  getRedisTypingStatus,
  invalidateRedisAnimeDetail,
  invalidateRedisCalendar,
  invalidateRedisCatalogBadges,
  invalidateRedisCatalogIndex,
  invalidateRedisCatalogSearch,
  invalidateRedisHeroBannerPool,
  invalidateRedisHomeHeroCatalogCandidates,
  invalidateRedisHomePublicEpisodes,
  invalidateRedisHomeRecentlyAdded,
  invalidateRedisHomeTrending,
  invalidateRedisNewsCalendar,
  invalidateRedisPublicCatalogAnimeOptions,
  invalidateRedisPublicPaginatedEpisodes,
  invalidateRedisPublicVisibility,
  invalidateRedisSitemap,
  pingRedisInternalHealth,
  pingRedisPublic2Health,
  pingRedisPublic3Health,
  pingRedisPublicHealth,
  releaseConventionalCacheLock,
  releasePublicVisibilityLock,
  releaseSitemapLock,
  requireRedisInternalClient,
  resetCommentsPublicRedisCooldown,
  resetConventionalRedisCooldown,
  resetRedisClientInstancesForTests,
  resolveHeroEnvironmentName,
  sanitizeRedisErrorMessage,
  setRedisAnimeDetail,
  setRedisCalendarSchedule,
  setRedisCalendarScheduleWithFence,
  setRedisCalendarToday,
  setRedisCalendarTodayWithFence,
  setRedisCatalogBadges,
  setRedisCatalogIndexWithFence,
  setRedisCatalogSearchWithFence,
  setRedisConventionalEnvelopeWithFence,
  setRedisHeroBannerPool,
  setRedisHomeHeroCatalogCandidates,
  setRedisHomePublicEpisodes,
  setRedisHomeRecentlyAdded,
  setRedisHomeTrending,
  setRedisPaginatedPublicEpisodesWithFence,
  setRedisPublicCatalogAnimeOptions,
  setRedisPublicCommentsListWithFence,
  setRedisPublicVisibilityWithFence,
  setRedisSitemapCatalogWithFence,
  setRedisTypingStatus,
  updateRedisAnimeDetailAtomic,
  type SerializedPublicVisibilityContext,
} from "@/lib/redis";
import { runAdminCalendarSync } from "@/lib/calendar-sync.server";
import type { Sql } from "@/lib/db";
import {
  TURSO_SYNC_LOCK_KEY,
  TURSO_SYNC_PENDING_RECOVERY_KEY,
  clearTursoSyncPendingRecoveryIfUnchanged,
  markTursoSyncPendingRecovery,
  readTursoSyncPendingRecovery,
} from "@/lib/turso-sync.server";
import type { Anime, SlimAnime } from "@/lib/types";

const ENV_KEYS = [
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "UPSTASH_REDIS_REST_URL_PUBLIC_2",
  "UPSTASH_REDIS_REST_TOKEN_PUBLIC_2",
  "UPSTASH_REDIS_REST_URL_PUBLIC_3",
  "UPSTASH_REDIS_REST_TOKEN_PUBLIC_3",
  "UPSTASH_REDIS_REST_URL_INTERNAL",
  "UPSTASH_REDIS_REST_TOKEN_INTERNAL",
  "NODE_ENV",
] as const;

const PUBLIC_1_URL = "https://public1-split.upstash.test";
const PUBLIC_1_TOKEN = "pub1_split_token_alpha";
const PUBLIC_2_URL = "https://public2-split.upstash.test";
const PUBLIC_2_TOKEN = "pub2_split_token_beta";
const PUBLIC_3_URL = "https://public3-split.upstash.test";
const PUBLIC_3_TOKEN = "pub3_split_token_delta";
const INTERNAL_URL = "https://internal-split.upstash.test";
const INTERNAL_TOKEN = "int_split_token_gamma";

async function withTempEnv<T>(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const snapshot: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    snapshot[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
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

  touchedKeys(): string[] {
    const out: string[] = [];
    for (const call of this.calls) {
      if (call.cmd === "PING") continue;
      if (call.cmd === "EVAL") {
        const numKeys = Number(call.args[1] ?? 0);
        const keys = call.args.slice(2, 2 + numKeys).map(String);
        out.push(...keys);
        continue;
      }
      if (call.cmd === "DEL" || call.cmd === "MGET") {
        out.push(...call.args.map(String));
        continue;
      }
      if (call.args.length > 0) {
        out.push(String(call.args[0]));
      }
    }
    return out;
  }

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
      case "MGET":
        return args.map((k) => this.kv.get(String(k)) ?? null);
      case "SET": {
        const key = String(args[0] ?? "");
        const value = String(args[1] ?? "");
        const upperFlags = args.slice(2).map((a) => String(a).toUpperCase());
        if (upperFlags.includes("NX") && this.kv.has(key)) {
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
      case "SCAN": {
        const matchIdx = args.findIndex((a) => String(a).toUpperCase() === "MATCH");
        const pattern = matchIdx >= 0 ? String(args[matchIdx + 1] ?? "*") : "*";
        const regex = new RegExp(
          `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
        );
        const matched = Array.from(this.kv.keys()).filter((k) => regex.test(k));
        return ["0", matched];
      }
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

        // GET_DETAIL_OR_FENCE_SCRIPT
        if (script.includes('return {"hit", ":" .. v, ":" .. g}')) {
          const v = this.kv.get(keys[0]!);
          const g = this.kv.get(keys[1]!) ?? "0";
          if (v !== undefined) {
            const out = ["hit", `:${v}`, `:${g}`];
            for (let i = 2; i < keys.length; i += 1) {
              out.push(`:${this.kv.get(keys[i]!) ?? "0"}`);
            }
            return out;
          }
          const out = ["miss", `:${g}`];
          for (let i = 2; i < keys.length; i += 1) {
            out.push(`:${this.kv.get(keys[i]!) ?? "0"}`);
          }
          return out;
        }

        // READ_RAW_AND_FENCE_SCRIPT
        if (script.includes('return {"ok", ":" .. v, ":" .. g, ":" .. idg}')) {
          const v = this.kv.get(keys[0]!);
          if (v === undefined) return ["missing"];
          const g = this.kv.get(keys[1]!) ?? "0";
          const idg = this.kv.get(keys[2]!) ?? "0";
          return ["ok", `:${v}`, `:${g}`, `:${idg}`];
        }

        // GET_PUBLIC_EPISODES_OR_FENCE_SCRIPT
        if (script.includes('return {"hit", ":" .. v}') && script.includes('return {"miss", ":" .. curGen}')) {
          const v = this.kv.get(keys[0]!);
          const curGen = this.kv.get(keys[1]!) ?? "0";
          if (v !== undefined && v.startsWith(`v1|${curGen}|`)) {
            return ["hit", `:${v}`];
          }
          return ["miss", `:${curGen}`];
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

        // CAPTURE_FENCE_SCRIPT
        if (script.includes('local out = { ":" .. tostring(redis.call("GET", KEYS[1]) or "0") }')) {
          return keys.map((k) => `:${this.kv.get(k) ?? "0"}`);
        }

        // SET_IF_MISSING_OR_READ_WITH_FENCE_SCRIPT
        if (script.includes('return {"exists", ":" .. current}')) {
          for (let i = 1; i < keys.length; i += 1) {
            const currentGen = this.kv.get(keys[i]!) ?? "0";
            if (currentGen !== String(scriptArgs[i + 1] ?? "0")) {
              return ["fenced"];
            }
          }
          const current = this.kv.get(keys[0]!);
          if (current === undefined) {
            this.kv.set(keys[0]!, String(scriptArgs[0] ?? ""));
            this.ttl.set(keys[0]!, Number(scriptArgs[1] ?? 60));
            return ["inserted"];
          }
          return ["exists", `:${current}`];
        }

        // CAS_UPDATE_WITH_FENCE_SCRIPT
        if (script.includes('return {"conflict", ":" .. current}')) {
          for (let i = 1; i < keys.length; i += 1) {
            const currentGen = this.kv.get(keys[i]!) ?? "0";
            if (currentGen !== String(scriptArgs[i + 1] ?? "0")) {
              return ["fenced"];
            }
          }
          const current = this.kv.get(keys[0]!);
          if (current === undefined) return ["missing"];
          if (current !== String(scriptArgs[0] ?? "")) {
            return ["conflict", `:${current}`];
          }
          this.kv.set(keys[0]!, String(scriptArgs[1] ?? ""));
          return ["updated"];
        }

        // SET_PUBLIC_EPISODES_WITH_FENCE_SCRIPT
        if (script.includes('string.match(cur, "^v1|(%d+)|(%d+)|")')) {
          const curGen = this.kv.get(keys[1]!) ?? "0";
          if (curGen !== String(scriptArgs[1] ?? "0")) {
            return ["fenced"];
          }
          const cur = this.kv.get(keys[0]!);
          if (cur === undefined) {
            this.kv.set(keys[0]!, String(scriptArgs[0] ?? ""));
            this.ttl.set(keys[0]!, Number(scriptArgs[3] ?? 60));
            return ["inserted"];
          }
          this.kv.set(keys[0]!, String(scriptArgs[0] ?? ""));
          this.ttl.set(keys[0]!, Number(scriptArgs[3] ?? 60));
          return ["updated"];
        }

        // SET_ENVELOPE_WITH_FENCE_SCRIPT
        if (script.includes('return {"inserted"}')) {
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

        // INVALIDATE_PUBLIC_EPISODES_SCRIPT
        if (script.includes('local newGen = redis.call("INCR", KEYS[1])')) {
          const next = (Number(this.kv.get(keys[0]!) ?? "0") || 0) + 1;
          this.kv.set(keys[0]!, String(next));
          if (keys[1]) {
            this.kv.delete(keys[1]);
            this.ttl.delete(keys[1]);
          }
          return `:${next}`;
        }

        // INVALIDATE_IDS_SCRIPT
        if (script.includes("local n = tonumber(ARGV[1]) or 0")) {
          const n = Number(scriptArgs[0] ?? 0);
          for (let i = 0; i < n; i += 1) {
            const key = keys[i]!;
            const next = (Number(this.kv.get(key) ?? "0") || 0) + 1;
            this.kv.set(key, String(next));
          }
          for (let i = n; i < keys.length; i += 1) {
            const key = keys[i]!;
            this.kv.delete(key);
            this.ttl.delete(key);
          }
          return n;
        }

        // INCR_GLOBAL_GEN_SCRIPT
        if (script.includes('return ":" .. tostring(redis.call("INCR", KEYS[1]))')) {
          const next = (Number(this.kv.get(keys[0]!) ?? "0") || 0) + 1;
          this.kv.set(keys[0]!, String(next));
          return `:${next}`;
        }

        // ACQUIRE_CONVENTIONAL_LOCK_SCRIPT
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

        // RELEASE_CONVENTIONAL_LOCK_SCRIPT
        if (
          script.includes('return {"released"}') ||
          script.includes('return {"not_owner"}')
        ) {
          const lockKey = keys[0]!;
          if (this.kv.get(lockKey) === String(scriptArgs[0] ?? "")) {
            this.kv.delete(lockKey);
            this.ttl.delete(lockKey);
            return ["released"];
          }
          return ["not_owner"];
        }

        // Turso / generic lock renew & release scripts (`redis.call("get", KEYS[1]) == ARGV[1]`)
        if (script.includes('redis.call("get", KEYS[1]) == ARGV[1]')) {
          const lockKey = keys[0]!;
          if (this.kv.get(lockKey) !== String(scriptArgs[0] ?? "")) {
            return 0;
          }
          if (script.includes('redis.call("del", KEYS[1])')) {
            this.kv.delete(lockKey);
            this.ttl.delete(lockKey);
            return 1;
          }
          if (script.includes('redis.call("expire", KEYS[1]')) {
            this.ttl.set(lockKey, Number(scriptArgs[1] ?? 10));
            return 1;
          }
        }

        return null;
      }
      default:
        return null;
    }
  }
}

async function withQuadRedisMock<T>(
  fn: (ctx: {
    public1Redis: FakeUpstashInstance;
    public2Redis: FakeUpstashInstance;
    public3Redis: FakeUpstashInstance;
    internalRedis: FakeUpstashInstance;
  }) => Promise<T>,
): Promise<T> {
  const public1Redis = new FakeUpstashInstance();
  const public2Redis = new FakeUpstashInstance();
  const public3Redis = new FakeUpstashInstance();
  const internalRedis = new FakeUpstashInstance();
  const prevFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");

    let target: FakeUpstashInstance | null = null;
    if (url.startsWith(PUBLIC_1_URL)) {
      assert.equal(auth, `Bearer ${PUBLIC_1_TOKEN}`);
      target = public1Redis;
    } else if (url.startsWith(PUBLIC_2_URL)) {
      assert.equal(auth, `Bearer ${PUBLIC_2_TOKEN}`);
      target = public2Redis;
    } else if (url.startsWith(PUBLIC_3_URL)) {
      assert.equal(auth, `Bearer ${PUBLIC_3_TOKEN}`);
      target = public3Redis;
    } else if (url.startsWith(INTERNAL_URL)) {
      assert.equal(auth, `Bearer ${INTERNAL_TOKEN}`);
      target = internalRedis;
    } else {
      throw new Error(`Unexpected Redis endpoint called: ${url}`);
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
    return await fn({ public1Redis, public2Redis, public3Redis, internalRedis });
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

function makeAnimeDetail(id: string): Anime {
  return {
    ...makeSlimAnime(id),
    duration: 24,
    studios: [],
    nextAiringEpisode: null,
    relations: [],
    recommendations: [],
    seasons: [],
    anilistId: 209502,
  };
}

function makeSampleVisibilityContext(): SerializedPublicVisibilityContext {
  return {
    blockedCatalogIds: ["blocked-1"],
    blockedAnilistIds: [999999],
    blockedMalIds: [],
    blockedKitsuIds: [],
    countryByCatalogId: [["an-1", "JP"]],
    countryByAnilistId: [[209502, "JP"]],
    aliasToCanonicalId: [["209502", "anilist-209502"]],
  };
}

describe("Separação Redis PUBLIC 1 / PUBLIC 2 / PUBLIC 3 / INTERNAL", () => {
  beforeEach(() => {
    resetRedisClientInstancesForTests();
    resetConventionalRedisCooldown();
    resetCommentsPublicRedisCooldown();
  });

  afterEach(() => {
    resetRedisClientInstancesForTests();
    resetConventionalRedisCooldown();
    resetCommentsPublicRedisCooldown();
  });

  it("1. Inicializa clientes independentes para PUBLIC 1, PUBLIC 2, PUBLIC 3 e INTERNAL e roteia PING para cada endpoint", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_1_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_1_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_2: PUBLIC_2_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: PUBLIC_2_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_3: PUBLIC_3_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: PUBLIC_3_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        const p1 = getRedisPublicClient();
        const p2 = getRedisPublic2Client();
        const p3 = getRedisPublic3Client();
        const intClient = getRedisInternalClient();

        assert.ok(p1);
        assert.ok(p2);
        assert.ok(p3);
        assert.ok(intClient);
        assert.notEqual(p1, p2);
        assert.notEqual(p1, p3);
        assert.notEqual(p2, p3);
        assert.notEqual(p1, intClient);
        assert.notEqual(p2, intClient);
        assert.notEqual(p3, intClient);
        assert.equal(getRedisClient(), p1);
        assert.equal(getRedisClientByRole("public"), p1);
        assert.equal(getRedisClientByRole("public_2"), p2);
        assert.equal(getRedisClientByRole("public_3"), p3);
        assert.equal(getRedisClientByRole("internal"), intClient);
        assert.equal(requireRedisInternalClient(), intClient);

        assert.equal(getRedisPublicConfigStatus().configured, true);
        assert.equal(getRedisPublic2ConfigStatus().configured, true);
        assert.equal(getRedisPublic3ConfigStatus().configured, true);
        assert.equal(getRedisInternalConfigStatus().configured, true);

        await withQuadRedisMock(async ({ public1Redis, public2Redis, public3Redis, internalRedis }) => {
          const [h1, h2, h3, hInt] = await Promise.all([
            pingRedisPublicHealth(),
            pingRedisPublic2Health(),
            pingRedisPublic3Health(),
            pingRedisInternalHealth(),
          ]);
          assert.equal(h1.ok, true);
          assert.equal(h2.ok, true);
          assert.equal(h3.ok, true);
          assert.equal(hInt.ok, true);
          assert.equal(public1Redis.calls.length, 1);
          assert.equal(public2Redis.calls.length, 1);
          assert.equal(public3Redis.calls.length, 1);
          assert.equal(internalRedis.calls.length, 1);
          assert.equal(public1Redis.calls[0]?.cmd, "PING");
          assert.equal(public2Redis.calls[0]?.cmd, "PING");
          assert.equal(public3Redis.calls[0]?.cmd, "PING");
          assert.equal(internalRedis.calls[0]?.cmd, "PING");
        });
      },
    );
  });

  it("2. Prefixos do PUBLIC 1 (catálogo, busca, home, sitemap, locks/recuperação Turso) usam exclusivamente PUBLIC 1 sem vazar para PUBLIC 2, PUBLIC 3 ou INTERNAL", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_1_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_1_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_2: PUBLIC_2_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: PUBLIC_2_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_3: PUBLIC_3_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: PUBLIC_3_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withQuadRedisMock(async ({ public1Redis, public2Redis, public3Redis, internalRedis }) => {
          // Badges (SET, GET, DEL no PUBLIC 1)
          await setRedisCatalogBadges([{ key: "badge", value: "1" }]);
          assert.deepEqual(await getRedisCatalogBadges(), [{ key: "badge", value: "1" }]);
          assert.equal((await invalidateRedisCatalogBadges()).ok, true);

          // hikari:catalog:index:*
          const idxMiss = await getRedisCatalogIndexWithFence();
          assert.equal(idxMiss.status, "miss");
          assert.equal(
            await setRedisCatalogIndexWithFence(
              [{ id: "an-1", slug: "an-1", hasEpisode: true, countryOfOrigin: "JP" } as never],
              idxMiss.gens!,
            ),
            "inserted",
          );
          assert.equal((await getRedisCatalogIndexWithFence()).status, "hit");
          assert.equal((await invalidateRedisCatalogIndex()).ok, true);

          // hikari:catalog:search:*
          const searchMiss = await getRedisCatalogSearchWithFence("frieren", 12);
          assert.equal(searchMiss.status, "miss");
          assert.equal(
            await setRedisCatalogSearchWithFence("frieren", 12, [makeSlimAnime("an-1")], searchMiss.gens!),
            "inserted",
          );
          assert.equal((await getRedisCatalogSearchWithFence("frieren", 12)).status, "hit");
          assert.equal((await invalidateRedisCatalogSearch()).ok, true);

          const activeEnv = resolveHeroEnvironmentName();
          const activeSource = getActiveRedisCatalogSource();

          // hikari:home:trending:*
          const trendMiss = await getRedisHomeTrendingWithFence();
          assert.equal(trendMiss.status, "miss");
          assert.equal(
            await setRedisHomeTrending(
              {
                v: HOME_TRENDING_PAYLOAD_VERSION,
                env: activeEnv,
                source: activeSource,
                generatedAt: Date.now(),
                items: [makeSlimAnime("an-trend")],
              } as never,
              trendMiss.fence,
            ),
            "inserted",
          );
          assert.equal((await getRedisHomeTrendingWithFence()).status, "hit");
          assert.equal((await invalidateRedisHomeTrending()).ok, true);

          // hikari:home:hero-banner:*
          const heroMiss = await getRedisHeroBannerPoolWithFence();
          assert.equal(heroMiss.status, "miss");
          assert.equal(
            await setRedisHeroBannerPool(
              {
                v: HERO_BANNER_PAYLOAD_VERSION,
                env: activeEnv,
                source: activeSource,
                generatedAt: Date.now(),
                items: [{ anime: makeSlimAnime("an-hero"), bucket: "trending" }],
              } as never,
              heroMiss.fence,
            ),
            "inserted",
          );
          assert.equal((await getRedisHeroBannerPoolWithFence()).status, "hit");
          assert.equal((await invalidateRedisHeroBannerPool()).ok, true);

          // hikari:home:hero-candidates:*
          const dayKey = "2026-12-15";
          const candMiss = await getRedisHomeHeroCatalogCandidatesWithFence(dayKey);
          assert.equal(candMiss.status, "miss");
          assert.equal(
            await setRedisHomeHeroCatalogCandidates(
              {
                v: 1,
                env: activeEnv,
                source: activeSource,
                dayKey,
                generatedAt: Date.now(),
                rows: [{ id: "an-cand" }],
              } as never,
              candMiss.fence,
            ),
            "inserted",
          );
          assert.equal((await getRedisHomeHeroCatalogCandidatesWithFence(dayKey)).status, "hit");
          assert.equal((await invalidateRedisHomeHeroCatalogCandidates()).ok, true);

          // hikari:home:recently-added:*
          const recMiss = await getRedisHomeRecentlyAddedWithFence();
          assert.equal(recMiss.status, "miss");
          assert.equal(
            await setRedisHomeRecentlyAdded(
              { status: "success", items: [makeSlimAnime("an-rec")], total: 1 },
              recMiss.fence,
              Date.now(),
            ),
            "inserted",
          );
          assert.equal((await getRedisHomeRecentlyAddedWithFence()).status, "hit");
          assert.equal((await invalidateRedisHomeRecentlyAdded()).ok, true);

          // hikari:home:public-episodes:* (hikari:home:episodes:*)
          const homeEpMiss = await getRedisHomePublicEpisodesWithFence(10, 0);
          assert.equal(homeEpMiss.status, "miss");
          assert.equal(
            await setRedisHomePublicEpisodes(
              {
                status: "success",
                total: 1,
                episodes: [
                  {
                    id: "ep-1",
                    animeId: "an-1",
                    seasonNumber: 1,
                    number: 1,
                    published: true,
                    badgeLancamento: false,
                    badgeNovo: true,
                    badgeFinal: false,
                  } as never,
                ],
              },
              homeEpMiss.fence,
              Date.now(),
              10,
              0,
            ),
            "inserted",
          );
          assert.equal((await getRedisHomePublicEpisodesWithFence(10, 0)).status, "hit");
          assert.equal((await invalidateRedisHomePublicEpisodes()).ok, true);

          // hikari:sitemap:* (SEO sitemap)
          const siteMiss = await getRedisSitemapCatalogWithFence();
          assert.equal(siteMiss.status, "miss");
          assert.equal(
            await setRedisSitemapCatalogWithFence(
              [{ id: "an-1", episodesCount: 12, lastmod: "2026-12-15" }],
              siteMiss.gens!,
            ),
            "inserted",
          );
          assert.equal((await getRedisSitemapCatalogWithFence()).status, "hit");
          assert.equal((await acquireSitemapLock("tok-site-1")).acquired, true);
          assert.equal(await releaseSitemapLock("tok-site-1"), "released");
          assert.equal((await invalidateRedisSitemap()).ok, true);

          // Locks hikari:lock:turso-catalog-sync:* & Recuperação hikari:turso:sync:pending-recovery:*
          assert.equal(TURSO_SYNC_LOCK_KEY, "hikari:lock:turso-catalog-sync:v1");
          assert.equal(TURSO_SYNC_PENDING_RECOVERY_KEY, "hikari:turso:sync:pending-recovery:v1");
          const recState = await markTursoSyncPendingRecovery(
            getRedisPublicClient() as unknown as Parameters<typeof markTursoSyncPendingRecovery>[0],
            {
              trigger: "test",
              reason: "split_validation",
              animeIds: ["anilist-209502"],
            },
          );
          assert.ok(recState);
          const readRec = await readTursoSyncPendingRecovery(undefined);
          assert.equal(readRec?.pending, true);
          assert.deepEqual(readRec?.animeIds, ["anilist-209502"]);
          assert.equal(
            await clearTursoSyncPendingRecoveryIfUnchanged(
              undefined,
              new Date(Date.now() + 60_000).toISOString(),
            ),
            true,
          );

          assert.ok(public1Redis.calls.length > 0);
          assert.equal(
            public2Redis.calls.length,
            0,
            "PUBLIC 2 não deve receber operações destinadas ao PUBLIC 1",
          );
          assert.equal(
            public3Redis.calls.length,
            0,
            "PUBLIC 3 não deve receber operações destinadas ao PUBLIC 1",
          );
          assert.equal(
            internalRedis.calls.length,
            0,
            "INTERNAL não deve receber operações destinadas ao PUBLIC 1",
          );
        });
      },
    );
  });

  it("3. Prefixos do PUBLIC 2 (paginated episodes, anime-options, anime detail, public visibility) usam exclusivamente PUBLIC 2 com GET/SET/DEL/fencing/Lua consistentes", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_1_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_1_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_2: PUBLIC_2_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: PUBLIC_2_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_3: PUBLIC_3_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: PUBLIC_3_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withQuadRedisMock(async ({ public1Redis, public2Redis, public3Redis, internalRedis }) => {
          // 1) hikari:episodes:public:paginated:*
          const pagParams = { page: 1, pageSize: 24, animeId: "all", q: "" };
          const pagMiss = await getRedisPaginatedPublicEpisodesWithFence(pagParams);
          assert.equal(pagMiss.status, "miss");
          assert.equal(
            await setRedisPaginatedPublicEpisodesWithFence(
              pagParams,
              {
                status: "success",
                page: 1,
                pageSize: 24,
                totalCount: 1,
                totalPages: 1,
                episodes: [
                  {
                    id: "ep-pag-1",
                    animeId: "an-1",
                    seasonNumber: 1,
                    number: 1,
                    published: true,
                    badgeLancamento: false,
                    badgeNovo: true,
                    badgeFinal: false,
                  } as never,
                ],
              },
              pagMiss.gens!,
            ),
            "inserted",
          );
          const pagHit = await getRedisPaginatedPublicEpisodesWithFence(pagParams);
          assert.equal(pagHit.status, "hit");
          assert.equal((await invalidateRedisPublicPaginatedEpisodes()).ok, true);
          // Fencing após invalidação descarta escrita obsoleta na mesma base PUBLIC 2
          assert.equal(
            await setRedisPaginatedPublicEpisodesWithFence(
              pagParams,
              {
                status: "empty",
                page: 1,
                pageSize: 24,
                totalCount: 0,
                totalPages: 1,
                episodes: [],
              },
              pagMiss.gens!,
            ),
            "fenced",
          );

          // 2) hikari:catalog:anime-options:*
          const optMiss = await getRedisPublicCatalogAnimeOptionsWithFence();
          assert.equal(optMiss.status, "miss");
          assert.equal(
            await setRedisPublicCatalogAnimeOptions(
              [{ id: "an-1", title: "Anime 1" } as never],
              optMiss.fence,
              Date.now(),
            ),
            "inserted",
          );
          const optHit = await getRedisPublicCatalogAnimeOptionsWithFence();
          assert.equal(optHit.status, "hit");
          assert.equal((await invalidateRedisPublicCatalogAnimeOptions()).ok, true);
          assert.equal(
            await setRedisPublicCatalogAnimeOptions(
              [{ id: "an-stale", title: "Stale" } as never],
              optMiss.fence,
              Date.now() + 1000,
            ),
            "fenced",
          );

          // 3) hikari:catalog:detail:* (anime detail: GET, SET, CAS, fence, DEL)
          const detMiss = await getRedisAnimeDetailWithFence("anilist-209502", ["209502"]);
          assert.equal(detMiss.status, "miss");
          const capturedFence = await captureRedisAnimeDetailFence(["anilist-209502"]);
          assert.ok(capturedFence);
          assert.equal(
            await setRedisAnimeDetail(
              "anilist-209502",
              makeAnimeDetail("anilist-209502"),
              detMiss.fence,
            ),
            "inserted",
          );
          const detHitWithFence = await getRedisAnimeDetailWithFence("anilist-209502");
          assert.equal(detHitWithFence.status, "hit");
          const detDirectGet = await getRedisAnimeDetail("anilist-209502");
          assert.equal(detDirectGet?.id, "anilist-209502");
          const atomicUpdate = await updateRedisAnimeDetailAtomic("anilist-209502", (cur) => ({
            ...cur,
            banner: "https://image.tmdb.org/t/p/original/custom-banner.jpg",
          }));
          assert.equal(atomicUpdate.status, "updated");
          assert.equal(
            (await getRedisAnimeDetail("anilist-209502"))?.banner,
            "https://image.tmdb.org/t/p/original/custom-banner.jpg",
          );
          assert.equal((await invalidateRedisAnimeDetail("anilist-209502")).ok, true);
          assert.equal(await getRedisAnimeDetail("anilist-209502"), null);
          assert.equal(
            await setRedisAnimeDetail(
              "anilist-209502",
              makeAnimeDetail("anilist-209502"),
              detMiss.fence,
            ),
            "fenced",
          );

          // 4) hikari:public:visibility:*
          const visMiss = await getRedisPublicVisibilityWithFence();
          assert.equal(visMiss.status, "miss");
          assert.equal(
            await setRedisPublicVisibilityWithFence(
              makeSampleVisibilityContext(),
              visMiss.gens!,
            ),
            "inserted",
          );
          assert.equal((await getRedisPublicVisibilityWithFence()).status, "hit");
          const visLock = await acquirePublicVisibilityLock("tok-vis-split");
          assert.equal(visLock.acquired, true);
          assert.equal(await releasePublicVisibilityLock("tok-vis-split"), "released");
          assert.equal((await invalidateRedisPublicVisibility()).ok, true);
          assert.equal(
            await setRedisPublicVisibilityWithFence(
              makeSampleVisibilityContext(),
              visMiss.gens!,
            ),
            "fenced",
          );

          assert.ok(public2Redis.calls.length > 0);
          assert.equal(
            public1Redis.calls.length,
            0,
            "Operações dos 4 domínios do PUBLIC 2 não devem ir para PUBLIC 1",
          );
          assert.equal(
            public3Redis.calls.length,
            0,
            "Operações dos 4 domínios do PUBLIC 2 não devem ir para PUBLIC 3",
          );
          assert.equal(
            internalRedis.calls.length,
            0,
            "Operações dos 4 domínios do PUBLIC 2 não devem ir para INTERNAL",
          );
          const touched = public2Redis.touchedKeys();
          assert.ok(touched.some((k) => k.startsWith("hikari:episodes:public:paginated:")));
          assert.ok(touched.some((k) => k.startsWith("hikari:catalog:anime-options:")));
          assert.ok(touched.some((k) => k.startsWith("hikari:catalog:detail:")));
          assert.ok(touched.some((k) => k.startsWith("hikari:public:visibility:")));
        });
      },
    );
  });

  it("4. Prefixos do PUBLIC 3 (calendário público, agenda e programação de episódios) usam exclusivamente PUBLIC 3 com GET/SET/DEL/TTL/locks/invalidações consistentes", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_1_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_1_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_2: PUBLIC_2_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: PUBLIC_2_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_3: PUBLIC_3_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: PUBLIC_3_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withQuadRedisMock(async ({ public1Redis, public2Redis, public3Redis, internalRedis }) => {
          // 1) Programação semanal com fence + TTL + invalidação
          const weekKey = "2026-W51";
          const schedMiss = await getRedisCalendarScheduleWithFence(weekKey);
          assert.equal(schedMiss.status, "miss");
          assert.equal(
            await setRedisCalendarScheduleWithFence(
              weekKey,
              { items: [{ id: "cal-week-1" }] },
              schedMiss.gens!,
            ),
            "inserted",
          );
          assert.equal(
            public3Redis.ttl.get(`hikari:calendar:week:v1:${weekKey}:v2`),
            1800,
          );
          const schedHit = await getRedisCalendarScheduleWithFence<{ items: Array<{ id: string }> }>(weekKey);
          assert.equal(schedHit.status, "hit");
          assert.equal(schedHit.data?.items[0]?.id, "cal-week-1");

          // 2) Programação de hoje com fence + TTL + invalidação
          const dayKey = "2026-12-15";
          const todayMiss = await getRedisCalendarTodayWithFence(dayKey);
          assert.equal(todayMiss.status, "miss");
          assert.equal(
            await setRedisCalendarTodayWithFence(
              dayKey,
              { items: [{ id: "cal-today-1" }] },
              todayMiss.gens!,
            ),
            "inserted",
          );
          assert.equal(
            public3Redis.ttl.get(`hikari:calendar:today:v1:${dayKey}:v2`),
            900,
          );
          const todayHit = await getRedisCalendarTodayWithFence<{ items: Array<{ id: string }> }>(dayKey);
          assert.equal(todayHit.status, "hit");
          assert.equal(todayHit.data?.items[0]?.id, "cal-today-1");

          // 3) Helpers legados + leitura de geração do calendário
          await setRedisCalendarSchedule("legacy-w51", { ok: true });
          assert.deepEqual(await getRedisCalendarSchedule("legacy-w51"), { ok: true });
          await setRedisCalendarToday("legacy-2026-12-15", { ok: true });
          assert.deepEqual(await getRedisCalendarToday("legacy-2026-12-15"), { ok: true });
          assert.equal(await getRedisCalendarGen(), "0");

          // 4) Invalidação do calendário + fencing na mesma base PUBLIC 3
          assert.equal((await invalidateRedisCalendar()).ok, true);
          assert.equal(await getRedisCalendarGen(), "1");
          assert.equal(
            await setRedisCalendarScheduleWithFence(
              weekKey,
              { items: [{ id: "stale-week" }] },
              schedMiss.gens!,
            ),
            "fenced",
          );
          assert.equal(
            await setRedisCalendarTodayWithFence(
              dayKey,
              { items: [{ id: "stale-today" }] },
              todayMiss.gens!,
            ),
            "fenced",
          );

          // 5) Calendário de notícias + lock convencional de agenda com clientRole: "public_3"
          const newsCalKey = buildNewsCalendarRedisKey("2026-12");
          const newsCalMiss = await getRedisConventionalEnvelopeWithFence<{ ok: boolean }>(
            newsCalKey,
            NEWS_CALENDAR_GEN_KEY,
            (v): v is { ok: boolean } => Boolean(v && typeof v === "object"),
            { clientRole: "public_3" },
          );
          assert.equal(newsCalMiss.status, "miss");
          const newsLock = await acquireConventionalCacheLock(
            "hikari:cache:lock:v1:calendar:news:2026-12",
            NEWS_CALENDAR_GEN_KEY,
            "tok-cal-news-1",
            15,
            { clientRole: "public_3" },
          );
          assert.equal(newsLock.acquired, true);
          assert.equal(
            await setRedisConventionalEnvelopeWithFence(
              newsCalKey,
              NEWS_CALENDAR_GEN_KEY,
              { ok: true },
              900,
              newsLock.generations,
              (v): v is { ok: boolean } => Boolean(v && typeof v === "object"),
              { clientRole: "public_3" },
            ),
            "inserted",
          );
          assert.equal(
            await releaseConventionalCacheLock(
              "hikari:cache:lock:v1:calendar:news:2026-12",
              "tok-cal-news-1",
              { clientRole: "public_3" },
            ),
            "released",
          );
          assert.equal((await invalidateRedisNewsCalendar()).ok, true);
          assert.equal(
            public3Redis.kv.get(NEWS_CALENDAR_GEN_KEY),
            "1",
          );

          assert.ok(public3Redis.calls.length > 0);
          assert.equal(
            public1Redis.calls.length,
            0,
            "Operações de calendário e agenda não devem tocar no PUBLIC 1",
          );
          assert.equal(
            public2Redis.calls.length,
            0,
            "Operações de calendário e agenda não devem tocar no PUBLIC 2",
          );
          assert.equal(
            internalRedis.calls.length,
            0,
            "Operações de calendário e agenda não devem tocar no INTERNAL",
          );

          // 6) Sincronização de calendário via runAdminCalendarSync:
          //    calendário vai exclusivamente para PUBLIC 3, catálogo/home para PUBLIC 1 e detalhes para PUBLIC 2
          const p3CallsBeforeSync = public3Redis.calls.length;
          const sqlStub = { query: async () => [] } as unknown as Sql;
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
          assert.ok(public3Redis.calls.length > p3CallsBeforeSync);
          assert.equal(
            public3Redis.kv.has(`hikari:calendar:week:v1:${weekKey}:v2`),
            false,
            "runAdminCalendarSync deve limpar chaves de semana do calendário no PUBLIC 3 via SCAN/DEL",
          );
          assert.equal(
            public3Redis.kv.has(`hikari:calendar:today:v1:${dayKey}:v2`),
            false,
            "runAdminCalendarSync deve limpar chaves de hoje do calendário no PUBLIC 3 via SCAN/DEL",
          );
          assert.equal(
            public1Redis.touchedKeys().some((k) => k.startsWith("hikari:calendar:") || k.startsWith("calendar:")),
            false,
            "PUBLIC 1 não deve receber chaves de calendário durante runAdminCalendarSync",
          );
          assert.equal(
            public2Redis.touchedKeys().some((k) => k.startsWith("hikari:calendar:") || k.startsWith("calendar:")),
            false,
            "PUBLIC 2 não deve receber chaves de calendário durante runAdminCalendarSync",
          );
          assert.equal(
            internalRedis.calls.length,
            0,
            "runAdminCalendarSync não deve tocar no INTERNAL",
          );
        });
      },
    );
  });

  it("5. Redis INTERNAL permanece integralmente preservado e isolado de PUBLIC 1, PUBLIC 2 e PUBLIC 3", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_1_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_1_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_2: PUBLIC_2_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: PUBLIC_2_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_3: PUBLIC_3_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: PUBLIC_3_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withQuadRedisMock(async ({ public1Redis, public2Redis, public3Redis, internalRedis }) => {
          assert.equal(await setRedisTypingStatus("an-int", "ep-1", "u-1", true), true);
          const typing = await getRedisTypingStatus("an-int", "ep-1", "u-2");
          assert.equal(typing?.isTyping, true);

          await bumpRedisRoomVersion("an-int", "ep-1");
          await new Promise((r) => setTimeout(r, 15));

          const listParams = {
            animeId: "an-int",
            episodeId: "ep-1",
            limit: 10,
            sortBy: "recent" as const,
            cursor: null,
            targetCommentId: null,
          };
          const listMiss = await getRedisPublicCommentsListWithFence(listParams);
          assert.equal(listMiss.status, "miss");
          assert.equal(
            await setRedisPublicCommentsListWithFence(
              listParams,
              {
                comments: [],
                nextCursor: null,
                hasMore: false,
                totalCount: 0,
                totalRoots: 0,
                targetFound: false,
                currentUserId: null,
                isAdmin: false,
                currentUserBan: null,
                serverTime: new Date().toISOString(),
              },
              listMiss.gens!,
            ),
            "inserted",
          );

          assert.ok(internalRedis.calls.length > 0);
          assert.equal(public1Redis.calls.length, 0);
          assert.equal(public2Redis.calls.length, 0);
          assert.equal(public3Redis.calls.length, 0);
        });
      },
    );
  });

  it("6. Ausência ou configuração parcial de PUBLIC 2 e PUBLIC 3 gera diagnóstico claro e fail-open seguro, sem fallback silencioso entre bases", async () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    try {
      await withTempEnv(
        {
          UPSTASH_REDIS_REST_URL: PUBLIC_1_URL,
          UPSTASH_REDIS_REST_TOKEN: PUBLIC_1_TOKEN,
          UPSTASH_REDIS_REST_URL_PUBLIC_2: undefined,
          UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: undefined,
          UPSTASH_REDIS_REST_URL_PUBLIC_3: PUBLIC_3_URL,
          UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: PUBLIC_3_TOKEN,
          UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
          UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
        },
        async () => {
          await withQuadRedisMock(async ({ public1Redis, public3Redis, internalRedis }) => {
            assert.equal(getRedisPublic2Client(), null);

            const status = getRedisPublic2ConfigStatus();
            assert.equal(status.role, "public_2");
            assert.equal(status.configured, false);
            assert.equal(status.partial, false);
            assert.deepEqual(status.missingVars, [
              "UPSTASH_REDIS_REST_URL_PUBLIC_2",
              "UPSTASH_REDIS_REST_TOKEN_PUBLIC_2",
            ]);
            assert.ok(status.errorMessage?.includes("UPSTASH_REDIS_REST_URL_PUBLIC_2"));
            assert.ok(status.errorMessage?.includes("Fallback"));

            const health = await pingRedisPublic2Health();
            assert.equal(health.configured, false);
            assert.equal(health.ok, false);
            assert.equal(health.status, "unconfigured");
            assert.ok(health.error?.includes("UPSTASH_REDIS_REST_URL_PUBLIC_2"));

            // Operações do PUBLIC 2 devem falhar-aberto sem chamar PUBLIC 1, PUBLIC 3 ou INTERNAL
            assert.equal(
              (await getRedisPaginatedPublicEpisodesWithFence({ page: 1, pageSize: 20 })).status,
              "unavailable",
            );
            assert.equal(
              await setRedisPaginatedPublicEpisodesWithFence(
                { page: 1, pageSize: 20 },
                {
                  status: "empty",
                  page: 1,
                  pageSize: 20,
                  totalCount: 0,
                  totalPages: 1,
                  episodes: [],
                },
                ["0", "0"],
              ),
              "unavailable",
            );
            assert.deepEqual(await invalidateRedisPublicPaginatedEpisodes(), {
              ok: true,
              skipped: true,
            });

            assert.equal((await getRedisPublicCatalogAnimeOptionsWithFence()).status, "unavailable");
            assert.equal(
              await setRedisPublicCatalogAnimeOptions([], "0", Date.now()),
              "unavailable",
            );
            assert.deepEqual(await invalidateRedisPublicCatalogAnimeOptions(), {
              ok: true,
              skipped: true,
            });

            assert.equal(await captureRedisAnimeDetailFence(["an-1"]), null);
            assert.equal((await getRedisAnimeDetailWithFence("an-1")).status, "unavailable");
            assert.equal(await getRedisAnimeDetail("an-1"), null);
            assert.equal(
              await setRedisAnimeDetail("an-1", makeAnimeDetail("an-1"), {
                globalGen: "0",
                idGens: { "an-1": "0" },
              }),
              "unavailable",
            );
            assert.equal(
              (await updateRedisAnimeDetailAtomic("an-1", (d) => d)).status,
              "unavailable",
            );
            assert.deepEqual(await invalidateRedisAnimeDetail("an-1"), {
              ok: true,
              skipped: true,
            });

            assert.equal((await getRedisPublicVisibilityWithFence()).status, "unavailable");
            assert.equal(
              await setRedisPublicVisibilityWithFence(makeSampleVisibilityContext(), ["0"]),
              "unavailable",
            );
            assert.equal((await acquirePublicVisibilityLock("tok-1")).status, "unavailable");
            assert.equal(await releasePublicVisibilityLock("tok-1"), "unavailable");
            assert.deepEqual(await invalidateRedisPublicVisibility(), {
              ok: true,
              skipped: true,
            });

            assert.equal(
              public1Redis.calls.length,
              0,
              "Ausência de PUBLIC 2 não pode fazer fallback silencioso para PUBLIC 1",
            );
            assert.equal(
              public3Redis.calls.length,
              0,
              "Ausência de PUBLIC 2 não pode fazer fallback silencioso para PUBLIC 3",
            );
            assert.equal(
              internalRedis.calls.length,
              0,
              "Ausência de PUBLIC 2 não pode fazer fallback silencioso para INTERNAL",
            );

            // PUBLIC 1, PUBLIC 3 e INTERNAL seguem operacionais normalmente
            await setRedisCatalogBadges([{ key: "ok", value: "1" }]);
            assert.equal((await invalidateRedisCalendar()).ok, true);
            assert.equal(await setRedisTypingStatus("an-1", "ep-1", "u-1", true), true);
            assert.equal(public1Redis.calls.length, 1);
            assert.equal(public3Redis.calls.length, 1);
            assert.ok(internalRedis.calls.length > 0);
          });

          assert.ok(
            warnings.some(
              (w) =>
                w.includes("UPSTASH_REDIS_REST_URL_PUBLIC_2") &&
                !w.includes(PUBLIC_1_TOKEN) &&
                !w.includes(PUBLIC_3_TOKEN) &&
                !w.includes(INTERNAL_TOKEN),
            ),
          );
        },
      );

      // Ausência total de PUBLIC 3 (com PUBLIC 1, PUBLIC 2 e INTERNAL ativos)
      resetRedisClientInstancesForTests();
      await withTempEnv(
        {
          UPSTASH_REDIS_REST_URL: PUBLIC_1_URL,
          UPSTASH_REDIS_REST_TOKEN: PUBLIC_1_TOKEN,
          UPSTASH_REDIS_REST_URL_PUBLIC_2: PUBLIC_2_URL,
          UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: PUBLIC_2_TOKEN,
          UPSTASH_REDIS_REST_URL_PUBLIC_3: undefined,
          UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: undefined,
          UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
          UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
        },
        async () => {
          await withQuadRedisMock(async ({ public1Redis, public2Redis, internalRedis }) => {
            assert.equal(getRedisPublic3Client(), null);

            const status3 = getRedisPublic3ConfigStatus();
            assert.equal(status3.role, "public_3");
            assert.equal(status3.configured, false);
            assert.equal(status3.partial, false);
            assert.deepEqual(status3.missingVars, [
              "UPSTASH_REDIS_REST_URL_PUBLIC_3",
              "UPSTASH_REDIS_REST_TOKEN_PUBLIC_3",
            ]);
            assert.ok(status3.errorMessage?.includes("UPSTASH_REDIS_REST_URL_PUBLIC_3"));
            assert.ok(status3.errorMessage?.includes("Fallback"));

            const health3 = await pingRedisPublic3Health();
            assert.equal(health3.configured, false);
            assert.equal(health3.ok, false);
            assert.equal(health3.status, "unconfigured");
            assert.ok(health3.error?.includes("UPSTASH_REDIS_REST_URL_PUBLIC_3"));

            // Operações do PUBLIC 3 devem falhar-aberto sem chamar PUBLIC 1, PUBLIC 2 ou INTERNAL
            assert.equal(await getRedisCalendarGen(), "0");
            assert.equal((await getRedisCalendarScheduleWithFence("2026-W51")).status, "unavailable");
            assert.equal(
              await setRedisCalendarScheduleWithFence("2026-W51", { ok: true }, ["0", "0", "0"]),
              "unavailable",
            );
            assert.equal((await getRedisCalendarTodayWithFence("2026-12-15")).status, "unavailable");
            assert.equal(
              await setRedisCalendarTodayWithFence("2026-12-15", { ok: true }, ["0", "0", "0"]),
              "unavailable",
            );
            assert.equal(await getRedisCalendarSchedule("2026-W51"), null);
            await setRedisCalendarSchedule("2026-W51", { ok: true });
            assert.equal(await getRedisCalendarToday("2026-12-15"), null);
            await setRedisCalendarToday("2026-12-15", { ok: true });
            assert.deepEqual(await invalidateRedisCalendar(), {
              ok: true,
              skipped: true,
            });
            assert.deepEqual(await invalidateRedisNewsCalendar(), {
              ok: true,
              skipped: true,
            });

            assert.equal(
              public1Redis.calls.length,
              0,
              "Ausência de PUBLIC 3 não pode fazer fallback silencioso para PUBLIC 1",
            );
            assert.equal(
              public2Redis.calls.length,
              0,
              "Ausência de PUBLIC 3 não pode fazer fallback silencioso para PUBLIC 2",
            );
            assert.equal(
              internalRedis.calls.length,
              0,
              "Ausência de PUBLIC 3 não pode fazer fallback silencioso para INTERNAL",
            );

            // PUBLIC 1, PUBLIC 2 e INTERNAL continuam operacionais normalmente
            await setRedisCatalogBadges([{ key: "ok", value: "1" }]);
            assert.equal((await invalidateRedisPublicVisibility()).ok, true);
            assert.equal(await setRedisTypingStatus("an-1", "ep-1", "u-1", true), true);
            assert.equal(public1Redis.calls.length, 1);
            assert.equal(public2Redis.calls.length, 1);
            assert.ok(internalRedis.calls.length > 0);
          });

          assert.ok(
            warnings.some(
              (w) =>
                w.includes("UPSTASH_REDIS_REST_URL_PUBLIC_3") &&
                !w.includes(PUBLIC_1_TOKEN) &&
                !w.includes(PUBLIC_2_TOKEN) &&
                !w.includes(INTERNAL_TOKEN),
            ),
          );
        },
      );

      // Configuração parcial de PUBLIC 2 e PUBLIC 3
      resetRedisClientInstancesForTests();
      await withTempEnv(
        {
          UPSTASH_REDIS_REST_URL: PUBLIC_1_URL,
          UPSTASH_REDIS_REST_TOKEN: PUBLIC_1_TOKEN,
          UPSTASH_REDIS_REST_URL_PUBLIC_2: "https://partial-pub2.upstash.test",
          UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: undefined,
          UPSTASH_REDIS_REST_URL_PUBLIC_3: "https://partial-pub3.upstash.test",
          UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: undefined,
          UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
          UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
        },
        () => {
          assert.equal(getRedisPublic2Client({ silent: true }), null);
          const partialStatus2 = getRedisPublic2ConfigStatus();
          assert.equal(partialStatus2.configured, false);
          assert.equal(partialStatus2.partial, true);
          assert.deepEqual(partialStatus2.missingVars, ["UPSTASH_REDIS_REST_TOKEN_PUBLIC_2"]);
          assert.equal(
            partialStatus2.errorMessage?.includes("https://partial-pub2.upstash.test"),
            false,
          );

          assert.equal(getRedisPublic3Client({ silent: true }), null);
          const partialStatus3 = getRedisPublic3ConfigStatus();
          assert.equal(partialStatus3.configured, false);
          assert.equal(partialStatus3.partial, true);
          assert.deepEqual(partialStatus3.missingVars, ["UPSTASH_REDIS_REST_TOKEN_PUBLIC_3"]);
          assert.equal(
            partialStatus3.errorMessage?.includes("https://partial-pub3.upstash.test"),
            false,
          );
        },
      );
    } finally {
      console.warn = origWarn;
    }
  });

  it("7. sanitizeRedisErrorMessage redaciona URL e token de PUBLIC 1, PUBLIC 2, PUBLIC 3 e INTERNAL", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: "https://pub1-leak.upstash.io",
        UPSTASH_REDIS_REST_TOKEN: "pub1_leak_secret_111",
        UPSTASH_REDIS_REST_URL_PUBLIC_2: "https://pub2-leak.upstash.io",
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: "pub2_leak_secret_222",
        UPSTASH_REDIS_REST_URL_PUBLIC_3: "https://pub3-leak.upstash.io",
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: "pub3_leak_secret_444",
        UPSTASH_REDIS_REST_URL_INTERNAL: "https://int-leak.upstash.io",
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: "int_leak_secret_333",
      },
      () => {
        const sanitized = sanitizeRedisErrorMessage(
          new Error(
            "Erro https://pub3-leak.upstash.io Bearer pub3_leak_secret_444 / https://pub2-leak.upstash.io Bearer pub2_leak_secret_222 / https://pub1-leak.upstash.io token=pub1_leak_secret_111 / https://int-leak.upstash.io Bearer int_leak_secret_333",
          ),
        );
        assert.equal(sanitized.errorMessage.includes("pub3-leak.upstash.io"), false);
        assert.equal(sanitized.errorMessage.includes("pub3_leak_secret_444"), false);
        assert.equal(sanitized.errorMessage.includes("pub2-leak.upstash.io"), false);
        assert.equal(sanitized.errorMessage.includes("pub2_leak_secret_222"), false);
        assert.equal(sanitized.errorMessage.includes("pub1-leak.upstash.io"), false);
        assert.equal(sanitized.errorMessage.includes("pub1_leak_secret_111"), false);
        assert.equal(sanitized.errorMessage.includes("int-leak.upstash.io"), false);
        assert.equal(sanitized.errorMessage.includes("int_leak_secret_333"), false);
      },
    );
  });

  it("8. runAdminCalendarSync com escrita de catálogo propaga para Turso e invalida PUBLIC 1, PUBLIC 2 e PUBLIC 3 sem tocar INTERNAL", async () => {
    await withTempEnv(
      {
        UPSTASH_REDIS_REST_URL: PUBLIC_1_URL,
        UPSTASH_REDIS_REST_TOKEN: PUBLIC_1_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_2: PUBLIC_2_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_2: PUBLIC_2_TOKEN,
        UPSTASH_REDIS_REST_URL_PUBLIC_3: PUBLIC_3_URL,
        UPSTASH_REDIS_REST_TOKEN_PUBLIC_3: PUBLIC_3_TOKEN,
        UPSTASH_REDIS_REST_URL_INTERNAL: INTERNAL_URL,
        UPSTASH_REDIS_REST_TOKEN_INTERNAL: INTERNAL_TOKEN,
      },
      async () => {
        await withQuadRedisMock(async ({ public1Redis, public2Redis, public3Redis, internalRedis }) => {
          const queries: string[] = [];
          const sqlStub = {
            query: async (sqlText: string) => {
              queries.push(sqlText);
              return [];
            },
          } as unknown as Sql;

          const syncRes = await runAdminCalendarSync({
            mode: "incremental",
            sql: sqlStub,
            rateLimitDelayMs: 0,
            retries: 1,
            fetchImpl: (async (_url, init) => {
              const { query } = JSON.parse(String(init?.body ?? "{}")) as { query: string };
              if (query.includes("MediaListQuery")) {
                return new Response(
                  JSON.stringify({
                    data: {
                      Page: {
                        pageInfo: { hasNextPage: false },
                        media: [
                          {
                            id: 55101,
                            idMal: 65101,
                            updatedAt: 1700000000,
                            title: { romaji: "Split Sync", english: "Split Sync", native: "テスト" },
                            coverImage: { extraLarge: "https://s4.anilist.co/c.jpg", large: "https://s4.anilist.co/c.jpg" },
                            bannerImage: null,
                            description: "Desc",
                            countryOfOrigin: "JP",
                            format: "TV",
                            status: "RELEASING",
                            episodes: 12,
                            season: "FALL",
                            seasonYear: 2026,
                            averageScore: 80,
                            popularity: 1000,
                            trending: 100,
                            genres: ["Action"],
                            trailer: null,
                          },
                        ],
                      },
                    },
                  }),
                  { status: 200, headers: { "Content-Type": "application/json" } },
                );
              }
              return new Response(
                JSON.stringify({
                  data: {
                    Page: {
                      pageInfo: { hasNextPage: false },
                      media: [],
                      airingSchedules: [],
                    },
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              );
            }) as typeof fetch,
          });

          assert.equal(syncRes.status, "success");
          assert.ok(queries.some((q) => q.includes('INSERT INTO "catalog_anime"')));
          assert.ok(syncRes.touchedAnimeIds?.includes("anilist-55101"));
          assert.ok(syncRes.tursoSync);

          const p1Keys = public1Redis.touchedKeys();
          const p2Keys = public2Redis.touchedKeys();
          const p3Keys = public3Redis.touchedKeys();

          assert.ok(p1Keys.includes("hikari:catalog:index:gen:v1"));
          assert.ok(p1Keys.includes("hikari:catalog:index:gen:v1:src:turso"));
          assert.ok(p1Keys.includes("hikari:sitemap:gen:v1"));

          assert.ok(p2Keys.includes("hikari:catalog:detail:gen:global:v1"));
          assert.ok(p2Keys.includes("hikari:catalog:detail:gen:global:v1:src:turso"));
          assert.ok(p2Keys.includes("hikari:public:visibility:gen:v1"));
          assert.ok(p2Keys.includes("hikari:episodes:public:paginated:gen:v1"));
          assert.ok(p2Keys.includes("hikari:catalog:anime-options:gen:v1"));

          assert.ok(p3Keys.includes("hikari:calendar:gen:v1"));
          assert.ok(p3Keys.includes("hikari:calendar:news:gen:v1"));

          assert.equal(
            internalRedis.calls.length,
            0,
            "Sincronização completa não deve tocar no Redis INTERNAL",
          );
        });
      },
    );
  });
});

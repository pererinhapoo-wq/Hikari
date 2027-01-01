import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client, InStatement, ResultSet } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import {
  buildLocalAnimeFromDb,
  invalidateCatalogIndex,
  invalidateLocalCatalogSearchCache,
  loadCatalogIndex,
  searchLocalCatalogAnime,
} from "@/lib/catalog-server-overlay.server";
import {
  executeGetCatalogEpisodes,
  executeGetPaginatedPublicCatalogEpisodes,
  executeGetPublicCatalogAnimeOptions,
  executeGetPublicCatalogEpisodes,
  invalidateCatalogEpisodesCache,
  invalidatePublicCatalogEpisodesLocalCache,
} from "@/lib/catalog-episodes.server";
import {
  executeGetHomePublicEpisodes,
  invalidateHomePublicEpisodesCacheAsync,
  invalidateHomePublicEpisodesLocalCache,
} from "@/lib/home-episodes";
import {
  executeGetHomeRecentlyAdded,
  invalidateHomeRecentlyAddedCacheAsync,
  invalidateHomeRecentlyAddedLocalCache,
} from "@/lib/home-recently-added.server";
import {
  BLOCKED_ANILIST_IDS,
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import {
  getServerPublicVisibilityContext,
  invalidatePublicVisibilityCache,
  invalidatePublicVisibilityCacheAsync,
} from "@/lib/public-visibility-server";
import {
  CATALOG_INDEX_GEN_KEY,
  PUBLIC_VISIBILITY_GEN_KEY,
  getActiveRedisCatalogSource,
  resolveCatalogScopedRedisKey,
  visibilityRedisCooldownState,
  catalogIndexRedisCooldownState,
  catalogSearchRedisCooldownState,
  catalogEpisodesRedisCooldownState,
  paginatedEpisodesRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";
import { listEpisodeSources, resolveEpisode } from "@/lib/sources";
import {
  TursoError,
  getTursoCatalogClient,
  getTursoCatalogPrimaryClient,
  getTursoEpisodesClient,
  getTursoPublicReadClient,
  resetTursoCatalogClientForTests,
  resetTursoCatalogPrimaryClientForTests,
  resetTursoEpisodesClientForTests,
  resetTursoPublicReadClientForTests,
} from "@/lib/turso-catalog";
import {
  LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION,
  TURSO_CATALOG_READINESS_CACHE_TTL_MS,
  assertTursoCatalogReadReady,
  assertTursoCatalogSchemaAndReady,
  getConfiguredCatalogReadSource,
  isTursoCatalogReadEnabled,
  resetTursoCatalogReadinessCacheForTests,
  verifyTursoCatalogReadiness,
} from "@/lib/turso-catalog-config";
import {
  LATEST_TURSO_CATALOG_SCHEMA_VERSION,
  TURSO_CATALOG_MIGRATIONS,
  ensureTursoCatalogSchema,
} from "@/lib/turso-schema.server";
import {
  TURSO_READ_MAX_PAGE_SIZE,
  TURSO_READ_MAX_SEARCH_LIMIT,
  assertTursoCatalogReadAdapterReady,
  buildTursoLocalAnimeById,
  getTursoAnimeSeasons,
  getTursoCatalogAnimeByExternalId,
  getTursoHomeHeroCatalogCandidates,
  getTursoHomePublicEpisodes,
  getTursoHomeRecentlyAdded,
  getTursoHomeTrendingCatalogCandidates,
  getTursoHomeTrendingCatalogCandidatesByIds,
  getTursoPaginatedPublicEpisodes,
  getTursoPublicCatalogAnimeOptions,
  getTursoPublicCatalogEpisodes,
  getTursoPublicVisibilityContext,
  getTursoPublishedEpisodes,
  listTursoEpisodeSources,
  listTursoPublicCatalogAnimes,
  queryTursoPublicVisibilityRows,
  resolveTursoEpisodeSource,
  searchTursoCatalogAnimes,
} from "@/lib/turso-catalog-read.server";

const openClients: Client[] = [];

const ORIGINAL_ENV = {
  HIKARI_CATALOG_READ_SOURCE: process.env.HIKARI_CATALOG_READ_SOURCE,
  TURSO_SPLIT_MODE: process.env.TURSO_SPLIT_MODE,
  TURSO_CATALOG_PRIMARY_SPLIT_ENABLED: process.env.TURSO_CATALOG_PRIMARY_SPLIT_ENABLED,
  TURSO_EPISODES_SPLIT_ENABLED: process.env.TURSO_EPISODES_SPLIT_ENABLED,
  TURSO_PUBLIC_READ_SPLIT_ENABLED: process.env.TURSO_PUBLIC_READ_SPLIT_ENABLED,
  TURSO_CATALOG_DATABASE_URL: process.env.TURSO_CATALOG_DATABASE_URL,
  TURSO_CATALOG_AUTH_TOKEN: process.env.TURSO_CATALOG_AUTH_TOKEN,
  TURSO_CATALOG_PRIMARY_DATABASE_URL: process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL,
  TURSO_CATALOG_PRIMARY_AUTH_TOKEN: process.env.TURSO_CATALOG_PRIMARY_AUTH_TOKEN,
  TURSO_EPISODES_DATABASE_URL: process.env.TURSO_EPISODES_DATABASE_URL,
  TURSO_EPISODES_AUTH_TOKEN: process.env.TURSO_EPISODES_AUTH_TOKEN,
  TURSO_PUBLIC_READ_DATABASE_URL: process.env.TURSO_PUBLIC_READ_DATABASE_URL,
  TURSO_PUBLIC_READ_AUTH_TOKEN: process.env.TURSO_PUBLIC_READ_AUTH_TOKEN,
  TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
  TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
  DATABASE_URL: process.env.DATABASE_URL,
};

function restoreEnv(): void {
  const keys = [
    "HIKARI_CATALOG_READ_SOURCE",
    "TURSO_SPLIT_MODE",
    "TURSO_CATALOG_PRIMARY_SPLIT_ENABLED",
    "TURSO_EPISODES_SPLIT_ENABLED",
    "TURSO_PUBLIC_READ_SPLIT_ENABLED",
    "TURSO_CATALOG_DATABASE_URL",
    "TURSO_CATALOG_AUTH_TOKEN",
    "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
    "TURSO_EPISODES_DATABASE_URL",
    "TURSO_EPISODES_AUTH_TOKEN",
    "TURSO_PUBLIC_READ_DATABASE_URL",
    "TURSO_PUBLIC_READ_AUTH_TOKEN",
    "TURSO_DATABASE_URL",
    "TURSO_AUTH_TOKEN",
    "DATABASE_URL",
  ] as const;
  for (const key of keys) {
    const val = ORIGINAL_ENV[key];
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
}

function createMemoryClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openClients.push(client);
  return client;
}

function installGlobalTursoMemoryClient(client: Client): void {
  process.env.TURSO_CATALOG_DATABASE_URL = "https://unit-test.turso.io";
  process.env.TURSO_CATALOG_AUTH_TOKEN = "unit-test-token-not-real";
  const placeholder = getTursoCatalogClient();
  assert.ok(placeholder, "Expected placeholder Turso catalog singleton entry");
  const ref = globalThis as unknown as {
    __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoCatalogClientEntry__);
  ref.__hikariTursoCatalogClientEntry__.client = client;
}

function installGlobalTursoPrimaryMemoryClient(client: Client): void {
  process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL = "https://unit-primary.turso.io";
  process.env.TURSO_CATALOG_PRIMARY_AUTH_TOKEN = "unit-primary-token-not-real";
  const placeholder = getTursoCatalogPrimaryClient();
  assert.ok(placeholder, "Expected placeholder Turso primary singleton entry");
  const ref = globalThis as unknown as {
    __hikariTursoCatalogPrimaryClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoCatalogPrimaryClientEntry__);
  ref.__hikariTursoCatalogPrimaryClientEntry__.client = client;
}

function installGlobalTursoEpisodesMemoryClient(client: Client): void {
  process.env.TURSO_EPISODES_DATABASE_URL = "https://unit-episodes.turso.io";
  process.env.TURSO_EPISODES_AUTH_TOKEN = "unit-episodes-token-not-real";
  const placeholder = getTursoEpisodesClient();
  assert.ok(placeholder, "Expected placeholder Turso episodes singleton entry");
  const ref = globalThis as unknown as {
    __hikariTursoEpisodesClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoEpisodesClientEntry__);
  ref.__hikariTursoEpisodesClientEntry__.client = client;
}

function installGlobalTursoPublicReadMemoryClient(client: Client): void {
  process.env.TURSO_PUBLIC_READ_DATABASE_URL = "https://unit-public-read.turso.io";
  process.env.TURSO_PUBLIC_READ_AUTH_TOKEN = "unit-public-read-token-not-real";
  const placeholder = getTursoPublicReadClient();
  assert.ok(placeholder, "Expected placeholder Turso public-read singleton entry");
  const ref = globalThis as unknown as {
    __hikariTursoPublicReadClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoPublicReadClientEntry__);
  ref.__hikariTursoPublicReadClientEntry__.client = client;
}

class MockRedis implements RedisEvalClient {
  store = new Map<string, string>();
  deletedKeys: string[] = [];
  evalCalls = 0;

  private bumpGen(key: string): number {
    const next = (Number(this.store.get(key) ?? "0") || 0) + 1;
    this.store.set(key, String(next));
    return next;
  }

  async del(...keys: string[]): Promise<number> {
    let count = 0;
    for (const key of keys) {
      this.deletedKeys.push(key);
      if (this.store.delete(key)) count += 1;
    }
    return count;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    this.evalCalls += 1;
    const strArgs = (args ?? []).map((a) => String(a));

    if (
      script.includes('redis.call("GET", KEYS[1])') &&
      script.includes("out = { v")
    ) {
      const v = this.store.get(keys[0]) ?? null;
      const out: string[] = [v ? `:${v}` : ""];
      for (let i = 1; i < keys.length; i += 1) {
        out.push(`:${this.store.get(keys[i]) ?? "0"}`);
      }
      return out as TData;
    }

    if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
      for (let i = 1; i < keys.length; i += 1) {
        const curGen = this.store.get(keys[i]) ?? "0";
        if (curGen !== strArgs[i + 1]) return ["fenced"] as TData;
      }
      this.store.set(keys[0], strArgs[0]);
      return ["inserted"] as TData;
    }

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

    if (script.includes("local curGenInVal, curTsStr = string.match")) {
      const curGen = this.store.get(keys[1]) ?? "0";
      if (curGen !== strArgs[1]) return ["fenced"] as TData;
      this.store.set(keys[0], strArgs[0]);
      return ["inserted"] as TData;
    }

    if (
      script.includes("local newGen = redis.call") &&
      script.includes('redis.call("DEL", KEYS[2])')
    ) {
      const newGen = this.bumpGen(keys[0]);
      this.store.delete(keys[1]);
      return `:${newGen}` as TData;
    }

    if (script.includes("return nil") && script.includes('return ":" .. v')) {
      const v = this.store.get(keys[0]);
      return (v ? `:${v}` : null) as TData;
    }

    if (script.includes('tonumber(string.match(cur, "^v1|(%d+)|"))')) {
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
      const ownerToken = strArgs[0];
      if (this.store.get(lockKey) === ownerToken) {
        this.store.delete(lockKey);
        return ["released"] as TData;
      }
      return ["not_owner"] as TData;
    }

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

    if (script.trim() === 'return ":" .. tostring(redis.call("INCR", KEYS[1]))') {
      const next = this.bumpGen(keys[0]);
      return `:${next}` as TData;
    }

    throw new Error(`Unsupported Lua script in MockRedis: ${script.slice(0, 80)}`);
  }
}

function createCountingMockCoreSql(): { sql: Sql; getQueryCount: () => number } {
  let queries = 0;
  const sql = (async () => []) as unknown as Sql;
  sql.query = async () => {
    queries += 1;
    return [];
  };
  return { sql, getQueryCount: () => queries };
}

function createMockEpisodeRecentSql(): Sql {
  const sql = (async () => []) as unknown as Sql;
  sql.query = async () => [
    { id: "anime-frieren", showInRecent: 1 },
    { id: "anime-solo-dub", showInRecent: 1 },
  ];
  return sql;
}

function resetAllLocalCaches(): void {
  visibilityRedisCooldownState.cooldownUntil = 0;
  catalogIndexRedisCooldownState.cooldownUntil = 0;
  catalogSearchRedisCooldownState.cooldownUntil = 0;
  catalogEpisodesRedisCooldownState.cooldownUntil = 0;
  paginatedEpisodesRedisCooldownState.cooldownUntil = 0;
  invalidatePublicVisibilityCache();
  invalidateCatalogIndex();
  invalidateLocalCatalogSearchCache();
  invalidateCatalogEpisodesCache();
  invalidatePublicCatalogEpisodesLocalCache();
  invalidateHomeRecentlyAddedLocalCache();
  invalidateHomePublicEpisodesLocalCache();
}

async function seedRichPublicCatalog(client: Client): Promise<void> {
  await ensureTursoCatalogSchema({ clientOverride: client });
  const blockedAnilist = BLOCKED_ANILIST_IDS.values().next().value as number;

  // Animes:
  // 1. anime-frieren (public, JP, active, high popularity)
  // 2. anime-solo-dub (public, JP, dubbed, higher updatedAt for recency)
  // 3. anime-hidden (hidden = 1 -> excluded from public)
  // 4. anime-archived (archived_at != null -> excluded from public)
  // 5. anime-donghua (country_of_origin = 'CN' -> excluded from public)
  // 6. anime-blocked-id (anilistId in BLOCKED_ANILIST_IDS -> excluded from public)
  // 7. anime-dup-of-cn (duplicate_of_id pointing to anime-donghua -> excluded from public)
  const animes = [
    [
      "anime-frieren",
      "Frieren: Beyond Journey's End",
      154587,
      52991,
      46474,
      "Sousou no Frieren",
      "Frieren: Beyond Journey's End",
      "葬送のフリーレン",
      "https://cdn.example/frieren-cover.jpg",
      "https://cdn.example/frieren-banner.jpg",
      "Elf mage after the hero party.",
      "TV",
      "FINISHED",
      28,
      2023,
      "FALL",
      JSON.stringify(["Adventure", "Drama", "Fantasy"]),
      "ZEkwCGJ3o7M",
      "frieren beyond journey s end",
      "frieren beyond journey s end sousou no frieren elf mage",
      0,
      91,
      450000,
      1200,
      null,
      JSON.stringify([{ episode: 1, title: "The Journey's End" }]),
      "JP",
      null,
      "2026-01-01T00:00:00.000Z",
      "2026-01-10T00:00:00.000Z",
    ],
    [
      "anime-solo-dub",
      "Solo Leveling (Dublado)",
      151807,
      52299,
      46200,
      "Ore dake Level Up na Ken",
      "Solo Leveling",
      "俺だけレベルアップな件",
      "https://cdn.example/solo-cover.jpg",
      "https://cdn.example/solo-banner.jpg",
      "E-rank hunter awakens.",
      "TV",
      "FINISHED",
      12,
      2024,
      "WINTER",
      JSON.stringify(["Action", "Fantasy"]),
      null,
      "solo leveling dublado",
      "solo leveling ore dake level up na ken dublado",
      0,
      85,
      520000,
      2200,
      null,
      JSON.stringify([]),
      "JP",
      null,
      "2026-01-02T00:00:00.000Z",
      "2026-01-20T00:00:00.000Z",
    ],
    [
      "anime-hidden",
      "Hidden Secret Show",
      999001,
      null,
      null,
      "Hidden Secret",
      null,
      null,
      null,
      null,
      null,
      "TV",
      "RELEASING",
      12,
      2026,
      "WINTER",
      JSON.stringify(["Mystery"]),
      null,
      "hidden secret show",
      "hidden secret show",
      1,
      70,
      1000,
      10,
      null,
      "[]",
      "JP",
      null,
      "2026-01-01T00:00:00.000Z",
      "2026-01-25T00:00:00.000Z",
    ],
    [
      "anime-archived",
      "Archived Old Entry",
      999002,
      null,
      null,
      "Archived Old",
      null,
      null,
      null,
      null,
      null,
      "OVA",
      "FINISHED",
      2,
      2020,
      "SPRING",
      JSON.stringify(["Action"]),
      null,
      "archived old entry",
      "archived old entry",
      0,
      60,
      500,
      0,
      "2026-01-05T00:00:00.000Z",
      "[]",
      "JP",
      null,
      "2026-01-01T00:00:00.000Z",
      "2026-01-05T00:00:00.000Z",
    ],
    [
      "anime-donghua",
      "Donghua Masked Series",
      999003,
      null,
      null,
      "Donghua CN",
      null,
      null,
      null,
      null,
      null,
      "ONA",
      "RELEASING",
      24,
      2025,
      "SUMMER",
      JSON.stringify(["Action"]),
      null,
      "donghua masked series",
      "donghua masked series",
      0,
      78,
      20000,
      100,
      null,
      "[]",
      "CN",
      null,
      "2026-01-01T00:00:00.000Z",
      "2026-01-24T00:00:00.000Z",
    ],
    [
      "anime-blocked-id",
      "Blocked Policy Anime",
      blockedAnilist,
      null,
      null,
      "Blocked Policy",
      null,
      null,
      null,
      null,
      null,
      "TV",
      "FINISHED",
      12,
      2024,
      "FALL",
      JSON.stringify(["Action"]),
      null,
      "blocked policy anime",
      "blocked policy anime",
      0,
      50,
      9000,
      5,
      null,
      "[]",
      "JP",
      null,
      "2026-01-01T00:00:00.000Z",
      "2026-01-23T00:00:00.000Z",
    ],
    [
      "anime-dup-of-cn",
      "Duplicate Of Donghua",
      999004,
      null,
      null,
      "Dup Of CN",
      null,
      null,
      null,
      null,
      null,
      "ONA",
      "RELEASING",
      12,
      2025,
      "SUMMER",
      JSON.stringify(["Action"]),
      null,
      "duplicate of donghua",
      "duplicate of donghua",
      0,
      65,
      8000,
      2,
      null,
      "[]",
      "JP",
      "anime-donghua",
      "2026-01-01T00:00:00.000Z",
      "2026-01-22T00:00:00.000Z",
    ],
  ];

  for (const a of animes) {
    await client.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "malId", "kitsuId",
        "titleRomaji", "titleEnglish", "titleNative", "cover", "banner",
        "synopsis", "format", "status", "episodesCount", "year", "season",
        "genres", "trailerId", "title_norm", "search_blob", "hidden",
        "score", "popularity", "trending", "archived_at", "episode_history",
        "country_of_origin", "duplicate_of_id", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: a,
    });
  }

  // Seasons (explicit non-zero position ordering to test position ASC, number ASC)
  const seasons = [
    ["anime-frieren", 2, "Arco dos Exames", 20],
    ["anime-frieren", 1, "Jornada Inicial", 10],
    ["anime-solo-dub", 1, "Temporada 1 (Dublado)", 0],
    ["anime-hidden", 1, "Hidden S1", 0],
    ["anime-donghua", 1, "Donghua S1", 0],
  ];
  for (const s of seasons) {
    await client.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES (?, ?, ?, ?)`,
      args: s,
    });
  }

  // Episodes:
  // - frieren: ep 1 (published=1, position S1), ep 2 (published=1), ep 3 (published=0 DRAFT -> NEVER exposed publicly), ep 4 (season 2 published=1)
  // - solo-dub: ep 1, ep 2, ep 3 (all published=1 -> home picks first=1 & last=3 for dub group)
  // - hidden & donghua: published=1 episodes (MUST be filtered out on all public endpoints!)
  const episodes = [
    [
      "ep-frieren-1",
      "anime-frieren",
      1,
      1,
      "The Journey's End",
      "https://cdn.example/f1.jpg",
      "24m",
      "First episode",
      "https://stream.example/frieren-1.m3u8",
      null,
      null,
      null,
      null,
      null,
      "sub",
      85,
      175,
      0,
      0,
      0,
      1,
      "2026-01-10T10:00:00.000Z",
      "2026-01-10T10:00:00.000Z",
      "2026-01-10T10:00:00.000Z",
    ],
    [
      "ep-frieren-2",
      "anime-frieren",
      1,
      2,
      "It Didn't Have to Be Magic",
      "https://cdn.example/f2.jpg",
      "24m",
      "Second episode",
      "https://stream.example/frieren-2.m3u8",
      null,
      null,
      null,
      null,
      null,
      "sub",
      null,
      null,
      1,
      0,
      0,
      1,
      "2026-01-11T10:00:00.000Z",
      "2026-01-11T10:00:00.000Z",
      "2026-01-11T10:00:00.000Z",
    ],
    [
      "ep-frieren-3-draft",
      "anime-frieren",
      1,
      3,
      "UNPUBLISHED DRAFT EPISODE",
      null,
      "24m",
      "Should never leak publicly",
      "https://stream.example/frieren-draft.m3u8",
      null,
      null,
      null,
      null,
      null,
      "sub",
      null,
      null,
      0,
      0,
      0,
      0,
      null,
      "2026-01-12T10:00:00.000Z",
      "2026-01-12T10:00:00.000Z",
    ],
    [
      "ep-frieren-s2-1",
      "anime-frieren",
      2,
      1,
      "First-Class Mage Exam",
      null,
      "24m",
      "Season 2 premiere",
      null,
      null,
      null,
      null,
      null,
      "hp-frieren-s2-1",
      "sub",
      null,
      null,
      0,
      1,
      0,
      1,
      "2026-01-15T10:00:00.000Z",
      "2026-01-15T10:00:00.000Z",
      "2026-01-15T10:00:00.000Z",
    ],
    [
      "ep-solo-1",
      "anime-solo-dub",
      1,
      1,
      "I'm Used to It (Dublado)",
      "https://cdn.example/s1.jpg",
      "24m",
      "Solo ep 1",
      "https://stream.example/solo-1.m3u8",
      null,
      null,
      null,
      null,
      null,
      "dub",
      null,
      null,
      0,
      0,
      0,
      1,
      "2026-01-18T10:00:00.000Z",
      "2026-01-18T10:00:00.000Z",
      "2026-01-18T10:00:00.000Z",
    ],
    [
      "ep-solo-2",
      "anime-solo-dub",
      1,
      2,
      "If I Had One More Chance (Dublado)",
      "https://cdn.example/s2.jpg",
      "24m",
      "Solo ep 2",
      "https://stream.example/solo-2.m3u8",
      null,
      null,
      null,
      null,
      null,
      "dub",
      null,
      null,
      0,
      0,
      0,
      1,
      "2026-01-19T10:00:00.000Z",
      "2026-01-19T10:00:00.000Z",
      "2026-01-19T10:00:00.000Z",
    ],
    [
      "ep-solo-3",
      "anime-solo-dub",
      1,
      3,
      "It's Like a Game (Dublado)",
      "https://cdn.example/s3.jpg",
      "24m",
      "Solo ep 3",
      "https://stream.example/solo-3.m3u8",
      null,
      null,
      null,
      null,
      null,
      "dub",
      null,
      null,
      0,
      0,
      1,
      1,
      "2026-01-20T10:00:00.000Z",
      "2026-01-20T10:00:00.000Z",
      "2026-01-20T10:00:00.000Z",
    ],
    [
      "ep-hidden-1",
      "anime-hidden",
      1,
      1,
      "Hidden Ep 1",
      null,
      "24m",
      null,
      "https://stream.example/hidden-1.m3u8",
      null,
      null,
      null,
      null,
      null,
      "sub",
      null,
      null,
      0,
      0,
      0,
      1,
      "2026-01-25T10:00:00.000Z",
      "2026-01-25T10:00:00.000Z",
      "2026-01-25T10:00:00.000Z",
    ],
    [
      "ep-donghua-1",
      "anime-donghua",
      1,
      1,
      "Donghua Ep 1",
      null,
      "24m",
      null,
      "https://stream.example/donghua-1.m3u8",
      null,
      null,
      null,
      null,
      null,
      "sub",
      null,
      null,
      0,
      0,
      0,
      1,
      "2026-01-24T10:00:00.000Z",
      "2026-01-24T10:00:00.000Z",
      "2026-01-24T10:00:00.000Z",
    ],
  ];

  for (const e of episodes) {
    await client.execute({
      sql: `INSERT INTO "catalog_episode" (
        "id", "animeId", "seasonNumber", "number", "title", "thumbnail",
        "duration", "synopsis", "videoUrl", "videoUrl2", "videoUrl3",
        "videoUrl4", "videoUrl5", "hikari_player_episode_id", "audio",
        "opening_start_seconds", "opening_end_seconds",
        "badge_lancamento", "badge_novo", "badge_final",
        "published", "publishedAt", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: e,
    });
  }

  // Multi-hop alias chain: alias-old-1 -> alias-mid-2 -> anime-frieren
  // Also blocked donghua alias: alias-donghua-old -> anime-donghua
  await client.execute({
    sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id", "title_norm")
          VALUES (?, ?, ?, ?)`,
    args: ["alias-old-1", "alias-mid-2", 154587, "frieren beyond journey s end"],
  });
  await client.execute({
    sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id", "title_norm")
          VALUES (?, ?, ?, ?)`,
    args: ["alias-mid-2", "anime-frieren", 154587, "frieren beyond journey s end"],
  });
  await client.execute({
    sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id", "title_norm")
          VALUES (?, ?, ?, ?)`,
    args: ["alias-donghua-old", "anime-donghua", 999003, "donghua masked series"],
  });

  // Search aliases (`anime_alias`)
  await client.execute({
    sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
    args: ["anime-frieren", "Maga Elfa Lendária", "maga elfa lendaria"],
  });
  await client.execute({
    sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
    args: ["anime-solo-dub", "Caçador Rank S", "cacador rank s"],
  });

  // Episode sources (both direct provider and anitube22 + broken source filtered out)
  await client.execute({
    sql: `INSERT INTO "episode_sources" (
      "id", "episode_id", "provider", "external_id", "lang", "quality",
      "priority", "status", "name_path", "url_path", "img_url", "page_url", "direct_url"
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "src-frieren-1-broken",
      "ep-frieren-1",
      "anitube22",
      "999",
      "sub",
      "720p",
      0,
      "broken",
      "frieren",
      "ep01",
      "thumb.jpg",
      null,
      null,
    ],
  });
  await client.execute({
    sql: `INSERT INTO "episode_sources" (
      "id", "episode_id", "provider", "external_id", "lang", "quality",
      "priority", "status", "name_path", "url_path", "img_url", "page_url", "direct_url"
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "src-frieren-1-anitube",
      "ep-frieren-1",
      "anitube22",
      "12345",
      "sub",
      "1080p",
      1,
      "active",
      "sousou-no-frieren",
      "ep-01-hd",
      "https://cdn.example/frieren-thumb.jpg",
      null,
      null,
    ],
  });
  await client.execute({
    sql: `INSERT INTO "episode_sources" (
      "id", "episode_id", "provider", "external_id", "lang", "quality",
      "priority", "status", "name_path", "url_path", "img_url", "page_url", "direct_url"
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      "src-solo-1-direct",
      "ep-solo-1",
      "custom-hls",
      "solo-ep1",
      "dub",
      "1080p",
      1,
      "active",
      null,
      null,
      null,
      "https://player.example/solo-1",
      "https://cdn.example/solo-1/master.m3u8",
    ],
  });
}

beforeEach(() => {
  resetTursoCatalogClientForTests();
  resetTursoCatalogPrimaryClientForTests();
  resetTursoEpisodesClientForTests();
  resetTursoPublicReadClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  resetAllLocalCaches();
});

afterEach(() => {
  restoreEnv();
  resetTursoCatalogClientForTests();
  resetTursoCatalogPrimaryClientForTests();
  resetTursoEpisodesClientForTests();
  resetTursoPublicReadClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  resetAllLocalCaches();
  while (openClients.length > 0) {
    const c = openClients.pop();
    try {
      c?.close();
    } catch {
      // ignore close failures in tests
    }
  }
});

test("1. Default HIKARI_CATALOG_READ_SOURCE remains 'neon' and disables Turso read flag", () => {
  delete process.env.HIKARI_CATALOG_READ_SOURCE;
  assert.equal(getConfiguredCatalogReadSource(), "neon");
  assert.equal(isTursoCatalogReadEnabled(), false);
  assert.equal(getActiveRedisCatalogSource(), "neon");

  assert.equal(getConfiguredCatalogReadSource({ HIKARI_CATALOG_READ_SOURCE: "" }), "neon");
  assert.equal(
    getConfiguredCatalogReadSource({ HIKARI_CATALOG_READ_SOURCE: "neon" }),
    "neon",
  );
  assert.equal(
    getConfiguredCatalogReadSource({ HIKARI_CATALOG_READ_SOURCE: "TURSO" }),
    "turso",
  );
  assert.equal(
    isTursoCatalogReadEnabled({ HIKARI_CATALOG_READ_SOURCE: "turso" }),
    true,
  );
  // Safe sync validator when neon is selected
  assertTursoCatalogReadReady({ HIKARI_CATALOG_READ_SOURCE: "neon" });
});

test("2. Missing credentials when Turso is active throws CONFIG_ERROR with zero Neon fallback", async () => {
  delete process.env.TURSO_CATALOG_DATABASE_URL;
  delete process.env.TURSO_CATALOG_AUTH_TOKEN;

  assert.throws(
    () =>
      assertTursoCatalogReadReady({
        HIKARI_CATALOG_READ_SOURCE: "turso",
      }),
    (err: unknown) => err instanceof TursoError && err.code === "CONFIG_ERROR",
  );

  const readiness = await verifyTursoCatalogReadiness({
    envOverride: { HIKARI_CATALOG_READ_SOURCE: "turso" },
    bypassCache: true,
  });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.configured, false);
  assert.equal(readiness.errorCode, "CONFIG_ERROR");

  await assert.rejects(
    assertTursoCatalogSchemaAndReady({
      envOverride: { HIKARI_CATALOG_READ_SOURCE: "turso" },
      bypassCache: true,
    }),
    (err: unknown) => err instanceof TursoError && err.code === "CONFIG_ERROR",
  );
});

test("3. Turso query/ping timeout or connection error fails explicitly without caching failure", async () => {
  const failingClient = {
    protocol: "http",
    closed: false,
    close: () => {},
    execute: async () => {
      throw new Error("ECONNREFUSED turso edge");
    },
  } as unknown as Client;

  const slowClient = {
    protocol: "http",
    closed: false,
    close: () => {},
    execute: async () => {
      await new Promise((r) => setTimeout(r, 120));
      return {
        columns: ["ok"],
        columnTypes: ["INTEGER"],
        rows: [{ ok: 1 }],
        rowsAffected: 0,
        lastInsertRowid: undefined,
        toJSON: () => ({}),
      } as unknown as ResultSet;
    },
  } as unknown as Client;

  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const connFail = await verifyTursoCatalogReadiness({
      clientOverride: failingClient,
      envOverride: { HIKARI_CATALOG_READ_SOURCE: "turso" },
    });
    assert.equal(connFail.ready, false);
    assert.equal(connFail.reachable, false);

    const timeoutFail = await verifyTursoCatalogReadiness({
      clientOverride: slowClient,
      envOverride: { HIKARI_CATALOG_READ_SOURCE: "turso" },
      timeoutMs: 25,
    });
    assert.equal(timeoutFail.ready, false);
    assert.equal(timeoutFail.errorCode, "timeout");

    // Verify failure is never memoized by recovering immediately via global singleton
    process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
    installGlobalTursoMemoryClient(failingClient);
    await assert.rejects(
      verifyTursoCatalogReadiness().then((r) => {
        if (!r.ready) throw new Error(r.errorCode);
      }),
    );

    const healthyClient = createMemoryClient();
    await ensureTursoCatalogSchema({ clientOverride: healthyClient });
    installGlobalTursoMemoryClient(healthyClient);

    const recovered = await verifyTursoCatalogReadiness();
    assert.equal(recovered.ready, true);
    assert.equal(recovered.schemaValid, true);
  } finally {
    console.warn = origWarn;
  }
});

test("4. Missing required table causes Turso readiness check to fail explicitly", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  await client.execute(`DROP TABLE "catalog_episode"`);

  const readiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    envOverride: { HIKARI_CATALOG_READ_SOURCE: "turso" },
  });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.reachable, true);
  assert.equal(readiness.schemaValid, false);
  assert.equal(readiness.errorCode, "SCHEMA_NOT_READY");
  assert.ok(readiness.missingTables.includes("catalog_episode"));

  await assert.rejects(
    listTursoPublicCatalogAnimes({}, { clientOverride: client }),
    (err: unknown) => err instanceof TursoError && err.code === "CONFIG_ERROR",
  );
});

test("5. Incompatible _turso_migrations version fails readiness check", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });

  // Remover >= v4 mantém schema v3: válido no modo legacy, incompatível no modo fts5_hybrid
  await client.execute(
    `DELETE FROM "_turso_migrations" WHERE "version" >= ?`,
    [4],
  );

  const legacyV3Readiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    envOverride: { HIKARI_CATALOG_READ_SOURCE: "turso" },
  });
  assert.equal(legacyV3Readiness.ready, true);
  assert.equal(legacyV3Readiness.schemaValid, true);
  assert.equal(legacyV3Readiness.currentVersion, 3);

  const hybridV3Readiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    envOverride: {
      HIKARI_CATALOG_READ_SOURCE: "turso",
      HIKARI_TURSO_SEARCH_MODE: "fts5_hybrid",
    },
  });
  assert.equal(hybridV3Readiness.ready, false);
  assert.equal(hybridV3Readiness.schemaValid, false);
  assert.ok(hybridV3Readiness.currentVersion < LATEST_TURSO_CATALOG_SCHEMA_VERSION);
  assert.equal(hybridV3Readiness.errorCode, "SCHEMA_NOT_READY");

  // Remover v3 (deixando v2) reprova também no modo legacy
  await client.execute(
    `DELETE FROM "_turso_migrations" WHERE "version" >= ?`,
    [3],
  );
  const legacyV2Readiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    envOverride: { HIKARI_CATALOG_READ_SOURCE: "turso" },
  });
  assert.equal(legacyV2Readiness.ready, false);
  assert.equal(legacyV2Readiness.schemaValid, false);
  assert.ok(legacyV2Readiness.currentVersion < 3);
  assert.equal(legacyV2Readiness.errorCode, "SCHEMA_NOT_READY");
});

test("6. Public anime list applies deterministic ordering, max pageSize=100 cap, and visibility exclusions", async () => {
  const client = createMemoryClient();
  await seedRichPublicCatalog(client);

  const page1 = await listTursoPublicCatalogAnimes(
    { page: 1, pageSize: 500 }, // clamped to 100
    { clientOverride: client },
  );
  assert.equal(page1.pageSize, TURSO_READ_MAX_PAGE_SIZE);
  assert.equal(page1.items.length, 2);
  // Ordered by popularity DESC -> solo-dub (520000) then frieren (450000)
  assert.deepEqual(
    page1.items.map((a) => a.id),
    ["anime-solo-dub", "anime-frieren"],
  );
  assert.equal(page1.items[0].isDubbed, true);
  assert.equal(page1.items[0].hasEpisode, true);

  const paged = await listTursoPublicCatalogAnimes(
    { page: 2, pageSize: 1 },
    { clientOverride: client },
  );
  assert.equal(paged.totalCount, 2);
  assert.equal(paged.totalPages, 2);
  assert.equal(paged.items.length, 1);
  assert.equal(paged.items[0].id, "anime-frieren");

  const byGenre = await listTursoPublicCatalogAnimes(
    { genre: "Drama" },
    { clientOverride: client },
  );
  assert.deepEqual(
    byGenre.items.map((a) => a.id),
    ["anime-frieren"],
  );
});

test("7. Anime detail resolves canonical id, external IDs, and multi-hop alias chains", async () => {
  const client = createMemoryClient();
  await seedRichPublicCatalog(client);

  const direct = await buildTursoLocalAnimeById("anime-frieren", {
    clientOverride: client,
  });
  assert.ok(direct);
  assert.equal(direct.id, "anime-frieren");
  assert.equal(direct.anilistId, 154587);

  const viaMultiHopAlias = await buildTursoLocalAnimeById("alias-old-1", {
    clientOverride: client,
  });
  assert.ok(viaMultiHopAlias);
  assert.equal(viaMultiHopAlias.id, "anime-frieren");
  assert.equal(viaMultiHopAlias.resolvedFromAliasId, "alias-old-1");
  assert.ok(viaMultiHopAlias.resolvedAliasIds?.includes("alias-mid-2"));

  const viaExternal = await getTursoCatalogAnimeByExternalId(
    { kitsuId: 46200 },
    { clientOverride: client },
  );
  assert.ok(viaExternal);
  assert.equal(viaExternal.id, "anime-solo-dub");

  // Blocked alias still resolves to blocked -> null publicly
  const blockedViaAlias = await buildTursoLocalAnimeById("alias-donghua-old", {
    clientOverride: client,
  });
  assert.equal(blockedViaAlias, null);
});

test("8. Seasons ordered by position ASC, number ASC and episodes strictly limited to published = 1", async () => {
  const client = createMemoryClient();
  await seedRichPublicCatalog(client);

  const seasons = await getTursoAnimeSeasons("anime-frieren", {
    clientOverride: client,
  });
  assert.deepEqual(
    seasons.map((s) => s.number),
    [1, 2],
  );
  assert.equal(seasons[0].title, "Jornada Inicial");

  const eps = await getTursoPublishedEpisodes("anime-frieren", {
    clientOverride: client,
  });
  assert.equal(eps.episodes.length, 3);
  assert.ok(eps.episodes.every((ep) => ep.published === true));
  assert.ok(
    !eps.episodes.some((ep) => ep.id === "ep-frieren-3-draft"),
    "Unpublished episode MUST never appear in public adapter",
  );

  // includeUnpublished MUST be rejected by public Turso adapter
  await assert.rejects(
    getTursoPublishedEpisodes("anime-frieren", {
      clientOverride: client,
      includeUnpublished: true,
    }),
    (err: unknown) => err instanceof TursoError && err.code === "CONFIG_ERROR",
  );

  // Detail seasons also exclude draft episodes
  const detail = await buildTursoLocalAnimeById("anime-frieren", {
    clientOverride: client,
  });
  assert.ok(detail);
  assert.deepEqual(
    detail.seasons[0].episodes.map((e) => e.id),
    ["ep-frieren-1", "ep-frieren-2"],
  );
});

test("9. Public search supports title_norm, search_blob, anime_alias.alias_norm and clamps limit <= 50", async () => {
  const client = createMemoryClient();
  await seedRichPublicCatalog(client);

  const byAlias = await searchTursoCatalogAnimes("maga elfa", 200, {
    clientOverride: client,
  });
  assert.equal(byAlias.length, 1);
  assert.equal(byAlias[0].id, "anime-frieren");

  const byBlob = await searchTursoCatalogAnimes("ore dake", 25, {
    clientOverride: client,
  });
  assert.equal(byBlob.length, 1);
  assert.equal(byBlob[0].id, "anime-solo-dub");

  // Hidden / donghua / blocked never appear in search
  const hiddenSearch = await searchTursoCatalogAnimes("Hidden Secret", 10, {
    clientOverride: client,
  });
  assert.equal(hiddenSearch.length, 0);

  const donghuaSearch = await searchTursoCatalogAnimes("Donghua", 10, {
    clientOverride: client,
  });
  assert.equal(donghuaSearch.length, 0);

  // Check limit clamping across >50 records
  const extraClient = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: extraClient });
  for (let i = 0; i < 65; i += 1) {
    await extraClient.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
      ) VALUES (?, ?, ?, ?, 0, 'JP', '[]')`,
      args: [`bulk-${i}`, `Bulk Anime ${i}`, `bulk anime ${i}`, `bulk anime ${i}`],
    });
  }
  const bulkResults = await searchTursoCatalogAnimes("bulk anime", 999, {
    clientOverride: extraClient,
  });
  assert.equal(bulkResults.length, TURSO_READ_MAX_SEARCH_LIMIT);
});

test("10. Public visibility excludes hidden, archived, CN, BLOCKED_ANILIST_IDS, and duplicate_of_id->CN", async () => {
  const client = createMemoryClient();
  await seedRichPublicCatalog(client);

  const visCtx = await getTursoPublicVisibilityContext({
    clientOverride: client,
  });
  assert.ok(visCtx.blockedCatalogIds.has("anime-donghua"));
  assert.ok(visCtx.blockedCatalogIds.has("anime-dup-of-cn"));
  assert.ok(visCtx.blockedCatalogIds.has("anime-blocked-id"));
  assert.ok(visCtx.blockedCatalogIds.has("alias-donghua-old"));

  const allEpList = await getTursoPublicCatalogEpisodes({}, { clientOverride: client });
  const animeIdsInPublicEps = new Set(allEpList.episodes.map((e) => e.animeId));
  assert.deepEqual([...animeIdsInPublicEps].sort(), [
    "anime-frieren",
    "anime-solo-dub",
  ]);

  const optionsList = await getTursoPublicCatalogAnimeOptions({
    clientOverride: client,
  });
  assert.deepEqual(
    optionsList.map((o) => o.id).sort(),
    ["anime-frieren", "anime-solo-dub"],
  );

  const paginatedDirect = await getTursoPaginatedPublicEpisodes(
    { page: 1, pageSize: 250 },
    { clientOverride: client },
  );
  assert.equal(paginatedDirect.status, "success");
  assert.equal(paginatedDirect.pageSize, TURSO_READ_MAX_PAGE_SIZE);
  assert.ok(
    paginatedDirect.episodes.every(
      (ep) => ep.animeId === "anime-frieren" || ep.animeId === "anime-solo-dub",
    ),
  );
});

test("11. SQLite/libSQL values (0/1 ints, JSON strings, timestamps) normalize to expected TypeScript types", async () => {
  const client = createMemoryClient();
  await seedRichPublicCatalog(client);

  const detail = await buildTursoLocalAnimeById("anime-frieren", {
    clientOverride: client,
  });
  assert.ok(detail);
  assert.equal(typeof detail.hasEpisode, "boolean");
  assert.equal(detail.hasEpisode, true);
  assert.equal(typeof detail.isDubbed, "boolean");
  assert.equal(detail.isDubbed, false);
  assert.ok(Array.isArray(detail.genres));
  assert.deepEqual(detail.genres, ["Adventure", "Drama", "Fantasy"]);
  assert.equal(typeof detail.anilistId, "number");

  const eps = await getTursoPublishedEpisodes("anime-frieren", {
    clientOverride: client,
  });
  const ep2 = eps.episodes.find((e) => e.id === "ep-frieren-2");
  assert.ok(ep2);
  assert.equal(ep2.published, true);
  assert.equal(ep2.badgeLancamento, true);
  assert.equal(ep2.badgeNovo, false);
  assert.equal(typeof ep2.published, "boolean");
});

test("12. Zero exposure of manual_fields, authorId, or user_* private tables in code or returned shapes", async () => {
  const adapterSource = readFileSync(
    join(process.cwd(), "src", "lib", "turso-catalog-read.server.ts"),
    "utf8",
  );
  // Ensure no SQL queries or identifiers reference private tables or private columns
  assert.ok(!/(?:FROM|JOIN)\s+"?user_/i.test(adapterSource));
  assert.ok(
    !/"(manual_fields|authorId|user_anime_tracking|user_custom_list_item|user_favorite)"/i.test(
      adapterSource,
    ),
  );
  assert.ok(!/\bDATABASE_URL\b/.test(adapterSource));
  assert.ok(!adapterSource.includes("@/lib/db"));

  const client = createMemoryClient();
  await seedRichPublicCatalog(client);
  const detail = await buildTursoLocalAnimeById("anime-frieren", {
    clientOverride: client,
  });
  const serialized = JSON.stringify(detail);
  assert.ok(!serialized.includes("manual_fields"));
  assert.ok(!serialized.includes("authorId"));
});

test("13. Parameterized queries safely handle SQL injection attempts and LIKE wildcards", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  await client.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES (?, ?, ?, ?, 0, 'JP', '[]')`,
    args: ["anime-pct", "100% Girl_Test", "100% girl_test", "100% girl_test"],
  });
  await client.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES (?, ?, ?, ?, 0, 'JP', '[]')`,
    args: ["anime-plain", "1000 Nights", "1000 nights", "1000 nights"],
  });

  // SQLi attempt returns nothing and never drops/corrupts table
  const sqli = await searchTursoCatalogAnimes("' OR 1=1 --", 10, {
    clientOverride: client,
  });
  assert.equal(sqli.length, 0);

  // Wildcard '%' must match literal '100%', NOT '1000'
  const literalPct = await searchTursoCatalogAnimes("100%", 10, {
    clientOverride: client,
  });
  assert.deepEqual(
    literalPct.map((a) => a.id),
    ["anime-pct"],
  );

  // Table still intact after SQLi
  const stillThere = await listTursoPublicCatalogAnimes({}, { clientOverride: client });
  assert.equal(stillThere.totalCount, 2);
});

test("14. Origin-scoped cache keys isolate Neon vs Turso in Redis and L1 RAM", async () => {
  assert.equal(
    resolveCatalogScopedRedisKey("hikari:catalog:index:v1", "neon"),
    "hikari:catalog:index:v1",
  );
  assert.equal(
    resolveCatalogScopedRedisKey("hikari:catalog:index:v1", "turso"),
    "hikari:catalog:index:v1:src:turso",
  );

  const client = createMemoryClient();
  await seedRichPublicCatalog(client);
  installGlobalTursoMemoryClient(client);
  const redis = new MockRedis();

  // Read under Turso
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  delete process.env.DATABASE_URL;

  const visTurso = await getServerPublicVisibilityContext(undefined, {
    redisOverride: redis,
  });
  assert.ok(visTurso.blockedCatalogIds.has("anime-donghua"));

  const indexTurso = await loadCatalogIndex({ redisOverride: redis });
  assert.ok(indexTurso?.byId.has("anime-frieren"));

  // Confirm keys stored under :src:turso, NOT modifying neon base keys
  const storedKeys = Array.from(redis.store.keys());
  assert.ok(storedKeys.some((k) => k.endsWith(":src:turso")));
  assert.ok(!redis.store.has("hikari:catalog:index:v1"));
  assert.ok(!redis.store.has("hikari:visibility:public:v1"));

  // Invalidating Turso scope bumps only Turso gen key
  await invalidatePublicVisibilityCacheAsync(redis, "turso");
  assert.ok(redis.store.has(resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, "turso")));
  assert.ok(!redis.store.has(PUBLIC_VISIBILITY_GEN_KEY));
  assert.ok(!redis.store.has(CATALOG_INDEX_GEN_KEY));
});

test("15. Failed Turso queries and status:'error' results are NEVER cached in L1 or Redis", async () => {
  const badClient = {
    protocol: "http",
    closed: false,
    close: () => {},
    execute: async () => {
      throw new Error("Simulated Turso outage");
    },
  } as unknown as Client;

  const origWarn = console.warn;
  console.warn = () => {};
  const redis = new MockRedis();
  try {
    process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
    delete process.env.DATABASE_URL;
    installGlobalTursoMemoryClient(badClient);

    const errRecent = await executeGetHomeRecentlyAdded({ redisOverride: redis });
    assert.equal(errRecent.status, "error");
    assert.equal(errRecent.items.length, 0);

    const errHomeEps = await executeGetHomePublicEpisodes({ redisOverride: redis });
    assert.equal(errHomeEps.status, "error");
    assert.equal(errHomeEps.episodes.length, 0);

    const errPaginated = await executeGetPaginatedPublicCatalogEpisodes({
      redisOverride: redis,
    });
    assert.equal(errPaginated.status, "error");
    assert.equal(errPaginated.episodes.length, 0);

    // Ensure no data entries (only possibly lock or nothing) were written for error results
    const nonLockValues = Array.from(redis.store.entries()).filter(
      ([k]) => !k.includes(":lock:"),
    );
    assert.equal(nonLockValues.length, 0, "Error responses must never be cached in Redis");

    // Now swap to healthy DB WITHOUT invalidating caches manually — proves L1 was NOT poisoned
    const goodClient = createMemoryClient();
    await seedRichPublicCatalog(goodClient);
    installGlobalTursoMemoryClient(goodClient);

    const episodeSql = createMockEpisodeRecentSql();
    const okRecent = await executeGetHomeRecentlyAdded({
      redisOverride: redis,
      episodeSqlOverride: episodeSql,
    });
    assert.equal(okRecent.status, "success");
    assert.ok(okRecent.items.length >= 2);

    const okHomeEps = await executeGetHomePublicEpisodes({ redisOverride: redis });
    assert.equal(okHomeEps.status, "success");
    assert.ok(okHomeEps.episodes.length >= 2);
  } finally {
    console.warn = origWarn;
  }
});

test("16. Home recently added, Home public episodes (dubbed + chronological), and episode_sources resolution work accurately", async () => {
  const client = createMemoryClient();
  await seedRichPublicCatalog(client);

  const recent = await getTursoHomeRecentlyAdded({ clientOverride: client });
  assert.equal(recent.status, "success");
  assert.deepEqual(
    recent.items.map((i) => i.id),
    ["anime-solo-dub", "anime-frieren"],
  );

  const homeEps = await getTursoHomePublicEpisodes({}, { clientOverride: client });
  assert.equal(homeEps.status, "success");
  const soloEps = homeEps.episodes.filter((e) => e.animeId === "anime-solo-dub");
  // Preserves only first (1) and last (3) published episodes of solo-dub group
  assert.deepEqual(
    soloEps.map((e) => e.number).sort((a, b) => a - b),
    [1, 3],
  );
  // Public exclusions honored
  assert.ok(!homeEps.episodes.some((e) => e.animeId === "anime-hidden"));
  assert.ok(!homeEps.episodes.some((e) => e.animeId === "anime-donghua"));

  // episode_sources: filters broken by default
  const frierenSources = await listTursoEpisodeSources(
    "ep-frieren-1",
    { includeBroken: false },
    { clientOverride: client },
  );
  assert.equal(frierenSources.length, 1);
  assert.equal(frierenSources[0].id, "src-frieren-1-anitube");
  assert.equal(frierenSources[0].provider, "anitube22");

  const resolvedAnitube = await resolveTursoEpisodeSource(
    "ep-frieren-1",
    null,
    { clientOverride: client },
  );
  assert.equal(resolvedAnitube.unavailable, false);
  assert.equal(resolvedAnitube.provider, "anitube22");
  assert.equal(resolvedAnitube.directUrl, null);
  assert.ok(resolvedAnitube.iframeUrl?.includes("playerricas.php"));

  const resolvedDirect = await resolveTursoEpisodeSource(
    "ep-solo-1",
    null,
    { clientOverride: client },
  );
  assert.equal(resolvedDirect.unavailable, false);
  assert.equal(resolvedDirect.directUrl, "https://cdn.example/solo-1/master.m3u8");
  assert.equal(resolvedDirect.iframeUrl, "https://player.example/solo-1");
});

test("17. End-to-end public wrapper orchestration uses Turso when active and observes the optional Core enrichment query", async () => {
  const client = createMemoryClient();
  await seedRichPublicCatalog(client);
  installGlobalTursoMemoryClient(client);

  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  delete process.env.DATABASE_URL; // Keep the test independent of external Neon credentials; Core enrichment is injected below.
  const redis = new MockRedis();

  const vis = await getServerPublicVisibilityContext(undefined, { redisOverride: redis });
  assert.ok(vis.blockedCatalogIds.has("anime-donghua"));

  const idx = await loadCatalogIndex({ redisOverride: redis });
  assert.ok(idx?.byId.has("anime-frieren"));

  const detail = await buildLocalAnimeFromDb("alias-old-1", { redisOverride: redis });
  assert.ok(detail);
  assert.equal(detail.id, "anime-frieren");

  const searchRes = await searchLocalCatalogAnime("maga elfa", 10, {
    redisOverride: redis,
  });
  assert.equal(searchRes.length, 1);
  assert.equal(searchRes[0].id, "anime-frieren");

  const coreSql = createCountingMockCoreSql();
  let coreProviderCalls = 0;
  const catEps = await executeGetCatalogEpisodes("anime-frieren", {
    redisOverride: redis,
    coreSqlOverride: async () => {
      coreProviderCalls += 1;
      return coreSql.sql;
    },
  });
  assert.equal(catEps.episodes.length, 3);
  assert.equal(coreProviderCalls, 1, "Expected the optional Core provider to be requested once");
  assert.equal(coreSql.getQueryCount(), 1, "Expected one complementary Core query");

  const pubEps = await executeGetPublicCatalogEpisodes({ redisOverride: redis });
  assert.equal(pubEps.status, "success");
  assert.ok(pubEps.episodes.some((e) => e.id === "ep-frieren-1"));

  const paged = await executeGetPaginatedPublicCatalogEpisodes({
    page: 1,
    pageSize: 10,
    q: "Frieren",
    redisOverride: redis,
  });
  assert.equal(paged.status, "success");
  assert.equal(paged.totalCount, 3);

  const optionsList = await executeGetPublicCatalogAnimeOptions({
    redisOverride: redis,
  });
  assert.equal(optionsList.length, 2);

  const recent = await executeGetHomeRecentlyAdded({
    redisOverride: redis,
    episodeSqlOverride: createMockEpisodeRecentSql(),
  });
  assert.equal(recent.status, "success");

  const homeEps = await executeGetHomePublicEpisodes({ redisOverride: redis });
  assert.equal(homeEps.status, "success");

  const listedSources = await listEpisodeSources("ep-frieren-1");
  assert.equal(listedSources.length, 1);

  const resolvedSource = await resolveEpisode("ep-solo-1");
  assert.equal(resolvedSource.unavailable, false);
  assert.equal(
    resolvedSource.directUrl,
    `/api/hls?u=${encodeURIComponent("https://cdn.example/solo-1/master.m3u8")}`,
  );

  // Invalidate cleanups work cleanly under turso scope
  await invalidateHomeRecentlyAddedCacheAsync({ redisOverride: redis, sourceScope: "turso" });
  await invalidateHomePublicEpisodesCacheAsync({ redisOverride: redis, sourceScope: "turso" });
});

test("18. Browser environment guard blocks server-only Turso read functions with SERVER_ONLY", async () => {
  const globalAny = globalThis as unknown as { window?: unknown };
  const hadWindow = "window" in globalAny;
  const previousWindow = globalAny.window;
  globalAny.window = {};
  try {
    assert.throws(
      () =>
        assertTursoCatalogReadReady({
          HIKARI_CATALOG_READ_SOURCE: "turso",
        }),
      (err: unknown) => err instanceof TursoError && err.code === "SERVER_ONLY",
    );

    const readiness = await verifyTursoCatalogReadiness({
      envOverride: { HIKARI_CATALOG_READ_SOURCE: "turso" },
    });
    assert.equal(readiness.ready, false);
    assert.equal(readiness.errorCode, "SERVER_ONLY");

    await assert.rejects(
      assertTursoCatalogReadAdapterReady(),
      (err: unknown) => err instanceof TursoError && err.code === "SERVER_ONLY",
    );

    await assert.rejects(
      listTursoPublicCatalogAnimes(),
      (err: unknown) => err instanceof TursoError && err.code === "SERVER_ONLY",
    );
  } finally {
    if (hadWindow) {
      globalAny.window = previousWindow;
    } else {
      delete globalAny.window;
    }
  }
});

interface SpyQueryRecord {
  sql: string;
  rowCount: number;
}

function wrapClientWithQuerySpy(inner: Client): {
  client: Client;
  queries: SpyQueryRecord[];
  reset: () => void;
} {
  const queries: SpyQueryRecord[] = [];
  const isInternalReadinessProbe = (sql: string): boolean =>
    /\bFROM\s+"?sqlite_master"?\b/i.test(sql) ||
    /\bFROM\s+"?_turso_migrations"?\b/i.test(sql);
  const client = {
    protocol: inner.protocol,
    closed: inner.closed,
    close: () => inner.close(),
    execute: async (stmt: InStatement | string, args?: unknown[]) => {
      const sqlText = typeof stmt === "string" ? stmt : stmt.sql;
      const res =
        args !== undefined
          ? await (inner.execute as unknown as (s: unknown, a?: unknown[]) => Promise<ResultSet>)(
              stmt,
              args,
            )
          : await inner.execute(stmt as InStatement);
      if (!isInternalReadinessProbe(sqlText)) {
        queries.push({
          sql: sqlText,
          rowCount: Array.isArray(res.rows) ? res.rows.length : 0,
        });
      }
      return res;
    },
    batch: inner.batch?.bind(inner),
  } as unknown as Client;
  return {
    client,
    queries,
    reset: () => {
      queries.length = 0;
    },
  };
}

test("19. Episode pagination runs in SQL (COUNT + LIMIT/OFFSET), avoids duplicates/skips across pages, and adjusts totalCount on lookahead drops", async () => {
  const rawClient = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: rawClient });
  const spy = wrapClientWithQuerySpy(rawClient);

  await rawClient.execute({
    sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "genres")
          VALUES (?, ?, ?, 0, 'JP', '[]')`,
    args: ["anime-p", "Paged Hero", 88001],
  });
  await rawClient.execute({
    sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "genres")
          VALUES (?, ?, ?, 0, 'CN', '[]')`,
    args: ["anime-p-cn", "Blocked CN Show", 88002],
  });

  // Insert 15 playable episodes + 1 YouTube-only (unplayable) + 1 CN + 1 edge-case malformed playerricas URL (passes SQL prefilter %.mp4% and drops in JS)
  for (let i = 1; i <= 15; i += 1) {
    const ts = `2026-02-${String(i).padStart(2, "0")}T12:00:00.000Z`;
    await rawClient.execute({
      sql: `INSERT INTO "catalog_episode" (
        "id", "animeId", "seasonNumber", "number", "title", "videoUrl", "videoUrl2",
        "hikari_player_episode_id", "published", "publishedAt", "createdAt", "updatedAt"
      ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      args: [
        `ep-p-${i}`,
        "anime-p",
        i,
        `Episode ${i}`,
        i === 2 ? "https://www.youtube.com/watch?v=dQw4w9WgXcQ" : `https://cdn.example/p-${i}.m3u8`,
        i === 2 ? `https://cdn.example/p-2-fallback.m3u8` : null,
        i === 3 ? "hp-paged-3" : null,
        ts,
        ts,
        ts,
      ],
    });
  }

  // Unplayable YouTube-only (excluded by SQL)
  await rawClient.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
          VALUES ('ep-p-yt', 'anime-p', 1, 99, 'Trailer', 'https://youtu.be/abc123', 1, '2026-02-20T12:00:00.000Z')`,
  });
  // CN episode (excluded by SQL)
  await rawClient.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
          VALUES ('ep-p-cn', 'anime-p-cn', 1, 1, 'CN Ep', 'https://cdn.example/cn.m3u8', 1, '2026-02-21T12:00:00.000Z')`,
  });
  // Edge-case malformed playerricas.php URL: passes SQL prefilter (%.mp4% + name= + url=) but fails strict JS parser (no numeric id) -> triggers bounded lookahead!
  await rawClient.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
          VALUES ('ep-p-edge', 'anime-p', 1, 100, 'Edge Malformed', 'https://anitube22.vip/playerricas.php?name=bad-slug&url=notanid.mp4', 1, '2026-02-15T18:00:00.000Z')`,
  });

  spy.reset();
  const page1 = await getTursoPaginatedPublicEpisodes(
    { page: 1, pageSize: 6 },
    { clientOverride: spy.client },
  );
  assert.equal(page1.status, "success");
  assert.equal(page1.episodes.length, 6);
  assert.equal(page1.totalCount, 15);
  assert.equal(page1.totalPages, 3);
  assert.ok(!page1.episodes.some((e) => e.id === "ep-p-yt" || e.id === "ep-p-cn" || e.id === "ep-p-edge"));

  const sqlTexts = spy.queries.map((q) => q.sql);
  assert.ok(sqlTexts.some((s) => /SELECT COUNT\(\*\)/i.test(s)));
  assert.ok(sqlTexts.some((s) => /LIMIT \? OFFSET \?/i.test(s)));
  // None of the queries returned all 18 rows
  assert.ok(spy.queries.every((q) => q.rowCount <= 6));

  const page2 = await getTursoPaginatedPublicEpisodes(
    { page: 2, pageSize: 6 },
    { clientOverride: spy.client },
  );
  const page3 = await getTursoPaginatedPublicEpisodes(
    { page: 3, pageSize: 6 },
    { clientOverride: spy.client },
  );
  assert.equal(page2.episodes.length, 6);
  assert.equal(page2.totalCount, 15);
  assert.equal(page2.totalPages, 3);
  assert.equal(page3.episodes.length, 3);
  assert.equal(page3.totalCount, 15);
  assert.equal(page3.totalPages, 3);

  const collectedIds = [
    ...page1.episodes.map((e) => e.id),
    ...page2.episodes.map((e) => e.id),
    ...page3.episodes.map((e) => e.id),
  ];
  assert.equal(collectedIds.length, 15);
  assert.equal(new Set(collectedIds).size, 15, "Must never duplicate or skip episodes across pages");
});

test("20. Home episodes CTE keeps only first and last published playable episodes per (canonicalGroup, season, dubbed), avoids substring false positives, and slices via LIMIT/OFFSET", async () => {
  const rawClient = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: rawClient });
  const spy = wrapClientWithQuerySpy(rawClient);

  await rawClient.execute({
    sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "genres")
          VALUES ('anime-dublin', 'Dublin Chronicles', 77001, 0, 'JP', '[]')`,
  });
  await rawClient.execute({
    sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "genres")
          VALUES ('anime-dublin-old', 'Dublin Chronicles Mirror', NULL, 0, 'JP', '[]')`,
  });
  await rawClient.execute({
    sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "genres")
          VALUES ('anime-subway', 'Subway Legends', 77002, 0, 'JP', '[]')`,
  });
  await rawClient.execute({
    sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "genres")
          VALUES ('anime-apothecary', 'Kusuriya no Hitorigoto', 195516, 0, 'JP', '[]')`,
  });
  // Alias linking old ID to the same Anilist canonical group as anime-dublin
  await rawClient.execute({
    sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id")
          VALUES ('anime-dublin-old', 'anime-dublin', 77001)`,
  });

  // 4 episodes for anime-dublin (S1, all sub despite "Dublin" containing "dub") + duplicate ep 4 via alias (older)
  for (let i = 1; i <= 4; i += 1) {
    const ts = `2026-03-0${i}T10:00:00.000Z`;
    await rawClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
            VALUES (?, ?, 1, ?, ?, ?, 1, ?, ?)`,
      args: [
        `ep-dublin-${i}`,
        i === 4 ? "anime-dublin-old" : "anime-dublin",
        i,
        `Dublin Night ${i}`,
        `https://cdn.example/dublin-${i}.m3u8`,
        ts,
        ts,
      ],
    });
  }
  await rawClient.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
          VALUES ('ep-dublin-4-older-dup', 'anime-dublin', 1, 4, 'Dublin Night 4 Dup', 'https://cdn.example/dublin-4-dup.m3u8', 1, '2026-03-01T08:00:00.000Z', '2026-03-01T08:00:00.000Z')`,
  });

  // anime-subway: ep 1 has valid dub source in episode_sources, ep 2 is plain sub -> separate dubbed vs sub groups
  await rawClient.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
          VALUES ('ep-subway-1', 'anime-subway', 1, 1, 'Subway Start', 'https://cdn.example/subway-1.m3u8', 1, '2026-03-10T10:00:00.000Z', '2026-03-10T10:00:00.000Z')`,
  });
  await rawClient.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
          VALUES ('ep-subway-2', 'anime-subway', 1, 2, 'Subway Return', 'https://cdn.example/subway-2.m3u8', 1, '2026-03-11T10:00:00.000Z', '2026-03-11T10:00:00.000Z')`,
  });
  await rawClient.execute({
    sql: `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "priority", "status", "direct_url")
          VALUES ('src-subway-1-dub', 'ep-subway-1', 'custom-hls', 'dub', 1, 'active', 'https://cdn.example/subway-1-dub.m3u8')`,
  });

  // The Apothecary Diaries: Eps 1..10 published with hikari_player_episode_id (Ep 10 with NULL publishedAt falling back to createdAt), Ep 11 draft (published=0)
  for (let i = 1; i <= 10; i += 1) {
    const padded = String(i).padStart(2, "0");
    const pubAt = i === 10 ? null : `2026-12-${padded}T12:00:00.000Z`;
    const createdAt = `2026-12-${padded}T12:00:00.000Z`;
    await rawClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "published", "publishedAt", "createdAt")
            VALUES (?, 'anime-apothecary', 1, ?, ?, ?, 1, ?, ?)`,
      args: [
        `ep-apo-${i}`,
        i,
        `Diário ${i}`,
        `hp_apo_${i}`,
        pubAt,
        createdAt,
      ],
    });
  }
  await rawClient.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "published", "publishedAt", "createdAt")
          VALUES ('ep-apo-11-draft', 'anime-apothecary', 1, 11, 'Rascunho 11', 'hp_apo_11_draft', 0, '2026-12-20T12:00:00.000Z', '2026-12-20T12:00:00.000Z')`,
  });

  spy.reset();
  const homeAll = await getTursoHomePublicEpisodes(
    { limit: 30, offset: 0 },
    { clientOverride: spy.client },
  );
  assert.equal(homeAll.status, "success");
  const ids = homeAll.episodes.map((e) => e.id);
  // Only first & last published episodes per (canonicalGroup, season, dubbed), alias dup & intermediates dropped, unpublished ep-apo-11-draft hidden
  assert.deepEqual(ids, [
    "ep-apo-10",
    "ep-apo-1",
    "ep-subway-2",
    "ep-subway-1",
    "ep-dublin-4",
    "ep-dublin-1",
  ]);
  assert.ok(spy.queries.some((q) => /ROW_NUMBER\(\)\s+OVER/i.test(q.sql) && /"rn_ep"\s*=\s*1/i.test(q.sql)));

  // Verify LIMIT/OFFSET slice
  const slice1 = await getTursoHomePublicEpisodes(
    { limit: 3, offset: 0 },
    { clientOverride: spy.client },
  );
  const slice2 = await getTursoHomePublicEpisodes(
    { limit: 3, offset: 3 },
    { clientOverride: spy.client },
  );
  assert.equal(slice1.episodes.length, 3);
  assert.equal(slice2.episodes.length, 3);
  assert.equal(
    new Set([...slice1.episodes, ...slice2.episodes].map((e) => e.id)).size,
    6,
  );
});

test("21. Anime options query uses EXISTS on catalog_episode without JOIN row multiplication", async () => {
  const rawClient = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: rawClient });
  const spy = wrapClientWithQuerySpy(rawClient);

  await rawClient.execute({
    sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "genres")
          VALUES ('opt-alpha', 'Alpha Show', 66001, 0, 'JP', '[]'),
                 ('opt-zulu', 'Zulu Show', 66002, 0, 'JP', '[]'),
                 ('opt-yt-only', 'Only YouTube', 66003, 0, 'JP', '[]'),
                 ('opt-cn', 'CN Hidden', 66004, 0, 'CN', '[]')`,
  });

  for (let i = 1; i <= 12; i += 1) {
    await rawClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published")
            VALUES (?, 'opt-alpha', 1, ?, 'Ep', 'https://cdn.example/a.m3u8', 1)`,
      args: [`opt-a-${i}`, i],
    });
  }
  await rawClient.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published")
          VALUES ('opt-z-1', 'opt-zulu', 1, 1, 'Ep', 'https://cdn.example/z.m3u8', 1),
                 ('opt-y-1', 'opt-yt-only', 1, 1, 'YT', 'https://www.youtube.com/watch?v=12345', 1),
                 ('opt-cn-1', 'opt-cn', 1, 1, 'CN', 'https://cdn.example/cn.m3u8', 1)`,
  });

  spy.reset();
  const opts = await getTursoPublicCatalogAnimeOptions({ clientOverride: spy.client });
  assert.deepEqual(
    opts.map((o) => o.id),
    ["opt-alpha", "opt-zulu"],
  );

  const mainQuery = spy.queries.find((q) => /FROM "catalog_anime"\s+a\b/i.test(q.sql));
  assert.ok(mainQuery);
  assert.ok(/EXISTS\s*\(/i.test(mainQuery.sql));
  assert.ok(!/JOIN\s+"catalog_episode"/i.test(mainQuery.sql));
  assert.equal(mainQuery.rowCount, 2, "SQLite returns exactly 1 row per eligible anime");
});

test("22. visCtx L1 & Redis L2 cache are reused across listEpisodeSources, resolveEpisode, and Turso readers without visibility table rescans", async () => {
  const rawClient = createMemoryClient();
  await seedRichPublicCatalog(rawClient);
  const spy = wrapClientWithQuerySpy(rawClient);
  installGlobalTursoMemoryClient(spy.client);
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  delete process.env.DATABASE_URL;
  const redis = new MockRedis();

  // Warm visibility cache (L1 + Redis L2)
  const warmed = await getServerPublicVisibilityContext(undefined, {
    redisOverride: redis,
    sourceOverride: "turso",
  });
  assert.ok(warmed.blockedCatalogIds.has("anime-donghua"));

  spy.reset();
  const sources1 = await listEpisodeSources("ep-frieren-1", {
    redisOverride: redis,
  });
  assert.equal(sources1.length, 1);

  const res1 = await resolveEpisode("ep-frieren-1", null, {
    redisOverride: redis,
  });
  assert.equal(res1.unavailable, false);
  assert.equal(res1.provider, "anitube22");

  // Clear L1 RAM visibility cache, keeping Redis L2 warm -> next call must read Redis L2, NOT scan Turso visibility tables
  invalidatePublicVisibilityCache();
  await listEpisodeSources("ep-frieren-1", {
    redisOverride: redis,
  });

  const paged = await getTursoPaginatedPublicEpisodes({ page: 1, pageSize: 10 });
  assert.equal(paged.status, "success");

  const visScanQueries = spy.queries.filter(
    (q) =>
      /FROM "catalog_anime" WHERE/i.test(q.sql) ||
      /FROM "catalog_anime_id_alias"/i.test(q.sql) ||
      (/FROM "catalog_anime"$/i.test(q.sql.trim()) && !/JOIN/i.test(q.sql)),
  );
  assert.equal(visScanQueries.length, 0, "Expected 0 standalone visibility scans when L1/Redis L2 is warm");
});

test("23. resolveEpisode under Turso enforces public eligibility, preserves anitube22 & /api/hls, uses Redis L2 cache, and releases lock in finally", async () => {
  const rawClient = createMemoryClient();
  await seedRichPublicCatalog(rawClient);
  installGlobalTursoMemoryClient(rawClient);
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  delete process.env.DATABASE_URL;

  const events: string[] = [];
  let cachedEntry: {
    directUrl: string | null;
    iframeUrl: string | null;
    provider: string;
    resolvedAt: string;
    pageUrl?: string | null;
  } | null = null;
  const fakeCache = {
    get: async (_epId: string, scope?: string) => {
      events.push(`get:${scope ?? "default"}`);
      return cachedEntry;
    },
    acquireLock: async (_epId: string, token: string, scope?: string) => {
      events.push(`lock:${scope ?? "default"}:${token ? "ok" : "empty"}`);
      return { acquired: true, generation: 7 };
    },
    releaseLock: async (_epId: string, _token: string, scope?: string) => {
      events.push(`unlock:${scope ?? "default"}`);
      return true;
    },
    setWithFence: async (
      _epId: string,
      value: NonNullable<typeof cachedEntry>,
      ttlSec: number,
      gen: number | null,
      scope?: string,
    ) => {
      events.push(`set:${scope ?? "default"}:ttl=${ttlSec}:gen=${gen}`);
      cachedEntry = value;
      return true;
    },
  };

  const visCtx: VisibilityIndexContext = {
    ...EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    blockedCatalogIds: new Set(["anime-donghua", "anime-hidden", "anime-archived"]),
  };

  // (a) Blocked / hidden / unpublished episodes fail BEFORE touching Redis or worker fetch
  let fetchCalled = 0;
  const countingFetch = (async () => {
    fetchCalled += 1;
    throw new Error("Should not fetch");
  }) as unknown as typeof fetch;

  for (const blockedEp of ["ep-hidden-1", "ep-donghua-1", "ep-frieren-3-draft"]) {
    const out = await resolveEpisode(blockedEp, null, {
      visCtx,
      clientOverride: rawClient,
      episodeSourceCache: fakeCache as never,
      fetchImpl: countingFetch,
    });
    assert.equal(out.unavailable, true);
  }
  assert.equal(events.length, 0, "Blocked/draft episodes must not touch Redis cache");
  assert.equal(fetchCalled, 0);

  // (b) anitube22 resolves immediately without Redis or worker
  const anitubeOut = await resolveEpisode("ep-frieren-1", null, {
    visCtx,
    clientOverride: rawClient,
    episodeSourceCache: fakeCache as never,
    fetchImpl: countingFetch,
  });
  assert.equal(anitubeOut.unavailable, false);
  assert.equal(anitubeOut.provider, "anitube22");
  assert.ok(anitubeOut.iframeUrl?.includes("playerricas.php"));
  assert.equal(anitubeOut.directUrl, null);
  assert.equal(events.length, 0);

  // (c) Worker resolution with expired/null resolved_at writes to Redis L2 in turso scope and releases lock
  const fixedNow = Date.UTC(2026, 5, 1, 12, 0, 0);
  const workerFetch = (async (input: RequestInfo | URL) => {
    const urlStr = String(input);
    assert.ok(urlStr.startsWith("https://hikari-hls.workers.dev/resolve?page_url="));
    return new Response(
      JSON.stringify({ directUrl: "https://fresh-cdn.example/video/index.m3u8" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;

  const resolvedWorker = await resolveEpisode("ep-solo-1", null, {
    visCtx,
    clientOverride: rawClient,
    episodeSourceCache: fakeCache as never,
    fetchImpl: workerFetch,
    nowMs: fixedNow,
  });
  assert.equal(resolvedWorker.unavailable, false);
  assert.equal(
    resolvedWorker.directUrl,
    `/api/hls?u=${encodeURIComponent("https://fresh-cdn.example/video/index.m3u8")}`,
  );
  assert.ok(events.includes("lock:turso:ok"));
  assert.ok(events.includes("unlock:turso"));
  assert.ok(events.some((e) => e.startsWith("set:turso:")));

  // Verify Turso direct_url was NOT overwritten (read-only guarantee)
  const dbCheck = await rawClient.execute({
    sql: `SELECT "direct_url", "resolved_at" FROM "episode_sources" WHERE "id" = 'src-solo-1-direct'`,
  });
  assert.equal(dbCheck.rows[0].direct_url, "https://cdn.example/solo-1/master.m3u8");
  assert.equal(dbCheck.rows[0].resolved_at, null);

  // (d) Subsequent call hits fresh Redis L2 cache without acquiring lock or calling worker
  events.length = 0;
  const cachedHit = await resolveEpisode("ep-solo-1", null, {
    visCtx,
    clientOverride: rawClient,
    episodeSourceCache: fakeCache as never,
    fetchImpl: countingFetch,
    nowMs: fixedNow + 60_000,
  });
  assert.equal(cachedHit.unavailable, false);
  assert.equal(
    cachedHit.directUrl,
    `/api/hls?u=${encodeURIComponent("https://fresh-cdn.example/video/index.m3u8")}`,
  );
  assert.deepEqual(events, ["get:turso"]);

  // (e) Worker failure STILL releases distributed lock in finally
  cachedEntry = null;
  events.length = 0;
  const failingFetch = (async () => {
    throw new Error("Worker 502");
  }) as unknown as typeof fetch;
  const fallbackOnFail = await resolveEpisode("ep-solo-1", null, {
    visCtx,
    clientOverride: rawClient,
    episodeSourceCache: fakeCache as never,
    fetchImpl: failingFetch,
    nowMs: fixedNow,
  });
  assert.equal(fallbackOnFail.unavailable, false);
  assert.ok(events.includes("lock:turso:ok"));
  assert.ok(events.includes("unlock:turso"));
});

test("24. listTursoPublicCatalogAnimes keeps totalCount and totalPages coherent with all visibility filters across pages", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  const blockedAnilist = BLOCKED_ANILIST_IDS.values().next().value as number;

  const seed = [
    ["vis-1", "Public 1", 1001, null, null, "JP", null, 500],
    ["vis-2", "Public 2", 1002, null, null, "JP", null, 400],
    ["vis-3", "Public 3", 1003, null, null, "JP", null, 300],
    ["vis-4", "Public 4", 1004, null, null, "JP", null, 200],
    ["vis-5", "Public 5", 1005, null, null, "JP", null, 100],
    ["blk-mal", "Blocked MAL", 1006, 888001, null, "JP", null, 999],
    ["blk-kitsu", "Blocked Kitsu", 1007, null, 777001, "JP", null, 998],
    ["blk-ani", "Blocked Anilist", blockedAnilist, null, null, "JP", null, 997],
    ["blk-cn", "Blocked CN", 1008, null, null, "CN", null, 996],
    ["blk-dup-cn", "Dup of CN", 1009, null, null, "JP", "blk-cn", 995],
    ["ANILIST-999111", "Upper Prefixed Blocked", 999111, null, null, "JP", null, 994],
  ] as const;

  for (const [id, title, ani, mal, kitsu, country, dupOf, pop] of seed) {
    await client.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "malId", "kitsuId", "hidden", "country_of_origin", "duplicate_of_id", "popularity", "genres")
            VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, '[]')`,
      args: [id, title, ani, mal, kitsu, country, dupOf, pop],
    });
  }

  const visCtx: VisibilityIndexContext = {
    ...EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    blockedCatalogIds: new Set(["anilist-999111", "blk-cn"]),
    blockedAnilistIds: new Set([blockedAnilist]),
    blockedMalIds: new Set([888001]),
    blockedKitsuIds: new Set([777001]),
    countryByCatalogId: new Map([["blk-cn", "CN"]]),
  };

  const p1 = await listTursoPublicCatalogAnimes(
    { page: 1, pageSize: 2 },
    { clientOverride: client, visCtx },
  );
  const p2 = await listTursoPublicCatalogAnimes(
    { page: 2, pageSize: 2 },
    { clientOverride: client, visCtx },
  );
  const p3 = await listTursoPublicCatalogAnimes(
    { page: 3, pageSize: 2 },
    { clientOverride: client, visCtx },
  );

  assert.equal(p1.totalCount, 5);
  assert.equal(p1.totalPages, 3);
  assert.equal(p2.totalCount, 5);
  assert.equal(p3.totalCount, 5);

  const allIds = [
    ...p1.items.map((i) => i.id),
    ...p2.items.map((i) => i.id),
    ...p3.items.map((i) => i.id),
  ];
  assert.deepEqual(allIds, ["vis-1", "vis-2", "vis-3", "vis-4", "vis-5"]);
});

test("25. Synthetic isolated scale test confirms bounded SQL rows and query counts across all optimized Turso paths", async () => {
  const rawClient = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: rawClient });
  const spy = wrapClientWithQuerySpy(rawClient);

  const totalAnimes = 40;
  const epsPerAnime = 10; // 400 episodes total
  for (let a = 1; a <= totalAnimes; a += 1) {
    const isCn = a > 35;
    await rawClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "popularity", "genres", "updatedAt")
            VALUES (?, ?, ?, 0, ?, ?, '["Action"]', ?)`,
      args: [
        `scale-anime-${a}`,
        `Scale Anime ${a}`,
        50000 + a,
        isCn ? "CN" : "JP",
        1000 - a,
        `2026-04-01T00:${String(a).padStart(2, "0")}:00.000Z`,
      ],
    });
    for (let e = 1; e <= epsPerAnime; e += 1) {
      const ts = `2026-04-${String((a % 28) + 1).padStart(2, "0")}T${String(e).padStart(2, "0")}:00:00.000Z`;
      await rawClient.execute({
        sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "audio", "published", "publishedAt", "createdAt")
              VALUES (?, ?, 1, ?, ?, ?, ?, 1, ?, ?)`,
        args: [
          `scale-ep-${a}-${e}`,
          `scale-anime-${a}`,
          e,
          `Ep ${e}`,
          `https://cdn.example/scale-${a}-${e}.m3u8`,
          e % 2 === 0 ? "dub" : "sub",
          ts,
          ts,
        ],
      });
    }
  }

  const visCtx: VisibilityIndexContext = {
    ...EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    blockedCatalogIds: new Set(["scale-anime-36", "scale-anime-37", "scale-anime-38", "scale-anime-39", "scale-anime-40"]),
  };

  spy.reset();
  const pagedEps = await getTursoPaginatedPublicEpisodes(
    { page: 1, pageSize: 20 },
    { clientOverride: spy.client, visCtx },
  );
  assert.equal(pagedEps.episodes.length, 20);
  assert.equal(pagedEps.totalCount, 350);
  assert.ok(spy.queries.length <= 2);
  assert.ok(Math.max(...spy.queries.map((q) => q.rowCount)) <= 20);

  spy.reset();
  const homeEps = await getTursoHomePublicEpisodes(
    { limit: 12, offset: 0 },
    { clientOverride: spy.client, visCtx },
  );
  assert.equal(homeEps.episodes.length, 12);
  assert.equal(spy.queries.length, 1);
  assert.equal(spy.queries[0].rowCount, 12);

  spy.reset();
  const options = await getTursoPublicCatalogAnimeOptions({
    clientOverride: spy.client,
    visCtx,
  });
  assert.equal(options.length, 35);
  assert.equal(spy.queries.length, 1);
  assert.equal(spy.queries[0].rowCount, 35);

  spy.reset();
  const animePage = await listTursoPublicCatalogAnimes(
    { page: 1, pageSize: 12 },
    { clientOverride: spy.client, visCtx },
  );
  assert.equal(animePage.items.length, 12);
  assert.equal(animePage.totalCount, 35);
  assert.ok(spy.queries.length <= 3);
  assert.ok(Math.max(...spy.queries.map((q) => q.rowCount)) <= 12);
});

test("26. Optimized Home readers (recentlyAdded, trending, trendingByIds, hero) preserve visibility, alias, playable, and dubbed rules", async () => {
  const rawClient = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: rawClient });
  const spy = wrapClientWithQuerySpy(rawClient);

  const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  const recentIso = new Date(nowMs - 2 * 86400_000).toISOString();
  const recent2Iso = new Date(nowMs - 3 * 86400_000).toISOString();
  const olderIso = new Date(nowMs - 40 * 86400_000).toISOString();
  const blockedAnilist = BLOCKED_ANILIST_IDS.values().next().value as number;

  const insertAnime = async (
    id: string,
    opts: {
      title?: string;
      anilistId?: number | null;
      malId?: number | null;
      kitsuId?: number | null;
      hidden?: number;
      archivedAt?: string | null;
      country?: string;
      dupOf?: string | null;
      year?: number;
      season?: string;
      genres?: string[];
      popularity?: number;
      score?: number;
    } = {},
  ) => {
    await rawClient.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "malId", "kitsuId",
        "hidden", "archived_at", "country_of_origin", "duplicate_of_id",
        "year", "season", "genres", "popularity", "score", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', ?)`,
      args: [
        id,
        opts.title ?? id,
        opts.anilistId ?? null,
        opts.malId ?? null,
        opts.kitsuId ?? null,
        opts.hidden ?? 0,
        opts.archivedAt ?? null,
        opts.country ?? "JP",
        opts.dupOf ?? null,
        opts.year ?? 2026,
        opts.season ?? "SPRING",
        JSON.stringify(opts.genres ?? ["Action"]),
        opts.popularity ?? 5000,
        opts.score ?? 80,
        recentIso,
      ],
    });
  };

  await insertAnime("anime-vis-ok", {
    title: "Dublin Story",
    anilistId: 91001,
    malId: 92001,
    kitsuId: 93001,
  });
  await insertAnime("anime-dub-src", {
    title: "Dub Source Hero",
    anilistId: 91002,
  });
  await insertAnime("anime-seasonal-no-ep", {
    title: "Spring Seasonal Hit",
    anilistId: 91003,
    year: 2026,
    season: "SPRING",
    popularity: 9000,
  });
  await insertAnime("anime-cn-hidden", {
    title: "CN Blocked",
    anilistId: 91004,
    country: "CN",
  });
  await insertAnime("anime-dup-cn", {
    title: "Dup of CN",
    anilistId: 91005,
    dupOf: "anime-cn-hidden",
  });
  await insertAnime("anime-adult", {
    title: "Adult Show",
    anilistId: 91006,
    genres: ["Hentai"],
  });
  await insertAnime("anime-blocked-ani", {
    title: "Blocked Anilist Show",
    anilistId: blockedAnilist,
  });
  await insertAnime("anime-alias-old", {
    title: "Archived Old Alias",
    archivedAt: "2026-01-10T00:00:00.000Z",
  });
  await insertAnime("anime-alias-target", {
    title: "Active Alias Target",
    anilistId: 91008,
  });
  await rawClient.execute({
    sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id")
          VALUES ('anime-alias-old', 'anime-alias-target', 91008)`,
  });

  // Playable + unpublished + unplayable episodes
  await rawClient.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "audio", "published", "publishedAt", "createdAt")
          VALUES
            ('ep-vis-1', 'anime-vis-ok', 1, 1, 'Ep 1', 'https://cdn.example/vis-1.m3u8', NULL, 1, ?, ?),
            ('ep-vis-draft', 'anime-vis-ok', 1, 2, 'Ep 2 Draft', 'https://cdn.example/vis-2.m3u8', NULL, 0, ?, ?),
            ('ep-dub-1', 'anime-dub-src', 1, 1, 'Ep Dub 1', NULL, NULL, 1, ?, ?),
            ('ep-alias-1', 'anime-alias-old', 1, 1, 'Ep Alias', 'https://cdn.example/alias.m3u8', 'sub', 1, ?, ?),
            ('ep-cn-1', 'anime-cn-hidden', 1, 1, 'Ep CN', 'https://cdn.example/cn.m3u8', 'sub', 1, ?, ?),
            ('ep-dup-cn-1', 'anime-dup-cn', 1, 1, 'Ep Dup CN', 'https://cdn.example/dup-cn.m3u8', 'sub', 1, ?, ?),
            ('ep-old-unplay', 'anime-adult', 1, 1, 'Ep Adult', 'https://www.youtube.com/watch?v=123', 'sub', 1, ?, ?)`,
    args: [
      recentIso, recentIso,
      recentIso, recentIso,
      recent2Iso, recent2Iso,
      olderIso, olderIso,
      recentIso, recentIso,
      recentIso, recentIso,
      recentIso, recentIso,
    ],
  });
  await rawClient.execute({
    sql: `UPDATE "catalog_episode" SET "hikari_player_episode_id" = 'hp-dub-1' WHERE "id" = 'ep-dub-1'`,
  });
  await rawClient.execute({
    sql: `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "lang", "priority", "status", "direct_url")
          VALUES ('src-dub-hero', 'ep-dub-1', 'custom-hls', 'dub', 1, 'active', 'https://cdn.example/dub-1.m3u8')`,
  });

  const visCtx: VisibilityIndexContext = {
    ...EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    blockedCatalogIds: new Set(["anime-cn-hidden"]),
    blockedAnilistIds: new Set([blockedAnilist]),
    countryByCatalogId: new Map([["anime-cn-hidden", "CN"]]),
  };

  // 1) Recently Added
  spy.reset();
  const recent = await getTursoHomeRecentlyAdded({ clientOverride: spy.client, visCtx });
  assert.equal(recent.status, "success");
  const recentIds = recent.items.map((i) => i.id);
  assert.deepEqual(recentIds, ["anime-vis-ok", "anime-dub-src", "anime-alias-target"]);
  assert.equal(recent.items[0].isDubbed, false, "Dublin must not trigger dub false-positive");
  assert.equal(recent.items[1].isDubbed, true, "episode_sources lang=dub must mark item dubbed");
  assert.ok(!recentIds.includes("anime-cn-hidden"));
  assert.ok(!recentIds.includes("anime-dup-cn"));
  assert.ok(!recentIds.includes("anime-blocked-ani"));
  assert.ok(!recentIds.includes("anime-seasonal-no-ep"));

  // 2) Trending base pool + extraTargetIds
  spy.reset();
  const trending = await getTursoHomeTrendingCatalogCandidates(
    {
      currentSeason: "SPRING",
      currentYear: 2026,
      nowMs,
      extraTargetIds: ["anime-alias-old"],
    },
    { clientOverride: spy.client, visCtx },
  );
  const trendingById = new Map(trending.map((row) => [row.id, row]));
  assert.ok(trendingById.has("anime-vis-ok"));
  assert.ok(trendingById.has("anime-dub-src"));
  assert.ok(trendingById.has("anime-seasonal-no-ep"));
  assert.ok(trendingById.has("anime-alias-target"));
  assert.ok(!trendingById.has("anime-cn-hidden"));
  assert.ok(!trendingById.has("anime-dup-cn"));
  assert.ok(!trendingById.has("anime-adult"));
  assert.ok(!trendingById.has("anime-blocked-ani"));
  assert.equal(trendingById.get("anime-vis-ok")?.publishedEpisodeCount, 1);
  assert.equal(trendingById.get("anime-vis-ok")?.hasDubbedEpisode, false);
  assert.equal(trendingById.get("anime-dub-src")?.hasDubbedEpisode, true);

  // 3) Trending By IDs (external IDs + alias resolution)
  spy.reset();
  const trendingByIds = await getTursoHomeTrendingCatalogCandidatesByIds(
    ["91001", "mal-92001", "kitsu-93001", "anime-alias-old", "anime-cn-hidden"],
    { clientOverride: spy.client, visCtx },
  );
  assert.deepEqual(
    trendingByIds.map((r) => r.id).sort(),
    ["anime-alias-target", "anime-vis-ok"],
  );

  // 4) Hero candidates skip catalog_season and episode_sources queries
  spy.reset();
  const hero = await getTursoHomeHeroCatalogCandidates(
    { targetIds: ["91001", "anime-dub-src", "anime-alias-old", "anime-dup-cn", "anime-adult"] },
    { clientOverride: spy.client, visCtx },
  );
  assert.deepEqual(
    hero.map((r) => r.id).sort(),
    ["anime-alias-target", "anime-dub-src", "anime-vis-ok"],
  );
  assert.equal(
    spy.queries.some((q) => /"episode_sources"|"catalog_season"/i.test(q.sql)),
    false,
    "Hero candidate summary query must skip episode_sources and catalog_season",
  );
});

test("27. Incremental Turso migration 0003 adds the 4 Home/catalog indexes idempotently from v2 and avoids flattening/table scans", async () => {
  const rawClient = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: rawClient });

  const idxRes = await rawClient.execute({
    sql: `SELECT "name" FROM "sqlite_master" WHERE "type" = 'index' AND "name" IN (
      'catalog_anime_year_upper_season_active_idx',
      'catalog_episode_pub_anime_order_idx',
      'catalog_episode_pub_jday_anime_idx',
      'episode_sources_ep_lang_status_idx'
    )`,
  });
  assert.equal(idxRes.rows.length, 4);

  const planRes = await rawClient.execute({
    sql: `EXPLAIN QUERY PLAN
      SELECT e."id"
      FROM "catalog_episode" e
      WHERE e."published" = 1
        AND e."animeId" IN ('a1', 'a2')
      ORDER BY e."animeId" ASC, e."seasonNumber" ASC, e."number" ASC`,
  });
  const planDetails = planRes.rows.map((r) => String((r as Record<string, unknown>).detail ?? "")).join(" | ");
  assert.match(planDetails, /catalog_episode_pub_anime_order_idx/i);
  assert.doesNotMatch(planDetails, /USE TEMP B-TREE FOR ORDER BY/i);

  // Simulate an existing Turso DB that already had 0001 + 0002 applied -> applying schema must run ONLY 0003
  const v2Client = createMemoryClient();
  await v2Client.execute(
    `CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT NOT NULL, "applied_at" TEXT NOT NULL)`,
  );
  for (const stmt of TURSO_CATALOG_MIGRATIONS[0]!.statements) {
    await v2Client.execute(stmt);
  }
  for (const stmt of TURSO_CATALOG_MIGRATIONS[1]!.statements) {
    await v2Client.execute(stmt);
  }
  await v2Client.execute({
    sql: `INSERT INTO "_turso_migrations" ("version", "name", "applied_at") VALUES (1, ?, ?), (2, ?, ?)`,
    args: [
      TURSO_CATALOG_MIGRATIONS[0]!.name,
      new Date().toISOString(),
      TURSO_CATALOG_MIGRATIONS[1]!.name,
      new Date().toISOString(),
    ],
  });
  const upgradeRes = await ensureTursoCatalogSchema({ clientOverride: v2Client });
  assert.deepEqual(upgradeRes.appliedVersions, [3, 4, 5, 6]);
  assert.equal(upgradeRes.currentVersion, 6);
  const rerunRes = await ensureTursoCatalogSchema({ clientOverride: v2Client });
  assert.deepEqual(rerunRes.appliedVersions, []);
  assert.equal(rerunRes.alreadyUpToDate, true);
});

test("28. SQL visibility CTE prevents limit truncation when blocked/CN/duplicate_of_id->CN rows outrank public search matches", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  const blockedAnilist = BLOCKED_ANILIST_IDS.values().next().value as number;

  // 1) Insere 12 registros bloqueados com updatedAt mais recente que os públicos (testa safeLimit = 5:
  // sem SQL visibility CTE, LIMIT 5*2=10 devolveria 10 bloqueados e truncaria os 5 públicos para 0!)
  await client.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "anilistId", "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
    ) VALUES ('trunc-cn-base', 'Truncate Query CN Base', 99000, 'truncate query cn base', 'truncate query cn base', 0, 'CN', '[]', '2026-06-20T00:00:00.000Z')`,
    args: [],
  });

  for (let i = 1; i <= 11; i += 1) {
    const id = `trunc-blk-${String(i).padStart(2, "0")}`;
    const isBlockedAni = i === 1;
    const isDupCn = i === 2;
    const isMalBlocked = i === 3;
    const isKitsuBlocked = i === 4;
    await client.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "malId", "kitsuId", "title_norm", "search_blob",
        "hidden", "country_of_origin", "duplicate_of_id", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, '[]', ?)`,
      args: [
        id,
        `Truncate Query Blocked ${i}`,
        isBlockedAni ? blockedAnilist : 99010 + i,
        isMalBlocked ? 777001 : null,
        isKitsuBlocked ? 666001 : null,
        `truncate query blocked ${i}`,
        `truncate query blocked ${i}`,
        i > 4 ? "CN" : "JP",
        isDupCn ? "trunc-cn-base" : null,
        `2026-06-${String(20 - i).padStart(2, "0")}T12:00:00.000Z`,
      ],
    });
  }

  // 2) Insere 5 registros públicos com updatedAt mais antigo
  const expectedPublicIds: string[] = [];
  for (let i = 1; i <= 5; i += 1) {
    const id = `trunc-pub-${String(i).padStart(2, "0")}`;
    expectedPublicIds.push(id);
    await client.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, 0, 'JP', '["Action"]', ?)`,
      args: [
        id,
        `Truncate Query Public ${i}`,
        99500 + i,
        `truncate query public ${i}`,
        `truncate query public ${i}`,
        `2026-05-${String(10 - i).padStart(2, "0")}T12:00:00.000Z`,
      ],
    });
  }

  const visCtx: VisibilityIndexContext = {
    ...EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    blockedCatalogIds: new Set(["trunc-cn-base"]),
    blockedAnilistIds: new Set([blockedAnilist]),
    blockedMalIds: new Set([777001]),
    blockedKitsuIds: new Set([666001]),
    countryByCatalogId: new Map([["trunc-cn-base", "CN"]]),
  };

  for (const mode of ["legacy", "fts5_hybrid"] as const) {
    const found = await searchTursoCatalogAnimes("truncate query", 5, {
      clientOverride: client,
      searchModeOverride: mode,
      visCtx,
    });
    assert.deepEqual(
      found.map((item) => item.id),
      expectedPublicIds,
      `Expected full 5 public items without blocked-row truncation in mode=${mode}`,
    );
  }
});

function wrapClientWithReadinessCounter(inner: Client): {
  client: Client;
  getProbeCounts: () => { sqliteMaster: number; migrations: number; total: number };
  resetCounts: () => void;
} {
  let sqliteMaster = 0;
  let migrations = 0;
  let total = 0;
  const client = {
    protocol: inner.protocol,
    closed: inner.closed,
    close: () => inner.close(),
    execute: async (stmt: InStatement | string, args?: unknown[]) => {
      const sqlText = typeof stmt === "string" ? stmt : stmt.sql;
      total += 1;
      if (/\bFROM\s+"?sqlite_master"?\b/i.test(sqlText)) {
        sqliteMaster += 1;
      }
      if (/\bFROM\s+"?_turso_migrations"?\b/i.test(sqlText)) {
        migrations += 1;
      }
      return args !== undefined
        ? await (inner.execute as unknown as (s: unknown, a?: unknown[]) => Promise<ResultSet>)(
            stmt,
            args,
          )
        : await inner.execute(stmt as InStatement);
    },
    batch: inner.batch?.bind(inner),
  } as unknown as Client;
  return {
    client,
    getProbeCounts: () => ({ sqliteMaster, migrations, total }),
    resetCounts: () => {
      sqliteMaster = 0;
      migrations = 0;
      total = 0;
    },
  };
}

test("29. Readiness adapters reuse 30s TTL cache across consecutive calls, refresh after TTL expiration, and never cache failures", async () => {
  const realDateNow = Date.now;
  let fakeNow = 1_750_000_000_000;
  Date.now = () => fakeNow;

  try {
    // 1) Legacy catalog adapter (assertTursoCatalogReadAdapterReady)
    const legacyDb = createMemoryClient();
    await ensureTursoCatalogSchema({ clientOverride: legacyDb });
    const legacySpy = wrapClientWithReadinessCounter(legacyDb);
    process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
    installGlobalTursoMemoryClient(legacySpy.client);

    await assertTursoCatalogReadAdapterReady();
    assert.deepEqual(legacySpy.getProbeCounts(), {
      sqliteMaster: 1,
      migrations: 1,
      total: 2,
    });

    // Consecutive calls within 30s TTL must reuse cache without querying sqlite_master/_turso_migrations
    fakeNow += 10_000;
    await assertTursoCatalogReadAdapterReady();
    fakeNow += 19_999; // +29,999ms total (< 30,000ms)
    await assertTursoCatalogReadAdapterReady();
    assert.deepEqual(legacySpy.getProbeCounts(), {
      sqliteMaster: 1,
      migrations: 1,
      total: 2,
    });

    // At +30,000ms TTL expires -> next call triggers a fresh verification
    fakeNow += 1;
    await assertTursoCatalogReadAdapterReady();
    assert.deepEqual(legacySpy.getProbeCounts(), {
      sqliteMaster: 2,
      migrations: 2,
      total: 4,
    });
    assert.equal(TURSO_CATALOG_READINESS_CACHE_TTL_MS, 30_000);

    // 2) Split adapters: assertTursoCatalogPrimaryReadAdapterReady & assertTursoEpisodesReadAdapterReady
    resetTursoCatalogReadinessCacheForTests();
    const primaryDb = createMemoryClient();
    const episodesDb = createMemoryClient();
    await ensureTursoCatalogSchema({ clientOverride: primaryDb });
    await ensureTursoCatalogSchema({ clientOverride: episodesDb });

    const primarySpy = wrapClientWithReadinessCounter(primaryDb);
    const episodesSpy = wrapClientWithReadinessCounter(episodesDb);

    process.env.TURSO_SPLIT_MODE = "split";
    process.env.TURSO_CATALOG_PRIMARY_SPLIT_ENABLED = "true";
    process.env.TURSO_EPISODES_SPLIT_ENABLED = "true";
    process.env.TURSO_PUBLIC_READ_SPLIT_ENABLED = "false";
    installGlobalTursoPrimaryMemoryClient(primarySpy.client);
    installGlobalTursoEpisodesMemoryClient(episodesSpy.client);

    // Primary-only read path (queryTursoPublicVisibilityRows -> assertTursoCatalogPrimaryReadAdapterReady)
    await queryTursoPublicVisibilityRows();
    assert.equal(primarySpy.getProbeCounts().sqliteMaster, 1);
    assert.equal(primarySpy.getProbeCounts().migrations, 1);

    fakeNow += 5_000;
    await queryTursoPublicVisibilityRows();
    assert.equal(primarySpy.getProbeCounts().sqliteMaster, 1);
    assert.equal(primarySpy.getProbeCounts().migrations, 1);

    // Split episodes+primary read path (listTursoEpisodeSources -> assertTursoSplitAdaptersReady)
    // Primary cache is still warm (+5s < 30s), Episodes is cold -> only Episodes probes now
    await listTursoEpisodeSources("missing-ep-cache-check");
    assert.equal(primarySpy.getProbeCounts().sqliteMaster, 1);
    assert.equal(primarySpy.getProbeCounts().migrations, 1);
    assert.equal(episodesSpy.getProbeCounts().sqliteMaster, 1);
    assert.equal(episodesSpy.getProbeCounts().migrations, 1);

    // Consecutive call while both are within TTL -> neither re-probes sqlite_master/_turso_migrations
    fakeNow += 10_000; // +15s from primary initial check, +10s from episodes initial check
    await listTursoEpisodeSources("missing-ep-cache-check");
    assert.equal(primarySpy.getProbeCounts().sqliteMaster, 1);
    assert.equal(primarySpy.getProbeCounts().migrations, 1);
    assert.equal(episodesSpy.getProbeCounts().sqliteMaster, 1);
    assert.equal(episodesSpy.getProbeCounts().migrations, 1);

    // Advance past primary TTL (+15s => +30s total for primary, +25s for episodes)
    fakeNow += 15_000;
    await listTursoEpisodeSources("missing-ep-cache-check");
    assert.equal(primarySpy.getProbeCounts().sqliteMaster, 2);
    assert.equal(primarySpy.getProbeCounts().migrations, 2);
    assert.equal(episodesSpy.getProbeCounts().sqliteMaster, 1);
    assert.equal(episodesSpy.getProbeCounts().migrations, 1);

    // Advance +5s => episodes reaches 30s TTL and refreshes while primary stays cached
    fakeNow += 5_000;
    await listTursoEpisodeSources("missing-ep-cache-check");
    assert.equal(primarySpy.getProbeCounts().sqliteMaster, 2);
    assert.equal(primarySpy.getProbeCounts().migrations, 2);
    assert.equal(episodesSpy.getProbeCounts().sqliteMaster, 2);
    assert.equal(episodesSpy.getProbeCounts().migrations, 2);

    // 3) Connection/query failure must NOT be cached and recovers immediately once healthy
    resetTursoCatalogReadinessCacheForTests();
    let failingAttempts = 0;
    const failingEpisodesClient = {
      protocol: "http",
      closed: false,
      close: () => {},
      execute: async () => {
        failingAttempts += 1;
        throw new Error("ECONNREFUSED hikari-episodes edge");
      },
    } as unknown as Client;
    installGlobalTursoEpisodesMemoryClient(failingEpisodesClient);

    await assert.rejects(
      listTursoEpisodeSources("missing-ep-cache-check"),
      (err: unknown) => err instanceof TursoError && err.detailCode === "QUERY_ERROR",
    );
    assert.equal(failingAttempts, 1);

    fakeNow += 1_000;
    await assert.rejects(
      listTursoEpisodeSources("missing-ep-cache-check"),
      (err: unknown) => err instanceof TursoError && err.detailCode === "QUERY_ERROR",
    );
    assert.equal(failingAttempts, 2);

    // Immediate recovery when healthy client is restored (no negative TTL lockout)
    episodesSpy.resetCounts();
    installGlobalTursoEpisodesMemoryClient(episodesSpy.client);
    await listTursoEpisodeSources("missing-ep-cache-check");
    assert.equal(episodesSpy.getProbeCounts().sqliteMaster, 1);
  } finally {
    Date.now = realDateNow;
  }
});

async function seedPublicReadMemorySchema(db: Client): Promise<void> {
  const statements = [
    `CREATE TABLE "_turso_migrations" (
      "version" INTEGER NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    `CREATE TABLE "public_anime_projection" (
      "anime_id" TEXT NOT NULL PRIMARY KEY,
      "title" TEXT NOT NULL,
      "title_romaji" TEXT,
      "title_english" TEXT,
      "title_native" TEXT,
      "cover" TEXT,
      "banner" TEXT,
      "synopsis" TEXT,
      "format" TEXT,
      "status" TEXT,
      "episodes_count" INTEGER,
      "year" INTEGER,
      "season" TEXT,
      "genres" TEXT NOT NULL DEFAULT '[]',
      "score" INTEGER,
      "popularity" INTEGER,
      "trending" INTEGER,
      "hidden" INTEGER NOT NULL DEFAULT 0 CHECK ("hidden" IN (0, 1)),
      "archived_at" TEXT,
      "country_of_origin" TEXT,
      "duplicate_of_id" TEXT,
      "published_episode_count" INTEGER NOT NULL DEFAULT 0,
      "first_episode_published_at" TEXT,
      "latest_episode_published_at" TEXT,
      "updated_at" TEXT
    )`,
    `CREATE TABLE "public_episode_projection" (
      "episode_id" TEXT NOT NULL PRIMARY KEY,
      "anime_id" TEXT NOT NULL,
      "season_number" INTEGER NOT NULL DEFAULT 1,
      "episode_number" INTEGER NOT NULL,
      "title" TEXT,
      "audio" TEXT CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub')),
      "published" INTEGER NOT NULL DEFAULT 1 CHECK ("published" IN (0, 1)),
      "published_at" TEXT,
      "badge_lancamento" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_lancamento" IN (0, 1)),
      "badge_novo" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_novo" IN (0, 1)),
      "badge_final" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_final" IN (0, 1)),
      "source_count" INTEGER NOT NULL DEFAULT 0,
      "has_playable_source" INTEGER NOT NULL DEFAULT 0 CHECK ("has_playable_source" IN (0, 1)),
      "updated_at" TEXT
    )`,
    `CREATE TABLE "public_anime_alias_projection" (
      "old_id" TEXT NOT NULL PRIMARY KEY,
      "current_id" TEXT,
      "anilist_id" INTEGER,
      "mal_id" INTEGER,
      "kitsu_id" INTEGER,
      "title_norm" TEXT,
      "format" TEXT,
      "year" INTEGER,
      "is_dubbed" INTEGER NOT NULL DEFAULT 0 CHECK ("is_dubbed" IN (0, 1))
    )`,
    `CREATE INDEX "public_anime_projection_popularity_idx" ON "public_anime_projection" ("popularity" DESC)`,
    `CREATE INDEX "public_anime_projection_trending_idx" ON "public_anime_projection" ("trending" DESC)`,
    `CREATE INDEX "public_anime_projection_season_year_idx" ON "public_anime_projection" ("season", "year")`,
    `CREATE INDEX "public_anime_projection_updated_idx" ON "public_anime_projection" ("updated_at" DESC)`,
    `CREATE INDEX "public_episode_projection_anime_order_idx" ON "public_episode_projection" ("anime_id", "season_number", "episode_number")`,
    `CREATE INDEX "public_episode_projection_recent_idx" ON "public_episode_projection" ("published", "published_at" DESC)`,
    `CREATE INDEX "public_episode_projection_playable_idx" ON "public_episode_projection" ("published", "has_playable_source", "published_at" DESC)`,
    `CREATE INDEX "public_anime_alias_projection_current_idx" ON "public_anime_alias_projection" ("current_id")`,
    `CREATE INDEX "public_anime_alias_projection_anilist_idx" ON "public_anime_alias_projection" ("anilist_id")`,
    `CREATE INDEX "public_anime_alias_projection_mal_idx" ON "public_anime_alias_projection" ("mal_id")`,
    `CREATE INDEX "public_anime_alias_projection_kitsu_idx" ON "public_anime_alias_projection" ("kitsu_id")`,
  ];
  for (const sql of statements) {
    await db.execute(sql);
  }
  await db.execute({
    sql: `INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)`,
    args: [LATEST_TURSO_PUBLIC_READ_SCHEMA_VERSION, "0001_turso_public_read_projection"],
  });
  await db.execute({
    sql: `INSERT INTO "public_anime_projection" (
      "anime_id", "title", "genres", "hidden", "country_of_origin", "published_episode_count", "updated_at"
    ) VALUES (?, ?, ?, 0, 'JP', 1, '2026-06-01T12:00:00.000Z')`,
    args: ["pub-cache-anime-1", "Frieren Cache Check", "[]"],
  });
  await db.execute({
    sql: `INSERT INTO "public_episode_projection" (
      "episode_id", "anime_id", "season_number", "episode_number", "title",
      "audio", "published", "published_at", "source_count", "has_playable_source", "updated_at"
    ) VALUES (?, ?, 1, 1, 'Ep 1', 'sub', 1, '2026-06-01T12:00:00.000Z', 1, 1, '2026-06-01T12:00:00.000Z')`,
    args: ["pub-cache-ep-1", "pub-cache-anime-1"],
  });
}

test("30. Public-read readiness adapter reuses 30s TTL cache, refreshes after expiration, honors bypassCache, never caches failures, and deduplicates nested calls", async () => {
  const realDateNow = Date.now;
  let fakeNow = 1_760_000_000_000;
  Date.now = () => fakeNow;

  try {
    resetTursoCatalogReadinessCacheForTests();
    const publicDb = createMemoryClient();
    await seedPublicReadMemorySchema(publicDb);
    const publicSpy = wrapClientWithReadinessCounter(publicDb);

    process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
    process.env.TURSO_SPLIT_MODE = "split";
    process.env.TURSO_PUBLIC_READ_SPLIT_ENABLED = "true";
    installGlobalTursoPublicReadMemoryClient(publicSpy.client);

    // 1) Nested call path: buildTursoLocalAnimeById -> resolveTursoAnimeCandidateIds -> resolvePublicReadAnimeCandidateIds
    //    must probe sqlite_master and _turso_migrations only ONCE within the 30s TTL.
    const anime = await buildTursoLocalAnimeById("pub-cache-anime-1", {
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    });
    assert.ok(anime);
    assert.equal(anime.id, "pub-cache-anime-1");
    assert.deepEqual(publicSpy.getProbeCounts(), {
      sqliteMaster: 1,
      migrations: 1,
      total: publicSpy.getProbeCounts().total,
    });

    // 2) Repeated calls (including nested getTursoPublishedEpisodes and queryTursoPublicVisibilityRows)
    //    within the 30s TTL must reuse cache without repeating readiness SQL queries.
    fakeNow += 10_000;
    const eps = await getTursoPublishedEpisodes("pub-cache-anime-1", {
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    });
    assert.equal(eps.episodes.length, 1);

    fakeNow += 19_999; // +29,999ms total (< 30,000ms)
    const visRows = await queryTursoPublicVisibilityRows();
    assert.equal(visRows.catalogRows.length, 1);
    assert.equal(publicSpy.getProbeCounts().sqliteMaster, 1);
    assert.equal(publicSpy.getProbeCounts().migrations, 1);

    // 3) bypassCache: true must force a fresh readiness validation even within TTL.
    await queryTursoPublicVisibilityRows({ bypassCache: true });
    assert.equal(publicSpy.getProbeCounts().sqliteMaster, 2);
    assert.equal(publicSpy.getProbeCounts().migrations, 2);

    // 4) After TTL expiration (+30,000ms from the initial cached entry), next call validates again.
    fakeNow += 1;
    await queryTursoPublicVisibilityRows();
    assert.equal(publicSpy.getProbeCounts().sqliteMaster, 3);
    assert.equal(publicSpy.getProbeCounts().migrations, 3);
    assert.equal(TURSO_CATALOG_READINESS_CACHE_TTL_MS, 30_000);

    // 5) Connection/query failure must NOT be cached and must still throw 503 TursoError.
    resetTursoCatalogReadinessCacheForTests();
    let failingAttempts = 0;
    const failingPublicClient = {
      protocol: "http",
      closed: false,
      close: () => {},
      execute: async () => {
        failingAttempts += 1;
        throw new Error("ECONNREFUSED hikari-public-read edge");
      },
    } as unknown as Client;
    installGlobalTursoPublicReadMemoryClient(failingPublicClient);

    await assert.rejects(
      queryTursoPublicVisibilityRows(),
      (err: unknown) =>
        err instanceof TursoError &&
        err.statusCode === 503 &&
        err.detailCode === "QUERY_ERROR",
    );
    assert.equal(failingAttempts, 1);

    fakeNow += 1_000;
    await assert.rejects(
      queryTursoPublicVisibilityRows(),
      (err: unknown) =>
        err instanceof TursoError &&
        err.statusCode === 503 &&
        err.detailCode === "QUERY_ERROR",
    );
    assert.equal(failingAttempts, 2);

    // Immediate recovery when healthy client is restored (no negative caching).
    publicSpy.resetCounts();
    installGlobalTursoPublicReadMemoryClient(publicSpy.client);
    const recovered = await queryTursoPublicVisibilityRows();
    assert.equal(recovered.catalogRows.length, 1);
    assert.equal(publicSpy.getProbeCounts().sqliteMaster, 1);
    assert.equal(publicSpy.getProbeCounts().migrations, 1);
  } finally {
    Date.now = realDateNow;
  }
});

test("31. getTursoCatalogAnimeByExternalId checks hikari-catalog readiness (not legacy Turso) when primary split is enabled and public-read split is disabled", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const primaryDb = createMemoryClient();
  const episodesDb = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: primaryDb });
  await ensureTursoCatalogSchema({ clientOverride: episodesDb });

  await primaryDb.execute({
    sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "genres", "updatedAt")
          VALUES (?, ?, ?, 0, 'JP', '[]', '2026-06-01T12:00:00.000Z')`,
    args: ["split-ext-1", "Split External Test", 777123],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "genres", "updatedAt")
          VALUES (?, ?, ?, 0, 'JP', '[]', '2026-06-01T12:00:00.000Z')`,
    args: ["split-ext-1", "Split External Test", 777123],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "audio", "published", "publishedAt", "createdAt")
          VALUES (?, ?, 1, 1, 'Ep 1', 'https://cdn.example/split-ext-1.m3u8', 'sub', 1, '2026-06-01T12:00:00.000Z', '2026-06-01T12:00:00.000Z')`,
    args: ["split-ext-ep-1", "split-ext-1"],
  });

  let legacyCalls = 0;
  const legacyFailSpy = {
    protocol: "http",
    closed: false,
    close: () => {},
    execute: async () => {
      legacyCalls += 1;
      throw new Error("Legacy Turso must NOT be called when primary split is enabled");
    },
  } as unknown as Client;

  const primarySpy = wrapClientWithReadinessCounter(primaryDb);
  const episodesSpy = wrapClientWithReadinessCounter(episodesDb);

  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  process.env.TURSO_SPLIT_MODE = "split";
  process.env.TURSO_PUBLIC_READ_SPLIT_ENABLED = "false";
  process.env.TURSO_CATALOG_DATABASE_URL = "libsql://legacy-turso.example";
  process.env.TURSO_CATALOG_AUTH_TOKEN = "legacy-token";
  process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL = "libsql://hikari-catalog.example";
  process.env.TURSO_CATALOG_PRIMARY_AUTH_TOKEN = "primary-token";
  process.env.TURSO_EPISODES_DATABASE_URL = "libsql://hikari-episodes.example";
  process.env.TURSO_EPISODES_AUTH_TOKEN = "episodes-token";

  installGlobalTursoMemoryClient(legacyFailSpy);
  installGlobalTursoPrimaryMemoryClient(primarySpy.client);
  installGlobalTursoEpisodesMemoryClient(episodesSpy.client);

  const anime = await getTursoCatalogAnimeByExternalId({ anilistId: 777123 });
  assert.ok(anime);
  assert.equal(anime.id, "split-ext-1");
  assert.equal(legacyCalls, 0, "Legacy Turso must not be probed in primary split mode");
  assert.ok(
    primarySpy.getProbeCounts().sqliteMaster >= 1,
    "hikari-catalog readiness probe must run",
  );
});






test("32. Recently added resolves Episode Storage IDs through multi-hop catalog aliases in split mode", async () => {
  resetTursoCatalogReadinessCacheForTests();
  const catalogDb = createMemoryClient();
  const episodesDb = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: catalogDb });
  await ensureTursoCatalogSchema({ clientOverride: episodesDb });

  await catalogDb.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "anilistId", "hidden", "country_of_origin", "genres", "updatedAt"
    ) VALUES (?, ?, ?, 0, 'JP', '[]', '2026-06-01T12:00:00.000Z')`,
    args: ["split-recent-target", "Split Recently Added", 888321],
  });
  await catalogDb.execute({
    sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id")
          VALUES (?, ?), (?, ?)`,
    args: [
      "episode-storage-old-id",
      "catalog-intermediate-id",
      "catalog-intermediate-id",
      "split-recent-target",
    ],
  });
  await episodesDb.execute({
    sql: `INSERT INTO "catalog_episode" (
      "id", "animeId", "seasonNumber", "number", "title", "videoUrl",
      "audio", "published", "publishedAt", "createdAt"
    ) VALUES (?, ?, 1, 1, 'Episode through alias', 'https://cdn.example/split-recent.m3u8',
      'sub', 1, '2026-06-01T12:00:00.000Z', '2026-06-01T12:00:00.000Z')`,
    args: ["split-recent-episode", "episode-storage-old-id"],
  });

  const result = await getTursoHomeRecentlyAdded({
    catalogClientOverride: catalogDb,
    episodesClientOverride: episodesDb,
    visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    allowedAnimeIds: ["episode-storage-old-id"],
  });

  assert.equal(result.status, "success");
  assert.deepEqual(result.items.map((anime) => anime.id), ["split-recent-target"]);
  assert.equal(result.items[0]?.showInRecent, true);
});

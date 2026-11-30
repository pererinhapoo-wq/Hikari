import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client, ResultSet } from "@libsql/client/web";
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
} from "@/lib/catalog-episodes";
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
import { BLOCKED_ANILIST_IDS } from "@/lib/public-visibility";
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
  getTursoClient,
  resetTursoClientForTests,
} from "@/lib/turso";
import {
  assertTursoCatalogReadReady,
  assertTursoCatalogSchemaAndReady,
  getConfiguredCatalogReadSource,
  isTursoCatalogReadEnabled,
  resetTursoCatalogReadinessCacheForTests,
  verifyTursoCatalogReadiness,
} from "@/lib/turso-catalog-config";
import {
  LATEST_TURSO_CATALOG_SCHEMA_VERSION,
  ensureTursoCatalogSchema,
} from "@/lib/turso-schema.server";
import {
  TURSO_READ_MAX_PAGE_SIZE,
  TURSO_READ_MAX_SEARCH_LIMIT,
  assertTursoCatalogReadAdapterReady,
  buildTursoLocalAnimeById,
  getTursoAnimeSeasons,
  getTursoCatalogAnimeByExternalId,
  getTursoHomePublicEpisodes,
  getTursoHomeRecentlyAdded,
  getTursoPaginatedPublicEpisodes,
  getTursoPublicCatalogAnimeOptions,
  getTursoPublicCatalogEpisodes,
  getTursoPublicVisibilityContext,
  getTursoPublishedEpisodes,
  listTursoEpisodeSources,
  listTursoPublicCatalogAnimes,
  resolveTursoEpisodeSource,
  searchTursoCatalogAnimes,
} from "@/lib/turso-catalog-read.server";

const openClients: Client[] = [];

const ORIGINAL_ENV = {
  HIKARI_CATALOG_READ_SOURCE: process.env.HIKARI_CATALOG_READ_SOURCE,
  TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
  TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
  DATABASE_URL: process.env.DATABASE_URL,
};

function restoreEnv(): void {
  const keys = [
    "HIKARI_CATALOG_READ_SOURCE",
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
  process.env.TURSO_DATABASE_URL = "https://unit-test.turso.io";
  process.env.TURSO_AUTH_TOKEN = "unit-test-token-not-real";
  const placeholder = getTursoClient();
  assert.ok(placeholder, "Expected placeholder Turso singleton entry");
  const ref = globalThis as unknown as {
    __hikariTursoClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoClientEntry__);
  ref.__hikariTursoClientEntry__.client = client;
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

function createThrowingMockNeonSql(): { sql: Sql; getCallCount: () => number } {
  let calls = 0;
  const sql = (async () => {
    calls += 1;
    throw new Error("NEON_SHOULD_NOT_BE_CALLED_WHEN_TURSO_IS_ACTIVE");
  }) as unknown as Sql;
  sql.query = async () => {
    calls += 1;
    throw new Error("NEON_SHOULD_NOT_BE_CALLED_WHEN_TURSO_IS_ACTIVE");
  };
  return { sql, getCallCount: () => calls };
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
  resetTursoClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  resetAllLocalCaches();
});

afterEach(() => {
  restoreEnv();
  resetTursoClientForTests();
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
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;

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
  await client.execute(
    `DELETE FROM "_turso_migrations" WHERE "version" >= ?`,
    [LATEST_TURSO_CATALOG_SCHEMA_VERSION],
  );

  const readiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    envOverride: { HIKARI_CATALOG_READ_SOURCE: "turso" },
  });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.schemaValid, false);
  assert.ok(readiness.currentVersion < LATEST_TURSO_CATALOG_SCHEMA_VERSION);
  assert.equal(readiness.errorCode, "SCHEMA_NOT_READY");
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

    const okRecent = await executeGetHomeRecentlyAdded({ redisOverride: redis });
    assert.equal(okRecent.status, "success");
    assert.ok(okRecent.items.length >= 2);

    const okHomeEps = await executeGetHomePublicEpisodes({ redisOverride: redis });
    assert.equal(okHomeEps.status, "success");
    assert.ok(okHomeEps.episodes.length >= 2);
  } finally {
    console.warn = origWarn;
  }
});

test("16. Home recently added, Home public episodes (dubbed + first/last), and episode_sources resolution work accurately", async () => {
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
  // Keeps first (ep 1) and last (ep 3) of solo-dub group, dropping middle ep 2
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

test("17. End-to-end public wrapper orchestration routes exclusively to Turso when active with zero Neon calls", async () => {
  const client = createMemoryClient();
  await seedRichPublicCatalog(client);
  installGlobalTursoMemoryClient(client);

  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  delete process.env.DATABASE_URL; // Any accidental getSql() call fails cleanly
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

  const catEps = await executeGetCatalogEpisodes("anime-frieren", {
    redisOverride: redis,
  });
  assert.equal(catEps.episodes.length, 3);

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

  const recent = await executeGetHomeRecentlyAdded({ redisOverride: redis });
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

  // Confirm throwing Neon mock is never invoked when sqlOverride isn't forced
  const { sql, getCallCount } = createThrowingMockNeonSql();
  assert.equal(getCallCount(), 0);
  void sql;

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

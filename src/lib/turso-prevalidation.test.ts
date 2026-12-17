import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import { BLOCKED_ANILIST_IDS } from "@/lib/public-visibility";
import {
  getActiveRedisCatalogSource,
  resolveCatalogScopedRedisKey,
} from "@/lib/redis";
import {
  TursoError,
  pingTurso,
  resetTursoClientForTests,
} from "@/lib/turso";
import { resetTursoCatalogClientForTests } from "@/lib/turso-catalog";
import {
  TURSO_CATALOG_MIGRATION_MANIFEST,
  TURSO_EXPECTED_CATALOG_INDEXES,
  getConfiguredCatalogReadSource,
  isTursoCatalogReadEnabled,
  isTursoCatalogSyncEnabled,
  resetTursoCatalogReadinessCacheForTests,
  verifyTursoCatalogReadiness,
} from "@/lib/turso-catalog-config";
import {
  LATEST_TURSO_CATALOG_SCHEMA_VERSION,
  TURSO_CATALOG_MIGRATIONS,
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
} from "@/lib/turso-schema.server";
import {
  TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG,
  TURSO_SYNC_LOCK_KEY,
  createTursoCatalogApiHandlers,
  getTursoCatalogDiagnostics,
  getTursoConservativeInitialSyncOptions,
  syncCatalogNeonToTurso,
  validateUpstashCoordination,
  type TursoSyncRedisLike,
} from "@/lib/turso-sync.server";
import {
  listTursoEpisodeSources,
  resolveTursoEpisodeSource,
} from "@/lib/turso-catalog-read.server";
import { compareNeonAndTursoCatalogIntegrity } from "@/lib/turso-integrity.server";

const openClients: Client[] = [];

const ORIGINAL_ENV = {
  TURSO_CATALOG_DATABASE_URL: process.env.TURSO_CATALOG_DATABASE_URL,
  TURSO_CATALOG_AUTH_TOKEN: process.env.TURSO_CATALOG_AUTH_TOKEN,
  TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
  TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
  UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
  HIKARI_CATALOG_READ_SOURCE: process.env.HIKARI_CATALOG_READ_SOURCE,
  TURSO_CATALOG_SYNC_ENABLED: process.env.TURSO_CATALOG_SYNC_ENABLED,
};

function restoreEnv(): void {
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
}

function createMemoryClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openClients.push(client);
  return client;
}

afterEach(() => {
  restoreEnv();
  resetTursoClientForTests();
  resetTursoCatalogClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  while (openClients.length > 0) {
    const c = openClients.pop();
    try {
      c?.close();
    } catch {
      // ignore close cleanup errors
    }
  }
});

interface MockRedisController {
  redis: TursoSyncRedisLike;
  store: Map<string, string>;
  ttls: Map<string, number>;
  setCalls: Array<{ key: string; value: string; nx?: boolean; ex?: number }>;
  evalCalls: Array<{ script: string; keys: string[]; args: unknown[] }>;
}

function createPrevalidationMockRedis(options?: {
  throwOnEval?: boolean;
  loseLockAfterRenewCall?: number;
  allowNxOverwriteBug?: boolean;
  failSet?: boolean;
}): MockRedisController {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  const setCalls: MockRedisController["setCalls"] = [];
  const evalCalls: MockRedisController["evalCalls"] = [];
  let renewAttempt = 0;

  const redis: TursoSyncRedisLike = {
    async set(key, value, opts) {
      setCalls.push({ key, value, nx: opts?.nx, ex: opts?.ex });
      if (options?.failSet) {
        throw new Error("Redis connection refused");
      }
      if (opts?.nx && !options?.allowNxOverwriteBug && store.has(key)) {
        return null;
      }
      store.set(key, value);
      if (typeof opts?.ex === "number") {
        ttls.set(key, opts.ex);
      }
      return "OK";
    },
    async get(key) {
      return store.get(key) ?? null;
    },
    async del(key) {
      ttls.delete(key);
      return store.delete(key) ? 1 : 0;
    },
    async eval(script, keys, args) {
      evalCalls.push({ script, keys, args });
      if (options?.throwOnEval) {
        throw new Error("ERR unknown command `EVAL`");
      }
      const key = keys[0] ?? "";
      const token = String(args[0] ?? "");
      if (script.includes("EXPIRE")) {
        renewAttempt += 1;
        if (
          typeof options?.loseLockAfterRenewCall === "number" &&
          renewAttempt >= options.loseLockAfterRenewCall
        ) {
          store.delete(key);
          return 0 as never;
        }
        if (store.get(key) === token) {
          const ttl = Number(args[1] ?? 60);
          ttls.set(key, ttl);
          return 1 as never;
        }
        return 0 as never;
      }
      if (script.includes("DEL")) {
        if (store.get(key) === token) {
          store.delete(key);
          ttls.delete(key);
          return 1 as never;
        }
        return 0 as never;
      }
      return 0 as never;
    },
  };

  return { redis, store, ttls, setCalls, evalCalls };
}

interface Dataset {
  catalog_anime: Array<Record<string, unknown>>;
  catalog_season: Array<Record<string, unknown>>;
  catalog_episode: Array<Record<string, unknown>>;
  episode_sources: Array<Record<string, unknown>>;
  catalog_anime_id_alias: Array<Record<string, unknown>>;
  anime_alias: Array<Record<string, unknown>>;
}

function createRichDataset(): Dataset {
  const blockedId = Array.from(BLOCKED_ANILIST_IDS)[0] ?? 999999;
  return {
    catalog_anime: [
      {
        id: "anime-pub-1",
        title: "Solo Leveling",
        anilistId: 151807,
        malId: 52299,
        kitsuId: 46231,
        titleRomaji: "Ore dake Level Up na Ken",
        titleEnglish: "Solo Leveling",
        titleNative: "俺だけレベルアップな件",
        cover: "https://cdn.example/sl-cover.jpg",
        banner: "https://cdn.example/sl-banner.jpg",
        synopsis: "Hunters in gates.",
        format: "TV",
        status: "FINISHED",
        episodesCount: 12,
        year: 2024,
        season: "WINTER",
        genres: ["Action", "Adventure", "Fantasy"],
        trailerId: "abc123",
        title_norm: "solo leveling",
        search_blob: "solo leveling ore dake",
        hidden: false,
        score: 83,
        popularity: 400000,
        trending: 900,
        archived_at: null,
        episode_history: [{ episode: 1, title: "I'm Used to It" }],
        country_of_origin: "JP",
        duplicate_of_id: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
      {
        id: "anime-hidden-1",
        title: "Hidden Anime",
        anilistId: 100001,
        malId: 200001,
        kitsuId: 300001,
        titleRomaji: "Hidden Anime",
        titleEnglish: "Hidden Anime",
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "FINISHED",
        episodesCount: 1,
        year: 2024,
        season: "SPRING",
        genres: ["Drama"],
        trailerId: null,
        title_norm: "hidden anime",
        search_blob: "hidden anime",
        hidden: true,
        score: 70,
        popularity: 100,
        trending: 10,
        archived_at: null,
        episode_history: [],
        country_of_origin: "JP",
        duplicate_of_id: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:01.000Z",
      },
      {
        id: "anime-archived-1",
        title: "Archived Anime",
        anilistId: 100002,
        malId: 200002,
        kitsuId: 300002,
        titleRomaji: "Archived Anime",
        titleEnglish: "Archived Anime",
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "FINISHED",
        episodesCount: 1,
        year: 2024,
        season: "SPRING",
        genres: ["Action"],
        trailerId: null,
        title_norm: "archived anime",
        search_blob: "archived anime",
        hidden: false,
        score: 65,
        popularity: 50,
        trending: 5,
        archived_at: "2026-01-05T00:00:00.000Z",
        episode_history: [],
        country_of_origin: "JP",
        duplicate_of_id: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:02.000Z",
      },
      {
        id: "anime-cn-1",
        title: "Donghua Test",
        anilistId: 100003,
        malId: 200003,
        kitsuId: 300003,
        titleRomaji: "Donghua Test",
        titleEnglish: "Donghua Test",
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "ONA",
        status: "FINISHED",
        episodesCount: 1,
        year: 2024,
        season: "SUMMER",
        genres: ["Fantasy"],
        trailerId: null,
        title_norm: "donghua test",
        search_blob: "donghua test",
        hidden: false,
        score: 75,
        popularity: 200,
        trending: 20,
        archived_at: null,
        episode_history: [],
        country_of_origin: "CN",
        duplicate_of_id: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:03.000Z",
      },
      {
        id: "anime-blocked-1",
        title: "Blocked AniList Anime",
        anilistId: blockedId,
        malId: 200004,
        kitsuId: 300004,
        titleRomaji: "Blocked AniList Anime",
        titleEnglish: "Blocked AniList Anime",
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "FINISHED",
        episodesCount: 1,
        year: 2024,
        season: "FALL",
        genres: ["Action"],
        trailerId: null,
        title_norm: "blocked anilist anime",
        search_blob: "blocked anilist anime",
        hidden: false,
        score: 60,
        popularity: 10,
        trending: 1,
        archived_at: null,
        episode_history: [],
        country_of_origin: "JP",
        duplicate_of_id: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:04.000Z",
      },
    ],
    catalog_season: [
      {
        animeId: "anime-pub-1",
        number: 1,
        title: "Season 1",
        position: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    catalog_episode: [
      {
        id: "ep-pub-1",
        animeId: "anime-pub-1",
        seasonNumber: 1,
        number: 1,
        title: "Ep 1",
        thumbnail: "https://cdn.example/ep1.jpg",
        duration: "24:00",
        synopsis: "Opening",
        videoUrl: "https://video.example/ep1.m3u8",
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        hikari_player_episode_id: "hp-ep-1",
        audio: "sub",
        opening_start_seconds: 90,
        opening_end_seconds: 180,
        badge_lancamento: true,
        badge_novo: false,
        badge_final: false,
        published: true,
        publishedAt: "2026-01-03T00:00:00.000Z",
        createdAt: "2026-01-03T00:00:00.000Z",
        updatedAt: "2026-01-03T00:00:00.000Z",
      },
      {
        id: "ep-draft-1",
        animeId: "anime-pub-1",
        seasonNumber: 1,
        number: 2,
        title: "Ep 2 Draft",
        thumbnail: null,
        duration: "24:00",
        synopsis: null,
        videoUrl: null,
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        hikari_player_episode_id: null,
        audio: "sub",
        opening_start_seconds: null,
        opening_end_seconds: null,
        badge_lancamento: false,
        badge_novo: false,
        badge_final: false,
        published: false,
        publishedAt: null,
        createdAt: "2026-01-03T01:00:00.000Z",
        updatedAt: "2026-01-03T01:00:00.000Z",
      },
      {
        id: "ep-hidden-1",
        animeId: "anime-hidden-1",
        seasonNumber: 1,
        number: 1,
        title: "Hidden Ep",
        thumbnail: null,
        duration: "24:00",
        synopsis: null,
        videoUrl: "https://video.example/hidden.m3u8",
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        hikari_player_episode_id: null,
        audio: "sub",
        opening_start_seconds: null,
        opening_end_seconds: null,
        badge_lancamento: false,
        badge_novo: false,
        badge_final: false,
        published: true,
        publishedAt: "2026-01-03T02:00:00.000Z",
        createdAt: "2026-01-03T02:00:00.000Z",
        updatedAt: "2026-01-03T02:00:00.000Z",
      },
      {
        id: "ep-archived-1",
        animeId: "anime-archived-1",
        seasonNumber: 1,
        number: 1,
        title: "Archived Ep",
        thumbnail: null,
        duration: "24:00",
        synopsis: null,
        videoUrl: "https://video.example/arch.m3u8",
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        hikari_player_episode_id: null,
        audio: "sub",
        opening_start_seconds: null,
        opening_end_seconds: null,
        badge_lancamento: false,
        badge_novo: false,
        badge_final: false,
        published: true,
        publishedAt: "2026-01-03T03:00:00.000Z",
        createdAt: "2026-01-03T03:00:00.000Z",
        updatedAt: "2026-01-03T03:00:00.000Z",
      },
      {
        id: "ep-cn-1",
        animeId: "anime-cn-1",
        seasonNumber: 1,
        number: 1,
        title: "CN Ep",
        thumbnail: null,
        duration: "24:00",
        synopsis: null,
        videoUrl: "https://video.example/cn.m3u8",
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        hikari_player_episode_id: null,
        audio: "sub",
        opening_start_seconds: null,
        opening_end_seconds: null,
        badge_lancamento: false,
        badge_novo: false,
        badge_final: false,
        published: true,
        publishedAt: "2026-01-03T04:00:00.000Z",
        createdAt: "2026-01-03T04:00:00.000Z",
        updatedAt: "2026-01-03T04:00:00.000Z",
      },
      {
        id: "ep-blocked-1",
        animeId: "anime-blocked-1",
        seasonNumber: 1,
        number: 1,
        title: "Blocked Ep",
        thumbnail: null,
        duration: "24:00",
        synopsis: null,
        videoUrl: "https://video.example/blocked.m3u8",
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        hikari_player_episode_id: null,
        audio: "sub",
        opening_start_seconds: null,
        opening_end_seconds: null,
        badge_lancamento: false,
        badge_novo: false,
        badge_final: false,
        published: true,
        publishedAt: "2026-01-03T05:00:00.000Z",
        createdAt: "2026-01-03T05:00:00.000Z",
        updatedAt: "2026-01-03T05:00:00.000Z",
      },
    ],
    episode_sources: [
      {
        id: "src-pub-1",
        episode_id: "ep-pub-1",
        provider: "hls-direct",
        external_id: "ext-1",
        lang: "sub",
        quality: "1080p",
        priority: 1,
        status: "active",
        fail_count: 0,
        last_checked_at: "2026-01-03T00:05:00.000Z",
        name_path: "sl",
        url_path: "/ep1.m3u8",
        img_url: null,
        page_url: "https://player.example/ep1",
        direct_url: "https://cdn.example/ep1.m3u8",
        resolved_at: "2026-01-03T00:05:00.000Z",
        created_at: "2026-01-03T00:05:00.000Z",
      },
      {
        id: "src-hidden-1",
        episode_id: "ep-hidden-1",
        provider: "hls-direct",
        external_id: "ext-h1",
        lang: "sub",
        quality: "1080p",
        priority: 1,
        status: "active",
        fail_count: 0,
        last_checked_at: null,
        name_path: "hid",
        url_path: "/h1.m3u8",
        img_url: null,
        page_url: null,
        direct_url: "https://cdn.example/h1.m3u8",
        resolved_at: null,
        created_at: "2026-01-03T02:05:00.000Z",
      },
      {
        id: "src-archived-1",
        episode_id: "ep-archived-1",
        provider: "hls-direct",
        external_id: "ext-a1",
        lang: "sub",
        quality: "1080p",
        priority: 1,
        status: "active",
        fail_count: 0,
        last_checked_at: null,
        name_path: "arch",
        url_path: "/a1.m3u8",
        img_url: null,
        page_url: null,
        direct_url: "https://cdn.example/a1.m3u8",
        resolved_at: null,
        created_at: "2026-01-03T03:05:00.000Z",
      },
      {
        id: "src-cn-1",
        episode_id: "ep-cn-1",
        provider: "hls-direct",
        external_id: "ext-cn1",
        lang: "sub",
        quality: "1080p",
        priority: 1,
        status: "active",
        fail_count: 0,
        last_checked_at: null,
        name_path: "cn",
        url_path: "/cn1.m3u8",
        img_url: null,
        page_url: null,
        direct_url: "https://cdn.example/cn1.m3u8",
        resolved_at: null,
        created_at: "2026-01-03T04:05:00.000Z",
      },
      {
        id: "src-blocked-1",
        episode_id: "ep-blocked-1",
        provider: "hls-direct",
        external_id: "ext-b1",
        lang: "sub",
        quality: "1080p",
        priority: 1,
        status: "active",
        fail_count: 0,
        last_checked_at: null,
        name_path: "blk",
        url_path: "/blk1.m3u8",
        img_url: null,
        page_url: null,
        direct_url: "https://cdn.example/blk1.m3u8",
        resolved_at: null,
        created_at: "2026-01-03T05:05:00.000Z",
      },
    ],
    catalog_anime_id_alias: [
      {
        old_id: "old-sl-1",
        current_id: "anime-pub-1",
        anilist_id: 151807,
        mal_id: 52299,
        kitsu_id: 46231,
        title_norm: "solo leveling",
        format: "TV",
        year: 2024,
        is_dubbed: false,
        episode_history: [],
        archived_at: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    anime_alias: [
      {
        anime_id: "anime-pub-1",
        alias: "Ore dake Level Up na Ken",
        alias_norm: "ore dake level up na ken",
      },
    ],
  };
}

function createMockNeonSql(
  dataset: Dataset,
  onQuery?: (sqlText: string, params: unknown[]) => void,
): { sql: Sql; queryCount: () => number } {
  let count = 0;

  const run = async <T>(text: string, params: unknown[] = []): Promise<T[]> => {
    count += 1;
    onQuery?.(text, params);
    const normalized = text.replace(/\s+/g, " ").trim();

    if (normalized.includes('FROM "catalog_anime_id_alias"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_anime_id_alias.filter((r) =>
          idSet.has(String(r.old_id)),
        ) as T[];
      }
      if (normalized.includes('ORDER BY "old_id" ASC')) {
        const sorted = [...dataset.catalog_anime_id_alias].sort((a, b) =>
          String(a.old_id).localeCompare(String(b.old_id)),
        );
        if (params.length === 2) {
          const [cid, lim] = params as [string, number];
          return sorted
            .filter((r) => String(r.old_id) > cid)
            .slice(0, lim) as T[];
        }
        if (params.length === 1) {
          return sorted.slice(0, Number(params[0])) as T[];
        }
        return sorted as T[];
      }
      const sorted = [...dataset.catalog_anime_id_alias].sort((a, b) =>
        `${a.updated_at}\u0000${a.old_id}`.localeCompare(
          `${b.updated_at}\u0000${b.old_id}`,
        ),
      );
      if (params.length >= 3) {
        const [cts, cid, lim] = params as [string, string, number];
        return sorted
          .filter(
            (r) =>
              String(r.updated_at) > cts ||
              (String(r.updated_at) === cts && String(r.old_id) > cid),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    if (normalized.includes('FROM "catalog_anime"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_anime.filter((r) => idSet.has(String(r.id))) as T[];
      }
      const sorted = [...dataset.catalog_anime].sort((a, b) =>
        `${a.updatedAt}\u0000${a.id}`.localeCompare(`${b.updatedAt}\u0000${b.id}`),
      );
      if (params.length >= 3) {
        const [cts, cid, lim] = params as [string, string, number];
        return sorted
          .filter(
            (r) =>
              String(r.updatedAt) > cts ||
              (String(r.updatedAt) === cts && String(r.id) > cid),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    if (normalized.includes('FROM "catalog_season"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_season.filter((r) =>
          idSet.has(String(r.animeId)),
        ) as T[];
      }
      if (normalized.includes('ORDER BY "animeId" ASC, "number" ASC')) {
        const sorted = [...dataset.catalog_season].sort((a, b) => {
          const cmpAnime = String(a.animeId).localeCompare(String(b.animeId));
          return cmpAnime !== 0 ? cmpAnime : Number(a.number) - Number(b.number);
        });
        if (params.length === 3) {
          const [aid, num, lim] = params as [string, number, number];
          return sorted
            .filter(
              (r) =>
                String(r.animeId) > aid ||
                (String(r.animeId) === aid && Number(r.number) > num),
            )
            .slice(0, lim) as T[];
        }
        if (params.length === 1) {
          return sorted.slice(0, Number(params[0])) as T[];
        }
        return sorted as T[];
      }
      const sorted = [...dataset.catalog_season].sort((a, b) => {
        const ka = `${a.createdAt}\u0000${a.animeId}\u0000${String(a.number).padStart(6, "0")}`;
        const kb = `${b.createdAt}\u0000${b.animeId}\u0000${String(b.number).padStart(6, "0")}`;
        return ka.localeCompare(kb);
      });
      if (params.length >= 4) {
        const [cts, aid, num, lim] = params as [string, string, number, number];
        return sorted
          .filter(
            (r) =>
              String(r.createdAt) > cts ||
              (String(r.createdAt) === cts &&
                (String(r.animeId) > aid ||
                  (String(r.animeId) === aid && Number(r.number) > num))),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    if (
      normalized.includes('FROM "catalog_episode"') &&
      !normalized.includes('FROM "episode_sources"')
    ) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.catalog_episode.filter((r) =>
          idSet.has(String(r.id)),
        ) as T[];
      }
      const sorted = [...dataset.catalog_episode].sort((a, b) =>
        `${a.updatedAt}\u0000${a.id}`.localeCompare(`${b.updatedAt}\u0000${b.id}`),
      );
      if (params.length >= 3) {
        const [cts, cid, lim] = params as [string, string, number];
        return sorted
          .filter(
            (r) =>
              String(r.updatedAt) > cts ||
              (String(r.updatedAt) === cts && String(r.id) > cid),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    if (normalized.includes('FROM "episode_sources"')) {
      const epMap = new Map(
        dataset.catalog_episode.map((e) => [String(e.id), e]),
      );
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.episode_sources.filter(
          (s) => epMap.has(String(s.episode_id)) && idSet.has(String(s.id)),
        ) as T[];
      }
      const pubMap = new Map(
        dataset.catalog_episode.map((e) => [String(e.id), Boolean(e.published)]),
      );
      const needsJoinPublished = normalized.includes('ce."published" = true');
      const eligible = needsJoinPublished
        ? dataset.episode_sources.filter((s) => pubMap.get(String(s.episode_id)) === true)
        : dataset.episode_sources;
      if (normalized.includes('ORDER BY es."id" ASC')) {
        const sorted = [...eligible].sort((a, b) =>
          String(a.id).localeCompare(String(b.id)),
        );
        if (params.length === 2) {
          const [cid, lim] = params as [string, number];
          return sorted
            .filter((r) => String(r.id) > cid)
            .slice(0, lim) as T[];
        }
        if (params.length === 1) {
          return sorted.slice(0, Number(params[0])) as T[];
        }
        return sorted as T[];
      }
      const computeSyncTs = (s: Record<string, unknown>) => {
        const ep = epMap.get(String(s.episode_id));
        const candidates = [
          s.created_at,
          s.last_checked_at,
          s.resolved_at,
          ep?.updatedAt,
        ]
          .filter((v): v is string => typeof v === "string" && v.length > 0)
          .sort();
        return candidates[candidates.length - 1] ?? String(s.created_at);
      };
      const sorted = [...eligible]
        .map((s): Record<string, unknown> => ({ ...s, sync_cursor_ts: computeSyncTs(s) }))
        .sort((a, b) =>
          `${a.sync_cursor_ts}\u0000${a.id}`.localeCompare(
            `${b.sync_cursor_ts}\u0000${b.id}`,
          ),
        );
      if (params.length >= 3) {
        const [cts, cid, lim] = params as [string, string, number];
        return sorted
          .filter(
            (r) =>
              String(r.sync_cursor_ts) > cts ||
              (String(r.sync_cursor_ts) === cts && String(r.id) > cid),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    if (normalized.includes('FROM "anime_alias"')) {
      if (normalized.includes("ANY($1") && Array.isArray(params[0])) {
        const idSet = new Set((params[0] as unknown[]).map(String));
        return dataset.anime_alias.filter((r) =>
          idSet.has(String(r.anime_id)),
        ) as T[];
      }
      const sorted = [...dataset.anime_alias].sort((a, b) =>
        `${a.anime_id}\u0000${a.alias_norm}`.localeCompare(
          `${b.anime_id}\u0000${b.alias_norm}`,
        ),
      );
      if (params.length >= 3) {
        const [aid, anorm, lim] = params as [string, string, number];
        return sorted
          .filter(
            (r) =>
              String(r.anime_id) > aid ||
              (String(r.anime_id) === aid && String(r.alias_norm) > anorm),
          )
          .slice(0, lim) as T[];
      }
      if (params.length === 1) {
        return sorted.slice(0, Number(params[0])) as T[];
      }
      return sorted as T[];
    }

    throw new Error(`Unexpected SQL in mock: ${normalized}`);
  };

  const sql = (async <T>(strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1] ?? ""}`;
    }
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = run;
  return { sql, queryCount: () => count };
}

test("1. Ping SELECT 1 simulado, sem credenciais e sanitização de tokens", async () => {
  const client = createMemoryClient();
  const okPing = await pingTurso({ clientOverride: client });
  assert.equal(okPing.ok, true);
  assert.equal(okPing.status, "ok");
  assert.equal(okPing.selectResult, 1);

  const missingPing = await pingTurso({
    envOverride: { TURSO_DATABASE_URL: "", TURSO_AUTH_TOKEN: "" },
  });
  assert.equal(missingPing.ok, false);
  assert.equal(missingPing.status, "unconfigured");
  assert.equal(missingPing.reason, "missing_both");

  const secretToken = "eyJhbGciOiJFZERTQSJ9.supersecretpayload.signature";
  const secretUrl = "libsql://secret-db-prod.turso.io";
  const failingClient = {
    async execute() {
      throw new Error(
        `401 unauthorized at ${secretUrl} with Bearer ${secretToken}`,
      );
    },
  } as unknown as Client;
  const authFail = await pingTurso({
    clientOverride: failingClient,
    envOverride: { TURSO_DATABASE_URL: secretUrl, TURSO_AUTH_TOKEN: secretToken },
  });
  assert.equal(authFail.ok, false);
  assert.equal(authFail.status, "unauthorized");
  assert.ok(!authFail.errorMessage?.includes(secretToken));
  assert.ok(!authFail.errorMessage?.includes("secret-db-prod.turso.io"));
});

test("2. Inspeção de schema detecta compatibilidade, índices ausentes e migrations pendentes sem aplicar DDL", async () => {
  const emptyClient = createMemoryClient();
  const emptyReadiness = await verifyTursoCatalogReadiness({
    clientOverride: emptyClient,
    bypassCache: true,
  });
  assert.equal(emptyReadiness.ready, false);
  assert.equal(emptyReadiness.schemaValid, false);
  assert.equal(emptyReadiness.currentVersion, 0);
  assert.equal(emptyReadiness.errorCode, "SCHEMA_NOT_READY");
  assert.ok(emptyReadiness.missingTables.includes("catalog_anime"));
  assert.equal(
    emptyReadiness.pendingMigrations?.length,
    TURSO_CATALOG_MIGRATION_MANIFEST.length,
  );
  // Confirma que a inspeção somente leitura não criou tabelas
  const afterTables = await emptyClient.execute(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  );
  assert.equal(afterTables.rows.length, 0);

  // Aplica somente v1 (simula migration v2 pendente)
  const v1OnlyClient = createMemoryClient();
  await v1OnlyClient.execute(
    `CREATE TABLE "_turso_migrations" ("version" INTEGER PRIMARY KEY, "name" TEXT NOT NULL, "applied_at" TEXT NOT NULL)`,
  );
  for (const stmt of TURSO_CATALOG_MIGRATIONS[0]!.statements) {
    await v1OnlyClient.execute(stmt);
  }
  await v1OnlyClient.execute({
    sql: `INSERT INTO "_turso_migrations" ("version", "name", "applied_at") VALUES (?, ?, ?)`,
    args: [1, TURSO_CATALOG_MIGRATIONS[0]!.name, new Date().toISOString()],
  });

  const v1Inspect = await inspectTursoCatalogSchema({ clientOverride: v1OnlyClient });
  assert.equal(v1Inspect.schemaValid, false);
  assert.equal(v1Inspect.currentVersion, 1);
  assert.deepEqual(v1Inspect.pendingMigrations, [
    { version: 2, name: "0002_turso_public_catalog_indexes" },
    { version: 3, name: "0003_turso_catalog_additional_indexes" },
    { version: 4, name: "0004_turso_catalog_search_fts5" },
    { version: 5, name: "0005_turso_catalog_fts5_trigger_repair" },
    { version: 6, name: "0006_turso_catalog_show_in_recent" },
    { version: 7, name: "0007_turso_catalog_metadata" },
  ]);
  assert.equal(v1Inspect.missingTables.length, 0);
  assert.equal(
    v1Inspect.missingIndexes.length,
    TURSO_EXPECTED_CATALOG_INDEXES.length,
  );

  // Schema completo + remoção de 1 índice deve falhar na validação de índices
  const fullClient = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: fullClient });
  const fullInspect = await inspectTursoCatalogSchema({ clientOverride: fullClient });
  assert.equal(fullInspect.schemaValid, true);
  assert.equal(fullInspect.currentVersion, LATEST_TURSO_CATALOG_SCHEMA_VERSION);
  assert.deepEqual(fullInspect.missingIndexes, []);
  assert.deepEqual(fullInspect.pendingMigrations, []);

  await fullClient.execute(`DROP INDEX "anime_alias_norm_idx"`);
  const missingOneIdx = await verifyTursoCatalogReadiness({
    clientOverride: fullClient,
    bypassCache: true,
  });
  assert.equal(missingOneIdx.ready, false);
  assert.equal(missingOneIdx.schemaValid, false);
  assert.deepEqual(missingOneIdx.missingIndexes, ["anime_alias_norm_idx"]);
});

test("3. Consistência do manifesto de índices e migrations com TURSO_CATALOG_MIGRATIONS", () => {
  const indexNamesInMigrations: string[] = [];
  for (const mig of TURSO_CATALOG_MIGRATIONS) {
    for (const sql of mig.statements) {
      const m = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"([^"]+)"/i.exec(
        sql,
      );
      if (m?.[1]) {
        indexNamesInMigrations.push(m[1]);
      }
    }
  }
  assert.deepEqual(
    [...TURSO_EXPECTED_CATALOG_INDEXES].sort(),
    [...indexNamesInMigrations].sort(),
  );
  assert.deepEqual(
    TURSO_CATALOG_MIGRATION_MANIFEST.map((m) => ({ version: m.version, name: m.name })),
    TURSO_CATALOG_MIGRATIONS.map((m) => ({ version: m.version, name: m.name })),
  );
});

test("4. Validação de coordenação Upstash Redis: chave isolada, NX/EX, Lua EVAL, exclusão mútua, limpeza e recusa de fallback local", async () => {
  const { redis, store, ttls, setCalls } = createPrevalidationMockRedis();
  store.set("hikari:catalog:index:v1", "real-cache-must-remain-untouched");
  store.set(TURSO_SYNC_LOCK_KEY, "other-lock-must-remain-untouched");

  const validation = await validateUpstashCoordination({
    redisClient: redis,
    ttlSeconds: 12,
  });

  assert.equal(validation.ok, true);
  assert.equal(validation.connected, true);
  assert.equal(validation.nxSupported, true);
  assert.equal(validation.exSupported, true);
  assert.equal(validation.evalLuaSupported, true);
  assert.equal(validation.lockAcquireVerified, true);
  assert.equal(validation.lockMutualExclusionVerified, true);
  assert.equal(validation.lockRenewWrongTokenRejected, true);
  assert.equal(validation.lockRenewOwnerVerified, true);
  assert.equal(validation.lockReleaseWrongTokenRejected, true);
  assert.equal(validation.lockReleaseOwnerVerified, true);
  assert.equal(validation.probeCleanedUp, true);
  assert.equal(validation.localMemoryFallbackAllowed, false);
  assert.equal(validation.limitations.length, 0);

  // Somente chave de probe isolada foi gravada, com TTL curto, e foi limpa
  assert.equal(setCalls.length, 2);
  assert.ok(setCalls[0]!.key.startsWith("hikari:validation:turso-lock-probe:"));
  assert.equal(setCalls[0]!.nx, true);
  assert.equal(setCalls[0]!.ex, 12);
  assert.equal(ttls.has(setCalls[0]!.key), false);
  assert.equal(
    store.get("hikari:catalog:index:v1"),
    "real-cache-must-remain-untouched",
  );
  assert.equal(store.get(TURSO_SYNC_LOCK_KEY), "other-lock-must-remain-untouched");

  // Simula plano/API Upstash bloqueando EVAL Lua -> registra limitação e não usa memória local
  const blockedLua = createPrevalidationMockRedis({ throwOnEval: true });
  const luaFail = await validateUpstashCoordination({
    redisClient: blockedLua.redis,
  });
  assert.equal(luaFail.ok, false);
  assert.equal(luaFail.evalLuaSupported, false);
  assert.equal(luaFail.probeCleanedUp, true);
  assert.equal(luaFail.localMemoryFallbackAllowed, false);
  assert.ok(luaFail.limitations.some((l) => l.includes("EVAL/Lua")));

  // Sem variáveis Upstash no ambiente -> reporta ausente sem fallback em memória
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  const unconfigured = await validateUpstashCoordination({ redisClient: null });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.urlPresent, false);
  assert.equal(unconfigured.tokenPresent, false);
  assert.equal(unconfigured.localMemoryFallbackAllowed, false);
});

test("5. Atomicidade do cursor no sincronizador: falha no lote 2 preserva cursor do lote 1 e retoma sem pular registros", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  const { redis } = createPrevalidationMockRedis();
  const base = createRichDataset();
  const baseAnime = base.catalog_anime[0]!;
  const multiDataset: Dataset = {
    catalog_anime: [
      { ...baseAnime, id: "a-1", anilistId: 101, malId: 201, kitsuId: 301, updatedAt: "2026-02-01T00:00:01.000Z" },
      { ...baseAnime, id: "a-2", anilistId: 102, malId: 202, kitsuId: 302, updatedAt: "2026-02-01T00:00:02.000Z" },
      { ...baseAnime, id: "a-3", anilistId: 103, malId: 203, kitsuId: 303, updatedAt: "2026-02-01T00:00:03.000Z" },
      { ...baseAnime, id: "a-4", anilistId: 104, malId: 204, kitsuId: 304, updatedAt: "2026-02-01T00:00:04.000Z" },
    ],
    catalog_season: [],
    catalog_episode: [],
    episode_sources: [],
    catalog_anime_id_alias: [],
    anime_alias: [],
  };

  let batchCall = 0;
  const wrappedClient: Client = {
    execute: (stmt: unknown) => client.execute(stmt as never),
    batch: async (stmts: unknown, mode?: unknown) => {
      batchCall += 1;
      if (batchCall === 2) {
        throw new Error("SQLITE_CONSTRAINT: simulated permanent batch failure");
      }
      return client.batch(stmts as never, mode as never);
    },
    close: () => client.close(),
  } as unknown as Client;

  const { sql } = createMockNeonSql(multiDataset);
  const failedRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: wrappedClient,
    neonSql: sql,
    redisClient: redis,
    entities: ["catalog_anime"],
    batchSize: 2,
    maxTransientRetries: 0,
  });

  assert.equal(failedRun.ok, false);
  assert.equal(failedRun.entities.catalog_anime.status, "failed");
  assert.equal(failedRun.entities.catalog_anime.cursorId, "a-2");
  assert.equal(
    failedRun.entities.catalog_anime.cursorTs,
    "2026-02-01T00:00:02.000Z",
  );

  // Confirma que somente lote 1 (a-1, a-2) persistiu no Turso e o cursor ficou em a-2
  const rowsAfterFail = await client.execute(`SELECT id FROM catalog_anime ORDER BY id ASC`);
  assert.deepEqual(
    rowsAfterFail.rows.map((r) => String((r as Record<string, unknown>).id)),
    ["a-1", "a-2"],
  );
  const stateAfterFail = await client.execute(
    `SELECT cursor_id, status FROM turso_sync_state WHERE entity = 'catalog_anime'`,
  );
  assert.equal(
    String((stateAfterFail.rows[0] as Record<string, unknown>).cursor_id),
    "a-2",
  );
  assert.equal(
    String((stateAfterFail.rows[0] as Record<string, unknown>).status),
    "failed",
  );

  // Retomada com cliente saudável deve inserir a-3 e a-4 a partir do cursor a-2
  const resumed = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
    entities: ["catalog_anime"],
    batchSize: 2,
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.inserted, 2);
  const rowsAfterResume = await client.execute(
    `SELECT id FROM catalog_anime ORDER BY id ASC`,
  );
  assert.deepEqual(
    rowsAfterResume.rows.map((r) => String((r as Record<string, unknown>).id)),
    ["a-1", "a-2", "a-3", "a-4"],
  );
});

test("6. Retentativa transitória controlada respeita lock distribuído e não retenta erro de configuração", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  const { redis } = createPrevalidationMockRedis();
  const ds = createRichDataset();
  const { sql } = createMockNeonSql({
    ...ds,
    catalog_season: [],
    catalog_episode: [],
    episode_sources: [],
    catalog_anime_id_alias: [],
    anime_alias: [],
  });

  let transientAttempts = 0;
  const flakyClient: Client = {
    execute: (stmt: unknown) => client.execute(stmt as never),
    batch: async (stmts: unknown, mode?: unknown) => {
      transientAttempts += 1;
      if (transientAttempts === 1) {
        throw new Error("ETIMEDOUT: temporary network timeout");
      }
      return client.batch(stmts as never, mode as never);
    },
    close: () => client.close(),
  } as unknown as Client;

  const retrySuccess = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: flakyClient,
    neonSql: sql,
    redisClient: redis,
    entities: ["catalog_anime"],
    batchSize: 10,
    maxTransientRetries: 2,
    retryBackoffMs: 5,
  });
  assert.equal(retrySuccess.ok, true);
  assert.equal(retrySuccess.transientRetries, 1);

  // Se o lock for perdido antes da retentativa, deve abortar com lock_lost
  const client2 = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client2 });
  const loseLockMock = createPrevalidationMockRedis({ loseLockAfterRenewCall: 1 });
  let clock = 1000;
  const flakyClient2: Client = {
    execute: (stmt: unknown) => client2.execute(stmt as never),
    batch: async () => {
      clock += 60_000; // força verificação/renovação do lock na retentativa
      throw new Error("fetch failed network reset");
    },
    close: () => client2.close(),
  } as unknown as Client;

  const abortedLockLost = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: flakyClient2,
    neonSql: sql,
    redisClient: loseLockMock.redis,
    entities: ["catalog_anime"],
    batchSize: 10,
    maxTransientRetries: 2,
    retryBackoffMs: 1,
    lockRenewThresholdMs: 10_000,
    now: () => clock,
  });
  assert.equal(abortedLockLost.ok, false);
  assert.equal(abortedLockLost.lockLost, true);
  assert.equal(abortedLockLost.reason, "lock_lost");

  // Erro não transitório não deve gerar retentativas
  const client3 = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client3 });
  const nonTransientClient: Client = {
    execute: (stmt: unknown) => client3.execute(stmt as never),
    batch: async () => {
      throw new TursoError("Config invalid", "CONFIG_ERROR");
    },
    close: () => client3.close(),
  } as unknown as Client;

  const noRetryRun = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: nonTransientClient,
    neonSql: sql,
    redisClient: redis,
    entities: ["catalog_anime"],
    maxTransientRetries: 2,
    retryBackoffMs: 1,
  });
  assert.equal(noRetryRun.ok, false);
  assert.equal(noRetryRun.transientRetries, 0);
});

test("7. Preset conservador da primeira sincronização e bloqueio padrão com zero consultas ao Neon", async () => {
  assert.equal(TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.batchSize, 50);
  assert.equal(TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.maxBatches, 20);
  assert.equal(TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.maxDurationMs, 25_000);
  assert.equal(TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.requiresSyncEnabledFlag, true);
  assert.equal(TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.autoExecuteCron, false);

  const conservativeOpts = getTursoConservativeInitialSyncOptions({
    maxBatches: 1,
  });
  assert.equal(conservativeOpts.preset, "conservative_initial");
  assert.equal(conservativeOpts.batchSize, 50);
  assert.equal(conservativeOpts.maxBatches, 1);

  // Sem flag habilitada, não deve tocar Neon mesmo com preset conservador
  delete process.env.TURSO_CATALOG_SYNC_ENABLED;
  const client = createMemoryClient();
  const { redis } = createPrevalidationMockRedis();
  const { sql, queryCount } = createMockNeonSql(createRichDataset());

  const blocked = await syncCatalogNeonToTurso({
    ...getTursoConservativeInitialSyncOptions(),
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reason, "sync_disabled");
  assert.equal(queryCount(), 0);

  // Handler HTTP POST também bloqueia com 403 quando sync está desabilitado
  const handlers = createTursoCatalogApiHandlers({
    checkSameSite: () => {},
    verifyAdmin: async () => ({
      id: "admin-1",
      email: "admin@hikari.test",
      name: "Admin",
      role: "admin",
    }),
    isSyncEnabled: () => false,
  });
  const req = new Request("https://hikari.local/api/admin/turso-catalog", {
    method: "POST",
    headers: {
      origin: "https://hikari.local",
      host: "hikari.local",
      "content-type": "application/json",
    },
    body: JSON.stringify({ preset: "conservative_initial" }),
  });
  const res = await handlers.POST(req);
  assert.equal(res.status, 403);
  const payload = (await res.json()) as Record<string, unknown>;
  assert.equal(payload.reason, "sync_disabled");

  // Com allowExecutionForTest + budget maxBatches=1, sinaliza hasMorePending e pauseRecommendedMs
  await ensureTursoCatalogSchema({ clientOverride: client });
  const partialRun = await syncCatalogNeonToTurso({
    ...getTursoConservativeInitialSyncOptions({ maxBatches: 1 }),
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(partialRun.ok, true);
  assert.equal(partialRun.conservativePresetApplied, true);
  assert.equal(partialRun.hasMorePending, true);
  assert.equal(
    partialRun.pauseRecommendedMs,
    TURSO_INITIAL_SYNC_CONSERVATIVE_CONFIG.recommendedPauseBetweenRunsMs,
  );
  assert.ok(partialRun.nextResumeEntity !== null);
});

test("8. Correção de segurança em episode_sources bloqueia episódios despublicados e animes ocultos/arquivados/CN/bloqueados", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  const { redis } = createPrevalidationMockRedis();
  const ds = createRichDataset();
  const { sql } = createMockNeonSql(ds);

  const syncRes = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(syncRes.ok, true);

  // Publicado e visível -> retorna normalmente sem vazar campos privados
  const pubSources = await listTursoEpisodeSources(
    "ep-pub-1",
    undefined,
    { clientOverride: client },
  );
  assert.equal(pubSources.length, 1);
  assert.equal(pubSources[0]!.id, "src-pub-1");
  assert.equal("authorId" in pubSources[0]!, false);
  assert.equal("manual_fields" in pubSources[0]!, false);

  const pubResolved = await resolveTursoEpisodeSource(
    "ep-pub-1",
    undefined,
    { clientOverride: client },
  );
  assert.ok(pubResolved);
  assert.equal(pubResolved.directUrl, "https://cdn.example/ep1.m3u8");

  // Episódio oculto, arquivado, CN ou bloqueado por AniList ID -> bloqueado
  for (const blockedEpId of [
    "ep-hidden-1",
    "ep-archived-1",
    "ep-cn-1",
    "ep-blocked-1",
  ]) {
    const listed = await listTursoEpisodeSources(
      blockedEpId,
      undefined,
      { clientOverride: client },
    );
    assert.deepEqual(
      listed,
      [],
      `Expected empty sources for restricted episode ${blockedEpId}`,
    );
    const resolved = await resolveTursoEpisodeSource(
      blockedEpId,
      undefined,
      { clientOverride: client },
    );
    assert.deepEqual(resolved, {
      directUrl: null,
      iframeUrl: null,
      unavailable: true,
    });
  }

  // Simula episódio que tinha source sincronizada e depois foi despublicado no Neon (published=0 no Turso)
  await client.execute({
    sql: `UPDATE "catalog_episode" SET "published" = 0 WHERE "id" = ?`,
    args: ["ep-pub-1"],
  });
  const afterUnpublishList = await listTursoEpisodeSources(
    "ep-pub-1",
    undefined,
    { clientOverride: client },
  );
  assert.deepEqual(afterUnpublishList, []);
  const afterUnpublishResolve = await resolveTursoEpisodeSource(
    "ep-pub-1",
    undefined,
    { clientOverride: client },
  );
  assert.deepEqual(afterUnpublishResolve, {
    directUrl: null,
    iframeUrl: null,
    unavailable: true,
  });
});

test("9. Ferramenta Neon↔Turso Integrity: paridade total, normalização de hashes, proteção do Neon e detecção de anomalias", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  const { redis } = createPrevalidationMockRedis();
  const ds = createRichDataset();
  const { sql } = createMockNeonSql(ds);

  // Guarda de proteção impede leitura real do Neon sem allowNeonRead: true
  await assert.rejects(
    () => compareNeonAndTursoCatalogIntegrity({ clientOverride: client }),
    (err: unknown) =>
      err instanceof TursoError && err.code === "CONFIG_ERROR",
  );

  // Sincroniza dataset rico completo
  const syncRes = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: client,
    neonSql: sql,
    redisClient: redis,
  });
  assert.equal(syncRes.ok, true);

  // Paridade perfeita (mesmo havendo ep-draft-1 unpublished não sincronizado)
  const parityOk = await compareNeonAndTursoCatalogIntegrity({
    neonSql: sql,
    clientOverride: client,
    batchSize: 2,
  });
  assert.equal(parityOk.ok, true);
  assert.equal(parityOk.orphans.totalNeonOrphans, 0);
  assert.equal(parityOk.orphans.totalTursoOrphans, 0);
  assert.equal(parityOk.externalIds.match, true);
  assert.equal(parityOk.visibility.neon.animeHidden, 1);
  assert.equal(parityOk.visibility.neon.animeArchived, 1);
  assert.equal(parityOk.visibility.neon.animeCountryCn, 1);
  assert.equal(parityOk.visibility.neon.episodesUnpublished, 1);
  assert.equal(parityOk.entities.catalog_episode.neonTotalCount, 6);
  assert.equal(parityOk.entities.catalog_episode.neonSyncEligibleCount, 5);
  assert.equal(parityOk.entities.catalog_episode.tursoCount, 5);

  // Invariância de normalização (Date, +00:00, Postgres array {A,B}, chaves JSON fora de ordem e ordem inversa das linhas)
  const reorderedVariantDs: Dataset = {
    ...ds,
    catalog_anime: [...ds.catalog_anime].reverse().map((anime) => {
      if (anime.id !== "anime-pub-1") return anime;
      return {
        ...anime,
        genres: "{Action,Adventure,Fantasy}",
        episode_history: [{ title: "I'm Used to It", episode: 1 }],
        createdAt: new Date("2026-01-01T00:00:00+00:00"),
        updatedAt: "2026-01-02T00:00:00+00:00",
      };
    }),
  };
  const { sql: variantSql } = createMockNeonSql(reorderedVariantDs);
  const normReport = await compareNeonAndTursoCatalogIntegrity({
    neonSql: variantSql,
    clientOverride: client,
  });
  assert.equal(normReport.ok, true);
  assert.equal(
    normReport.entities.catalog_anime.neonTableHash,
    parityOk.entities.catalog_anime.neonTableHash,
  );

  // Detecta divergência de hash, registro extra, órfão e erro de ID externo
  await client.execute({
    sql: `UPDATE "catalog_anime" SET "malId" = 999999 WHERE "id" = 'anime-pub-1'`,
    args: [],
  });
  await client.execute({
    sql: `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt") VALUES ('extra-anime', 'Extra', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    args: [],
  });
  await client.execute({
    sql: `INSERT INTO "episode_sources" ("id", "episode_id", "provider") VALUES ('orphan-src', 'ep-does-not-exist', 'hls-direct')`,
    args: [],
  });

  const brokenReport = await compareNeonAndTursoCatalogIntegrity({
    neonSql: sql,
    clientOverride: client,
  });
  assert.equal(brokenReport.ok, false);
  assert.equal(brokenReport.externalIds.match, false);
  assert.ok(brokenReport.externalIds.mismatchedAnimeIds.includes("anime-pub-1"));
  assert.ok(brokenReport.entities.catalog_anime.extraIds.includes("extra-anime"));
  assert.ok(brokenReport.entities.catalog_anime.hashMatch === false);
  assert.ok(
    brokenReport.orphans.turso.sourcesWithoutEpisode.includes("orphan-src"),
  );
  assert.ok(brokenReport.orphans.totalTursoOrphans >= 1);
});

test("10. Flags padrão permanecem em Neon/sync desabilitado, diagnóstico é seguro e Redis isola prefixo :src:turso", async () => {
  delete process.env.HIKARI_CATALOG_READ_SOURCE;
  delete process.env.TURSO_CATALOG_SYNC_ENABLED;
  assert.equal(getConfiguredCatalogReadSource(), "neon");
  assert.equal(isTursoCatalogReadEnabled(), false);
  assert.equal(isTursoCatalogSyncEnabled(), false);

  assert.equal(getActiveRedisCatalogSource(), "neon");
  assert.equal(
    resolveCatalogScopedRedisKey("hikari:catalog:index:v1", "neon"),
    "hikari:catalog:index:v1",
  );
  assert.equal(
    resolveCatalogScopedRedisKey("hikari:catalog:index:v1", "turso"),
    "hikari:catalog:index:v1:src:turso",
  );

  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });
  const { redis } = createPrevalidationMockRedis();
  const diag = await getTursoCatalogDiagnostics({
    clientOverride: client,
    redisClient: redis,
  });
  assert.equal(diag.neonTouched, false);
  assert.equal(diag.readSource, "neon");
  assert.equal(diag.syncEnabled, false);
  assert.equal(diag.schemaValid, true);
  assert.equal(diag.missingIndexes?.length, 0);
  assert.equal(diag.pendingMigrations?.length, 0);
  assert.equal(diag.upstashCoordination?.ok, true);
  assert.equal(diag.conservativeInitialSyncConfig?.batchSize, 50);
});

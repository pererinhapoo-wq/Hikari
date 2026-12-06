import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import { invalidateSelectiveCatalogCachesAsync } from "@/lib/api";
import { getTodayRangeSaoPaulo, getWeekdaySaoPaulo } from "@/lib/calendar-timezone";
import {
  getHomeHeroItems,
  getHomeHeroPoolWithDeps,
  resetHomeHeroTestState,
} from "@/lib/home-hero.server";
import {
  getHomeTrendingItems,
  getHomeTrendingPayloadWithDeps,
  getHomeTrendingResult,
  hashAudienceUserDiscriminator,
  invalidateHomeCalendarSignalsCacheAsync,
  invalidateHomeTrendingAudienceSignalsCache,
  invalidateHomeTrendingAudienceSignalsCacheAsync,
  resetHomeTrendingTestState,
  scoreAndRankHomeTrending,
  type TrendingCatalogAnimeCandidateRow,
  type TrendingUserAnimeSignalRow,
} from "@/lib/home-trending.server";
import { BLOCKED_ANILIST_IDS, EMPTY_PUBLIC_VISIBILITY_CONTEXT } from "@/lib/public-visibility";
import { invalidatePublicVisibilityCache } from "@/lib/public-visibility-server";
import {
  getHeroGenKey,
  getHeroRedisKey,
  getHomeCalendarSignalsGenKey,
  getHomeCalendarSignalsRedisKey,
  getHomeHeroCatalogCandidatesGenKey,
  getHomeHeroCatalogCandidatesRedisKey,
  getHomeTrendingAudienceSignalsGenKey,
  getHomeTrendingAudienceSignalsRedisKey,
  getHomeTrendingCatalogCandidatesGenKey,
  getHomeTrendingCatalogCandidatesRedisKey,
  getHomeTrendingGenKey,
  getHomeTrendingRedisKey,
  getRedisHomeCalendarSignalsWithFence,
  getRedisHomeHeroCatalogCandidatesWithFence,
  getRedisHomeTrendingAudienceSignalsWithFence,
  getRedisHomeTrendingCatalogCandidatesWithFence,
  getRedisHomeTrendingWithFence,
  getRedisHeroBannerPoolWithFence,
  setRedisPublicVisibilityWithFence,
  visibilityRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";
import {
  getConfiguredCatalogReadSource,
  resetTursoCatalogReadinessCacheForTests,
} from "@/lib/turso-catalog-config";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const ORIGINAL_ENV = {
  HIKARI_CATALOG_READ_SOURCE: process.env.HIKARI_CATALOG_READ_SOURCE,
  TURSO_CATALOG_SYNC_ENABLED: process.env.TURSO_CATALOG_SYNC_ENABLED,
  TURSO_CATALOG_DATABASE_URL: process.env.TURSO_CATALOG_DATABASE_URL,
  TURSO_CATALOG_AUTH_TOKEN: process.env.TURSO_CATALOG_AUTH_TOKEN,
  TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
  TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
};

function restoreEnv(): void {
  for (const key of [
    "HIKARI_CATALOG_READ_SOURCE",
    "TURSO_CATALOG_SYNC_ENABLED",
    "TURSO_CATALOG_DATABASE_URL",
    "TURSO_CATALOG_AUTH_TOKEN",
    "TURSO_DATABASE_URL",
    "TURSO_AUTH_TOKEN",
  ] as const) {
    const val = ORIGINAL_ENV[key];
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
}

class MockT42Redis implements RedisEvalClient {
  store = new Map<string, string>();
  ttlByKey = new Map<string, number>();
  shouldThrow = false;
  failKeyMatchers: RegExp[] = [];

  private isKeyBlocked(keys: string[]): boolean {
    if (this.failKeyMatchers.length === 0) return false;
    return keys.some((k) => this.failKeyMatchers.some((re) => re.test(k)));
  }

  async incr(key: string): Promise<number> {
    if (this.shouldThrow || this.isKeyBlocked([key])) {
      throw new Error("Simulated Redis failure on INCR");
    }
    return this.bumpIncr(key);
  }

  private bumpIncr(key: string): number {
    const next = (Number(this.store.get(key) ?? "0") || 0) + 1;
    this.store.set(key, String(next));
    return next;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    if (this.shouldThrow || this.isKeyBlocked(keys)) {
      throw new Error("Simulated Redis failure");
    }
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
        if (curGen !== strArgs[i + 1]) {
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

    if (script.includes('return {"not_owner"}')) {
      const lockKey = keys[0];
      const ownerToken = strArgs[0];
      if (this.store.get(lockKey) === ownerToken) {
        this.store.delete(lockKey);
        return ["released"] as TData;
      }
      return ["not_owner"] as TData;
    }

    if (script.includes("local newGen = redis.call") && script.includes('redis.call("DEL", KEYS[2])')) {
      const newGen = this.bumpIncr(keys[0]);
      this.store.delete(keys[1]);
      return `:${newGen}` as TData;
    }

    if (
      script.includes("tonumber(ARGV[1])") &&
      script.includes('redis.call("DEL"')
    ) {
      const numGen = Number(strArgs[0]) || 0;
      let genVal = 0;
      for (let i = 0; i < numGen; i += 1) {
        genVal = this.bumpIncr(keys[i]);
      }
      for (let i = numGen; i < keys.length; i += 1) {
        this.store.delete(keys[i]);
      }
      return genVal as TData;
    }

    if (script.trim() === 'return ":" .. tostring(redis.call("INCR", KEYS[1]))') {
      const next = this.bumpIncr(keys[0]);
      return `:${next}` as TData;
    }

    throw new Error(`Unsupported Lua script in MockT42Redis: ${script.slice(0, 60)}`);
  }

  async keys(pattern = "*"): Promise<string[]> {
    const all = Array.from(this.store.keys());
    if (pattern === "*") return all;
    const prefix = pattern.replace(/\*$/, "");
    return all.filter((k) => k.startsWith(prefix));
  }

  async del(...keys: string[]): Promise<number> {
    let count = 0;
    for (const k of keys) {
      if (this.store.delete(k)) count += 1;
    }
    return count;
  }
}

const openClients: Client[] = [];

async function createSeededTursoMemoryClient(): Promise<Client> {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openClients.push(client);
  await ensureTursoCatalogSchema({ clientOverride: client });
  return client;
}

async function seedTursoAnime(
  client: Client,
  row: {
    id: string;
    title: string;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    titleRomaji?: string | null;
    titleEnglish?: string | null;
    titleNative?: string | null;
    cover?: string | null;
    banner?: string | null;
    synopsis?: string | null;
    format?: string | null;
    status?: string | null;
    episodesCount?: number | null;
    year?: number | null;
    season?: string | null;
    genres?: string[];
    countryOfOrigin?: string | null;
    duplicateOfId?: string | null;
    hidden?: boolean;
    archivedAt?: string | null;
    score?: number | null;
    popularity?: number | null;
    trending?: number | null;
    createdAt?: string;
    updatedAt?: string;
  },
): Promise<void> {
  const nowIso = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "anilistId", "malId", "kitsuId", "titleRomaji", "titleEnglish", "titleNative",
      "cover", "banner", "synopsis", "format", "status", "episodesCount", "year", "season",
      "genres", "country_of_origin", "duplicate_of_id", "trailerId", "hidden", "archived_at",
      "score", "popularity", "trending", "createdAt", "updatedAt"
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      row.id,
      row.title,
      row.anilistId ?? null,
      row.malId ?? null,
      row.kitsuId ?? null,
      row.titleRomaji ?? row.title,
      row.titleEnglish ?? row.title,
      row.titleNative ?? null,
      row.cover ?? `https://cdn.hikari.test/cover-${row.id}.jpg`,
      row.banner ?? null,
      row.synopsis ?? "Sinopse pública",
      row.format ?? "TV",
      row.status ?? "RELEASING",
      row.episodesCount ?? 12,
      row.year ?? 2026,
      row.season ?? "SPRING",
      JSON.stringify(row.genres ?? ["Action"]),
      row.countryOfOrigin ?? "JP",
      row.duplicateOfId ?? null,
      null,
      row.hidden ? 1 : 0,
      row.archivedAt ?? null,
      row.score ?? 82,
      row.popularity ?? 40000,
      row.trending ?? 50,
      row.createdAt ?? nowIso,
      row.updatedAt ?? nowIso,
    ],
  });
}

async function seedTursoSeason(
  client: Client,
  row: { animeId: string; number: number; title?: string | null; position?: number },
): Promise<void> {
  const nowIso = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
          VALUES (?, ?, ?, ?, ?)`,
    args: [row.animeId, row.number, row.title ?? null, row.position ?? row.number, nowIso],
  });
}

async function seedTursoEpisode(
  client: Client,
  row: {
    id: string;
    animeId: string;
    seasonNumber?: number;
    number: number;
    title?: string | null;
    videoUrl?: string | null;
    hikariPlayerEpisodeId?: string | null;
    audio?: string | null;
    published?: boolean;
    publishedAt?: string | null;
    createdAt?: string | null;
  },
): Promise<void> {
  const nowIso = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO "catalog_episode" (
      "id", "animeId", "seasonNumber", "number", "title", "videoUrl",
      "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt"
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      row.id,
      row.animeId,
      row.seasonNumber ?? 1,
      row.number,
      row.title ?? `Episódio ${row.number}`,
      row.videoUrl ?? `https://cdn.hikari.test/${row.animeId}/ep-${row.number}.m3u8`,
      row.hikariPlayerEpisodeId ?? null,
      row.audio !== undefined ? row.audio : null,
      row.published === false ? 0 : 1,
      row.publishedAt ?? nowIso,
      row.createdAt ?? nowIso,
      nowIso,
    ],
  });
}

async function seedTursoEpisodeSource(
  client: Client,
  row: { episodeId: string; lang: string; status?: string },
): Promise<void> {
  const nowIso = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "external_id", "lang", "status", "direct_url", "created_at")
          VALUES (?, ?, 'stream', ?, ?, ?, 'https://cdn.hikari.test/src.m3u8', ?)`,
    args: [
      `src-${row.episodeId}-${row.lang}`,
      row.episodeId,
      `${row.episodeId}-${row.lang}`,
      row.lang,
      row.status ?? "active",
      nowIso,
    ],
  });
}

function makeNeonSpySql(params: {
  audienceRows?: Array<{
    userId: string;
    animeId: string;
    playbackAt?: string | Date | null;
    progressAt?: string | Date | null;
    commentAt?: string | Date | null;
  }>;
  calendarRows?: Array<{
    animeId: string;
    hasTodayAiringSchedule: boolean;
    hasWeekAiringSchedule: boolean;
    hasTodayWeeklyRecurrence: boolean;
    hasActiveWeeklyRecurrence: boolean;
    todayAiringAtEpoch: number | null;
  }>;
  failAudience?: boolean;
  failCalendar?: boolean;
}) {
  const queries: string[] = [];
  const sql = {
    async query(sqlText: string) {
      queries.push(sqlText);
      if (sqlText.includes("catalog_anime") && !sqlText.includes("catalog_anime_id_alias")) {
        throw new Error(
          `FORBIDDEN NEON CATALOG QUERY: catalog_anime não deve ser consultado no Neon durante leitura Turso! SQL: ${sqlText.slice(0, 140)}`,
        );
      }
      if (
        sqlText.includes("user_watched_episode") ||
        sqlText.includes("user_episode_progress") ||
        sqlText.includes('"comment"')
      ) {
        if (params.failAudience) {
          throw new Error("Simulated Neon audience failure (CU limit)");
        }
        return (params.audienceRows ?? []).map((r) => ({
          userId: r.userId,
          animeId: r.animeId,
          playbackAt: r.playbackAt ?? null,
          progressAt: r.progressAt ?? null,
          commentAt: r.commentAt ?? null,
        }));
      }
      if (
        sqlText.includes("catalog_airing_schedule") ||
        sqlText.includes("catalog_weekly_recurrence")
      ) {
        if (params.failCalendar) {
          throw new Error("Simulated Neon calendar failure");
        }
        return params.calendarRows ?? [];
      }
      return [];
    },
  };
  return { sql: sql as unknown as Sql, queries };
}

async function seedWarmVisibility(redis: MockT42Redis, blockedIds: string[] = []): Promise<void> {
  await setRedisPublicVisibilityWithFence(
    {
      blockedCatalogIds: blockedIds,
      blockedAnilistIds: [],
      blockedMalIds: [],
      blockedKitsuIds: [],
      countryByCatalogId: [],
      countryByAnilistId: [],
      aliasToCanonicalId: [],
    },
    ["0"],
    { redisOverride: redis },
  );
}

describe("Etapa T4.2 — Separação de Catálogo (Turso) e Sinais de Audiência/Calendário (Neon) da Home", () => {
  beforeEach(() => {
    restoreEnv();
    resetHomeHeroTestState();
    resetHomeTrendingTestState();
    resetTursoCatalogReadinessCacheForTests();
    invalidatePublicVisibilityCache();
    visibilityRedisCooldownState.cooldownUntil = 0;
  });

  afterEach(async () => {
    restoreEnv();
    resetHomeHeroTestState();
    resetHomeTrendingTestState();
    resetTursoCatalogReadinessCacheForTests();
    invalidatePublicVisibilityCache();
    visibilityRedisCooldownState.cooldownUntil = 0;
    while (openClients.length > 0) {
      const c = openClients.pop();
      try {
        c?.close();
      } catch {
        // ignore close error
      }
    }
  });

  it("1. Hero no modo Turso combina catálogo público do Turso + calendário/Em Alta do Neon sem consultar catalog_anime no Neon", async () => {
    const nowMs = Date.UTC(2026, 4, 15, 15, 0, 0);
    const todayRange = getTodayRangeSaoPaulo(new Date(nowMs));
    const tursoClient = await createSeededTursoMemoryClient();
    const mockRedis = new MockT42Redis();
    await seedWarmVisibility(mockRedis);

    await seedTursoAnime(tursoClient, {
      id: "176301",
      anilistId: 176301,
      title: "Turso Hero Calendar",
      banner: "https://cdn.hikari.test/hero-176301-banner.jpg",
      cover: "https://cdn.hikari.test/hero-176301-cover.jpg",
      score: 89,
      popularity: 95000,
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-176301-1",
      animeId: "176301",
      number: 1,
      publishedAt: new Date(nowMs - 2 * HOUR_MS).toISOString(),
    });

    await seedTursoAnime(tursoClient, {
      id: "200202",
      anilistId: 200202,
      title: "Turso Hero Trending Only",
      banner: "https://cdn.hikari.test/hero-200202-banner.jpg",
      cover: "https://cdn.hikari.test/hero-200202-cover.jpg",
      score: 86,
      popularity: 70000,
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-200202-1",
      animeId: "200202",
      number: 1,
      publishedAt: new Date(nowMs - 5 * HOUR_MS).toISOString(),
    });

    const { sql: neonSql, queries } = makeNeonSpySql({
      calendarRows: [
        {
          animeId: "176301",
          hasTodayAiringSchedule: true,
          hasWeekAiringSchedule: true,
          hasTodayWeeklyRecurrence: false,
          hasActiveWeeklyRecurrence: false,
          todayAiringAtEpoch: todayRange.startTimestamp + 3600,
        },
      ],
      audienceRows: [
        {
          userId: "user-real-secret-1",
          animeId: "200202",
          playbackAt: new Date(nowMs - 3 * HOUR_MS),
        },
      ],
    });

    const heroItems = await getHomeHeroItems(nowMs, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: { clientOverride: tursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
      neonSqlOverride: neonSql,
    });

    const ids = heroItems.map((i) => i.id);
    assert.ok(ids.includes("176301"), "Item do calendário de hoje deve entrar no Hero via Turso");
    assert.ok(ids.includes("200202"), "Item de Em Alta (audiência Neon) deve entrar no Hero via Turso");
    assert.ok(queries.every((q) => !q.includes("catalog_anime")));
    assert.ok(queries.some((q) => q.includes("catalog_airing_schedule")));
    assert.ok(queries.some((q) => q.includes("user_watched_episode")));
  });

  it("2. Em Alta no modo Turso une catálogo + catalog_season (dublagem) no Turso com sinais do Neon", async () => {
    const nowMs = Date.UTC(2026, 4, 15, 15, 0, 0);
    const tursoClient = await createSeededTursoMemoryClient();
    const mockRedis = new MockT42Redis();
    await seedWarmVisibility(mockRedis);

    await seedTursoAnime(tursoClient, {
      id: "local-dub-1",
      anilistId: 300301,
      title: "Anime Dublado Temporada",
      season: "WINTER",
      year: 2025,
      popularity: 10000,
      score: 80,
    });
    await seedTursoSeason(tursoClient, {
      animeId: "local-dub-1",
      number: 1,
      title: "Temporada 1 (Dublado)",
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-dub-1",
      animeId: "local-dub-1",
      seasonNumber: 1,
      number: 1,
      publishedAt: new Date(nowMs - 10 * DAY_MS).toISOString(),
    });
    await seedTursoEpisodeSource(tursoClient, {
      episodeId: "ep-dub-1",
      lang: "dub",
      status: "active",
    });

    await seedTursoAnime(tursoClient, {
      id: "300302",
      anilistId: 300302,
      title: "Anime Audiência Forte",
      season: "WINTER",
      year: 2024,
      popularity: 5000,
      score: 75,
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-aud-1",
      animeId: "300302",
      number: 1,
      publishedAt: new Date(nowMs - 40 * DAY_MS).toISOString(),
    });

    const { sql: neonSql, queries } = makeNeonSpySql({
      calendarRows: [],
      audienceRows: [
        {
          userId: "u-1",
          animeId: "300302",
          playbackAt: new Date(nowMs - 2 * HOUR_MS),
        },
        {
          userId: "u-2",
          animeId: "300302",
          progressAt: new Date(nowMs - 4 * HOUR_MS),
        },
        {
          userId: "u-3",
          animeId: "300302",
          commentAt: new Date(nowMs - 6 * HOUR_MS),
        },
      ],
    });

    const res = await getHomeTrendingResult(nowMs, 18, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: { clientOverride: tursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
      neonSqlOverride: neonSql,
    });

    assert.equal(res.ok, true);
    assert.equal(res.items.length, 2);
    assert.equal(res.items[0].id, "300302", "Audiência de 3 usuários no Neon deve liderar Em Alta");
    const dubbedItem = res.items.find((i) => i.id === "300301");
    assert.ok(dubbedItem, "Anime de temporada/episódio recente do Turso deve estar no Em Alta");
    assert.equal(dubbedItem.isDubbed, true, "Checagem de catalog_season + episode_sources do Turso deve marcar isDubbed");
    assert.ok(queries.every((q) => !q.includes("catalog_anime")));
  });

  it("3. Quando origem ativa é Turso e Turso falha, NÃO faz fallback para Neon e NÃO grava erro em cache", async () => {
    const nowMs = Date.UTC(2026, 4, 15, 15, 0, 0);
    const mockRedis = new MockT42Redis();
    await seedWarmVisibility(mockRedis);

    const brokenTursoClient = {
      async execute() {
        throw new Error("Turso connection failed (simulated)");
      },
      async batch() {
        throw new Error("Turso batch failed");
      },
      close() {},
    } as unknown as Client;

    const { sql: neonSql } = makeNeonSpySql({
      calendarRows: [
        {
          animeId: "176301",
          hasTodayAiringSchedule: true,
          hasWeekAiringSchedule: true,
          hasTodayWeeklyRecurrence: false,
          hasActiveWeeklyRecurrence: false,
          todayAiringAtEpoch: Math.floor(nowMs / 1000),
        },
      ],
    });

    const trendingRes = await getHomeTrendingResult(nowMs, 18, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: { clientOverride: brokenTursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
      neonSqlOverride: neonSql,
    });
    assert.equal(trendingRes.ok, false);
    assert.deepEqual(trendingRes.items, []);

    const heroItems = await getHomeHeroItems(nowMs, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: { clientOverride: brokenTursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
      neonSqlOverride: neonSql,
    });
    assert.deepEqual(heroItems, []);

    assert.equal(mockRedis.store.has(getHomeTrendingRedisKey(undefined, "turso")), false);
    assert.equal(mockRedis.store.has(getHeroRedisKey(undefined, "turso")), false);
    assert.equal(
      mockRedis.store.has(
        getHomeTrendingCatalogCandidatesRedisKey(undefined, getTodayRangeSaoPaulo(new Date(nowMs)).todayKey, "turso"),
      ),
      false,
    );
  });

  it("4. Falha segura quando Neon falha nos sinais de audiência: sem sinais inventados, sem vazar PII e sem gravar resultado degradado", async () => {
    const nowMs = Date.UTC(2026, 4, 15, 15, 0, 0);
    const tursoClient = await createSeededTursoMemoryClient();
    const mockRedis = new MockT42Redis();
    await seedWarmVisibility(mockRedis);

    await seedTursoAnime(tursoClient, {
      id: "400401",
      anilistId: 400401,
      title: "Catálogo Público Saudável",
      season: "SPRING",
      year: 2026,
      popularity: 12000,
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-400401-1",
      animeId: "400401",
      number: 1,
      publishedAt: new Date(nowMs - 1 * DAY_MS).toISOString(),
    });

    const { sql: failingAudienceNeonSql } = makeNeonSpySql({
      failAudience: true,
      calendarRows: [],
    });

    const res = await getHomeTrendingResult(nowMs, 18, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: { clientOverride: tursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
      neonSqlOverride: failingAudienceNeonSql,
    });

    assert.equal(res.ok, true);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].id, "400401");

    // Não deve gravar resultado degradado (sem sinais de audiência) no Redis de Em Alta nem na chave de audiência
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mockRedis.store.has(getHomeTrendingRedisKey(undefined, "turso")), false);
    assert.equal(mockRedis.store.has(getHomeTrendingAudienceSignalsRedisKey()), false);
  });

  it("5. Isolamento estrito de chaves e gerações Redis entre neon e turso", async () => {
    const dayKey = "2026-05-15";
    assert.notEqual(getHeroRedisKey("production", "neon"), getHeroRedisKey("production", "turso"));
    assert.notEqual(getHeroGenKey("production", "neon"), getHeroGenKey("production", "turso"));
    assert.notEqual(
      getHomeTrendingRedisKey("production", "neon"),
      getHomeTrendingRedisKey("production", "turso"),
    );
    assert.notEqual(
      getHomeTrendingGenKey("production", "neon"),
      getHomeTrendingGenKey("production", "turso"),
    );
    assert.notEqual(
      getHomeHeroCatalogCandidatesRedisKey("production", dayKey, "neon"),
      getHomeHeroCatalogCandidatesRedisKey("production", dayKey, "turso"),
    );
    assert.notEqual(
      getHomeTrendingCatalogCandidatesRedisKey("production", dayKey, "neon"),
      getHomeTrendingCatalogCandidatesRedisKey("production", dayKey, "turso"),
    );
    assert.ok(getHomeHeroCatalogCandidatesRedisKey("production", dayKey, "turso").endsWith(":src:turso"));
    assert.ok(
      getHomeTrendingCatalogCandidatesRedisKey("production", dayKey, "turso").endsWith(":src:turso"),
    );
    assert.equal(getHomeTrendingAudienceSignalsRedisKey("production").includes(":src:"), false);
    assert.equal(getHomeCalendarSignalsRedisKey("production", dayKey).includes(":src:"), false);

    // Payload gravado como "neon" nunca pode ser aceito quando source ativa é "turso"
    const nowMs = Date.UTC(2026, 5, 15, 15, 0, 0);
    const mockRedis = new MockT42Redis();
    const { setRedisHomeTrending } = await import("@/lib/redis");
    const sampleItem = {
      id: "501",
      titles: { romaji: "Sample 501", english: "Sample 501", native: "" },
      cover: "https://cdn.hikari.test/501.jpg",
      banner: "",
      synopsis: "",
      score: 80,
      genres: ["Action"],
      format: "TV",
      status: "RELEASING",
      episodesCount: 12,
      season: "SPRING",
      year: 2026,
      trailerId: null,
      source: "local" as const,
      hasEpisode: true,
    };
    await setRedisHomeTrending(
      { v: 3, env: "development", generatedAt: nowMs, items: [sampleItem] },
      "0",
      mockRedis,
      "neon",
    );
    const neonHit = await getRedisHomeTrendingWithFence(mockRedis, "neon");
    const tursoMiss = await getRedisHomeTrendingWithFence(mockRedis, "turso");
    assert.equal(neonHit.status, "hit");
    assert.equal(tursoMiss.status, "miss");
  });

  it("6. Separação em 4 camadas no Redis evita reconsultas ao Turso/Neon após limpar L1 RAM", async () => {
    const nowMs = Date.UTC(2026, 4, 15, 15, 0, 0);
    const dayKey = getTodayRangeSaoPaulo(new Date(nowMs)).todayKey;
    const tursoClient = await createSeededTursoMemoryClient();
    const mockRedis = new MockT42Redis();
    await seedWarmVisibility(mockRedis);

    await seedTursoAnime(tursoClient, {
      id: "600601",
      anilistId: 600601,
      title: "Cache Layered Anime",
      banner: "https://cdn.hikari.test/600601-banner.jpg",
      season: "SPRING",
      year: 2026,
      popularity: 35000,
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-600601-1",
      animeId: "600601",
      number: 1,
      publishedAt: new Date(nowMs - 4 * HOUR_MS).toISOString(),
    });

    const { sql: neonSql } = makeNeonSpySql({
      calendarRows: [
        {
          animeId: "600601",
          hasTodayAiringSchedule: true,
          hasWeekAiringSchedule: true,
          hasTodayWeeklyRecurrence: false,
          hasActiveWeeklyRecurrence: false,
          todayAiringAtEpoch: Math.floor(nowMs / 1000) + 1800,
        },
      ],
      audienceRows: [
        {
          userId: "private-user-id-abc",
          animeId: "600601",
          playbackAt: new Date(nowMs - HOUR_MS),
        },
      ],
    });

    const heroFirst = await getHomeHeroItems(nowMs, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: { clientOverride: tursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
      neonSqlOverride: neonSql,
    });
    assert.equal(heroFirst.length, 1);

    await new Promise((r) => setTimeout(r, 30));

    // Verifica que todas as camadas separadas foram persistidas no Redis
    const [candTrending, candHero, audCache, calCache, finalTrending, finalHero] =
      await Promise.all([
        getRedisHomeTrendingCatalogCandidatesWithFence(dayKey, mockRedis, "turso"),
        getRedisHomeHeroCatalogCandidatesWithFence(dayKey, mockRedis, "turso"),
        getRedisHomeTrendingAudienceSignalsWithFence(mockRedis),
        getRedisHomeCalendarSignalsWithFence(dayKey, mockRedis),
        getRedisHomeTrendingWithFence(mockRedis, "turso"),
        getRedisHeroBannerPoolWithFence(mockRedis, "turso"),
      ]);

    assert.equal(candTrending.status, "hit");
    assert.equal(candHero.status, "hit");
    assert.equal(audCache.status, "hit");
    assert.equal(calCache.status, "hit");
    assert.equal(finalTrending.status, "hit");
    assert.equal(finalHero.status, "hit");

    // Invalida L1 local + pool final de Em Alta, mantendo candidatos/audiência/calendário no Redis
    resetHomeTrendingTestState();
    resetHomeHeroTestState();
    await mockRedis.del(getHomeTrendingRedisKey(undefined, "turso"));

    let tursoExecuted = 0;
    const countingBrokenTurso = {
      async execute() {
        tursoExecuted += 1;
        throw new Error("Should not hit Turso when candidates Redis cache is warm");
      },
      async batch() {
        throw new Error("Should not hit Turso");
      },
      close() {},
    } as unknown as Client;

    const { sql: failingNeon } = makeNeonSpySql({
      failAudience: true,
      failCalendar: true,
    });

    const recomputedFromRedisLayers = await getHomeTrendingResult(nowMs, 18, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: {
        clientOverride: countingBrokenTurso,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
      neonSqlOverride: failingNeon,
    });

    assert.equal(recomputedFromRedisLayers.ok, true);
    assert.equal(recomputedFromRedisLayers.items[0]?.id, "600601");
    assert.equal(
      tursoExecuted,
      0,
      "Recomputação do Em Alta após queda apenas do resultado final deve reaproveitar candidatos, calendário e audiência no Redis",
    );
  });

  it("7. Invalidação ao alterar catálogo, episódios e calendário atualiza gerações corretas", async () => {
    const mockRedis = new MockT42Redis();
    const epReport = await invalidateSelectiveCatalogCachesAsync(
      "episodes",
      "700",
      { anilistId: 700 },
      mockRedis,
    );
    assert.equal(epReport.ok, true);
    assert.equal(mockRedis.store.get(getHeroGenKey(undefined, "turso")), "1");
    assert.equal(mockRedis.store.get(getHomeTrendingGenKey(undefined, "turso")), "1");
    assert.equal(mockRedis.store.get(getHomeHeroCatalogCandidatesGenKey(undefined, "turso")), "1");
    assert.equal(
      mockRedis.store.get(getHomeTrendingCatalogCandidatesGenKey(undefined, "turso")),
      "1",
    );

    const calReport = await invalidateSelectiveCatalogCachesAsync(
      "calendar",
      undefined,
      undefined,
      mockRedis,
    );
    assert.equal(calReport.ok, true);
    assert.equal(mockRedis.store.get(getHomeCalendarSignalsGenKey()), "1");
    assert.equal(mockRedis.store.get(getHeroGenKey(undefined, "turso")), "2");
    assert.equal(mockRedis.store.get(getHomeTrendingGenKey(undefined, "turso")), "2");

    const calDirect = await invalidateHomeCalendarSignalsCacheAsync(mockRedis);
    assert.equal(calDirect.ok, true);
    assert.equal(mockRedis.store.get(getHomeCalendarSignalsGenKey()), "2");
  });

  it("8. Invalidação de sinais de audiência limpa audience-signals e pools finais sem corromper em falha Redis", async () => {
    const mockRedis = new MockT42Redis();
    const inv = await invalidateHomeTrendingAudienceSignalsCacheAsync(mockRedis);
    assert.equal(inv.ok, true);
    assert.equal(mockRedis.store.get(getHomeTrendingAudienceSignalsGenKey()), "1");
    assert.equal(mockRedis.store.get(getHomeTrendingGenKey(undefined, "neon")), "1");
    assert.equal(mockRedis.store.get(getHomeTrendingGenKey(undefined, "turso")), "1");
    assert.equal(mockRedis.store.get(getHeroGenKey(undefined, "neon")), "1");
    assert.equal(mockRedis.store.get(getHeroGenKey(undefined, "turso")), "1");
    // Candidatos de catálogo públicos não precisam ser descartados quando só audiência muda
    assert.equal(
      mockRedis.store.get(getHomeTrendingCatalogCandidatesGenKey(undefined, "turso")),
      undefined,
    );

    mockRedis.shouldThrow = true;
    assert.doesNotThrow(() => {
      invalidateHomeTrendingAudienceSignalsCache({
        redisOverride: mockRedis,
        skipDebounce: true,
      });
    });
    const failedAsync = await invalidateHomeTrendingAudienceSignalsCacheAsync(mockRedis);
    assert.equal(failedAsync.ok, false);
  });

  it("9. Fórmula de pontuação do Em Alta permanece 100% idêntica entre Turso e Neon (incluindo janela 30d e manualAt ignorado)", async () => {
    const nowMs = Date.UTC(2026, 4, 15, 15, 0, 0);
    const tursoClient = await createSeededTursoMemoryClient();
    const mockRedisTurso = new MockT42Redis();
    const mockRedisNeon = new MockT42Redis();
    await seedWarmVisibility(mockRedisTurso);
    await seedWarmVisibility(mockRedisNeon);

    const sharedRows: TrendingCatalogAnimeCandidateRow[] = [
      {
        id: "901",
        title: "Anime Playback 0_48h",
        anilistId: 901,
        malId: null,
        kitsuId: null,
        titleRomaji: "Anime Playback 0_48h",
        titleEnglish: "Anime Playback 0_48h",
        titleNative: null,
        cover: "https://cdn.hikari.test/901.jpg",
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: 2026,
        season: "SPRING",
        genres: ["Action"],
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hidden: false,
        score: 80,
        popularity: 20000,
        trending: 20,
        updatedAt: new Date(nowMs - DAY_MS).toISOString(),
        publishedEpisodeCount: 3,
        hasDubbedEpisode: false,
        latestEpisodePublishedAt: new Date(nowMs - 3 * DAY_MS).toISOString(),
        epSources: [{ videoUrl: "https://cdn.hikari.test/901-ep1.m3u8" }],
      },
      {
        id: "902",
        title: "Anime Manual Only + Comment Old",
        anilistId: 902,
        malId: null,
        kitsuId: null,
        titleRomaji: "Anime Manual Only + Comment Old",
        titleEnglish: "Anime Manual Only + Comment Old",
        titleNative: null,
        cover: "https://cdn.hikari.test/902.jpg",
        format: "TV",
        status: "FINISHED",
        episodesCount: 12,
        year: 2024,
        season: "WINTER",
        genres: ["Drama"],
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hidden: false,
        score: 70,
        popularity: 15000,
        trending: 0,
        updatedAt: new Date(nowMs - 40 * DAY_MS).toISOString(),
        publishedEpisodeCount: 12,
        hasDubbedEpisode: false,
        latestEpisodePublishedAt: new Date(nowMs - 40 * DAY_MS).toISOString(),
        epSources: [{ videoUrl: "https://cdn.hikari.test/902-ep1.m3u8" }],
      },
    ];

    for (const r of sharedRows) {
      await seedTursoAnime(tursoClient, {
        id: r.id,
        anilistId: r.anilistId,
        title: r.title,
        cover: r.cover,
        status: r.status,
        season: r.season,
        year: r.year,
        genres: r.genres ?? ["Action"],
        score: r.score,
        popularity: r.popularity,
        trending: r.trending,
        updatedAt: String(r.updatedAt),
      });
      await seedTursoEpisode(tursoClient, {
        id: `ep-${r.id}-1`,
        animeId: r.id,
        number: 1,
        videoUrl: r.epSources?.[0]?.videoUrl ?? null,
        publishedAt: String(r.latestEpisodePublishedAt),
      });
    }

    const signals: TrendingUserAnimeSignalRow[] = [
      {
        userId: "usr-a",
        animeId: "901",
        playbackAt: new Date(nowMs - 10 * HOUR_MS),
        progressAt: null,
        commentAt: null,
      },
      {
        userId: "usr-b",
        animeId: "902",
        playbackAt: null,
        progressAt: null,
        commentAt: null,
        manualAt: new Date(nowMs - 1 * HOUR_MS), // ignorado!
      },
      {
        userId: "usr-c",
        animeId: "902",
        playbackAt: null,
        progressAt: null,
        commentAt: new Date(nowMs - 45 * DAY_MS), // fora da janela de 30d!
      },
    ];

    const expectedScored = scoreAndRankHomeTrending(
      sharedRows,
      {
        byId: new Map(),
        byAnilistId: new Map(),
        byMalId: new Map(),
        byKitsuId: new Map(),
      },
      signals,
      nowMs,
      EMPTY_PUBLIC_VISIBILITY_CONTEXT,
    );
    assert.deepEqual(
      expectedScored.map((s) => s.anime.id),
      ["901"],
      "Apenas 901 tem sinal válido dentro de 30d; manualAt e >30d devem ser ignorados",
    );

    const { sql: neonSql } = makeNeonSpySql({
      audienceRows: signals.map((s) => ({
        userId: s.userId,
        animeId: s.animeId,
        playbackAt: s.playbackAt as Date | null,
        progressAt: s.progressAt as Date | null,
        commentAt: s.commentAt as Date | null,
      })),
      calendarRows: [],
    });

    const tursoPayload = await getHomeTrendingPayloadWithDeps(undefined, nowMs, {
      redisOverride: mockRedisTurso,
      sourceOverride: "turso",
      tursoOptions: { clientOverride: tursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
      neonSqlOverride: neonSql,
    });
    assert.deepEqual(
      tursoPayload?.items.map((i) => i.id),
      expectedScored.map((s) => s.anime.id),
    );
  });

  it("10. Exclui episódios não publicados, sem slot reproduzível, ocultos, arquivados, CN, +18/Hentai e blocklist no modo Turso", async () => {
    const nowMs = Date.UTC(2026, 4, 15, 15, 0, 0);
    const todayRange = getTodayRangeSaoPaulo(new Date(nowMs));
    const tursoClient = await createSeededTursoMemoryClient();
    const mockRedis = new MockT42Redis();
    await seedWarmVisibility(mockRedis);

    const blockedAnilistId = Array.from(BLOCKED_ANILIST_IDS)[0] ?? 999999;

    // 1. Válido público
    await seedTursoAnime(tursoClient, {
      id: "1101",
      anilistId: 1101,
      title: "Public Allowed",
      banner: "https://cdn.hikari.test/1101-banner.jpg",
      season: "SPRING",
      year: 2026,
      popularity: 30000,
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-1101-pub",
      animeId: "1101",
      number: 1,
      published: true,
      publishedAt: new Date(nowMs - 2 * HOUR_MS).toISOString(),
    });

    // 2. Episódio não publicado + sem URL reproduzível
    await seedTursoAnime(tursoClient, {
      id: "1102",
      anilistId: 1102,
      title: "Unpublished Only",
      season: "WINTER",
      year: 2020,
      popularity: 100,
      score: 50,
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-1102-unpub",
      animeId: "1102",
      number: 1,
      published: false,
      publishedAt: new Date(nowMs - HOUR_MS).toISOString(),
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-1102-empty",
      animeId: "1102",
      number: 2,
      videoUrl: "#",
      published: true,
      publishedAt: new Date(nowMs - HOUR_MS).toISOString(),
    });

    // 3. Hidden
    await seedTursoAnime(tursoClient, {
      id: "1103",
      anilistId: 1103,
      title: "Hidden Anime",
      hidden: true,
      season: "SPRING",
      year: 2026,
      popularity: 90000,
    });
    await seedTursoEpisode(tursoClient, { id: "ep-1103", animeId: "1103", number: 1 });

    // 4. Archived
    await seedTursoAnime(tursoClient, {
      id: "1104",
      anilistId: 1104,
      title: "Archived Anime",
      archivedAt: new Date(nowMs - DAY_MS).toISOString(),
      season: "SPRING",
      year: 2026,
      popularity: 90000,
    });
    await seedTursoEpisode(tursoClient, { id: "ep-1104", animeId: "1104", number: 1 });

    // 5. CN / Donghua
    await seedTursoAnime(tursoClient, {
      id: "1105",
      anilistId: 1105,
      title: "Donghua CN",
      countryOfOrigin: "CN",
      season: "SPRING",
      year: 2026,
      popularity: 90000,
    });
    await seedTursoEpisode(tursoClient, { id: "ep-1105", animeId: "1105", number: 1 });

    // 6. Hentai / +18
    await seedTursoAnime(tursoClient, {
      id: "1106",
      anilistId: 1106,
      title: "Adult Hentai",
      genres: ["Hentai"],
      season: "SPRING",
      year: 2026,
      popularity: 90000,
    });
    await seedTursoEpisode(tursoClient, { id: "ep-1106", animeId: "1106", number: 1 });

    // 7. Blocklist estática
    await seedTursoAnime(tursoClient, {
      id: String(blockedAnilistId),
      anilistId: blockedAnilistId,
      title: "Static Blocked",
      season: "SPRING",
      year: 2026,
      popularity: 90000,
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-blocked",
      animeId: String(blockedAnilistId),
      number: 1,
    });

    const { sql: neonSql } = makeNeonSpySql({
      calendarRows: [
        {
          animeId: "1101",
          hasTodayAiringSchedule: true,
          hasWeekAiringSchedule: true,
          hasTodayWeeklyRecurrence: false,
          hasActiveWeeklyRecurrence: false,
          todayAiringAtEpoch: todayRange.startTimestamp + 1000,
        },
        {
          animeId: "1103",
          hasTodayAiringSchedule: true,
          hasWeekAiringSchedule: true,
          hasTodayWeeklyRecurrence: false,
          hasActiveWeeklyRecurrence: false,
          todayAiringAtEpoch: todayRange.startTimestamp + 1000,
        },
        {
          animeId: "1105",
          hasTodayAiringSchedule: true,
          hasWeekAiringSchedule: true,
          hasTodayWeeklyRecurrence: false,
          hasActiveWeeklyRecurrence: false,
          todayAiringAtEpoch: todayRange.startTimestamp + 1000,
        },
      ],
      audienceRows: [
        { userId: "u1", animeId: "1104", playbackAt: new Date(nowMs - HOUR_MS) },
        { userId: "u2", animeId: "1106", playbackAt: new Date(nowMs - HOUR_MS) },
        {
          userId: "u3",
          animeId: String(blockedAnilistId),
          playbackAt: new Date(nowMs - HOUR_MS),
        },
      ],
    });

    const trendingItems = await getHomeTrendingItems(nowMs, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: { clientOverride: tursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
      neonSqlOverride: neonSql,
    });
    assert.deepEqual(trendingItems.map((i) => i.id), ["1101"]);

    const heroItems = await getHomeHeroItems(nowMs, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: { clientOverride: tursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
      neonSqlOverride: neonSql,
    });
    assert.deepEqual(heroItems.map((i) => i.id), ["1101"]);
  });

  it("11. Preserva origem padrão neon (HIKARI_CATALOG_READ_SOURCE=neon) e comportamento legado intactos", async () => {
    delete process.env.HIKARI_CATALOG_READ_SOURCE;
    assert.equal(getConfiguredCatalogReadSource(), "neon");

    const nowMs = Date.UTC(2026, 4, 15, 15, 0, 0);
    const mockRedis = new MockT42Redis();
    await seedWarmVisibility(mockRedis);

    let neonCatalogQueries = 0;
    const pendingWrites: Promise<unknown>[] = [];
    const pool = await getHomeHeroPoolWithDeps(
      {
        getRedisPool: () => getRedisHeroBannerPoolWithFence(mockRedis, "neon"),
        setRedisPool: (p, f) => setRedisHeroBannerPoolForTest(p, f, mockRedis),
        scheduleWrite: (p) => {
          pendingWrites.push(p);
        },
        queryCatalog: async () => {
          neonCatalogQueries += 1;
          return [
            {
              id: "1201",
              title: "Neon Default Hero",
              anilistId: 1201,
              malId: null,
              kitsuId: null,
              titleRomaji: "Neon Default Hero",
              titleEnglish: "Neon Default Hero",
              titleNative: null,
              cover: "https://cdn.hikari.test/1201-cover.jpg",
              banner: "https://cdn.hikari.test/1201-banner.jpg",
              synopsis: "Sinopse",
              format: "TV",
              status: "RELEASING",
              episodesCount: 12,
              year: 2026,
              season: "SPRING",
              genres: ["Action"],
              trailerId: null,
              hidden: false,
              archivedAt: null,
              score: 85,
              popularity: 50000,
              trending: 40,
              createdAt: new Date(nowMs - DAY_MS).toISOString(),
              updatedAt: new Date(nowMs).toISOString(),
              publishedEpisodeCount: 2,
              firstEpisodePublishedAt: new Date(nowMs - DAY_MS).toISOString(),
              latestEpisodePublishedAt: new Date(nowMs).toISOString(),
              epSources: [{ number: 1, seasonNumber: 1, videoUrl: "https://cdn.hikari.test/1201-ep1.m3u8" }],
              hasTodayAiringSchedule: true,
              hasTodayWeeklyRecurrence: false,
            },
          ];
        },
        getTrendingItems: async () => [],
      },
      nowMs,
      { redisOverride: mockRedis },
    );

    await Promise.all(pendingWrites);
    assert.equal(neonCatalogQueries, 1);
    assert.equal(pool?.items[0]?.anime.id, "1201");
    assert.equal(mockRedis.store.has(getHeroRedisKey(undefined, "neon")), true);
    assert.equal(mockRedis.store.has(getHeroRedisKey(undefined, "turso")), false);
  });

  it("12. Nenhum dado privado de usuário (userId real, email, manualAt, currentTime) é exposto no Redis ou nos payloads públicos", async () => {
    const nowMs = Date.UTC(2026, 4, 15, 15, 0, 0);
    const tursoClient = await createSeededTursoMemoryClient();
    const mockRedis = new MockT42Redis();
    await seedWarmVisibility(mockRedis);

    await seedTursoAnime(tursoClient, {
      id: "1301",
      anilistId: 1301,
      title: "Privacy Check Anime",
      banner: "https://cdn.hikari.test/1301-banner.jpg",
      season: "SPRING",
      year: 2026,
      popularity: 10000,
    });
    await seedTursoEpisode(tursoClient, {
      id: "ep-1301-1",
      animeId: "1301",
      number: 1,
      publishedAt: new Date(nowMs - 2 * HOUR_MS).toISOString(),
    });

    const sensitiveUserId = "secret-user-uuid-987654321-email@hikari.test";
    const expectedHash = hashAudienceUserDiscriminator(sensitiveUserId);

    const { sql: neonSql } = makeNeonSpySql({
      calendarRows: [
        {
          animeId: "1301",
          hasTodayAiringSchedule: true,
          hasWeekAiringSchedule: true,
          hasTodayWeeklyRecurrence: getWeekdaySaoPaulo(getTodayRangeSaoPaulo(new Date(nowMs)).todayKey) >= 0,
          hasActiveWeeklyRecurrence: true,
          todayAiringAtEpoch: Math.floor(nowMs / 1000),
        },
      ],
      audienceRows: [
        {
          userId: sensitiveUserId,
          animeId: "1301",
          playbackAt: new Date(nowMs - HOUR_MS),
        },
      ],
    });

    const [heroItems, trendingItems] = await Promise.all([
      getHomeHeroItems(nowMs, {
        redisOverride: mockRedis,
        sourceOverride: "turso",
        tursoOptions: { clientOverride: tursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
        neonSqlOverride: neonSql,
      }),
      getHomeTrendingItems(nowMs, {
        redisOverride: mockRedis,
        sourceOverride: "turso",
        tursoOptions: { clientOverride: tursoClient, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
        neonSqlOverride: neonSql,
      }),
    ]);

    await new Promise((r) => setTimeout(r, 30));

    const publicJson = JSON.stringify({ heroItems, trendingItems });
    assert.equal(publicJson.includes(sensitiveUserId), false);
    assert.equal(publicJson.includes("email@hikari.test"), false);
    assert.equal(publicJson.includes(expectedHash), false);
    assert.equal(publicJson.includes("manualAt"), false);
    assert.equal(publicJson.includes("currentTime"), false);

    // Em todo o Redis (incluindo audience-signals), o userId real nunca é gravado em claro
    const allRedisSerialized = Array.from(mockRedis.store.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    assert.equal(allRedisSerialized.includes(sensitiveUserId), false);
    assert.equal(allRedisSerialized.includes("email@hikari.test"), false);

    const audEntry = await getRedisHomeTrendingAudienceSignalsWithFence(mockRedis);
    assert.equal(audEntry.status, "hit");
    assert.equal(audEntry.payload?.signals[0]?.u, expectedHash);
    assert.equal(audEntry.payload?.signals[0]?.a, "1301");
  });
});

async function setRedisHeroBannerPoolForTest(
  payload: Parameters<typeof import("@/lib/redis").setRedisHeroBannerPool>[0],
  fence: string | null | undefined,
  redis: RedisEvalClient,
) {
  const { setRedisHeroBannerPool } = await import("@/lib/redis");
  return setRedisHeroBannerPool(payload, fence, redis, "neon");
}

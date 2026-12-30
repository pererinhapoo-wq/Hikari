import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import { PGlite } from "@electric-sql/pglite";
import { getSql, type Sql } from "@/lib/db";
import {
  getHomeTrendingResult,
  invalidateHomeCalendarSignalsCacheAsync,
  invalidateHomeTrendingAudienceSignalsCacheAsync,
  invalidateHomeTrendingCacheAsync,
  invalidateHomeTrendingLocalCache,
  refreshHomeTrendingCommentSignalsCache,
  resetHomeTrendingTestState,
} from "@/lib/home-trending.server";
import {
  getHomeHeroItems,
  invalidateHomeHeroCacheAsync,
  invalidateHomeHeroLocalCache,
  resetHomeHeroTestState,
} from "@/lib/home-hero.server";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";
import { EMPTY_PUBLIC_VISIBILITY_CONTEXT } from "@/lib/public-visibility";
import { invalidateSelectiveCatalogCachesAsync } from "@/lib/api";
import { handlePostComments } from "@/routes/api/comments";
import { handlePostAdminComments } from "@/routes/api/admin/comments";
import {
  executeHeartbeatEpisodeProgress,
  executeStartEpisodeSession,
} from "@/lib/profile-playback.functions";
import {
  HERO_BANNER_REDIS_TTL_SEC,
  HOME_CALENDAR_SIGNALS_REDIS_TTL_SEC,
  HOME_TRENDING_AUDIENCE_SIGNALS_REDIS_TTL_SEC,
  HOME_TRENDING_COMMENT_SIGNALS_REDIS_TTL_SEC,
  HOME_TRENDING_REDIS_TTL_SEC,
  getHeroGenKey,
  getHeroRedisKey,
  getHomeCalendarSignalsGenKey,
  getHomeCalendarSignalsRedisKey,
  getHomeTrendingAudienceSignalsGenKey,
  getHomeTrendingAudienceSignalsRedisKey,
  getHomeTrendingCommentSignalsGenKey,
  getHomeTrendingCommentSignalsRedisKey,
  getHomeTrendingGenKey,
  getHomeTrendingRedisKey,
  invalidateRedisHeroBannerPool,
  invalidateRedisHomeTrending,
  invalidateRedisHomeTrendingAudienceSignals,
  invalidateRedisHomeTrendingCommentSignals,
  resolveHeroEnvironmentName,
  resolveTrendingEnvironmentName,
  setRedisHeroBannerPool,
  setRedisHomeTrending,
  setRedisHomeTrendingAudienceSignals,
  setRedisHomeTrendingCommentSignals,
  type RedisEvalClient,
} from "@/lib/redis";
import { getTodayRangeSaoPaulo } from "@/lib/calendar-timezone";
import { evaluateAdaptiveGate } from "@/lib/security/adaptive-gate.server";
type AdaptiveGateResult = Awaited<ReturnType<typeof evaluateAdaptiveGate>>;
import type { SlimAnime } from "@/lib/types";

class MockEtapa2Redis implements RedisEvalClient {
  store = new Map<string, string>();
  ttlByKey = new Map<string, number>();

  async del(key: string): Promise<number> {
    return this.store.delete(key) ? 1 : 0;
  }

  private bumpGen(key: string): number {
    const next = (Number(this.store.get(key) ?? "0") || 0) + 1;
    this.store.set(key, String(next));
    return next;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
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

    if (
      script.includes('redis.call("SET", KEYS[1], ARGV[1], "NX", "EX"') &&
      script.includes('locked and "acquired" or "busy"')
    ) {
      const lockKey = keys[0];
      const ownerToken = strArgs[0];
      const ttl = Number(strArgs[1] || 10);
      if (this.store.has(lockKey)) {
        return ["busy", ...keys.slice(1).map((k) => `:${this.store.get(k) ?? "0"}`)] as TData;
      }
      this.store.set(lockKey, ownerToken);
      if (Number.isFinite(ttl) && ttl > 0) {
        this.ttlByKey.set(lockKey, ttl);
      }
      return ["acquired", ...keys.slice(1).map((k) => `:${this.store.get(k) ?? "0"}`)] as TData;
    }

    if (
      script.includes('local current = redis.call("GET", KEYS[1])') &&
      script.includes('return {"released"}')
    ) {
      const lockKey = keys[0];
      const ownerToken = strArgs[0];
      if (this.store.get(lockKey) === ownerToken) {
        this.store.delete(lockKey);
        return ["released"] as TData;
      }
      return ["not_owner"] as TData;
    }

    if (
      script.includes("tonumber(ARGV[1])") &&
      script.includes('redis.call("DEL"')
    ) {
      const n = Number(strArgs[0] ?? "0") || 0;
      for (let i = 0; i < Math.min(n, keys.length); i += 1) {
        this.bumpGen(keys[i]);
      }
      for (let i = n; i < keys.length; i += 1) {
        this.store.delete(keys[i]);
      }
      return n as TData;
    }

    if (
      script.includes("local newGen = redis.call(\"INCR\", KEYS[1])") &&
      script.includes('redis.call("DEL", KEYS[2])')
    ) {
      const newGen = this.bumpGen(keys[0]);
      if (keys[1]) {
        this.store.delete(keys[1]);
      }
      return `:${newGen}` as TData;
    }

    if (script.trim() === 'return ":" .. tostring(redis.call("INCR", KEYS[1]))') {
      return `:${this.bumpGen(keys[0])}` as TData;
    }

    if (script.includes('return {"hit", ":" .. v, ":" .. g}')) {
      const v = this.store.get(keys[0]);
      const g = this.store.get(keys[1]) ?? "0";
      if (v) return ["hit", `:${v}`, `:${g}`] as TData;
      return ["miss", `:${g}`, ...keys.slice(2).map((k) => `:${this.store.get(k) ?? "0"}`)] as TData;
    }

    throw new Error(`Unsupported script in MockEtapa2Redis: ${script.slice(0, 120)}`);
  }
}

function wrapPGliteWithSpy(pg: PGlite): {
  sql: Sql;
  queries: string[];
  resetQueries: () => void;
} {
  const queries: string[] = [];

  const wrapExec = (exec: {
    query: <T = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ) => Promise<{ rows: T[] }>;
  }): Sql => {
    const fn = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const text = strings.reduce(
        (acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ""),
        "",
      );
      queries.push(text);
      const res = await exec.query<T>(text, values);
      return res.rows;
    }) as unknown as Sql;

    fn.query = async <T = Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ): Promise<T[]> => {
      queries.push(text);
      const res = await exec.query<T>(text, params);
      return res.rows;
    };

    fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx)));

    return fn;
  };

  return {
    sql: wrapExec(pg),
    queries,
    resetQueries: () => {
      queries.length = 0;
    },
  };
}

function wrapCoreSqlWithCounters(
  coreSql: Sql,
  audienceRows: Array<{
    userId: string;
    animeId: string;
    playbackAt: string | null;
    progressAt: string | null;
    commentAt: string | null;
  }>,
) {
  const counts = {
    audienceQueries: 0,
    calendarQueries: 0,
    catalogQueries: 0,
  };

  const spy = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    return coreSql<T>(strings, ...values);
  }) as unknown as Sql;

  spy.query = async <T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]> => {
    if (text.includes("FROM raw_signals") && text.includes("user_watched_episode")) {
      counts.audienceQueries += 1;
      return audienceRows as unknown as T[];
    }
    if (text.includes("FULL OUTER JOIN recurrence_stats")) {
      counts.calendarQueries += 1;
      return [] as T[];
    }
    if (text.includes('FROM "catalog_anime" a')) {
      counts.catalogQueries += 1;
    }
    return coreSql.query<T>(text, params);
  };

  if (typeof coreSql.transaction === "function") {
    spy.transaction = coreSql.transaction.bind(coreSql);
  }

  return {
    spy,
    counts,
    resetCounts: () => {
      counts.audienceQueries = 0;
      counts.calendarQueries = 0;
      counts.catalogQueries = 0;
    },
  };
}

async function createIsolatedCommentsDatabase(): Promise<{
  commentsPg: PGlite;
  commentsSql: Sql;
}> {
  const commentsPg = new PGlite();
  const migrationsDir = path.join(process.cwd(), "migrations", "comments");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    await commentsPg.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }
  const { sql } = wrapPGliteWithSpy(commentsPg);
  return { commentsPg, commentsSql: sql };
}

async function createIsolatedProfileDatabase(): Promise<{
  profilePg: PGlite;
  profileSql: Sql;
}> {
  const profilePg = new PGlite();
  const sqlText = fs.readFileSync(
    path.join(process.cwd(), "migrations", "profile", "0001_profile_base.sql"),
    "utf8",
  );
  await profilePg.exec(sqlText);
  const { sql } = wrapPGliteWithSpy(profilePg);
  return { profilePg, profileSql: sql };
}

const ALLOW_GATE: AdaptiveGateResult = {
  status: "allow",
  remaining: 100,
  resetAt: Date.now() + 60_000,
  retryAfterSeconds: 0,
  requiresChallenge: false,
  degraded: false,
  backend: "memory",
};

function makeSlimAnime(id: string): SlimAnime {
  return {
    id,
    anilistId: Number(id),
    titles: {
      romaji: `Anime ${id}`,
      english: `Anime ${id}`,
      native: `アニメ ${id}`,
    },
    cover: `https://cdn.example.com/${id}-cover.jpg`,
    banner: `https://cdn.example.com/${id}-banner.jpg`,
    synopsis: "Sinopse",
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: "SPRING",
    year: 2026,
    genres: ["Action"],
    score: 85,
    trailerId: null,
    hasEpisode: true,
    isDubbed: false,
    source: "anilist",
  };
}

describe("Etapa 2 — Redução de invalidações em cascata sobre Neon CORE (comentários e playback)", () => {
  const nowMs = Date.UTC(2026, 4, 15, 15, 0, 0);
  const animeId = "880001";
  const episodeId = "ep-880001-1";
  const userId = "etapa2-user-1";
  const adminId = "etapa2-admin-1";
  const openTursoClients: Client[] = [];
  let commentsPg: PGlite;
  let commentsSql: Sql;
  let profilePg: PGlite;
  let profileSql: Sql;

  before(async () => {
    const coreSql = await getSql();
    await coreSql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'User Etapa2', 'user-etapa2@hikari.test', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [userId],
    );
    await coreSql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "titleRomaji", "cover", "banner", "format", "status", "episodesCount", "year", "season", "score", "popularity", "updatedAt")
       VALUES ($1, 'Anime Etapa 2', 880001, 'Anime Etapa 2', 'https://cdn.example.com/880001-cover.jpg', 'https://cdn.example.com/880001-banner.jpg', 'TV', 'RELEASING', 12, 2026, 'SPRING', 88, 50000, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [animeId],
    );
    await coreSql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
       VALUES ($1, $2, 1, 1, 'Episódio 1', 'https://cdn.example.com/880001-ep1.mp4', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [episodeId, animeId],
    );

    const cDb = await createIsolatedCommentsDatabase();
    commentsPg = cDb.commentsPg;
    commentsSql = cDb.commentsSql;

    const pDb = await createIsolatedProfileDatabase();
    profilePg = pDb.profilePg;
    profileSql = pDb.profileSql;
  });

  after(async () => {
    const coreSql = await getSql();
    await coreSql.query(`DELETE FROM "user_watched_episode" WHERE "userId" = $1;`, [userId]);
    await coreSql.query(`DELETE FROM "user_episode_progress" WHERE "userId" = $1;`, [userId]);
    await coreSql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userId]);
    await coreSql.query(`DELETE FROM "catalog_episode" WHERE "id" = $1;`, [episodeId]);
    await coreSql.query(`DELETE FROM "catalog_anime" WHERE "id" = $1;`, [animeId]);
    await coreSql.query(`DELETE FROM "user" WHERE "id" = $1;`, [userId]);
    await commentsPg?.close();
    await profilePg?.close();
    for (const c of openTursoClients) {
      c.close();
    }
    resetHomeTrendingTestState();
    resetHomeHeroTestState();
  });

  async function seedWarmTursoAndCaches(
    mockRedis: MockEtapa2Redis,
    coreCounters: ReturnType<typeof wrapCoreSqlWithCounters>,
  ) {
    resetHomeTrendingTestState();
    resetHomeHeroTestState();
    invalidateHomeTrendingLocalCache();
    invalidateHomeHeroLocalCache();

    const tursoClient = createClient({ url: ":memory:" }) as unknown as Client;
    openTursoClients.push(tursoClient);
    await ensureTursoCatalogSchema({ clientOverride: tursoClient });

    const nowIso = new Date(nowMs - 3_600_000).toISOString();
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "cover", "banner",
        "synopsis", "format", "status", "episodesCount", "year", "season", "genres",
        "country_of_origin", "hidden", "score", "popularity", "trending", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        animeId,
        "Anime Etapa 2",
        880001,
        "Anime Etapa 2",
        "Anime Etapa 2",
        "https://cdn.example.com/880001-cover.jpg",
        "https://cdn.example.com/880001-banner.jpg",
        "Sinopse pública",
        "TV",
        "RELEASING",
        12,
        2026,
        "SPRING",
        JSON.stringify(["Action"]),
        "JP",
        0,
        88,
        50000,
        50,
        nowIso,
        nowIso,
      ],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" (
        "id", "animeId", "seasonNumber", "number", "title", "videoUrl",
        "published", "publishedAt", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        episodeId,
        animeId,
        1,
        1,
        "Episódio 1",
        "https://cdn.example.com/880001-ep1.mp4",
        1,
        nowIso,
        nowIso,
        nowIso,
      ],
    });

    const trendingRes = await getHomeTrendingResult(nowMs, 18, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: {
        clientOverride: tursoClient,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
      neonSqlOverride: coreCounters.spy,
    });
    assert.equal(trendingRes.ok, true);
    assert.equal(trendingRes.items.some((i) => i.id === animeId), true);

    const heroItems = await getHomeHeroItems(nowMs, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      trendingItems: trendingRes.items,
      tursoOptions: {
        clientOverride: tursoClient,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
      neonSqlOverride: coreCounters.spy,
    });
    assert.equal(heroItems.length > 0, true);

    const audKey = getHomeTrendingAudienceSignalsRedisKey();
    const trendKey = getHomeTrendingRedisKey(undefined, "turso");
    const heroKey = getHeroRedisKey(undefined, "turso");
    const dayKey = getTodayRangeSaoPaulo(new Date(nowMs)).todayKey;
    const calKey = getHomeCalendarSignalsRedisKey(undefined, dayKey);

    assert.equal(mockRedis.store.has(audKey), true);
    assert.equal(mockRedis.store.has(trendKey), true);
    assert.equal(mockRedis.store.has(heroKey), true);
    assert.equal(mockRedis.store.has(calKey), true);

    return { tursoClient, audKey, trendKey, heroKey, calKey, dayKey };
  }

  it("1 e 5. Comentário novo não invalida sinais de audiência, Trending ou Hero e não gera novas consultas ao Neon CORE", async () => {
    const coreSql = await getSql();
    const mockRedis = new MockEtapa2Redis();
    const coreCounters = wrapCoreSqlWithCounters(coreSql, [
      {
        userId: "u-seed",
        animeId,
        playbackAt: new Date(nowMs - 60_000).toISOString(),
        progressAt: null,
        commentAt: null,
      },
    ]);

    const { tursoClient, audKey, trendKey, heroKey, calKey } =
      await seedWarmTursoAndCaches(mockRedis, coreCounters);

    const audGenBefore = mockRedis.store.get(getHomeTrendingAudienceSignalsGenKey());
    const trendGenBefore = mockRedis.store.get(getHomeTrendingGenKey(undefined, "turso"));
    const heroGenBefore = mockRedis.store.get(getHeroGenKey(undefined, "turso"));
    const calGenBefore = mockRedis.store.get(getHomeCalendarSignalsGenKey());

    coreCounters.resetCounts();

    const postReq = new Request("https://hikaritv.cc.cd/api/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        animeId,
        episodeId,
        content: "Comentário novo não deve despertar o Neon CORE!",
      }),
    });

    const postRes = await handlePostComments(postReq, {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      resolveUser: async () => ({
        id: userId,
        name: "User Etapa2",
        email: "user-etapa2@hikari.test",
        image: null,
      }),
    });
    assert.equal(postRes.status, 201);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(mockRedis.store.has(audKey), true);
    assert.equal(mockRedis.store.has(trendKey), true);
    assert.equal(mockRedis.store.has(heroKey), true);
    assert.equal(mockRedis.store.has(calKey), true);
    assert.equal(mockRedis.store.get(getHomeTrendingAudienceSignalsGenKey()), audGenBefore);
    assert.equal(mockRedis.store.get(getHomeTrendingGenKey(undefined, "turso")), trendGenBefore);
    assert.equal(mockRedis.store.get(getHeroGenKey(undefined, "turso")), heroGenBefore);
    assert.equal(mockRedis.store.get(getHomeCalendarSignalsGenKey()), calGenBefore);

    const trendingAfter = await getHomeTrendingResult(nowMs, 18, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: {
        clientOverride: tursoClient,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
      neonSqlOverride: coreCounters.spy,
    });
    const heroAfter = await getHomeHeroItems(nowMs, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      trendingItems: trendingAfter.items,
      tursoOptions: {
        clientOverride: tursoClient,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
      neonSqlOverride: coreCounters.spy,
    });

    assert.equal(trendingAfter.ok, true);
    assert.equal(heroAfter.length > 0, true);
    assert.equal(coreCounters.counts.audienceQueries, 0);
    assert.equal(coreCounters.counts.calendarQueries, 0);
    assert.equal(coreCounters.counts.catalogQueries, 0);
  });

  it("2 e 5. Playback individual (progresso 60-90s e episódio concluído) preserva progresso sem invalidar caches públicos nem despertar Neon CORE", async () => {
    const coreSql = await getSql();
    const mockRedis = new MockEtapa2Redis();
    const coreCounters = wrapCoreSqlWithCounters(coreSql, [
      {
        userId: "u-seed",
        animeId,
        playbackAt: new Date(nowMs - 60_000).toISOString(),
        progressAt: null,
        commentAt: null,
      },
    ]);

    const { tursoClient, audKey, trendKey, heroKey, calKey } =
      await seedWarmTursoAndCaches(mockRedis, coreCounters);

    coreCounters.resetCounts();
    const playbackDbOverrides = {
      profileSqlOverride: coreSql,
      catalogSqlOverride: coreSql,
      episodesSqlOverride: coreSql,
    };

    const session = await executeStartEpisodeSession(userId, {
      animeId,
      episodeId,
      episodeNumber: 1,
      duration: 1200,
    }, playbackDbOverrides);

    const hbMid = await executeHeartbeatEpisodeProgress(userId, {
      animeId,
      episodeId,
      playbackSessionId: session.playbackSessionId,
      currentTime: 70,
      duration: 1200,
      deltaMs: 70_000,
      isPlaying: true,
      isBuffering: false,
      isSeeking: false,
      ended: false,
    }, playbackDbOverrides);
    assert.equal(hbMid.success, true);
    assert.equal(hbMid.accumulatedTime >= 0, true);

    const hbMid2 = await executeHeartbeatEpisodeProgress(userId, {
      animeId,
      episodeId,
      playbackSessionId: session.playbackSessionId,
      currentTime: 100,
      duration: 1200,
      deltaMs: 40_000,
      isPlaying: true,
      isBuffering: false,
      isSeeking: false,
      ended: false,
    }, playbackDbOverrides);
    assert.equal(hbMid2.success, true);
    assert.equal(hbMid2.accumulatedTime >= 0, true);

    const hbDone = await executeHeartbeatEpisodeProgress(userId, {
      animeId,
      episodeId,
      playbackSessionId: session.playbackSessionId,
      currentTime: 1150,
      duration: 1200,
      deltaMs: 1_080_000,
      isPlaying: true,
      isBuffering: false,
      isSeeking: false,
      ended: false,
    }, playbackDbOverrides);
    assert.equal(hbDone.success, true);
    assert.equal(hbDone.currentTime, 1150);

    await new Promise((r) => setTimeout(r, 20));

    assert.equal(mockRedis.store.has(audKey), true);
    assert.equal(mockRedis.store.has(trendKey), true);
    assert.equal(mockRedis.store.has(heroKey), true);
    assert.equal(mockRedis.store.has(calKey), true);

    const trendingAfter = await getHomeTrendingResult(nowMs, 18, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: {
        clientOverride: tursoClient,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
      neonSqlOverride: coreCounters.spy,
    });
    assert.equal(trendingAfter.ok, true);
    assert.equal(coreCounters.counts.audienceQueries, 0);
    assert.equal(coreCounters.counts.calendarQueries, 0);
    assert.equal(coreCounters.counts.catalogQueries, 0);
  });

  it("3. Deleção administrativa de comentário e invalidações de catálogo continuam funcionando sem despertar audience_signals", async () => {
    const coreSql = await getSql();
    const mockRedis = new MockEtapa2Redis();
    const coreCounters = wrapCoreSqlWithCounters(coreSql, []);

    const { audKey, trendKey, heroKey, calKey } =
      await seedWarmTursoAndCaches(mockRedis, coreCounters);

    await refreshHomeTrendingCommentSignalsCache({
      redisOverride: mockRedis,
      commentsSqlOverride: commentsSql,
      nowMs,
    });
    const commentKey = getHomeTrendingCommentSignalsRedisKey();
    assert.equal(mockRedis.store.has(commentKey), true);

    const delCommentId = `c-admin-del-${Date.now()}`;
    await commentsSql.query(
      `INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'Comentário para remoção admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [delCommentId, userId, animeId, episodeId],
    );

    const adminDelRes = await handlePostAdminComments(
      new Request("https://hikaritv.cc.cd/api/admin/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", commentId: delCommentId }),
      }),
      {
        assertSameSite: () => {},
        verifyAdmin: async () => ({
          id: adminId,
          email: "admin-etapa2@hikari.test",
        }),
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        deleteCommentTree: async (sqlArg, id) => {
          await sqlArg.query(`DELETE FROM "comment" WHERE "id" = $1;`, [id]);
        },
        redisOverride: mockRedis,
      },
    );
    assert.equal(adminDelRes.status, 200);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(mockRedis.store.has(commentKey), false);
    assert.equal(mockRedis.store.get(getHomeTrendingCommentSignalsGenKey()), "1");
    assert.equal(mockRedis.store.has(trendKey), false);
    assert.equal(mockRedis.store.get(getHomeTrendingGenKey(undefined, "turso")), "1");
    assert.equal(mockRedis.store.has(heroKey), false);
    assert.equal(mockRedis.store.get(getHeroGenKey(undefined, "turso")), "1");
    assert.equal(mockRedis.store.has(audKey), true);
    assert.equal(mockRedis.store.get(getHomeTrendingAudienceSignalsGenKey()), undefined);
    assert.equal(mockRedis.store.has(calKey), true);

    const epInv = await invalidateSelectiveCatalogCachesAsync(
      "episodes",
      animeId,
      { anilistId: 880001 },
      mockRedis,
    );
    assert.equal(epInv.ok, true);
    assert.equal(Number(mockRedis.store.get(getHomeTrendingGenKey(undefined, "turso")) ?? "0") >= 2, true);
    assert.equal(Number(mockRedis.store.get(getHeroGenKey(undefined, "turso")) ?? "0") >= 2, true);

    const calInv = await invalidateHomeCalendarSignalsCacheAsync(mockRedis);
    assert.equal(calInv.ok, true);
    assert.equal(mockRedis.store.get(getHomeCalendarSignalsGenKey()), "1");

    const directTrendInv = await invalidateHomeTrendingCacheAsync(mockRedis, {
      skipHero: true,
    });
    assert.equal(directTrendInv.ok, true);
    const directHeroInv = await invalidateHomeHeroCacheAsync(mockRedis);
    assert.equal(directHeroInv.ok, true);
    const directAudInv = await invalidateHomeTrendingAudienceSignalsCacheAsync(mockRedis, {
      skipHero: true,
    });
    assert.equal(directAudInv.ok, true);
    assert.equal(Number(mockRedis.store.get(getHomeTrendingAudienceSignalsGenKey()) ?? "0") >= 1, true);
  });

  it("4. Fencing e geração continuam protegendo contra gravações obsoletas após invalidação", async () => {
    const mockRedis = new MockEtapa2Redis();
    const env = resolveTrendingEnvironmentName();
    const heroEnv = resolveHeroEnvironmentName();

    await invalidateRedisHomeTrendingAudienceSignals(mockRedis);
    const audGenKey = getHomeTrendingAudienceSignalsGenKey();
    const audGen = mockRedis.store.get(audGenKey) ?? "1";
    const audFenced = await setRedisHomeTrendingAudienceSignals(
      {
        v: 1,
        env,
        generatedAt: nowMs,
        windowDays: 30,
        signals: [{ u: "u1", a: animeId, p: nowMs }],
      },
      String(Number(audGen) + 1),
      mockRedis,
    );
    assert.equal(audFenced, "fenced");

    await invalidateRedisHomeTrendingCommentSignals(mockRedis);
    const commentGenKey = getHomeTrendingCommentSignalsGenKey();
    const commentGen = mockRedis.store.get(commentGenKey) ?? "1";
    const commentFenced = await setRedisHomeTrendingCommentSignals(
      {
        v: 1,
        env,
        generatedAt: nowMs,
        windowDays: 30,
        signals: [{ u: "u1", a: animeId, c: nowMs }],
      },
      String(Number(commentGen) + 1),
      mockRedis,
    );
    assert.equal(commentFenced, "fenced");

    await invalidateRedisHomeTrending(mockRedis, "turso");
    const trendGenKey = getHomeTrendingGenKey(undefined, "turso");
    const trendGen = mockRedis.store.get(trendGenKey) ?? "1";
    const trendFenced = await setRedisHomeTrending(
      {
        v: 3,
        env,
        source: "turso",
        generatedAt: nowMs,
        items: [makeSlimAnime(animeId)],
      },
      String(Number(trendGen) + 1),
      mockRedis,
      "turso",
    );
    assert.equal(trendFenced, "fenced");

    await invalidateRedisHeroBannerPool(mockRedis, "neon");
    const heroGenKey = getHeroGenKey(undefined, "neon");
    const heroGen = mockRedis.store.get(heroGenKey) ?? "1";
    const heroFenced = await setRedisHeroBannerPool(
      {
        v: 2,
        env: heroEnv,
        source: "neon",
        generatedAt: nowMs,
        items: [
          {
            anime: makeSlimAnime(animeId),
            bucket: "em_alta",
            score: 100,
            hasDistinctBanner: false,
            titleKey: "title",
            rank: 1,
          },
        ],
      },
      String(Number(heroGen) + 1),
      mockRedis,
      "neon",
    );
    assert.equal(heroFenced, "fenced");
  });

  it("6. Caches preservam TTLs documentados e atualizam naturalmente após expiração", async () => {
    assert.equal(HOME_TRENDING_AUDIENCE_SIGNALS_REDIS_TTL_SEC, 1800);
    assert.equal(HOME_CALENDAR_SIGNALS_REDIS_TTL_SEC, 1800);
    assert.equal(HOME_TRENDING_COMMENT_SIGNALS_REDIS_TTL_SEC, 3600);
    assert.equal(HOME_TRENDING_REDIS_TTL_SEC, 720);
    assert.equal(HERO_BANNER_REDIS_TTL_SEC, 1200);

    const coreSql = await getSql();
    const mockRedis = new MockEtapa2Redis();
    const dynamicAudienceRows: Array<{
      userId: string;
      animeId: string;
      playbackAt: string | null;
      progressAt: string | null;
      commentAt: string | null;
    }> = [];
    const coreCounters = wrapCoreSqlWithCounters(coreSql, dynamicAudienceRows);

    const { tursoClient, audKey, trendKey, calKey } =
      await seedWarmTursoAndCaches(mockRedis, coreCounters);

    assert.equal(mockRedis.ttlByKey.get(audKey), 1800);
    assert.equal(mockRedis.ttlByKey.get(calKey), 1800);
    assert.equal(mockRedis.ttlByKey.get(trendKey), 720);

    dynamicAudienceRows.push({
      userId: "u-new-natural",
      animeId,
      playbackAt: new Date(nowMs - 1_000).toISOString(),
      progressAt: null,
      commentAt: null,
    });
    mockRedis.store.delete(audKey);
    mockRedis.store.delete(trendKey);
    invalidateHomeTrendingLocalCache();

    coreCounters.resetCounts();
    const refreshed = await getHomeTrendingResult(nowMs + 31 * 60 * 1000, 18, {
      redisOverride: mockRedis,
      sourceOverride: "turso",
      tursoOptions: {
        clientOverride: tursoClient,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
      neonSqlOverride: coreCounters.spy,
    });

    assert.equal(refreshed.ok, true);
    assert.equal(coreCounters.counts.audienceQueries, 1);
    assert.equal(mockRedis.store.has(audKey), true);
    assert.equal(mockRedis.ttlByKey.get(audKey), 1800);
    assert.equal(mockRedis.store.has(trendKey), true);
    assert.equal(mockRedis.ttlByKey.get(trendKey), 720);
  });
});

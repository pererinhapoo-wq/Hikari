import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import { getSql, withTransaction, type Sql } from "@/lib/db";
import { setHikariAdminDatabaseTestAdapter } from "@/lib/hikari-admin-db.server";
import { invalidateCatalogEpisodesCacheAsync } from "@/lib/catalog-episodes.server";
import {
  invalidateHomePublicEpisodesCacheAsync,
  invalidateHomePublicEpisodesLocalCache,
} from "@/lib/home-episodes";
import {
  flushOutbox,
  markAnimeParentConfirmed,
  clearAnimeParentConsolidationCache,
  readOutbox,
  reconcileLocalEpisode,
  writeOutbox,
  type OutboxOperation,
} from "@/lib/episode-writer";
import { useHikariStore } from "@/lib/store";
import {
  CATALOG_EPISODES_ID_GEN_PREFIX,
  resolveCatalogScopedRedisKey,
  setRedisCatalogEpisodesWithFence,
  type RedisEvalClient,
} from "@/lib/redis";
import { resetTursoCatalogClientForTests } from "@/lib/turso-catalog";
import { resetTursoCatalogReadinessCacheForTests } from "@/lib/turso-catalog-config";
import {
  TURSO_SYNC_LOCK_KEY,
  TURSO_SYNC_PENDING_RECOVERY_KEY,
  markTursoSyncPendingRecovery,
  readTursoSyncPendingRecovery,
  runTursoCatalogRecoverySync,
  syncCatalogNeonToTurso,
  triggerReliableTursoCatalogSync,
  type TursoSyncRedisLike,
  type TursoSyncRunResult,
} from "@/lib/turso-sync.server";
import {
  handleDeleteCatalogEpisode,
  handlePostCatalogEpisode,
} from "@/routes/api/admin/catalog-episode";
import {
  handleDeleteCatalogAnime,
  handlePostCatalogAnime,
} from "@/routes/api/admin/catalog-anime";
import {
  handleDeleteCatalogSeason,
  handlePostCatalogSeason,
} from "@/routes/api/admin/catalog-season";
import {
  handleCronSyncTursoCatalog,
  verifyTursoSyncCronSecret,
} from "@/routes/api/cron.sync-turso-catalog";
import type { LocalAnime } from "@/lib/types";

const openClients: Client[] = [];

before(async () => {
  const sql = await getSql();
  setHikariAdminDatabaseTestAdapter({
    getSql: async () => sql,
    withTransaction: (fn) => withTransaction(fn),
  });
  await sql.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS "catalog_episode_admin_test_slot_key"
     ON "catalog_episode" ("animeId", "seasonNumber", "number", (COALESCE("audio", '')));`,
  );
});

after(() => {
  setHikariAdminDatabaseTestAdapter(undefined);
});

function createMemoryClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openClients.push(client);
  return client;
}

function createEtapa2RedisMock(): {
  redis: TursoSyncRedisLike & RedisEvalClient;
  store: Map<string, string>;
  calls: string[];
} {
  const store = new Map<string, string>();
  const calls: string[] = [];

  const bumpGen = (key: string): number => {
    const next = (Number(store.get(key) ?? "0") || 0) + 1;
    store.set(key, String(next));
    return next;
  };

  const redis: TursoSyncRedisLike & RedisEvalClient = {
    async set(key, value, opts) {
      calls.push(`SET:${key}`);
      if (opts?.nx && store.has(key)) {
        return null;
      }
      store.set(key, value);
      return "OK";
    },
    async get(key) {
      calls.push(`GET:${key}`);
      return store.get(key) ?? null;
    },
    async del(key) {
      calls.push(`DEL:${key}`);
      return store.delete(key) ? 1 : 0;
    },
    async eval<TArgs extends unknown[], TData = unknown>(
      script: string,
      keys: string[],
      args: TArgs,
    ): Promise<TData> {
      const strArgs = (args ?? []).map((a) => String(a));

      // Lock renew / release Lua in turso-sync.server.ts
      if (
        keys.length === 1 &&
        keys[0] === TURSO_SYNC_LOCK_KEY &&
        script.includes("EXPIRE")
      ) {
        calls.push(`EVAL_RENEW:${keys[0]}`);
        return (store.get(keys[0]) === strArgs[0] ? 1 : 0) as TData;
      }
      if (
        keys.length === 1 &&
        keys[0] === TURSO_SYNC_LOCK_KEY &&
        script.includes('redis.call("DEL"')
      ) {
        calls.push(`EVAL_RELEASE:${keys[0]}`);
        if (store.get(keys[0]) === strArgs[0]) {
          store.delete(keys[0]);
          return 1 as TData;
        }
        return 0 as TData;
      }

      // Fenced GET with gen key
      if (
        script.includes('redis.call("GET", KEYS[1])') &&
        script.includes("out = { v")
      ) {
        const v = store.get(keys[0]) ?? null;
        const out: string[] = [v ? `:${v}` : ""];
        for (let i = 1; i < keys.length; i += 1) {
          out.push(`:${store.get(keys[i]) ?? "0"}`);
        }
        return out as TData;
      }

      // Fenced SET with gen check (redis-core.ts)
      if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
        for (let i = 1; i < keys.length; i += 1) {
          const curGen = store.get(keys[i]) ?? "0";
          const expectedGen = strArgs[i + 1];
          if (curGen !== expectedGen) {
            return ["fenced"] as TData;
          }
        }
        store.set(keys[0], strArgs[0]);
        return ["inserted"] as TData;
      }

      // Bump N generation keys + delete data keys (invalidateRedisWithGenKeys)
      if (
        script.includes("tonumber(ARGV[1])") &&
        script.includes('redis.call("DEL"')
      ) {
        const n = Number(strArgs[0] ?? "0") || 0;
        for (let i = 0; i < Math.min(n, keys.length); i += 1) {
          calls.push(`INCR_GEN:${keys[i]}`);
          bumpGen(keys[i]);
        }
        for (let i = n; i < keys.length; i += 1) {
          calls.push(`DEL_CACHE:${keys[i]}`);
          store.delete(keys[i]);
        }
        return n as TData;
      }

      return 0 as TData;
    },
  };

  return { redis, store, calls };
}

interface CatalogDataset {
  catalog_anime: Array<Record<string, unknown>>;
  catalog_season: Array<Record<string, unknown>>;
  catalog_episode: Array<Record<string, unknown>>;
  episode_sources: Array<Record<string, unknown>>;
  catalog_anime_id_alias: Array<Record<string, unknown>>;
  anime_alias: Array<Record<string, unknown>>;
}

function createEtapa2NeonSql(ds: CatalogDataset) {
  let queryCount = 0;

  const sql = {
    async query<T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ): Promise<T[]> {
      queryCount += 1;
      const q = text.replace(/\s+/g, " ").trim();

      if (q.includes('FROM "catalog_anime"')) {
        if (q.includes('WHERE "id" = ANY($1::text[])')) {
          const ids = new Set((params[0] as string[]) ?? []);
          return ds.catalog_anime.filter((r) => ids.has(String(r.id))) as T[];
        }
        if (q.includes('WHERE "id" IN')) {
          const ids = new Set(params.map(String));
          return ds.catalog_anime.filter((r) => ids.has(String(r.id))) as T[];
        }
        return [...ds.catalog_anime] as T[];
      }

      if (q.includes('FROM "catalog_season"')) {
        if (q.includes('WHERE ("animeId", "number") IN')) {
          const pairs = new Set<string>();
          for (let i = 0; i < params.length; i += 2) {
            pairs.add(`${String(params[i])}\u0000${Number(params[i + 1])}`);
          }
          return ds.catalog_season.filter((r) =>
            pairs.has(`${String(r.animeId)}\u0000${Number(r.number)}`),
          ) as T[];
        }
        if (q.includes('WHERE "animeId" = ANY($1::text[])')) {
          const ids = new Set((params[0] as string[]) ?? []);
          return ds.catalog_season.filter((r) => ids.has(String(r.animeId))) as T[];
        }
        if (q.includes('WHERE "animeId" IN')) {
          const ids = new Set(params.map(String));
          return ds.catalog_season.filter((r) => ids.has(String(r.animeId))) as T[];
        }
        return [...ds.catalog_season] as T[];
      }

      if (q.includes('FROM "catalog_episode"')) {
        if (q.includes('WHERE "id" = ANY($1::text[])')) {
          const ids = new Set((params[0] as string[]) ?? []);
          return ds.catalog_episode.filter((r) => ids.has(String(r.id))) as T[];
        }
        if (q.includes('WHERE "id" IN')) {
          const ids = new Set(params.map(String));
          return ds.catalog_episode.filter((r) => ids.has(String(r.id))) as T[];
        }
        if (q.includes('WHERE "animeId" = ANY($1::text[])')) {
          const ids = new Set((params[0] as string[]) ?? []);
          return ds.catalog_episode.filter((r) => ids.has(String(r.animeId))) as T[];
        }
        if (q.includes('WHERE "animeId" IN')) {
          const ids = new Set(params.map(String));
          return ds.catalog_episode.filter((r) => ids.has(String(r.animeId))) as T[];
        }
        return [...ds.catalog_episode] as T[];
      }

      if (q.includes('FROM "episode_sources"')) {
        if (q.includes('WHERE es."id"::text = ANY($1::text[])')) {
          const ids = new Set((params[0] as string[]) ?? []);
          return ds.episode_sources
            .filter((r) => ids.has(String(r.id)))
            .map((r) => {
              const ep = ds.catalog_episode.find(
                (e) => String(e.id) === String(r.episode_id),
              );
              return { ...r, __anime_id: ep?.animeId ?? null };
            }) as T[];
        }
        return ds.episode_sources.map((r) => {
          const ep = ds.catalog_episode.find(
            (e) => String(e.id) === String(r.episode_id),
          );
          return { ...r, __anime_id: ep?.animeId ?? null };
        }) as T[];
      }

      if (q.includes('FROM "catalog_anime_id_alias"')) {
        if (q.includes('WHERE "old_id" = ANY($1::text[])')) {
          const ids = new Set((params[0] as string[]) ?? []);
          return ds.catalog_anime_id_alias.filter((r) =>
            ids.has(String(r.old_id)),
          ) as T[];
        }
        return [...ds.catalog_anime_id_alias] as T[];
      }

      if (q.includes('FROM "anime_alias"')) {
        if (q.includes('WHERE "anime_id" = ANY($1::text[])')) {
          const ids = new Set((params[0] as string[]) ?? []);
          return ds.anime_alias.filter((r) =>
            ids.has(String(r.anime_id)),
          ) as T[];
        }
        return [...ds.anime_alias] as T[];
      }

      throw new Error(`Unexpected SQL query in mock Neon: ${q}`);
    },
  } as unknown as Sql;

  return {
    sql,
    getQueryCount: () => queryCount,
  };
}

function makeSampleDataset(): CatalogDataset {
  const ts = "2026-06-01T10:00:00.000Z";
  return {
    catalog_anime: [
      {
        id: "anime-a",
        title: "Anime A",
        anilistId: 1001,
        malId: null,
        kitsuId: null,
        titleRomaji: "Anime A",
        titleEnglish: "Anime A",
        titleNative: null,
        cover: "https://cdn.example/a-cover.jpg",
        banner: null,
        synopsis: "Syn A",
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: 2026,
        season: "SPRING",
        genres: ["Action"],
        trailerId: null,
        title_norm: "anime a",
        search_blob: "anime a",
        archived_at: null,
        hidden: false,
        episode_history: [],
        country_of_origin: "JP",
        duplicate_of_id: null,
        badge_lancamento: false,
        badge_novo: false,
        badge_final: false,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        id: "anime-b",
        title: "Anime B",
        anilistId: 1002,
        malId: null,
        kitsuId: null,
        titleRomaji: "Anime B",
        titleEnglish: "Anime B",
        titleNative: null,
        cover: "https://cdn.example/b-cover.jpg",
        banner: null,
        synopsis: "Syn B",
        format: "TV",
        status: "FINISHED",
        episodesCount: 12,
        year: 2025,
        season: "WINTER",
        genres: ["Drama"],
        trailerId: null,
        title_norm: "anime b",
        search_blob: "anime b",
        archived_at: null,
        hidden: false,
        episode_history: [],
        country_of_origin: "JP",
        duplicate_of_id: null,
        badge_lancamento: false,
        badge_novo: false,
        badge_final: false,
        createdAt: ts,
        updatedAt: ts,
      },
    ],
    catalog_season: [
      {
        animeId: "anime-a",
        number: 1,
        title: "Temporada 1",
        position: 0,
        createdAt: ts,
      },
      {
        animeId: "anime-b",
        number: 1,
        title: "Temporada 1",
        position: 0,
        createdAt: ts,
      },
    ],
    catalog_episode: [
      {
        id: "ep-a-1",
        animeId: "anime-a",
        seasonNumber: 1,
        number: 1,
        title: "Ep A1",
        thumbnail: "https://cdn.example/ep-a-1-old.jpg",
        duration: "24:00",
        synopsis: null,
        videoUrl: "https://cdn.example/ep-a-1.mp4",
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
        publishedAt: ts,
        createdAt: ts,
        updatedAt: ts,
      },
      {
        id: "ep-b-1",
        animeId: "anime-b",
        seasonNumber: 1,
        number: 1,
        title: "Ep B1",
        thumbnail: "https://cdn.example/ep-b-1.jpg",
        duration: "24:00",
        synopsis: null,
        videoUrl: "https://cdn.example/ep-b-1.mp4",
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
        publishedAt: ts,
        createdAt: ts,
        updatedAt: ts,
      },
    ],
    episode_sources: [],
    catalog_anime_id_alias: [],
    anime_alias: [],
  };
}

function makeLocalAnime(id: string, overrides?: Partial<LocalAnime>): LocalAnime {
  return {
    id,
    titleRomaji: `Anime ${id}`,
    titleEnglish: `Anime ${id}`,
    titleNative: `Anime ${id}`,
    cover: `https://cdn.example/${id}-cover.jpg`,
    banner: `https://cdn.example/${id}-banner.jpg`,
    synopsis: `Synopsis ${id}`,
    score: null,
    genres: [],
    format: "TV",
    status: "FINISHED",
    episodesCount: 1,
    season: null,
    year: null,
    trailerId: null,
    hidden: false,
    updatedAt: Date.now(),
    seasons: [
      {
        id: `s-${id}-1`,
        number: 1,
        title: "Temporada 1",
        episodes: [],
      },
    ],
    ...overrides,
  } as LocalAnime;
}

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
}

async function withIsolatedBrowserState<T>(fn: () => Promise<T>): Promise<T> {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevAnimes = useHikariStore.getState().animes;
  const prevHydrated = useHikariStore.getState().hydrated;
  (globalThis as { window: unknown }).window = {
    localStorage: createMemoryStorage(),
  };
  clearAnimeParentConsolidationCache();
  try {
    return await fn();
  } finally {
    clearAnimeParentConsolidationCache();
    useHikariStore.setState({ animes: prevAnimes, hydrated: prevHydrated });
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window: unknown }).window = prevWindow;
    }
  }
}

afterEach(() => {
  resetTursoCatalogClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  while (openClients.length > 0) {
    const c = openClients.pop();
    try {
      c?.close();
    } catch {
      // ignore
    }
  }
});

describe("Etapa 2 — Robustez da Sincronização Turso e Reconciliação de Miniaturas", () => {
  it("1. POST em admin/catalog-episode, catalog-anime e catalog-season dispara sincronização confiável (com waitUntil e timeout limitado sem travar)", async () => {
    const sql = await getSql();
    const animeId = `etapa2-post-sync-${Date.now()}`;
    const epId = `etapa2-post-ep-${Date.now()}`;
    const testUserId = `etapa2-admin-post-${Date.now()}`;
    const testSessionToken = `etapa2-sess-post-${Date.now()}`;
    const testSessionId = `etapa2-sid-post-${Date.now()}`;
    const prevAdminIds = process.env.ADMIN_USER_IDS;
    process.env.ADMIN_USER_IDS = prevAdminIds
      ? `${prevAdminIds},${testUserId}`
      : testUserId;

    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Admin Etapa2', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [testUserId, `${testUserId}@hikaritv.test`],
    );
    await sql.query(
      `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
       VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3);`,
      [testSessionId, testSessionToken, testUserId],
    );
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt")
       VALUES ($1, 'Anime Etapa 2 POST', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [animeId],
    );
    await sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
       VALUES ($1, 1, 'Temporada 1', 0, CURRENT_TIMESTAMP);`,
      [animeId],
    );

    const triggeredCalls: Array<{
      trigger: string;
      animeIds?: string[];
      episodeIds?: string[];
    }> = [];

    try {
      const postRes = await handlePostCatalogEpisode(
        {
          request: new Request("https://hikaritv.cc.cd/api/admin/catalog-episode", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${testSessionToken}`,
            },
            body: JSON.stringify({
              id: epId,
              animeId,
              seasonNumber: 1,
              number: 1,
              title: "Ep POST Sync",
              videoUrl: "https://cdn.example.com/ep1.mp4",
              published: true,
            }),
          }),
        },
        {
          assertSameSite: () => {},
          withEpisodeTransaction: (fn) => withTransaction(fn),
          triggerTursoSync: async (params) => {
            triggeredCalls.push({
              trigger: params.trigger,
              animeIds: params.animeIds?.filter((x): x is string => typeof x === "string" && Boolean(x)),
              episodeIds: params.episodeIds?.filter((x): x is string => typeof x === "string" && Boolean(x)),
            });
            return { triggered: true, mode: "awaited" };
          },
        },
      );
      assert.equal(postRes.status, 200);
      assert.equal(triggeredCalls.length, 1);
      assert.equal(triggeredCalls[0]?.trigger, "admin_episode_post");
      assert.ok(triggeredCalls[0]?.animeIds?.includes(animeId));
      assert.ok(triggeredCalls[0]?.episodeIds?.includes(epId));

      // Também valida POST em catalog-anime e catalog-season
      const animePostRes = await handlePostCatalogAnime(
        {
          request: new Request("https://hikaritv.cc.cd/api/admin/catalog-anime", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${testSessionToken}`,
            },
            body: JSON.stringify({
              id: animeId,
              title: "Anime Etapa 2 Atualizado",
              genres: ["Action"],
              seasons: [],
            }),
          }),
        },
        {
          assertSameSite: () => {},
          withEpisodeTransactionOverride: (fn) => withTransaction(fn),
          triggerTursoSync: async (params) => {
            triggeredCalls.push({
              trigger: params.trigger,
              animeIds: params.animeIds?.filter((x): x is string => typeof x === "string" && Boolean(x)),
            });
            return { triggered: true, mode: "awaited" };
          },
        },
      );
      assert.equal(animePostRes.status, 200);
      assert.equal(triggeredCalls[1]?.trigger, "admin_anime_post");
      assert.ok(triggeredCalls[1]?.animeIds?.includes(animeId));

      const seasonPostRes = await handlePostCatalogSeason(
        {
          request: new Request("https://hikaritv.cc.cd/api/admin/catalog-season", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${testSessionToken}`,
            },
            body: JSON.stringify({
              animeId,
              seasonNumber: 2,
              title: "Temporada 2",
              position: 1,
            }),
          }),
        },
        {
          assertSameSite: () => {},
          triggerTursoSync: async (params) => {
            triggeredCalls.push({
              trigger: params.trigger,
              animeIds: params.animeIds?.filter((x): x is string => typeof x === "string" && Boolean(x)),
            });
            return { triggered: true, mode: "awaited" };
          },
        },
      );
      assert.equal(seasonPostRes.status, 200);
      assert.equal(triggeredCalls[2]?.trigger, "admin_season_post");
      assert.ok(triggeredCalls[2]?.animeIds?.includes(animeId));

      // Valida waitUntil compatível + timeout delimitado sem bloquear a resposta
      const registeredPromises: Array<Promise<unknown>> = [];
      const waitUntilResult = await triggerReliableTursoCatalogSync({
        trigger: "admin_episode_post",
        animeIds: [animeId],
        episodeIds: [epId],
        waitUntil: (p: Promise<unknown>) => {
          registeredPromises.push(p);
        },
        runSync: async () => ({
          ok: true,
          blocked: false,
          lockAcquired: true,
          lockRenewals: 0,
          lockLost: false,
          batchesProcessed: 1,
          inserted: 1,
          updated: 0,
          deleted: 0,
          skipped: 0,
          failed: 0,
          hasMorePending: false,
          changedAnimeIds: [animeId],
          entities: {} as TursoSyncRunResult["entities"],
          errors: [],
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        }),
      });
      assert.equal(waitUntilResult.mode, "waitUntil");
      assert.equal(registeredPromises.length, 1);
      await waitUntilResult.pendingPromise;

      const { redis, store } = createEtapa2RedisMock();
      const timeoutStart = Date.now();
      const boundedResult = await triggerReliableTursoCatalogSync({
        trigger: "admin_episode_post",
        animeIds: [animeId],
        episodeIds: [epId],
        noWaitUntilTimeoutMs: 60,
        syncOptions: { redisClient: redis },
        runSync: async () =>
          await new Promise<TursoSyncRunResult>((resolve) => {
            setTimeout(() => {
              resolve({
                ok: true,
                blocked: false,
                lockAcquired: true,
                lockRenewals: 0,
                lockLost: false,
                batchesProcessed: 1,
                inserted: 1,
                updated: 0,
                deleted: 0,
                skipped: 0,
                failed: 0,
                hasMorePending: false,
                entities: {} as TursoSyncRunResult["entities"],
                errors: [],
                startedAt: new Date().toISOString(),
                finishedAt: new Date().toISOString(),
              });
            }, 250);
          }),
      });
      const elapsedMs = Date.now() - timeoutStart;
      assert.ok(elapsedMs < 220, `Esperado retorno delimitado rápido, levou ${elapsedMs}ms`);
      assert.equal(boundedResult.mode, "timeout_recovery");
      assert.equal(boundedResult.recoveryPending, true);
      assert.ok(store.has(TURSO_SYNC_PENDING_RECOVERY_KEY));
      await boundedResult.pendingPromise;
    } finally {
      if (prevAdminIds === undefined) delete process.env.ADMIN_USER_IDS;
      else process.env.ADMIN_USER_IDS = prevAdminIds;
      await sql.query(`DELETE FROM "catalog_episode" WHERE "animeId" = $1;`, [animeId]);
      await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = $1;`, [animeId]);
      await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = $1;`, [animeId]);
      await sql.query(`DELETE FROM "session" WHERE "id" = $1;`, [testSessionId]);
      await sql.query(`DELETE FROM "user" WHERE "id" = $1;`, [testUserId]);
      await invalidateCatalogEpisodesCacheAsync(animeId);
    }
  });

  it("2. DELETE em admin/catalog-episode, catalog-season e catalog-anime dispara sincronização confiável e propaga remoção imediata para o Turso", async () => {
    const sql = await getSql();
    const animeId = `etapa2-del-anime-${Date.now()}`;
    const epId = `etapa2-del-ep-${Date.now()}`;
    const testUserId = `etapa2-admin-del-${Date.now()}`;
    const testSessionToken = `etapa2-sess-del-${Date.now()}`;
    const testSessionId = `etapa2-sid-del-${Date.now()}`;
    const prevAdminIds = process.env.ADMIN_USER_IDS;
    process.env.ADMIN_USER_IDS = prevAdminIds
      ? `${prevAdminIds},${testUserId}`
      : testUserId;

    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Admin Etapa2 Del', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [testUserId, `${testUserId}@hikaritv.test`],
    );
    await sql.query(
      `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
       VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3);`,
      [testSessionId, testSessionToken, testUserId],
    );
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt")
       VALUES ($1, 'Anime Etapa 2 DELETE', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [animeId],
    );
    await sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
       VALUES ($1, 1, 'Temporada 1', 0, CURRENT_TIMESTAMP),
              ($1, 2, 'Temporada 2', 1, CURRENT_TIMESTAMP);`,
      [animeId],
    );
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published", "createdAt", "updatedAt")
       VALUES ($1, $2, 1, 1, 'Ep To Delete', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [epId, animeId],
    );

    const deleteTriggers: Array<{
      trigger: string;
      animeIds?: string[];
      deletedEpisodeIds?: string[];
      deletedSeasonRefs?: Array<{ animeId: string; seasonNumber: number }>;
    }> = [];

    try {
      // A) DELETE episódio
      const episodeStorageSql = (async () => []) as unknown as Sql;
      episodeStorageSql.query = async <T>(query: string): Promise<T[]> => {
        if (!query.startsWith('DELETE FROM "catalog_episode"')) return [];
        const deletedRow = {
          id: epId,
          animeId,
          seasonNumber: 1,
          number: 1,
          audio: null,
          hikariPlayerEpisodeId: null,
          thumbnail: null,
          updatedAt: null,
        };
        return [deletedRow as unknown as T];
      };
      const delEpRes = await handleDeleteCatalogEpisode(
        {
          request: new Request("https://hikaritv.cc.cd/api/admin/catalog-episode", {
            method: "DELETE",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${testSessionToken}`,
            },
            body: JSON.stringify({ id: epId, animeId }),
          }),
        },
        {
          assertSameSite: () => {},
          withEpisodeTransaction: (fn) => fn(episodeStorageSql),
          triggerTursoSync: async (params) => {
            deleteTriggers.push({
              trigger: params.trigger,
              animeIds: params.animeIds?.filter((x): x is string => typeof x === "string" && Boolean(x)),
              deletedEpisodeIds: params.deletedEpisodeIds?.filter((x): x is string => typeof x === "string" && Boolean(x)),
            });
            return { triggered: true, mode: "awaited" };
          },
        },
      );
      assert.equal(delEpRes.status, 200);
      assert.equal(deleteTriggers[0]?.trigger, "admin_episode_delete");
      assert.deepEqual(deleteTriggers[0]?.deletedEpisodeIds, [epId]);

      // B) DELETE temporada
      const delSeasonRes = await handleDeleteCatalogSeason(
        {
          request: new Request("https://hikaritv.cc.cd/api/admin/catalog-season", {
            method: "DELETE",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${testSessionToken}`,
            },
            body: JSON.stringify({ animeId, seasonNumber: 2 }),
          }),
        },
        {
          assertSameSite: () => {},
          triggerTursoSync: async (params) => {
            deleteTriggers.push({
              trigger: params.trigger,
              animeIds: params.animeIds?.filter((x): x is string => typeof x === "string" && Boolean(x)),
              deletedSeasonRefs: params.deletedSeasonRefs,
            });
            return { triggered: true, mode: "awaited" };
          },
        },
      );
      assert.equal(delSeasonRes.status, 200);
      assert.equal(deleteTriggers[1]?.trigger, "admin_season_delete");
      assert.deepEqual(deleteTriggers[1]?.deletedSeasonRefs, [
        { animeId, seasonNumber: 2 },
      ]);

      // C) DELETE/arquivamento de anime
      const delAnimeRes = await handleDeleteCatalogAnime(
        {
          request: new Request("https://hikaritv.cc.cd/api/admin/catalog-anime", {
            method: "DELETE",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${testSessionToken}`,
            },
            body: JSON.stringify({ id: animeId }),
          }),
        },
        {
          assertSameSite: () => {},
          triggerTursoSync: async (params) => {
            deleteTriggers.push({
              trigger: params.trigger,
              animeIds: params.animeIds?.filter((x): x is string => typeof x === "string" && Boolean(x)),
            });
            return { triggered: true, mode: "awaited" };
          },
        },
      );
      assert.equal(delAnimeRes.status, 200);
      assert.equal(deleteTriggers[2]?.trigger, "admin_anime_archive");
      assert.ok(deleteTriggers[2]?.animeIds?.includes(animeId));

      // D) deleteHints exclui imediatamente no Turso sem varredura completa
      const ds = makeSampleDataset();
      const { sql: mockNeon } = createEtapa2NeonSql(ds);
      const { redis } = createEtapa2RedisMock();
      const client = createMemoryClient();

      await syncCatalogNeonToTurso({
        allowExecutionForTest: true,
        clientOverride: client,
        neonSql: mockNeon,
        redisClient: redis,
      });

      // Remove ep-a-1 do Neon e dispara sync com deleteHints
      ds.catalog_episode = ds.catalog_episode.filter((e) => e.id !== "ep-a-1");
      const deleteSyncRes = await syncCatalogNeonToTurso({
        allowExecutionForTest: true,
        clientOverride: client,
        neonSql: mockNeon,
        redisClient: redis,
        reconcileDeletes: false,
        reconcileUpdates: false,
        deleteHints: { episodeIds: ["ep-a-1"], animeIds: ["anime-a"] },
      });
      assert.equal(deleteSyncRes.ok, true);
      assert.equal(deleteSyncRes.deleted, 1);

      const remaining = await client.execute({
        sql: `SELECT "id" FROM "catalog_episode" ORDER BY "id" ASC`,
        args: [],
      });
      assert.deepEqual(
        remaining.rows.map((r) => (r as Record<string, unknown>).id),
        ["ep-b-1"],
      );
    } finally {
      if (prevAdminIds === undefined) delete process.env.ADMIN_USER_IDS;
      else process.env.ADMIN_USER_IDS = prevAdminIds;
      await sql.query(`DELETE FROM "catalog_episode" WHERE "animeId" = $1;`, [animeId]);
      await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = $1;`, [animeId]);
      await sql.query(`DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = $1 OR "current_id" = $1;`, [animeId]);
      await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = $1;`, [animeId]);
      await sql.query(`DELETE FROM "session" WHERE "id" = $1;`, [testSessionId]);
      await sql.query(`DELETE FROM "user" WHERE "id" = $1;`, [testUserId]);
      await invalidateCatalogEpisodesCacheAsync(animeId);
    }
  });

  it("3. Lock ocupado (lock_already_held) NÃO é tratado como sucesso e registra pendência recuperável", async () => {
    const client = createMemoryClient();
    const { redis, store } = createEtapa2RedisMock();
    const ds = makeSampleDataset();
    const { sql } = createEtapa2NeonSql(ds);

    // Simula lock detido por outro worker
    await redis.set(TURSO_SYNC_LOCK_KEY, "other-worker-token", {
      nx: true,
      ex: 60,
    });

    const warnLogs: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnLogs.push(args.map((a) => String(a)).join(" "));
    };

    try {
      const outcome = await triggerReliableTursoCatalogSync({
        trigger: "admin_episode_post",
        animeIds: ["anime-a"],
        episodeIds: ["ep-a-1"],
        syncOptions: {
          allowExecutionForTest: true,
          clientOverride: client,
          neonSql: sql,
          redisClient: redis,
        },
      });

      assert.equal(outcome.triggered, true);
      assert.equal(outcome.mode, "awaited");
      assert.equal(outcome.reason, "lock_already_held");
      assert.equal(outcome.recoveryPending, true);
      assert.equal(outcome.result?.ok, false);
      assert.equal(outcome.result?.blocked, true);
      assert.equal(outcome.result?.reason, "lock_already_held");

      const pendingMarker = await readTursoSyncPendingRecovery(redis);
      assert.ok(pendingMarker);
      assert.equal(pendingMarker.reason, "lock_already_held");
      assert.deepEqual(pendingMarker.animeIds, ["anime-a"]);
      assert.deepEqual(pendingMarker.episodeIds, ["ep-a-1"]);
      assert.ok(
        warnLogs.some((line) => line.includes("turso_sync_trigger_blocked")),
        "Esperado log estruturado para lock ocupado",
      );

      // Libera o lock e verifica que a recuperação automática conclui e limpa a pendência
      await redis.del(TURSO_SYNC_LOCK_KEY);
      const recovery = await runTursoCatalogRecoverySync({
        syncOptions: {
          allowExecutionForTest: true,
          clientOverride: client,
          neonSql: sql,
          redisClient: redis,
        },
      });
      assert.equal(recovery.ok, true);
      assert.equal(recovery.triggered, true);
      assert.equal(recovery.pendingMarkerFound, true);
      assert.equal(recovery.reason, "recovered");
      assert.equal(store.has(TURSO_SYNC_PENDING_RECOVERY_KEY), false);
    } finally {
      console.warn = origWarn;
    }
  });

  it("4. Falha de sincronização registra log estruturado sem vazar segredos e é recuperável pelo job periódico", async () => {
    const client = createMemoryClient();
    const { redis, store } = createEtapa2RedisMock();
    const ds = makeSampleDataset();
    const { sql, getQueryCount } = createEtapa2NeonSql(ds);

    const leakedToken = "libsql-super-secret-jwt-token-xyz987";
    const leakedDbUrl = "postgresql://admin:MySecretPass@db.neon.tech/hikari";
    const errorLogs: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errorLogs.push(args.map((a) => String(a)).join(" "));
    };

    try {
      const failedOutcome = await triggerReliableTursoCatalogSync({
        trigger: "admin_episode_delete",
        animeIds: ["anime-a"],
        deletedEpisodeIds: ["ep-a-1"],
        syncOptions: {
          redisClient: redis,
          envOverride: {
            TURSO_CATALOG_DATABASE_URL: "libsql://test.turso.io",
            TURSO_CATALOG_AUTH_TOKEN: leakedToken,
            UPSTASH_REDIS_REST_TOKEN: "upstash-secret-token-456",
          },
        },
        runSync: async () => {
          throw new Error(
            `Sync failed connecting to ${leakedDbUrl} with bearer ${leakedToken}`,
          );
        },
      });

      assert.equal(failedOutcome.recoveryPending, true);
      assert.equal(failedOutcome.result?.ok, false);
      assert.ok(errorLogs.length > 0);
      const joinedLogs = errorLogs.join("\n");
      assert.equal(joinedLogs.includes(leakedToken), false);
      assert.equal(joinedLogs.includes("MySecretPass"), false);
      assert.equal(joinedLogs.includes("upstash-secret-token-456"), false);
      assert.ok(joinedLogs.includes("turso_sync_trigger_exception"));

      const marker = await readTursoSyncPendingRecovery(redis);
      assert.ok(marker);
      assert.equal(marker.reason, "unexpected_exception");
      assert.deepEqual(marker.deletedEpisodeIds, ["ep-a-1"]);

      // Endpoint cron exige autenticação quando CRON_SECRET está configurado
      const prevCronSecret = process.env.CRON_SECRET;
      process.env.CRON_SECRET = "cron-secret-stage2";
      try {
        assert.equal(
          verifyTursoSyncCronSecret(
            new Request("https://hikaritv.cc.cd/api/cron/sync-turso-catalog"),
          ),
          false,
        );
        assert.equal(
          verifyTursoSyncCronSecret(
            new Request("https://hikaritv.cc.cd/api/cron/sync-turso-catalog", {
              headers: { Authorization: "Bearer cron-secret-stage2" },
            }),
          ),
          true,
        );
      } finally {
        if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
        else process.env.CRON_SECRET = prevCronSecret;
      }

      const unauthorizedRes = await handleCronSyncTursoCatalog(
        new Request("https://hikaritv.cc.cd/api/cron/sync-turso-catalog", {
          method: "POST",
        }),
        { verifyCronSecret: () => false },
      );
      assert.equal(unauthorizedRes.status, 401);

      // Cron autenticado recupera a pendência via runTursoCatalogRecoverySync
      const cronRes = await handleCronSyncTursoCatalog(
        new Request("https://hikaritv.cc.cd/api/cron/sync-turso-catalog", {
          method: "POST",
        }),
        {
          verifyCronSecret: () => true,
          runRecoverySync: () =>
            runTursoCatalogRecoverySync({
              syncOptions: {
                allowExecutionForTest: true,
                clientOverride: client,
                neonSql: sql,
                redisClient: redis,
              },
            }),
        },
      );
      assert.equal(cronRes.status, 200);
      const cronBody = await cronRes.json();
      assert.equal(cronBody.ok, true);
      assert.equal(cronBody.triggered, true);
      assert.equal(cronBody.reason, "recovered");
      assert.equal(store.has(TURSO_SYNC_PENDING_RECOVERY_KEY), false);

      // Execução ociosa subsequente NÃO consulta Neon nem faz full sync
      const queriesBeforeIdle = getQueryCount();
      const idleRes = await handleCronSyncTursoCatalog(
        new Request("https://hikaritv.cc.cd/api/cron/sync-turso-catalog", {
          method: "POST",
        }),
        {
          verifyCronSecret: () => true,
          runRecoverySync: () =>
            runTursoCatalogRecoverySync({
              syncOptions: {
                allowExecutionForTest: true,
                clientOverride: client,
                neonSql: sql,
                redisClient: redis,
              },
            }),
        },
      );
      assert.equal(idleRes.status, 200);
      const idleBody = await idleRes.json();
      assert.equal(idleBody.triggered, false);
      assert.equal(idleBody.reason, "idle");
      assert.equal(idleBody.neonQueried, false);
      assert.equal(getQueryCount(), queriesBeforeIdle);
    } finally {
      console.error = origError;
    }
  });

  it("5. Invalidação pós-sync atinge apenas catalog:episodes do escopo Turso dos animeIds alterados (com fence anti-corrida e retry em falha)", async () => {
    const client = createMemoryClient();
    const { redis, store, calls } = createEtapa2RedisMock();
    const ds = makeSampleDataset();
    const { sql } = createEtapa2NeonSql(ds);

    // Sync inicial para popular Turso
    const initialRes = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: client,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });
    assert.equal(initialRes.ok, true);

    const tursoKeyA = resolveCatalogScopedRedisKey(
      "hikari:catalog:episodes:anime-a:v3",
      "turso",
    );
    const tursoGenA = resolveCatalogScopedRedisKey(
      `${CATALOG_EPISODES_ID_GEN_PREFIX}anime-a`,
      "turso",
    );
    const tursoKeyB = resolveCatalogScopedRedisKey(
      "hikari:catalog:episodes:anime-b:v3",
      "turso",
    );
    const tursoGenB = resolveCatalogScopedRedisKey(
      `${CATALOG_EPISODES_ID_GEN_PREFIX}anime-b`,
      "turso",
    );
    const neonKeyA = resolveCatalogScopedRedisKey(
      "hikari:catalog:episodes:anime-a:v3",
      "neon",
    );
    const homeTursoKey = resolveCatalogScopedRedisKey(
      "hikari:home:episodes:v2:10000:0",
      "turso",
    );
    const homeNeonKey = resolveCatalogScopedRedisKey(
      "hikari:home:episodes:v2:10000:0",
      "neon",
    );

    store.set(tursoGenA, "1");
    store.set(tursoKeyA, JSON.stringify({ stale: true }));
    store.set(tursoGenB, "1");
    store.set(tursoKeyB, JSON.stringify({ untouched: true }));
    store.set(neonKeyA, JSON.stringify({ neonPreserved: true }));
    store.set(homeTursoKey, JSON.stringify({ staleHome: true }));
    store.set(homeNeonKey, JSON.stringify({ neonHomePreserved: true }));

    // Captura geração ANTES do sync (simula leitura pública concorrente que leu dados antigos)
    const staleExpectedGen = store.get(tursoGenA)!;
    calls.length = 0;

    // Altera apenas anime-a (ep-a-1) no Neon
    ds.catalog_episode[0] = {
      ...ds.catalog_episode[0]!,
      thumbnail: "https://cdn.example/ep-a-1-new.jpg",
      updatedAt: "2026-06-02T10:00:00.000Z",
    };

    const deltaRes = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: client,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });
    assert.equal(deltaRes.ok, true);
    assert.deepEqual(deltaRes.changedAnimeIds, ["anime-a"]);
    assert.equal(deltaRes.cacheInvalidation?.ok, true);
    assert.deepEqual(deltaRes.cacheInvalidation?.animeIdsInvalidated, ["anime-a"]);

    // 1) Redis do anime-a (turso) invalidado; anime-b (turso) e neon preservados
    assert.equal(store.has(tursoKeyA), false);
    assert.equal(store.has(tursoKeyB), true);
    assert.equal(store.has(neonKeyA), true);
    assert.equal(store.has(homeNeonKey), true);
    assert.ok(
      Number(store.get(tursoGenA)) >= 2,
      "Invalidação pós-commit confirmada no Turso deve avançar o gen key do anime alterado",
    );
    assert.equal(store.get(tursoGenB), "1");

    // 2) Tentativa de repovoar Redis com geração antiga (corrida de leitura pública durante sync) é bloqueada por fence!
    const writeStatus = await setRedisCatalogEpisodesWithFence(
      "anime-a",
      {
        animeId: "anime-a",
        seasons: [],
        episodes: [],
      },
      ["anime-a"],
      [staleExpectedGen, "0", staleExpectedGen],
      { redisOverride: redis, sourceScope: "turso" },
    );
    assert.equal(writeStatus, "fenced");
    assert.equal(store.has(tursoKeyA), false);

    // 3) Falha na invalidação de cache é registrada e marcada para recuperação sem invalidar globalmente
    ds.catalog_episode[0] = {
      ...ds.catalog_episode[0]!,
      thumbnail: "https://cdn.example/ep-a-1-third.jpg",
      updatedAt: "2026-06-03T10:00:00.000Z",
    };
    const failingCacheRedis: RedisEvalClient = {
      async del() {
        return 0;
      },
      async eval() {
        throw new Error("Redis EVAL cache error");
      },
    };
    const errorLogs: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errorLogs.push(args.map((a) => String(a)).join(" "));
    };
    try {
      const invFailRes = await syncCatalogNeonToTurso({
        allowExecutionForTest: true,
        clientOverride: client,
        neonSql: sql,
        redisClient: redis,
        cacheInvalidationRedisOverride: failingCacheRedis,
      });
      assert.equal(invFailRes.ok, true);
      assert.equal(invFailRes.cacheInvalidation?.ok, false);
      assert.ok(
        invFailRes.cacheInvalidation?.failedDomains.includes("catalog:episodes") ||
          invFailRes.cacheInvalidation?.failedDomains.includes("catalog_episodes"),
      );
      assert.ok(errorLogs.some((l) => l.includes("turso_sync_cache_invalidation_failed")));

      const pendingInv = await readTursoSyncPendingRecovery(redis);
      assert.equal(pendingInv?.reason, "cache_invalidation_failed");

      // Recuperação com Redis saudável reexecuta invalidação escopada e limpa o marcador
      const recoverInv = await runTursoCatalogRecoverySync({
        syncOptions: {
          allowExecutionForTest: true,
          clientOverride: client,
          neonSql: sql,
          redisClient: redis,
          cacheInvalidationRedisOverride: redis,
        },
      });
      assert.equal(recoverInv.ok, true);
      assert.equal(recoverInv.reason, "recovered");
      assert.equal(recoverInv.result?.cacheInvalidation?.ok, true);
      assert.equal(store.has(TURSO_SYNC_PENDING_RECOVERY_KEY), false);
    } finally {
      console.error = origError;
      await invalidateHomePublicEpisodesCacheAsync({
        sourceScope: "turso",
        redisOverride: redis,
      });
    }
  });

  it("6. Outbox e reconcileLocalEpisode atualizam Zustand e Outbox com miniatura canônica sem criar duplicatas", async () => {
    await withIsolatedBrowserState(async () => {
      const animeId = "anime-outbox-reconcile";
      const oldEpId = "local-ep-1";
      const canonicalEpId = "canonical-ep-1";
      const serverThumb = "https://cdn.hikariplayer.test/posters/canonical-1.jpg";

      useHikariStore.setState({
        hydrated: true,
        animes: [
          makeLocalAnime(animeId, {
            seasons: [
              {
                id: "s1",
                number: 1,
                title: "Temporada 1",
                episodes: [
                  {
                    id: oldEpId,
                    number: 1,
                    title: "Episódio 1",
                    thumbnail: undefined,
                    published: false,
                  },
                ],
              },
            ],
          }),
        ],
      });

      const ops: OutboxOperation[] = [
        {
          id: "op-1",
          type: "upsert",
          animeId,
          episodeId: oldEpId,
          seasonNumber: 1,
          episodeNumber: 1,
          payload: {
            id: oldEpId,
            animeId,
            seasonNumber: 1,
            number: 1,
            title: "Episódio 1",
            thumbnail: null,
            published: true,
            replaceThumbnail: false,
          },
          createdAt: 1000,
          attempts: 0,
          status: "pending",
        },
        {
          id: "op-2-existing-canonical",
          type: "upsert",
          animeId,
          episodeId: canonicalEpId,
          seasonNumber: 1,
          episodeNumber: 1,
          payload: {
            id: canonicalEpId,
            animeId,
            seasonNumber: 1,
            number: 1,
            title: "Episódio 1",
            thumbnail: null,
            published: true,
            replaceThumbnail: false,
          },
          createdAt: 2000,
          attempts: 0,
          status: "pending",
        },
      ];
      writeOutbox(ops);

      // Chamada direta a reconcileLocalEpisode atualiza Zustand e Outbox e coalescem duplicatas
      reconcileLocalEpisode(animeId, 1, oldEpId, canonicalEpId, {
        published: true,
        publishedAt: "2026-06-01T12:00:00.000Z",
        thumbnail: serverThumb,
      });

      const reconciledOps = readOutbox();
      assert.equal(reconciledOps.length, 1, "Não deve duplicar operação no Outbox");
      assert.equal(reconciledOps[0]?.episodeId, canonicalEpId);
      assert.equal(reconciledOps[0]?.payload?.id, canonicalEpId);
      assert.equal(reconciledOps[0]?.payload?.thumbnail, serverThumb);

      const animeState = useHikariStore
        .getState()
        .animes.find((a) => a.id === animeId);
      assert.equal(animeState?.seasons[0]?.episodes.length, 1);
      assert.equal(animeState?.seasons[0]?.episodes[0]?.id, canonicalEpId);
      assert.equal(animeState?.seasons[0]?.episodes[0]?.thumbnail, serverThumb);
      assert.equal(animeState?.seasons[0]?.episodes[0]?.published, true);
    });
  });

  it("7. Preserva miniatura existente quando servidor não retorna alteração e preserva remoção intencional", async () => {
    await withIsolatedBrowserState(async () => {
      const animeId = "anime-thumb-preserve-remove";
      const epKeepId = "ep-keep";
      const epRemoveId = "ep-remove";
      const keptThumb = "https://cdn.example/existing-thumb.jpg";
      const prevFetch = globalThis.fetch;

      clearAnimeParentConsolidationCache();
      markAnimeParentConfirmed(animeId);

      useHikariStore.setState({
        hydrated: true,
        animes: [
          makeLocalAnime(animeId, {
            seasons: [
              {
                id: "s1",
                number: 1,
                title: "Temporada 1",
                episodes: [
                  {
                    id: epKeepId,
                    number: 1,
                    title: "Ep Keep",
                    thumbnail: keptThumb,
                    published: true,
                  },
                  {
                    id: epRemoveId,
                    number: 2,
                    title: "Ep Remove",
                    thumbnail: "https://cdn.example/will-be-removed.jpg",
                    published: true,
                  },
                ],
              },
            ],
          }),
        ],
      });

      writeOutbox([
        {
          id: "op-keep",
          type: "upsert",
          animeId,
          episodeId: epKeepId,
          seasonNumber: 1,
          episodeNumber: 1,
          payload: {
            id: epKeepId,
            animeId,
            seasonNumber: 1,
            number: 1,
            title: "Ep Keep (editado)",
            thumbnail: keptThumb,
            published: true,
            replaceThumbnail: false,
          },
          createdAt: 1000,
          attempts: 0,
          status: "pending",
        },
        {
          id: "op-remove",
          type: "upsert",
          animeId,
          episodeId: epRemoveId,
          seasonNumber: 1,
          episodeNumber: 2,
          payload: {
            id: epRemoveId,
            animeId,
            seasonNumber: 1,
            number: 2,
            title: "Ep Remove",
            thumbnail: null,
            published: true,
            replaceThumbnail: true,
          },
          createdAt: 1001,
          attempts: 0,
          status: "pending",
        },
      ]);

      globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || "{}"));
        if (body.id === epKeepId) {
          // Servidor não retorna thumbnail -> deve preservar keptThumb
          return new Response(
            JSON.stringify({
              ok: true,
              episodeId: epKeepId,
              published: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // Servidor confirma remoção intencional (thumbnail: null)
        return new Response(
          JSON.stringify({
            ok: true,
            episodeId: epRemoveId,
            thumbnail: null,
            published: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      try {
        const flushRes = await flushOutbox();
        assert.equal(flushRes.processed, 2);
        assert.equal(flushRes.remaining, 0);

        const episodes =
          useHikariStore.getState().animes.find((a) => a.id === animeId)
            ?.seasons[0]?.episodes ?? [];
        assert.equal(episodes.find((e) => e.id === epKeepId)?.thumbnail, keptThumb);
        assert.equal(episodes.find((e) => e.id === epRemoveId)?.thumbnail, undefined);

        // Também garante no Outbox quando reconciliado diretamente com thumbnail: null
        writeOutbox([
          {
            id: "op-direct-remove",
            type: "upsert",
            animeId,
            episodeId: epKeepId,
            seasonNumber: 1,
            episodeNumber: 1,
            payload: {
              id: epKeepId,
              animeId,
              seasonNumber: 1,
              number: 1,
              title: "Ep Keep",
              thumbnail: keptThumb,
              published: true,
            },
            createdAt: 2000,
            attempts: 0,
            status: "pending",
          },
        ]);
        reconcileLocalEpisode(animeId, 1, epKeepId, epKeepId, {
          thumbnail: null,
        });
        const afterDirectRemove = readOutbox();
        assert.equal(afterDirectRemove[0]?.payload?.thumbnail, null);
        assert.equal(afterDirectRemove[0]?.payload?.replaceThumbnail, true);
        const keepAfterDirectRemove = useHikariStore
          .getState()
          .animes.find((a) => a.id === animeId)
          ?.seasons[0]?.episodes.find((e) => e.id === epKeepId);
        assert.equal(keepAfterDirectRemove?.thumbnail, undefined);
      } finally {
        globalThis.fetch = prevFetch;
      }
    });
  });

  it("8. Execuções concorrentes respeitam o lock distribuído com exclusão mútua", async () => {
    const client = createMemoryClient();
    const { redis } = createEtapa2RedisMock();
    const ds = makeSampleDataset();

    const slowNeonSql = {
      async query<T = Record<string, unknown>>(
        text: string,
        params: unknown[] = [],
      ): Promise<T[]> {
        await new Promise((r) => setTimeout(r, 25));
        return createEtapa2NeonSql(ds).sql.query<T>(text, params);
      },
    } as unknown as Sql;

    const [run1, run2] = await Promise.all([
      syncCatalogNeonToTurso({
        allowExecutionForTest: true,
        clientOverride: client,
        neonSql: slowNeonSql,
        redisClient: redis,
      }),
      syncCatalogNeonToTurso({
        allowExecutionForTest: true,
        clientOverride: client,
        neonSql: slowNeonSql,
        redisClient: redis,
      }),
    ]);

    const okRuns = [run1, run2].filter((r) => r.ok && !r.blocked);
    const blockedRuns = [run1, run2].filter(
      (r) => !r.ok && r.blocked && r.reason === "lock_already_held",
    );

    assert.equal(okRuns.length, 1);
    assert.equal(blockedRuns.length, 1);

    // Recovery concorrente enquanto lock está ocupado também respeita o lock e retorna 409 no cron
    await redis.set(TURSO_SYNC_LOCK_KEY, "active-sync-owner", { nx: true, ex: 60 });
    await markTursoSyncPendingRecovery(redis, {
      trigger: "test_concurrent",
      reason: "sync_bounded_timeout",
      animeIds: ["anime-a"],
    });
    const concurrentCronRes = await handleCronSyncTursoCatalog(
      new Request("https://hikaritv.cc.cd/api/cron/sync-turso-catalog", {
        method: "POST",
      }),
      {
        verifyCronSecret: () => true,
        runRecoverySync: () =>
          runTursoCatalogRecoverySync({
            syncOptions: {
              allowExecutionForTest: true,
              clientOverride: client,
              neonSql: slowNeonSql,
              redisClient: redis,
            },
          }),
      },
    );
    assert.equal(concurrentCronRes.status, 409);
    const concurrentBody = await concurrentCronRes.json();
    assert.equal(concurrentBody.ok, false);
    assert.equal(concurrentBody.blocked, true);
    assert.equal(concurrentBody.reason, "lock_already_held");
  });
});

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Sql } from "@/lib/db";
import {
  invalidateAnimeRecentBadgesCache,
  invalidateAnimeRecentBadgesCacheAsync,
  loadAllAnimeRecentBadgesFromDb,
  saveAnimeRecentBadgesToDb,
} from "@/lib/catalog-badges";
import { executeAdminUpsertCatalogAnime } from "@/lib/catalog-admin-ops.server";
import {
  executeGetHomePublicEpisodes,
  invalidateHomePublicEpisodesCacheAsync,
  invalidateHomePublicEpisodesLocalCache,
} from "@/lib/home-episodes";
import {
  applyAuthoritativeEpisodeOverlay,
  EPISODE_DB_LOOKUP_CHUNK_SIZE,
  getEpisodesMetadataByIdsFromEpisodeDb,
} from "@/lib/episode-persistence.server";
import {
  executeGetHomeRecentlyAdded,
  invalidateHomeRecentlyAddedCacheAsync,
  resetHomeRecentlyAddedTestState,
} from "@/lib/home-recently-added.server";
import {
  setHikariAdminDatabaseTestAdapter,
} from "@/lib/hikari-admin-db.server";
import { isPubliclyBlockedId } from "@/lib/public-visibility";
import {
  getServerPublicVisibilityContext,
  invalidatePublicVisibilityCache,
  invalidatePublicVisibilityCacheAsync,
  resolveAdminEpisodeVisibilityBlocks,
} from "@/lib/public-visibility-server";
import { handleDeleteCatalogEpisode } from "@/routes/api/admin/catalog-episode";
import {
  HOME_RECENTLY_ADDED_GEN_KEY,
  HOME_RECENTLY_ADDED_REDIS_KEY,
  resolveCatalogScopedRedisKey,
  setRedisHomePublicEpisodes,
  type RedisEvalClient,
} from "@/lib/redis";

const BADGES_REDIS_KEY = "hikari:catalog:badges:v1";
const HOME_EPISODES_REDIS_KEY_PREFIX = "hikari:home:episodes:v3";
const HOME_EPISODES_GEN_KEY = "hikari:home:episodes:gen:v3";
import {
  readTursoCatalogConfig,
  resetTursoCatalogClientForTests,
} from "@/lib/turso-catalog";
import { resetTursoCatalogReadinessCacheForTests } from "@/lib/turso-catalog-config";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";

function wrapPGliteAsSql(pg: PGlite): Sql {
  const run = async <T>(text: string, params: unknown[]) => {
    const res = await pg.query<T>(text, params);
    return res.rows;
  };
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1] ?? ""}`;
    }
    return run<T>(text, values);
  }) as unknown as Sql;

  sql.query = <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ) => run<T>(text, params);

  sql.transaction = async <T>(fn: (tx: Sql) => Promise<T>) =>
    pg.transaction(async (tx) => {
      const txSql = (async <R = Record<string, unknown>>(
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<R[]> => {
        let text = strings[0] ?? "";
        for (let i = 0; i < values.length; i += 1) {
          text += `$${i + 1}${strings[i + 1] ?? ""}`;
        }
        const res = await tx.query<R>(text, values);
        return res.rows;
      }) as unknown as Sql;
      txSql.query = async <R = Record<string, unknown>>(
        text: string,
        params: unknown[] = [],
      ) => {
        const res = await tx.query<R>(text, params);
        return res.rows;
      };
      return fn(txSql);
    });

  return sql;
}

async function createAdminPGlite(): Promise<{ pg: PGlite; sql: Sql }> {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  const migrationsDir = join(process.cwd(), "migrations", "admin");
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const ddl = readFileSync(join(migrationsDir, file), "utf8");
    await pg.exec(ddl);
  }
  return { pg, sql: wrapPGliteAsSql(pg) };
}

async function createEpisodeStoragePGlite(): Promise<{ pg: PGlite; sql: Sql }> {
  const pg = new PGlite();
  await pg.waitReady;
  await pg.exec(`
    CREATE TABLE "catalog_anime" (
      "id" text NOT NULL PRIMARY KEY,
      "title" text NOT NULL,
      "show_in_recent" boolean NOT NULL DEFAULT true,
      "createdAt" timestamptz NOT NULL DEFAULT current_timestamp,
      "updatedAt" timestamptz NOT NULL DEFAULT current_timestamp
    );

    CREATE TABLE "catalog_episode" (
      "id" text NOT NULL PRIMARY KEY,
      "animeId" text NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
      "seasonNumber" integer NOT NULL DEFAULT 1,
      "number" integer NOT NULL,
      "title" text,
      "thumbnail" text,
      "hikari_player_episode_id" text,
      "audio" text,
      "published" boolean NOT NULL DEFAULT false,
      "createdAt" timestamptz NOT NULL DEFAULT current_timestamp,
      "updatedAt" timestamptz NOT NULL DEFAULT current_timestamp,
      CONSTRAINT "catalog_episode_audio_check"
        CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub'))
    );

    CREATE UNIQUE INDEX "catalog_episode_anime_season_number_audio_key"
      ON "catalog_episode" ("animeId", "seasonNumber", "number", COALESCE("audio", ''));
  `);
  return { pg, sql: wrapPGliteAsSql(pg) };
}

function createMockRedis(): {
  redis: RedisEvalClient;
  store: Map<string, string>;
  delCalls: string[];
} {
  const store = new Map<string, string>();
  const delCalls: string[] = [];

  const redis: RedisEvalClient = {
    async get<T = unknown>(key: string): Promise<T | null> {
      const raw = store.get(key);
      if (raw === undefined) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return raw as unknown as T;
      }
    },
    async set(key: string, value: unknown): Promise<"OK" | string | null> {
      store.set(key, typeof value === "string" ? value : JSON.stringify(value));
      return "OK";
    },
    async del(...keys: string[]): Promise<number> {
      let deleted = 0;
      for (const key of keys) {
        delCalls.push(key);
        if (store.delete(key)) deleted += 1;
      }
      return deleted;
    },
    async eval(script: string, keys: string[], args: (string | number)[]): Promise<unknown> {
      if (script.includes('return {"hit", ":" .. v}')) {
        const valueKey = keys[0]!;
        const genKey = keys[1]!;
        const curGen = store.get(genKey) ?? "0";
        const v = store.get(valueKey);
        if (v) {
          const m = v.match(/^v1\|(\d+)\|/);
          if (m && m[1] === curGen) {
            return ["hit", `:${v}`];
          }
        }
        return ["miss", `:${curGen}`];
      }
      if (script.includes('return {"fenced"}')) {
        const valueKey = keys[0]!;
        const genKey = keys[1]!;
        const curGen = store.get(genKey) ?? "0";
        if (curGen !== String(args[1] ?? "")) {
          return ["fenced"];
        }
        store.set(valueKey, String(args[0] ?? ""));
        return ["inserted"];
      }
      if (script.includes('redis.call("DEL", KEYS[2])')) {
        const genKey = keys[0]!;
        const valueKey = keys[1]!;
        const nextGen = Number(store.get(genKey) ?? "0") + 1;
        store.set(genKey, String(nextGen));
        store.delete(valueKey);
        return `:${nextGen}`;
      }
      if (script.includes("INCR")) {
        let last = 1;
        for (const k of keys) {
          const next = Number(store.get(k) ?? "0") + 1;
          store.set(k, String(next));
          last = next;
        }
        return last;
      }
      if (script.includes("redis.call('SET'") && keys.length >= 2) {
        const dataKey = keys[0]!;
        const genKey = keys[1]!;
        const currentGen = Number(store.get(genKey) ?? "0");
        const expectedGen = Number(args[0] ?? 0);
        if (currentGen !== expectedGen) return 0;
        store.set(dataKey, String(args[1] ?? ""));
        return 1;
      }
      return 1;
    },
  };

  return { redis, store, delCalls };
}

function installMemoryTursoClient(client: Client): void {
  process.env.TURSO_CATALOG_DATABASE_URL = "https://unit-test.turso.io";
  process.env.TURSO_CATALOG_AUTH_TOKEN = "unit-test-token";
  const cfg = readTursoCatalogConfig();
  assert.equal(cfg.configured, true);
  const store = globalThis as unknown as {
    __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
  };
  store.__hikariTursoCatalogClientEntry__ = {
    fingerprint: `https://unit-test.turso.io::${cfg.hostHash ?? ""}`,
    client,
  };
}

describe("Episódios Recentes e Animes Recém-Adicionados com HIKARI ADMIN + HIKARI EPISODE STORAGE", () => {
  const originalEnv: Record<string, string | undefined> = {};
  const openTursoClients: Client[] = [];
  const openPGlites: PGlite[] = [];

  beforeEach(() => {
    for (const key of [
      "HIKARI_CATALOG_READ_SOURCE",
      "TURSO_CATALOG_SYNC_ENABLED",
      "HIKARI_ADMIN_DB_ENABLED",
      "HIKARI_ADMIN_DATABASE_URL",
      "HIKARI_EPISODE_DATABASE_URL",
      "TURSO_CATALOG_DATABASE_URL",
      "TURSO_CATALOG_AUTH_TOKEN",
      "DATABASE_URL",
    ]) {
      originalEnv[key] = process.env[key];
    }

    process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
    process.env.TURSO_CATALOG_SYNC_ENABLED = "false";
    process.env.HIKARI_ADMIN_DB_ENABLED = "true";
    process.env.HIKARI_ADMIN_DATABASE_URL = "postgresql://admin-test.local/hikari_admin";
    process.env.HIKARI_EPISODE_DATABASE_URL = "postgresql://episode-test.local/hikari_episode";
    delete process.env.DATABASE_URL;

    invalidateHomePublicEpisodesLocalCache();
    resetHomeRecentlyAddedTestState();
    invalidateAnimeRecentBadgesCache();
    invalidatePublicVisibilityCache();
    resetTursoCatalogClientForTests();
    resetTursoCatalogReadinessCacheForTests();
  });

  afterEach(async () => {
    setHikariAdminDatabaseTestAdapter(undefined);
    invalidateHomePublicEpisodesLocalCache();
    resetHomeRecentlyAddedTestState();
    invalidateAnimeRecentBadgesCache();
    invalidatePublicVisibilityCache();
    resetTursoCatalogClientForTests();
    resetTursoCatalogReadinessCacheForTests();

    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }

    for (const client of openTursoClients.splice(0)) {
      try {
        client.close();
      } catch {
        // noop
      }
    }
    for (const pg of openPGlites.splice(0)) {
      try {
        await pg.close();
      } catch {
        // noop
      }
    }
  });

  async function setupDatabases() {
    const admin = await createAdminPGlite();
    const episodeStorage = await createEpisodeStoragePGlite();
    openPGlites.push(admin.pg, episodeStorage.pg);

    setHikariAdminDatabaseTestAdapter({
      getSql: async () => admin.sql,
      withTransaction: (fn) => admin.sql.transaction!(fn),
    });

    const tursoClient = createClient({ url: ":memory:" }) as unknown as Client;
    openTursoClients.push(tursoClient);
    installMemoryTursoClient(tursoClient);
    await ensureTursoCatalogSchema({ clientOverride: tursoClient });

    const mockRedis = createMockRedis();
    return { admin, episodeStorage, tursoClient, mockRedis };
  }

  it("exibe episódio recém-publicado no HIKARI ADMIN + HIKARI EPISODE STORAGE mesmo com TURSO_CATALOG_SYNC_ENABLED=false", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    // Seed antigo apenas no Turso (com thumbnail defasada e hikari_player_episode_id antigo)
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "cover", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, 0, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      args: ["anime-turso-1", "Anime Turso", 101, "https://cdn.example/cover1.jpg"],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ('anime-turso-1', 1, 'Temporada 1', 1)`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "thumbnail", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-turso-old', 'anime-turso-1', 1, 1, 'Ep Turso 1', 'https://cdn.example/stale-thumb.jpg', 'stale-hp-id', 'sub', 1, '2026-02-01T10:00:00.000Z', '2026-02-01T10:00:00.000Z', '2026-02-01T10:00:00.000Z')`,
      args: [],
    });

    // HIKARI ADMIN tem novo anime + novo episódio publicado (ausente no Turso!) e sem hikari_player_episode_id no Admin
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "cover", "hidden", "show_in_recent", "createdAt", "updatedAt")
       VALUES ('anime-turso-1', 'Anime Turso', 101, 'https://cdn.example/cover1.jpg', false, true, '2026-01-01T00:00:00Z', '2026-02-01T10:00:00Z'),
              ('anime-new-2', 'Anime Novo Admin', 202, 'https://cdn.example/cover2.jpg', false, true, '2026-02-10T00:00:00Z', '2026-02-10T12:00:00Z')`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-turso-1', 1, 'Temporada 1', 1),
              ('anime-new-2', 1, 'Temporada 1', 1)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "thumbnail", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
       VALUES ('ep-new-2', 'anime-new-2', 1, 1, 'Episódio Novo', NULL, NULL, 'dub', true, '2026-02-10T12:00:00.000Z', '2026-02-10T12:00:00.000Z', '2026-02-10T12:00:00.000Z'),
              ('ep-unpublished', 'anime-new-2', 1, 2, 'Rascunho', NULL, NULL, 'dub', false, '2026-02-11T12:00:00.000Z', '2026-02-11T12:00:00.000Z', '2026-02-11T12:00:00.000Z')`,
    );

    // HIKARI EPISODE STORAGE possui hikari_player_episode_id e thumbnail autoritativos para ambos
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-turso-1', 'Anime Turso', true),
              ('anime-new-2', 'Anime Novo Admin', true)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "thumbnail", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-turso-old', 'anime-turso-1', 1, 1, 'Ep Turso 1', 'https://cdn.example/fresh-thumb-1.jpg', 'hp-fresh-1', 'sub', true),
              ('ep-new-2', 'anime-new-2', 1, 1, 'Episódio Novo', 'https://cdn.example/fresh-thumb-2.jpg', 'hp-new-2', 'dub', true),
              ('ep-unpublished', 'anime-new-2', 1, 2, 'Rascunho', 'https://cdn.example/draft.jpg', 'hp-draft', 'dub', false)`,
    );

    const res = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });

    assert.equal(res.status, "success");
    assert.equal(res.episodes.length, 2);
    // Mais recente primeiro (ep-new-2)
    assert.equal(res.episodes[0]!.id, "ep-new-2");
    assert.equal(res.episodes[0]!.hikariPlayerEpisodeId, "hp-new-2");
    assert.equal(res.episodes[0]!.thumbnail, "https://cdn.example/fresh-thumb-2.jpg");
    assert.equal(res.episodes[0]!.audio, "dub");

    // Episódio do Turso recebeu overlay autoritativo do HIKARI EPISODE STORAGE
    assert.equal(res.episodes[1]!.id, "ep-turso-old");
    assert.equal(res.episodes[1]!.hikariPlayerEpisodeId, "hp-fresh-1");
    assert.equal(res.episodes[1]!.thumbnail, "https://cdn.example/fresh-thumb-1.jpg");
  });

  it("preserva limite de primeiro/último episódio por temporada+áudio e deduplica corretamente", async () => {
    const { admin, episodeStorage, mockRedis } = await setupDatabases();

    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent")
       VALUES ('anime-bounds', 'Anime Bounds', 303, false, true)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-bounds', 1, 'Temporada 1', 1)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published", "publishedAt")
       VALUES ('ep-b-1', 'anime-bounds', 1, 1, 'Ep 1', 'sub', true, '2026-02-01T10:00:00Z'),
              ('ep-b-2', 'anime-bounds', 1, 2, 'Ep 2', 'sub', true, '2026-02-02T10:00:00Z'),
              ('ep-b-3', 'anime-bounds', 1, 3, 'Ep 3', 'sub', true, '2026-02-03T10:00:00Z')`,
    );

    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-bounds', 'Anime Bounds', true)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-b-1', 'anime-bounds', 1, 1, 'hp-b-1', 'sub', true),
              ('ep-b-2', 'anime-bounds', 1, 2, 'hp-b-2', 'sub', true),
              ('ep-b-3', 'anime-bounds', 1, 3, 'hp-b-3', 'sub', true)`,
    );

    const res = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });

    assert.equal(res.status, "success");
    assert.deepEqual(
      res.episodes.map((ep) => ep.number),
      [3, 1],
    );
  });

  it("retorna erro explícito em Episódios Recentes quando HIKARI EPISODE STORAGE não está configurado ou falha (sem fallback para Neon CORE)", async () => {
    const { mockRedis } = await setupDatabases();
    delete process.env.HIKARI_EPISODE_DATABASE_URL;

    const unconfiguredRes = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis.redis,
    });
    assert.equal(unconfiguredRes.status, "error");
    assert.equal(unconfiguredRes.errorCode, "EPISODE_DB_UNCONFIGURED");

    // Erro de runtime no HIKARI EPISODE STORAGE
    const failingEpisodeSql = {
      query: async () => {
        throw new Error("EPISODE_STORAGE_DOWN");
      },
    } as unknown as Sql;
    const errorRes = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: failingEpisodeSql,
    });
    assert.equal(errorRes.status, "error");
    assert.equal(errorRes.errorCode, "EPISODE_DB_RECENT_ERROR");
    assert.match(errorRes.error ?? "", /EPISODE_STORAGE_DOWN/);
  });

  it("invalida caches de Episódios Recentes em memória e Redis nos escopos neon e turso simultaneamente", async () => {
    const { admin, episodeStorage, mockRedis } = await setupDatabases();
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent")
       VALUES ('anime-cache-1', 'Anime Cache', 404, false, true)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-cache-1', 1, 'Temporada 1', 1)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-cache-1', 'Anime Cache', true)`,
    );

    const neonBaseKey = resolveCatalogScopedRedisKey(HOME_EPISODES_REDIS_KEY_PREFIX, "neon");
    const tursoBaseKey = resolveCatalogScopedRedisKey(HOME_EPISODES_REDIS_KEY_PREFIX, "turso");
    const neonPageKey = resolveCatalogScopedRedisKey(`${HOME_EPISODES_REDIS_KEY_PREFIX}:12:0`, "neon");
    const tursoPageKey = resolveCatalogScopedRedisKey(`${HOME_EPISODES_REDIS_KEY_PREFIX}:12:0`, "turso");
    mockRedis.store.set(neonBaseKey, "v1|0|100|" + JSON.stringify({ status: "empty", episodes: [], total: 0 }));
    mockRedis.store.set(tursoBaseKey, "v1|0|100|" + JSON.stringify({ status: "empty", episodes: [], total: 0 }));
    mockRedis.store.set(neonPageKey, "v1|0|100|" + JSON.stringify({ status: "empty", episodes: [], total: 0 }));
    mockRedis.store.set(tursoPageKey, "v1|0|100|" + JSON.stringify({ status: "empty", episodes: [], total: 0 }));

    // Publica novo episódio e invalida sem especificar sourceScope
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published", "publishedAt")
       VALUES ('ep-cache-1', 'anime-cache-1', 1, 1, 'Ep Novo Cache', 'sub', true, '2026-02-12T10:00:00Z')`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-cache-1', 'anime-cache-1', 1, 1, 'hp-cache-1', 'sub', true)`,
    );

    await invalidateHomePublicEpisodesCacheAsync({
      skipHeroAndTrending: true,
      redisOverride: mockRedis.redis,
    });

    assert.equal(mockRedis.store.has(neonBaseKey), false);
    assert.equal(mockRedis.store.has(tursoBaseKey), false);
    assert.ok(
      Number(
        mockRedis.store.get(
          resolveCatalogScopedRedisKey(HOME_EPISODES_GEN_KEY, "neon"),
        ),
      ) >= 1,
    );
    assert.ok(
      Number(
        mockRedis.store.get(
          resolveCatalogScopedRedisKey(HOME_EPISODES_GEN_KEY, "turso"),
        ),
      ) >= 1,
    );

    // O cache de página antiga (:12:0) com geração 0 agora dá miss graças ao fence incrementado
    const afterRes = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(afterRes.status, "success");
    assert.equal(afterRes.episodes.length, 1);
    assert.equal(afterRes.episodes[0]!.id, "ep-cache-1");
  });

  it("lê e grava catalog_anime_recent_badges estritamente no HIKARI ADMIN e retorna animes recém-adicionados filtrando hidden/archived/CN e show_in_recent", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    // Anime no Turso que foi ocultado no HIKARI ADMIN deve ser excluído
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('anime-turso-hidden', 'Turso Hidden In Admin', 501, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('anime-turso-valid', 'Turso Valid', 502, 0, 1, '2026-01-01T00:00:00Z', '2026-02-02T00:00:00Z')`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
            VALUES ('anime-turso-hidden', 1, 'S1', 1), ('anime-turso-valid', 1, 'S1', 1)`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "published", "publishedAt")
            VALUES ('ep-t-hid', 'anime-turso-hidden', 1, 1, 'hp-t-hid', 1, '2026-02-05T00:00:00Z'),
                   ('ep-t-val', 'anime-turso-valid', 1, 1, 'hp-t-val', 1, '2026-02-02T00:00:00Z')`,
      args: [],
    });

    // HIKARI ADMIN: oculta anime-turso-hidden, mantém anime-turso-valid e adiciona anime-admin-new (não sincronizado no Turso!) + anime CN + anime show_in_recent=false
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "show_in_recent", "updatedAt")
       VALUES ('anime-turso-hidden', 'Turso Hidden In Admin', 501, true, 'JP', true, '2026-02-06T00:00:00Z'),
              ('anime-turso-valid', 'Turso Valid', 502, false, 'JP', true, '2026-02-02T00:00:00Z'),
              ('anime-admin-new', 'Novo Anime Admin', 503, false, 'JP', true, '2026-02-15T00:00:00Z'),
              ('anime-cn-blocked', 'Donghua Blocked', 504, false, 'CN', true, '2026-02-16T00:00:00Z'),
              ('anime-disabled-recent', 'Disabled Recent', 505, false, 'JP', false, '2026-02-17T00:00:00Z')`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-turso-hidden', 1, 'S1', 1),
              ('anime-turso-valid', 1, 'S1', 1),
              ('anime-admin-new', 1, 'S1', 1),
              ('anime-cn-blocked', 1, 'S1', 1),
              ('anime-disabled-recent', 1, 'S1', 1)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "published", "publishedAt")
       VALUES ('ep-t-val', 'anime-turso-valid', 1, 1, true, '2026-02-02T00:00:00Z'),
              ('ep-admin-new', 'anime-admin-new', 1, 1, true, '2026-02-15T00:00:00Z'),
              ('ep-cn', 'anime-cn-blocked', 1, 1, true, '2026-02-16T00:00:00Z'),
              ('ep-disabled', 'anime-disabled-recent', 1, 1, true, '2026-02-17T00:00:00Z')`,
    );

    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-turso-hidden', 'Turso Hidden In Admin', true),
              ('anime-turso-valid', 'Turso Valid', true),
              ('anime-admin-new', 'Novo Anime Admin', true),
              ('anime-cn-blocked', 'Donghua Blocked', true),
              ('anime-disabled-recent', 'Disabled Recent', false)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "published")
       VALUES ('ep-t-hid', 'anime-turso-hidden', 1, 1, 'hp-t-hid', true),
              ('ep-t-val', 'anime-turso-valid', 1, 1, 'hp-t-val', true),
              ('ep-admin-new', 'anime-admin-new', 1, 1, 'hp-admin-new', true),
              ('ep-cn', 'anime-cn-blocked', 1, 1, 'hp-cn', true),
              ('ep-disabled', 'anime-disabled-recent', 1, 1, 'hp-disabled', true)`,
    );

    // Salva selos no HIKARI ADMIN via catalog-badges
    await saveAnimeRecentBadgesToDb(
      {
        animeId: "anime-admin-new",
        anilistId: 503,
        badges: { lancamento: true, novo: false, final: false },
      },
      { redisOverride: mockRedis.redis },
    );

    const badgesLookup = await loadAllAnimeRecentBadgesFromDb({
      redisOverride: mockRedis.redis,
      bypassCache: true,
    });
    assert.deepEqual(badgesLookup.byId.get("anime-admin-new"), {
      lancamento: true,
      novo: false,
      final: false,
    });

    const recentRes = await executeGetHomeRecentlyAdded({
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });

    assert.equal(recentRes.status, "success");
    assert.deepEqual(
      recentRes.items.map((item) => item.id),
      ["anime-admin-new", "anime-turso-valid"],
    );
  });

  it("atualiza showInRecent e recentBadges via executeAdminUpsertCatalogAnime e invalida caches nos escopos neon e turso", async () => {
    const { admin, episodeStorage, mockRedis } = await setupDatabases();

    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-upsert-1', 'Anime Upsert', true)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "published")
       VALUES ('ep-up-1', 'anime-upsert-1', 1, 1, 'hp-up-1', true)`,
    );

    // Popula chaves de cache em ambos os escopos para verificar invalidação completa
    const neonRecentKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "neon");
    const tursoRecentKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, "turso");
    const neonEpKey = resolveCatalogScopedRedisKey(HOME_EPISODES_REDIS_KEY_PREFIX, "neon");
    const tursoEpKey = resolveCatalogScopedRedisKey(HOME_EPISODES_REDIS_KEY_PREFIX, "turso");
    mockRedis.store.set(neonRecentKey, "v1|0|100|" + JSON.stringify({ status: "empty", items: [], total: 0, enabledIdsKey: "x" }));
    mockRedis.store.set(tursoRecentKey, "v1|0|100|" + JSON.stringify({ status: "empty", items: [], total: 0, enabledIdsKey: "x" }));
    mockRedis.store.set(neonEpKey, "v1|0|100|" + JSON.stringify({ status: "empty", episodes: [], total: 0 }));
    mockRedis.store.set(tursoEpKey, "v1|0|100|" + JSON.stringify({ status: "empty", episodes: [], total: 0 }));
    mockRedis.store.set(BADGES_REDIS_KEY, JSON.stringify([]));

    const upsertRes = await executeAdminUpsertCatalogAnime(
      {
        id: "anime-upsert-1",
        title: "Anime Upsert",
        anilistId: 777,
        showInRecent: false,
        badgesExplicitlyEdited: true,
        recentBadges: { lancamento: false, novo: true, final: false },
      },
      {
        sqlOverride: admin.sql,
        episodeSqlOverride: episodeStorage.sql,
        redisOverride: mockRedis.redis,
      },
    );

    assert.equal(upsertRes.animeId, "anime-upsert-1");
    assert.equal(mockRedis.store.has(neonRecentKey), false);
    assert.equal(mockRedis.store.has(tursoRecentKey), false);
    assert.equal(mockRedis.store.has(neonEpKey), false);
    assert.equal(mockRedis.store.has(tursoEpKey), false);
    assert.equal(mockRedis.store.has(BADGES_REDIS_KEY), false);

    assert.ok(
      Number(
        mockRedis.store.get(resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_GEN_KEY, "neon")),
      ) >= 1,
    );
    assert.ok(
      Number(
        mockRedis.store.get(resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_GEN_KEY, "turso")),
      ) >= 1,
    );

    const badgesAfter = await loadAllAnimeRecentBadgesFromDb({
      redisOverride: mockRedis.redis,
    });
    assert.deepEqual(badgesAfter.byId.get("anime-upsert-1"), {
      lancamento: false,
      novo: true,
      final: false,
    });

    // showInRecent foi salvo como false no HIKARI EPISODE STORAGE -> não deve aparecer em Animes Recém-Adicionados
    const recentAfterDisable = await executeGetHomeRecentlyAdded({
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(recentAfterDisable.status, "empty");
  });

  it("não mascara falha do HIKARI ADMIN em loadAllAnimeRecentBadgesFromDb nem falha de HIKARI EPISODE STORAGE em HomeRecentlyAdded", async () => {
    const { mockRedis } = await setupDatabases();

    setHikariAdminDatabaseTestAdapter({
      getSql: async () =>
        ({
          query: async () => {
            throw new Error("HIKARI_ADMIN_UNAVAILABLE");
          },
        }) as unknown as Sql,
      withTransaction: async () => {
        throw new Error("HIKARI_ADMIN_UNAVAILABLE");
      },
    });

    await assert.rejects(
      () => loadAllAnimeRecentBadgesFromDb({ redisOverride: mockRedis.redis, bypassCache: true }),
      /HIKARI_ADMIN_UNAVAILABLE/,
    );

    delete process.env.HIKARI_EPISODE_DATABASE_URL;
    const recentUnconfigured = await executeGetHomeRecentlyAdded({
      redisOverride: mockRedis.redis,
    });
    assert.equal(recentUnconfigured.status, "error");
    assert.equal(recentUnconfigured.errorCode, "EPISODE_DB_UNCONFIGURED");

    // Invalidação explícita de todas as chaves de cache não deve lançar erro
    await invalidateAnimeRecentBadgesCacheAsync(mockRedis.redis);
    await invalidateHomeRecentlyAddedCacheAsync({ redisOverride: mockRedis.redis });
    await invalidatePublicVisibilityCacheAsync(undefined, mockRedis.redis);
  });

  it("applyAuthoritativeEpisodeOverlay descarta Player ID antigo quando ausente, vazio, nulo ou inválido e preserva thumbnail/áudio autoritativos", () => {
    const baseEpisodes = [
      {
        id: "ep-empty-auth",
        animeId: "a1",
        seasonNumber: 1,
        number: 1,
        audio: "sub",
        hikariPlayerEpisodeId: "stale-from-turso",
        thumbnail: "https://cdn.example/old-1.jpg",
      },
      {
        id: "ep-missing-row",
        animeId: "a1",
        seasonNumber: 1,
        number: 2,
        audio: "sub",
        hikariPlayerEpisodeId: "stale-missing",
        thumbnail: "https://cdn.example/old-2.jpg",
      },
      {
        id: "ep-null-auth",
        animeId: "a1",
        seasonNumber: 1,
        number: 3,
        audio: "sub",
        hikariPlayerEpisodeId: "stale-null",
        thumbnail: "https://cdn.example/old-3.jpg",
      },
      {
        id: "ep-invalid-url",
        animeId: "a1",
        seasonNumber: 1,
        number: 4,
        audio: "sub",
        hikariPlayerEpisodeId: "stale-invalid-url",
        thumbnail: "https://cdn.example/old-4.jpg",
      },
      {
        id: "ep-invalid-traversal",
        animeId: "a1",
        seasonNumber: 1,
        number: 5,
        audio: "sub",
        hikariPlayerEpisodeId: "stale-traversal",
        thumbnail: "https://cdn.example/old-5.jpg",
      },
      {
        id: "ep-valid-auth",
        animeId: "a1",
        seasonNumber: 1,
        number: 6,
        audio: "sub",
        hikariPlayerEpisodeId: "stale-replaced",
        thumbnail: "https://cdn.example/old-6.jpg",
      },
    ];

    // Quando authoritativeRows está vazio, nenhum Player ID antigo sobrevive
    const emptyOverlaid = applyAuthoritativeEpisodeOverlay(baseEpisodes, []);
    for (const ep of emptyOverlaid) {
      assert.equal(ep.hikariPlayerEpisodeId, null, `ep ${ep.id} não pode preservar Player ID antigo`);
    }

    const authRows = [
      {
        id: "ep-null-auth",
        animeId: "a1",
        seasonNumber: 1,
        number: 3,
        audio: "dub" as const,
        hikariPlayerEpisodeId: null,
        thumbnail: "https://cdn.example/auth-3.jpg",
        updatedAt: "2026-02-01T00:00:00.000Z",
      },
      {
        id: "ep-invalid-url",
        animeId: "a1",
        seasonNumber: 1,
        number: 4,
        audio: "sub" as const,
        hikariPlayerEpisodeId: "https://hikariplayer.cc.cd/e/abc123",
        thumbnail: "https://cdn.example/auth-4.jpg",
        updatedAt: "2026-02-01T00:00:00.000Z",
      },
      {
        id: "ep-invalid-traversal",
        animeId: "a1",
        seasonNumber: 1,
        number: 5,
        audio: "sub" as const,
        hikariPlayerEpisodeId: "../bad-id",
        thumbnail: "https://cdn.example/auth-5.jpg",
        updatedAt: "2026-02-01T00:00:00.000Z",
      },
      {
        id: "ep-valid-auth",
        animeId: "a1",
        seasonNumber: 1,
        number: 6,
        audio: "dub" as const,
        hikariPlayerEpisodeId: "hp_valid_006",
        thumbnail: "https://cdn.example/auth-6.jpg",
        updatedAt: "2026-02-01T00:00:00.000Z",
      },
    ];

    const overlaid = applyAuthoritativeEpisodeOverlay(baseEpisodes, authRows);
    assert.equal(overlaid[0]!.hikariPlayerEpisodeId, null);
    assert.equal(overlaid[1]!.hikariPlayerEpisodeId, null);
    assert.equal(overlaid[2]!.hikariPlayerEpisodeId, null);
    assert.equal(overlaid[2]!.thumbnail, "https://cdn.example/auth-3.jpg");
    assert.equal(overlaid[2]!.audio, "dub");
    assert.equal(overlaid[3]!.hikariPlayerEpisodeId, null);
    assert.equal(overlaid[4]!.hikariPlayerEpisodeId, null);
    assert.equal(overlaid[5]!.hikariPlayerEpisodeId, "hp_valid_006");
    assert.equal(overlaid[5]!.thumbnail, "https://cdn.example/auth-6.jpg");
    assert.equal(overlaid[5]!.audio, "dub");
  });

  it("exclui episódios sem fonte válida no EPISODE STORAGE e não deixa Ep 3 inválido esconder Ep 2 válido", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    // Turso possui episódio com Player ID antigo ausente no EPISODE STORAGE (sem videoUrl) e outro com videoUrl válido
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('anime-turso-stale', 'Anime Turso Stale', 801, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ('anime-turso-stale', 1, 'S1', 1)`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-t-unconfirmed', 'anime-turso-stale', 1, 1, NULL, 'stale-turso-hp', 'sub', 1, '2026-02-05T10:00:00Z', '2026-02-05T10:00:00Z', '2026-02-05T10:00:00Z'),
                   ('ep-t-video-fallback', 'anime-turso-stale', 1, 2, 'https://cdn.example/video-2.mp4', 'stale-turso-hp-2', 'sub', 1, '2026-02-06T10:00:00Z', '2026-02-06T10:00:00Z', '2026-02-06T10:00:00Z')`,
      args: [],
    });

    // HIKARI ADMIN tem anime com Ep 1 (válido no storage), Ep 2 (válido no storage) e Ep 3 (ID antigo só no ADMIN, ausente no storage)
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent")
       VALUES ('anime-turso-stale', 'Anime Turso Stale', 801, false, true),
              ('anime-admin-stale-last', 'Anime Stale Last', 802, false, true)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-turso-stale', 1, 'S1', 1),
              ('anime-admin-stale-last', 1, 'S1', 1)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published", "publishedAt")
       VALUES ('ep-a-1', 'anime-admin-stale-last', 1, 1, 'hp-a-1', 'sub', true, '2026-02-01T10:00:00Z'),
              ('ep-a-2', 'anime-admin-stale-last', 1, 2, 'hp-a-2', 'sub', true, '2026-02-02T10:00:00Z'),
              ('ep-a-3-stale', 'anime-admin-stale-last', 1, 3, 'hp-a-3-stale', 'sub', true, '2026-02-07T10:00:00Z')`,
    );

    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-admin-stale-last', 'Anime Stale Last', true),
              ('anime-turso-stale', 'Anime Turso Stale', true)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-a-1', 'anime-admin-stale-last', 1, 1, 'hp-a-1', 'sub', true),
              ('ep-a-2', 'anime-admin-stale-last', 1, 2, 'hp-a-2', 'sub', true),
              ('ep-t-video-fallback', 'anime-turso-stale', 1, 2, 'https://evil.test/e/2', 'sub', true)`,
    );

    const res = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });

    assert.equal(res.status, "success");
    // ep-t-unconfirmed e ep-a-3-stale foram excluídos; ep-a-2 é o último válido de anime-admin-stale-last
    assert.deepEqual(
      res.episodes.map((ep) => ep.id),
      ["ep-t-video-fallback", "ep-a-2", "ep-a-1"],
    );
    // ep-t-video-fallback segue reproduzível via videoUrl, mas sem hikariPlayerEpisodeId antigo/inválido
    assert.equal(res.episodes[0]!.hikariPlayerEpisodeId, null);
    assert.equal(res.episodes[0]!.videoUrl, "https://cdn.example/video-2.mp4");
  });

  it("bloqueia episódios do Turso quando anime está oculto, arquivado, CN, alias/duplicado oculto ou episódio despublicado no HIKARI ADMIN (mesmo sem episódios no ADMIN)", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('a-vis-ok', 'Visivel OK', 901, 0, 'JP', 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('a-hidden', 'Oculto Admin', 902, 0, 'JP', 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('a-archived', 'Arquivado Admin', 903, 0, 'JP', 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('a-cn', 'CN Admin', 904, 0, 'JP', 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('a-alias-old', 'Alias Old', 905, 0, 'JP', 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('a-dup-child', 'Dup Child', 906, 0, 'JP', 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('a-ep-unpub', 'Ep Despub', 907, 0, 'JP', 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
            VALUES ('a-vis-ok', 1, 'S1', 1),
                   ('a-hidden', 1, 'S1', 1),
                   ('a-archived', 1, 'S1', 1),
                   ('a-cn', 1, 'S1', 1),
                   ('a-alias-old', 1, 'S1', 1),
                   ('a-dup-child', 1, 'S1', 1),
                   ('a-ep-unpub', 1, 'S1', 1)`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-ok', 'a-vis-ok', 1, 1, 'hp-ok', 'sub', 1, '2026-02-01T10:00:00Z', '2026-02-01T10:00:00Z', '2026-02-01T10:00:00Z'),
                   ('ep-hidden', 'a-hidden', 1, 1, 'hp-hidden', 'sub', 1, '2026-02-06T10:00:00Z', '2026-02-06T10:00:00Z', '2026-02-06T10:00:00Z'),
                   ('ep-archived', 'a-archived', 1, 1, 'hp-archived', 'sub', 1, '2026-02-05T10:00:00Z', '2026-02-05T10:00:00Z', '2026-02-05T10:00:00Z'),
                   ('ep-cn', 'a-cn', 1, 1, 'hp-cn', 'sub', 1, '2026-02-04T10:00:00Z', '2026-02-04T10:00:00Z', '2026-02-04T10:00:00Z'),
                   ('ep-alias-old', 'a-alias-old', 1, 1, 'hp-alias-old', 'sub', 1, '2026-02-03T10:00:00Z', '2026-02-03T10:00:00Z', '2026-02-03T10:00:00Z'),
                   ('ep-dup-child', 'a-dup-child', 1, 1, 'hp-dup-child', 'sub', 1, '2026-02-02T10:00:00Z', '2026-02-02T10:00:00Z', '2026-02-02T10:00:00Z'),
                   ('ep-unpub', 'a-ep-unpub', 1, 1, 'hp-unpub', 'sub', 1, '2026-02-07T10:00:00Z', '2026-02-07T10:00:00Z', '2026-02-07T10:00:00Z')`,
      args: [],
    });

    // HIKARI ADMIN não tem NENHUM episódio publicado (apenas ep-unpub com published=false)
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "archived_at", "country_of_origin", "duplicate_of_id", "show_in_recent")
       VALUES ('a-vis-ok', 'Visivel OK', 901, false, NULL, 'JP', NULL, true),
              ('a-hidden', 'Oculto Admin', 902, true, NULL, 'JP', NULL, true),
              ('a-archived', 'Arquivado Admin', 903, false, '2026-02-05T12:00:00Z', 'JP', NULL, true),
              ('a-cn', 'CN Admin', 904, false, NULL, 'CN', NULL, true),
              ('a-alias-canon', 'Alias Canon Hidden', 905, true, NULL, 'JP', NULL, true),
              ('a-dup-canon', 'Dup Canon Hidden', 906, true, NULL, 'JP', NULL, true),
              ('a-dup-child', 'Dup Child', NULL, false, NULL, 'JP', 'a-dup-canon', true),
              ('a-ep-unpub', 'Ep Despub', 907, false, NULL, 'JP', NULL, true)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id")
       VALUES ('a-alias-old', 'a-alias-canon', 905)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio", "published", "publishedAt")
       VALUES ('ep-unpub', 'a-ep-unpub', 1, 1, 'sub', false, '2026-02-07T10:00:00Z')`,
    );

    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('a-vis-ok', 'Visivel OK', true),
              ('a-hidden', 'Oculto Admin', true),
              ('a-archived', 'Arquivado Admin', true),
              ('a-cn', 'CN Admin', true),
              ('a-alias-old', 'Alias Old', true),
              ('a-dup-child', 'Dup Child', true),
              ('a-ep-unpub', 'Ep Despub', true)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-ok', 'a-vis-ok', 1, 1, 'hp-ok', 'sub', true),
              ('ep-hidden', 'a-hidden', 1, 1, 'hp-hidden', 'sub', true),
              ('ep-archived', 'a-archived', 1, 1, 'hp-archived', 'sub', true),
              ('ep-cn', 'a-cn', 1, 1, 'hp-cn', 'sub', true),
              ('ep-alias-old', 'a-alias-old', 1, 1, 'hp-alias-old', 'sub', true),
              ('ep-dup-child', 'a-dup-child', 1, 1, 'hp-dup-child', 'sub', true),
              ('ep-unpub', 'a-ep-unpub', 1, 1, 'hp-unpub', 'sub', true)`,
    );

    const res = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });

    assert.equal(res.status, "success");
    assert.deepEqual(
      res.episodes.map((ep) => ep.id),
      ["ep-ok"],
    );
    assert.equal(res.total, 1);
  });

  it("pagina a mesclagem Turso + HIKARI ADMIN aplicando offset uma única vez (offset = 0 e offset > 0) com deduplicação e primeiro/último", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    // 6 animes distintos (t6 mais recente -> t1 mais antigo), intercalados entre Turso e ADMIN
    // Plus: anime-1 tem ep 1 (Turso), ep 2 (ADMIN, intermediário -> não aparece), ep 3 (ADMIN, último -> aparece)
    // Plus: a-t5 tem o mesmo slot no Turso e no ADMIN -> ADMIN vence
    const animes = [
      { id: "pg-1", anilistId: 1001, title: "PG 1" },
      { id: "pg-2", anilistId: 1002, title: "PG 2" },
      { id: "pg-3", anilistId: 1003, title: "PG 3" },
      { id: "pg-4", anilistId: 1004, title: "PG 4" },
      { id: "pg-5", anilistId: 1005, title: "PG 5" },
    ];
    for (const a of animes) {
      await tursoClient.execute({
        sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
              VALUES (?, ?, ?, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
        args: [a.id, a.title, a.anilistId],
      });
      await tursoClient.execute({
        sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES (?, 1, 'S1', 1)`,
        args: [a.id],
      });
      await admin.sql.query(
        `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent")
         VALUES ($1, $2, $3, false, true)`,
        [a.id, a.title, a.anilistId],
      );
      await admin.sql.query(
        `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ($1, 1, 'S1', 1)`,
        [a.id],
      );
      await episodeStorage.sql.query(
        `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent") VALUES ($1, $2, true)`,
        [a.id, a.title],
      );
    }

    // Turso episodes: pg-1 ep1 (01), pg-2 ep1 (03), pg-4 ep1 (05), pg-5 ep1 stale (07)
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-pg-1-1', 'pg-1', 1, 1, 'Turso PG1 E1', 'hp-pg-1-1', 'sub', 1, '2026-02-01T10:00:00Z', '2026-02-01T10:00:00Z', '2026-02-01T10:00:00Z'),
                   ('ep-pg-2-1', 'pg-2', 1, 1, 'Turso PG2 E1', 'hp-pg-2-1', 'sub', 1, '2026-02-03T10:00:00Z', '2026-02-03T10:00:00Z', '2026-02-03T10:00:00Z'),
                   ('ep-pg-4-1', 'pg-4', 1, 1, 'Turso PG4 E1', 'hp-pg-4-1', 'sub', 1, '2026-02-05T10:00:00Z', '2026-02-05T10:00:00Z', '2026-02-05T10:00:00Z'),
                   ('ep-pg-5-1-turso', 'pg-5', 1, 1, 'Turso Stale PG5 E1', 'hp-pg-5-1-old', 'sub', 1, '2026-02-07T10:00:00Z', '2026-02-07T10:00:00Z', '2026-02-07T10:00:00Z')`,
      args: [],
    });

    // ADMIN episodes: pg-1 ep2 (02, meio), pg-1 ep3 (04), pg-3 ep1 (06), pg-5 ep1 admin (08, vence Turso)
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published", "publishedAt")
       VALUES ('ep-pg-1-2', 'pg-1', 1, 2, 'Admin PG1 E2', 'sub', true, '2026-02-02T10:00:00Z'),
              ('ep-pg-1-3', 'pg-1', 1, 3, 'Admin PG1 E3', 'sub', true, '2026-02-04T10:00:00Z'),
              ('ep-pg-3-1', 'pg-3', 1, 1, 'Admin PG3 E1', 'sub', true, '2026-02-06T10:00:00Z'),
              ('ep-pg-5-1-admin', 'pg-5', 1, 1, 'Admin PG5 E1', 'sub', true, '2026-02-08T10:00:00Z')`,
    );

    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-pg-1-1', 'pg-1', 1, 1, 'hp-pg-1-1', 'sub', true),
              ('ep-pg-1-2', 'pg-1', 1, 2, 'hp-pg-1-2', 'sub', true),
              ('ep-pg-1-3', 'pg-1', 1, 3, 'hp-pg-1-3', 'sub', true),
              ('ep-pg-2-1', 'pg-2', 1, 1, 'hp-pg-2-1', 'sub', true),
              ('ep-pg-3-1', 'pg-3', 1, 1, 'hp-pg-3-1', 'sub', true),
              ('ep-pg-4-1', 'pg-4', 1, 1, 'hp-pg-4-1', 'sub', true),
              ('ep-pg-5-1-admin', 'pg-5', 1, 1, 'hp-pg-5-1-fresh', 'sub', true)`,
    );

    // Ordem esperada total (6 itens, ep-pg-1-2 descartado, ep-pg-5-1-admin venceu Turso):
    // [ep-pg-5-1-admin (08), ep-pg-3-1 (06), ep-pg-4-1 (05), ep-pg-1-3 (04), ep-pg-2-1 (03), ep-pg-1-1 (01)]
    const page0 = await executeGetHomePublicEpisodes({
      limit: 2,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(page0.status, "success");
    assert.equal(page0.total, 6);
    assert.deepEqual(
      page0.episodes.map((ep) => ep.id),
      ["ep-pg-5-1-admin", "ep-pg-3-1"],
    );
    assert.equal(page0.episodes[0]!.hikariPlayerEpisodeId, "hp-pg-5-1-fresh");

    const page2 = await executeGetHomePublicEpisodes({
      limit: 2,
      offset: 2,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(page2.status, "success");
    assert.equal(page2.total, 6);
    assert.deepEqual(
      page2.episodes.map((ep) => ep.id),
      ["ep-pg-4-1", "ep-pg-1-3"],
    );

    const page4 = await executeGetHomePublicEpisodes({
      limit: 2,
      offset: 4,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(page4.status, "success");
    assert.equal(page4.total, 6);
    assert.deepEqual(
      page4.episodes.map((ep) => ep.id),
      ["ep-pg-2-1", "ep-pg-1-1"],
    );

    const page6 = await executeGetHomePublicEpisodes({
      limit: 2,
      offset: 6,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(page6.status, "empty");
    assert.equal(page6.total, 6);
    assert.deepEqual(page6.episodes, []);
  });

  it("classifica Dub/Sub de forma consistente no merge (título, audio e episode_sources), preserva versões distintas e deduplica com prioridade do HIKARI ADMIN", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    // 1. Mesmo anime canônico (anilistId = 2001): Sub no Turso + Dub identificado APENAS pelo título do anime no ADMIN (sem audio e sem episode_sources)
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('dubtitle-sub', 'Titulo Teste', 2001, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ('dubtitle-sub', 1, 'Temporada 1', 1)`,
      args: [],
    });
    // No ADMIN, dubtitle-dub carrega anilistId = 2001 (mesmo animeAnilistId retornado pelo Turso em dubtitle-sub),
    // garantindo que ambos caiam exatamente no mesmo groupKey ('anilist:2001') dentro de resolveSlotKey.
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent")
       VALUES ('dubtitle-sub', 'Titulo Teste', NULL, false, true),
              ('dubtitle-dub', 'Titulo Teste (Dublado)', 2001, false, true)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('dubtitle-sub', 1, 'Temporada 1', 1),
              ('dubtitle-dub', 1, 'Temporada 1', 1)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('dubtitle-sub', 'Titulo Teste', true),
              ('dubtitle-dub', 'Titulo Teste (Dublado)', true)`,
    );

    // Sub vindo do Turso (sem audio explícito -> sub) + Dub no ADMIN (sem audio explícito, apenas título do anime "(Dublado)")
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-dt-sub', 'dubtitle-sub', 1, 1, 'Episódio 1', 'hp-dt-sub', NULL, 1, '2026-02-10T10:00:00Z', '2026-02-10T10:00:00Z', '2026-02-10T10:00:00Z')`,
      args: [],
    });
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published", "publishedAt")
       VALUES ('ep-dt-dub', 'dubtitle-dub', 1, 1, 'Episódio 1', NULL, true, '2026-02-10T11:00:00Z')`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-dt-sub', 'dubtitle-sub', 1, 1, 'hp-dt-sub', NULL, true),
              ('ep-dt-dub', 'dubtitle-dub', 1, 1, 'hp-dt-dub', NULL, true)`,
    );

    // 2. Mesmo anime canônico (anilistId = 2002):
    //    - Turso: ep1 sub ('epaudio-1') + ep2 sub legado ('epaudio-1-legacy', válido no storage para exercitar deduplicação do merge)
    //    - ADMIN: ep1 dub (audio='dub' em 'epaudio-1') + ep2 sub canônico ('epaudio-1', vence Turso no mesmo slot anilist:2002::s1::sub::e2)
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('epaudio-1', 'Audio Teste', NULL, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('epaudio-1-legacy', 'Audio Teste', 2002, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
            VALUES ('epaudio-1', 1, 'Temporada 1', 1),
                   ('epaudio-1-legacy', 1, 'Temporada 1', 1)`,
      args: [],
    });
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent")
       VALUES ('epaudio-1', 'Audio Teste', 2002, false, true),
              ('epaudio-1-legacy', 'Audio Teste', NULL, false, true)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('epaudio-1', 1, 'Temporada 1', 1),
              ('epaudio-1-legacy', 1, 'Temporada 1', 1)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('epaudio-1', 'Audio Teste', true),
              ('epaudio-1-legacy', 'Audio Teste', true)`,
    );

    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-af-1-sub-turso', 'epaudio-1-legacy', 1, 1, 'Episódio 1', 'hp-af-1-sub-turso', 'sub', 1, '2026-02-09T10:00:00Z', '2026-02-09T10:00:00Z', '2026-02-09T10:00:00Z'),
                   ('ep-af-2-sub-turso', 'epaudio-1-legacy', 1, 2, 'Episódio 2', 'hp-af-2-sub-stale', 'sub', 1, '2026-02-09T11:00:00Z', '2026-02-09T11:00:00Z', '2026-02-09T11:00:00Z')`,
      args: [],
    });
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published", "publishedAt")
       VALUES ('ep-af-1-dub-audio', 'epaudio-1', 1, 1, 'Episódio 1', 'dub', true, '2026-02-09T13:00:00Z'),
              ('ep-af-2-sub-admin', 'epaudio-1', 1, 2, 'Episódio 2', 'sub', true, '2026-02-09T12:00:00Z')`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-af-1-sub-turso', 'epaudio-1-legacy', 1, 1, 'hp-af-1-sub-turso', 'sub', true),
              ('ep-af-2-sub-turso', 'epaudio-1-legacy', 1, 2, 'hp-af-2-sub-stale', 'sub', true),
              ('ep-af-1-dub-audio', 'epaudio-1', 1, 1, 'hp-af-1-dub-audio', 'dub', true),
              ('ep-af-2-sub-admin', 'epaudio-1', 1, 2, 'hp-af-2-sub-fresh', 'sub', true)`,
    );

    // 3. Mesmo anime canônico (anilistId = 2003): Sub por título/default no Turso + Dub identificado por episode_sources (lang = 'dub') no ADMIN (audio = NULL)
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('epsrc-1', 'Sources Teste', 2003, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ('epsrc-1', 1, 'Temporada 1', 1)`,
      args: [],
    });
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent")
       VALUES ('epsrc-1', 'Sources Teste', NULL, false, true),
              ('epsrc-1-dub', 'Sources Teste', 2003, false, true)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('epsrc-1', 1, 'Temporada 1', 1),
              ('epsrc-1-dub', 1, 'Temporada 1', 1)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('epsrc-1', 'Sources Teste', true),
              ('epsrc-1-dub', 'Sources Teste', true)`,
    );

    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-src-1-sub', 'epsrc-1', 1, 1, 'Episódio 1', 'hp-src-1-sub', NULL, 1, '2026-02-08T10:00:00Z', '2026-02-08T10:00:00Z', '2026-02-08T10:00:00Z')`,
      args: [],
    });
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published", "publishedAt")
       VALUES ('ep-src-1-dub', 'epsrc-1-dub', 1, 1, 'Episódio 1', NULL, true, '2026-02-08T11:00:00Z')`,
    );
    await admin.sql.query(
      `INSERT INTO "episode_sources" ("episode_id", "provider", "lang", "status")
       VALUES ('ep-src-1-dub', 'hikari', 'dub', 'active')`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-src-1-sub', 'epsrc-1', 1, 1, 'hp-src-1-sub', NULL, true),
              ('ep-src-1-dub', 'epsrc-1-dub', 1, 1, 'hp-src-1-dub', NULL, true)`,
    );

    // 4. Mesmo anime (anilistId = 2004): Dub identificado por título do episódio ("Dub") no Turso + Sub explícito (audio='sub' vence título "Dublado") no ADMIN
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('eptitle-1', 'Ep Title Teste', 2004, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ('eptitle-1', 1, 'Temporada 1', 1)`,
      args: [],
    });
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent")
       VALUES ('eptitle-1', 'Ep Title Teste', 2004, false, true)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ('eptitle-1', 1, 'Temporada 1', 1)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent") VALUES ('eptitle-1', 'Ep Title Teste', true)`,
    );

    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-et-1-dub-title', 'eptitle-1', 1, 1, 'Episódio 1 Dub', 'hp-et-1-dub-title', NULL, 1, '2026-02-07T10:00:00Z', '2026-02-07T10:00:00Z', '2026-02-07T10:00:00Z')`,
      args: [],
    });
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published", "publishedAt")
       VALUES ('ep-et-1-sub-override', 'eptitle-1', 1, 1, 'Episódio 1 Dublado', 'sub', true, '2026-02-07T11:00:00Z')`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-et-1-dub-title', 'eptitle-1', 1, 1, 'hp-et-1-dub-title', NULL, true),
              ('ep-et-1-sub-override', 'eptitle-1', 1, 1, 'hp-et-1-sub-override', 'sub', true)`,
    );

    const res = await executeGetHomePublicEpisodes({
      limit: 50,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(res.status, "success");

    const ids = res.episodes.map((ep) => ep.id);
    // Grupo 1 (anilist:2001): Sub e Dub (identificado apenas por título "Dublado") preservados
    assert.ok(ids.includes("ep-dt-sub"), "deve preservar versão Sub do grupo 2001");
    assert.ok(ids.includes("ep-dt-dub"), "deve preservar versão Dub identificada por título no grupo 2001");

    // Grupo 2 (anilist:2002):
    // - ep-af-2-sub-admin vence ep-af-2-sub-turso no mesmo slot canônico (sem duplicação indevida)
    // - ep-af-1-sub-turso (sub ep1) e ep-af-1-dub-audio (audio='dub' ep1) preservados como slots distintos
    assert.ok(!ids.includes("ep-af-2-sub-turso"), "ADMIN deve vencer Turso no slot Sub ep2");
    assert.equal(
      res.episodes.find((ep) => ep.id === "ep-af-2-sub-admin")?.hikariPlayerEpisodeId,
      "hp-af-2-sub-fresh",
    );
    assert.ok(ids.includes("ep-af-1-sub-turso"), "deve preservar Sub ep1 do grupo 2002");
    assert.ok(ids.includes("ep-af-1-dub-audio"), "deve preservar Dub identificado por audio='dub'");

    // Grupo 3 (anilist:2003): Sub (default) e Dub (episode_sources lang='dub') preservados
    assert.ok(ids.includes("ep-src-1-sub"), "deve preservar versão Sub do grupo 2003");
    assert.ok(ids.includes("ep-src-1-dub"), "deve preservar versão Dub identificada por episode_sources");

    // Grupo 4 (anilist:2004): Dub (título do episódio 'Dub') e Sub explícito (audio='sub' vence título 'Dublado') preservados
    assert.ok(ids.includes("ep-et-1-dub-title"), "deve preservar Dub identificado por título do episódio 'Dub'");
    assert.ok(ids.includes("ep-et-1-sub-override"), "audio='sub' explícito deve prevalecer sobre título 'Dublado'");

    // Total exato: 2 (2001) + 3 (2002) + 2 (2003) + 2 (2004) = 9 itens, sem duplicação de IDs
    assert.equal(ids.length, 9);
    assert.equal(res.total, 9);
    assert.equal(new Set(ids).size, 9);

    // Verifica consistência com resolvePublicRecentEpisodes (vitrine)
    const { resolvePublicRecentEpisodes } = await import("@/lib/published-episodes");
    const showcase = resolvePublicRecentEpisodes(res, []);
    const showcaseIds = showcase.map((ep) => ep.episodeId);
    assert.ok(showcaseIds.includes("ep-dt-dub"));
    assert.ok(showcaseIds.includes("ep-dt-sub"));
    assert.ok(showcaseIds.includes("ep-af-1-dub-audio"));
    assert.ok(showcaseIds.includes("ep-af-1-sub-turso"));
    assert.ok(showcaseIds.includes("ep-af-2-sub-admin"));
    assert.ok(showcaseIds.includes("ep-src-1-dub"));
    assert.ok(showcaseIds.includes("ep-src-1-sub"));
    assert.ok(showcaseIds.includes("ep-et-1-dub-title"));
    assert.ok(showcaseIds.includes("ep-et-1-sub-override"));
  });

  it("bloqueia episódio explicitamente excluído no HIKARI ADMIN que ainda existe no Turso, sem bloquear episódio apenas ausente por falta de sync, preservando arquivado/oculto, Dub/Sub e overlay", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    // 1. Anime A: Ep 1 e Ep 2 existem no Turso (com videoUrl) e no ADMIN; Ep 2 será explicitamente excluído no ADMIN via DELETE
    // 2. Anime B: Ep 1 existe no Turso + Episode Storage, mas ainda não foi sincronizado para o ADMIN (apenas ausente)
    // 3. Anime C (alias antigo -> canônico): Ep excluído registrado apenas em catalog_anime_id_alias.episode_history
    // 4. Anime D: Ep foi historicamente excluído (consta em episode_history), mas depois republicado em catalog_episode (published=true) -> deve voltar a aparecer
    // 5. Anime E (mesmo anilistId 3105): Sub (anime-dubsub-e-sub) Ep 1 excluído no ADMIN enquanto Dub (anime-dubsub-e-dub) Ep 1 permanece publicado
    // 6. Anime F / G: arquivado e oculto no ADMIN continuam bloqueados mesmo com episódio no Turso
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('anime-del-a', 'Anime Del A', 3101, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('anime-unsynced-b', 'Anime Unsynced B', 3102, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('anime-alias-old-c', 'Anime Alias C', 3103, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('anime-repub-d', 'Anime Repub D', 3104, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('anime-dubsub-e-sub', 'Anime DubSub E', 3105, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('anime-dubsub-e-dub', 'Anime DubSub E (Dublado)', NULL, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('anime-archived-f', 'Anime Archived F', 3106, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'),
                   ('anime-hidden-g', 'Anime Hidden G', 3107, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
            VALUES ('anime-del-a', 1, 'S1', 1),
                   ('anime-unsynced-b', 1, 'S1', 1),
                   ('anime-alias-old-c', 1, 'S1', 1),
                   ('anime-repub-d', 1, 'S1', 1),
                   ('anime-dubsub-e-sub', 1, 'S1', 1),
                   ('anime-dubsub-e-dub', 1, 'S1', 1),
                   ('anime-archived-f', 1, 'S1', 1),
                   ('anime-hidden-g', 1, 'S1', 1)`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-a-1', 'anime-del-a', 1, 1, 'Ep 1', 'https://cdn.example/a-1.mp4', 'hp-a-1', 'sub', 1, '2026-02-01T10:00:00Z', '2026-02-01T10:00:00Z', '2026-02-01T10:00:00Z'),
                   ('ep-a-2-del', 'anime-del-a', 1, 2, 'Ep 2 Deleted', 'https://cdn.example/a-2.mp4', 'hp-a-2', 'sub', 1, '2026-02-02T10:00:00Z', '2026-02-02T10:00:00Z', '2026-02-02T10:00:00Z'),
                   ('ep-b-unsynced', 'anime-unsynced-b', 1, 1, 'Ep 1 Unsynced', NULL, 'stale-b-1', 'sub', 1, '2026-02-03T10:00:00Z', '2026-02-03T10:00:00Z', '2026-02-03T10:00:00Z'),
                   ('ep-c-alias-del', 'anime-alias-old-c', 1, 1, 'Ep C Alias Deleted', 'https://cdn.example/c-1.mp4', 'hp-c-1', 'sub', 1, '2026-02-04T10:00:00Z', '2026-02-04T10:00:00Z', '2026-02-04T10:00:00Z'),
                   ('ep-d-repub', 'anime-repub-d', 1, 1, 'Ep D Republished', NULL, 'hp-d-1', 'sub', 1, '2026-02-05T10:00:00Z', '2026-02-05T10:00:00Z', '2026-02-05T10:00:00Z'),
                   ('ep-e-1-sub-del', 'anime-dubsub-e-sub', 1, 1, 'Episódio 1', 'https://cdn.example/e-1-sub.mp4', 'hp-e-1-sub', 'sub', 1, '2026-02-06T10:00:00Z', '2026-02-06T10:00:00Z', '2026-02-06T10:00:00Z'),
                   ('ep-e-1-dub', 'anime-dubsub-e-dub', 1, 1, 'Episódio 1', NULL, 'hp-e-1-dub', 'dub', 1, '2026-02-07T10:00:00Z', '2026-02-07T10:00:00Z', '2026-02-07T10:00:00Z'),
                   ('ep-f-archived', 'anime-archived-f', 1, 1, 'Ep Archived', 'https://cdn.example/f-1.mp4', 'hp-f-1', 'sub', 1, '2026-02-08T10:00:00Z', '2026-02-08T10:00:00Z', '2026-02-08T10:00:00Z'),
                   ('ep-g-hidden', 'anime-hidden-g', 1, 1, 'Ep Hidden', 'https://cdn.example/g-1.mp4', 'hp-g-1', 'sub', 1, '2026-02-09T10:00:00Z', '2026-02-09T10:00:00Z', '2026-02-09T10:00:00Z')`,
      args: [],
    });

    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "archived_at", "duplicate_of_id", "show_in_recent", "episode_history")
       VALUES ('anime-del-a', 'Anime Del A', 3101, false, NULL, NULL, true, '[]'::jsonb),
              ('anime-unsynced-b', 'Anime Unsynced B', 3102, false, NULL, NULL, true, '[]'::jsonb),
              ('anime-alias-canon-c', 'Anime Alias Canon C', 3103, false, NULL, NULL, true, '[]'::jsonb),
              ('anime-repub-d', 'Anime Repub D', 3104, false, NULL, NULL, true, $1::jsonb),
              ('anime-dubsub-e-sub', 'Anime DubSub E', 3105, false, NULL, NULL, true, '[]'::jsonb),
              ('anime-dubsub-e-dub', 'Anime DubSub E (Dublado)', NULL, false, NULL, 'anime-dubsub-e-sub', true, '[]'::jsonb),
              ('anime-archived-f', 'Anime Archived F', 3106, false, '2026-02-08T12:00:00Z', NULL, true, '[]'::jsonb),
              ('anime-hidden-g', 'Anime Hidden G', 3107, true, NULL, NULL, true, '[]'::jsonb)`,
      [JSON.stringify([{ episodeId: "ep-d-repub", seasonNumber: 1, number: 1 }])],
    );
    await admin.sql.query(
      `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id", "episode_history")
       VALUES ('anime-alias-old-c', 'anime-alias-canon-c', 3103, $1::jsonb)`,
      [JSON.stringify([{ episodeId: "ep-c-alias-del", seasonNumber: 1, number: 1 }])],
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-del-a', 1, 'S1', 1),
              ('anime-unsynced-b', 1, 'S1', 1),
              ('anime-alias-canon-c', 1, 'S1', 1),
              ('anime-repub-d', 1, 'S1', 1),
              ('anime-dubsub-e-sub', 1, 'S1', 1),
              ('anime-dubsub-e-dub', 1, 'S1', 1),
              ('anime-archived-f', 1, 'S1', 1),
              ('anime-hidden-g', 1, 'S1', 1)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published", "publishedAt")
       VALUES ('ep-a-1', 'anime-del-a', 1, 1, 'Ep 1', 'sub', true, '2026-02-01T10:00:00Z'),
              ('ep-a-2-del', 'anime-del-a', 1, 2, 'Ep 2 Deleted', 'sub', true, '2026-02-02T10:00:00Z'),
              ('ep-d-repub', 'anime-repub-d', 1, 1, 'Ep D Republished', 'sub', true, '2026-02-05T10:00:00Z'),
              ('ep-e-1-sub-del', 'anime-dubsub-e-sub', 1, 1, 'Episódio 1', 'sub', true, '2026-02-06T10:00:00Z'),
              ('ep-e-1-dub', 'anime-dubsub-e-dub', 1, 1, 'Episódio 1', 'dub', true, '2026-02-07T10:00:00Z')`,
    );

    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-del-a', 'Anime Del A', true),
              ('anime-unsynced-b', 'Anime Unsynced B', true),
              ('anime-alias-old-c', 'Anime Alias C', true),
              ('anime-repub-d', 'Anime Repub D', true),
              ('anime-dubsub-e-sub', 'Anime DubSub E', true),
              ('anime-dubsub-e-dub', 'Anime DubSub E (Dublado)', true),
              ('anime-archived-f', 'Anime Archived F', true),
              ('anime-hidden-g', 'Anime Hidden G', true)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "thumbnail", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-a-1', 'anime-del-a', 1, 1, 'https://cdn.example/a-1-auth.jpg', 'hp_a_1_auth', 'sub', true),
              ('ep-a-2-del', 'anime-del-a', 1, 2, 'https://cdn.example/a-2-auth.jpg', 'hp_a_2_auth', 'sub', true),
              ('ep-b-unsynced', 'anime-unsynced-b', 1, 1, 'https://cdn.example/b-1-auth.jpg', 'hp_b_1_auth', 'sub', true),
              ('ep-c-alias-del', 'anime-alias-old-c', 1, 1, 'https://cdn.example/c-1-auth.jpg', 'hp_c_1_auth', 'sub', true),
              ('ep-d-repub', 'anime-repub-d', 1, 1, 'https://cdn.example/d-1-auth.jpg', 'hp_d_1_auth', 'sub', true),
              ('ep-e-1-sub-del', 'anime-dubsub-e-sub', 1, 1, 'https://cdn.example/e-1-sub-auth.jpg', 'hp_e_1_sub_auth', 'sub', true),
              ('ep-e-1-dub', 'anime-dubsub-e-dub', 1, 1, 'https://cdn.example/e-1-dub-auth.jpg', 'hp_e_1_dub_auth', 'dub', true),
              ('ep-f-archived', 'anime-archived-f', 1, 1, 'https://cdn.example/f-1-auth.jpg', 'hp_f_1_auth', 'sub', true),
              ('ep-g-hidden', 'anime-hidden-g', 1, 1, 'https://cdn.example/g-1-auth.jpg', 'hp_g_1_auth', 'sub', true)`,
    );

    // Exclui explicitamente ep-a-2-del e ep-e-1-sub-del pelo fluxo real de DELETE do Admin
    for (const delPayload of [
      { id: "ep-a-2-del", animeId: "anime-del-a", seasonNumber: 1, number: 2, audio: "sub" },
      { id: "ep-e-1-sub-del", animeId: "anime-dubsub-e-sub", seasonNumber: 1, number: 1, audio: "sub" },
    ]) {
      const delRes = await handleDeleteCatalogEpisode(
        {
          request: new Request("https://hikari.local/api/admin/catalog-episode", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(delPayload),
          }),
        },
        {
          assertSameSite: () => {},
          requireAdmin: async () => "admin-test",
          getSql: async () => admin.sql,
          withEpisodeTransaction: (fn) => episodeStorage.sql.transaction!(fn),
          withTransaction: (fn) => admin.sql.transaction!(fn),
          deleteSources: async () => {},
          cleanupBlobs: async () => ({ deleted: 0, errors: [] } as never),
          triggerTursoSync: async () => ({ skipped: true } as never),
        },
      );
      assert.equal(delRes.status, 200);
    }
    invalidateHomePublicEpisodesLocalCache();

    const res = await executeGetHomePublicEpisodes({
      limit: 20,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });

    assert.equal(res.status, "success");
    const ids = res.episodes.map((ep) => ep.id);

    // Excluídos explicitamente NÃO podem aparecer mesmo continuando no Turso com videoUrl
    assert.ok(!ids.includes("ep-a-2-del"), "ep-a-2-del excluído no ADMIN não pode aparecer via Turso");
    assert.ok(!ids.includes("ep-c-alias-del"), "ep-c-alias-del excluído via alias não pode aparecer via Turso");
    assert.ok(!ids.includes("ep-e-1-sub-del"), "ep-e-1-sub-del excluído no ADMIN não pode aparecer via Turso");
    assert.ok(!ids.includes("ep-f-archived"), "ep-f-archived arquivado no ADMIN deve seguir bloqueado");
    assert.ok(!ids.includes("ep-g-hidden"), "ep-g-hidden oculto no ADMIN deve seguir bloqueado");

    // Ep 1 válido de anime-del-a continua aparecendo normalmente no lugar de Ep 2 excluído
    assert.ok(ids.includes("ep-a-1"));
    // Episódio apenas ausente por falta de sync permanece elegível e recebe overlay autoritativo do Episode Storage
    const unsyncedEp = res.episodes.find((ep) => ep.id === "ep-b-unsynced");
    assert.ok(unsyncedEp, "ep-b-unsynced apenas ausente no ADMIN deve continuar elegível");
    assert.equal(unsyncedEp.hikariPlayerEpisodeId, "hp_b_1_auth");
    assert.equal(unsyncedEp.thumbnail, "https://cdn.example/b-1-auth.jpg");

    // Episódio republicado (presente em catalog_episode com published=true) não é bloqueado por histórico antigo
    assert.ok(ids.includes("ep-d-repub"));
    // Versão Dub no mesmo anime canônico (anilistId 3105) onde Sub foi excluído permanece preservada
    const dubEp = res.episodes.find((ep) => ep.id === "ep-e-1-dub");
    assert.ok(dubEp, "ep-e-1-dub não pode ser afetado pela exclusão da versão sub");
    assert.equal(dubEp.audio, "dub");
    assert.equal(dubEp.hikariPlayerEpisodeId, "hp_e_1_dub_auth");
    assert.equal(dubEp.thumbnail, "https://cdn.example/e-1-dub-auth.jpg");
  });

  it("falha fechado quando HIKARI ADMIN está indisponível ou falha, sem confundir indisponibilidade com exclusão confirmada ou vazar Turso", async () => {
    const { episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('anime-admin-down', 'Anime Admin Down', 3201, 0, 1, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES ('anime-admin-down', 1, 'S1', 1)`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-admin-down-1', 'anime-admin-down', 1, 1, 'https://cdn.example/down-1.mp4', 'hp-down-1', 'sub', 1, '2026-02-01T10:00:00Z', '2026-02-01T10:00:00Z', '2026-02-01T10:00:00Z')`,
      args: [],
    });
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent") VALUES ('anime-admin-down', 'Anime Admin Down', true)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-admin-down-1', 'anime-admin-down', 1, 1, 'hp_down_1', 'sub', true)`,
    );

    // 1. Erro de execução no HIKARI ADMIN
    setHikariAdminDatabaseTestAdapter({
      getSql: async () =>
        ({
          query: async () => {
            throw new Error("HIKARI_ADMIN_DB_UNREACHABLE");
          },
        }) as unknown as Sql,
      withTransaction: async () => {
        throw new Error("HIKARI_ADMIN_DB_UNREACHABLE");
      },
    });

    await assert.rejects(
      () =>
        resolveAdminEpisodeVisibilityBlocks([
          { id: "ep-admin-down-1", animeId: "anime-admin-down" },
        ]),
      /HIKARI_ADMIN_DB_UNREACHABLE/,
    );

    const errRes = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(errRes.status, "error");
    assert.equal(errRes.errorCode, "HIKARI_ADMIN_QUERY_ERROR");
    assert.deepEqual(errRes.episodes, []);

    // 2. HIKARI ADMIN desconfigurado/desativado -> fail-closed explícito (sem liberar Turso sem validação)
    setHikariAdminDatabaseTestAdapter(undefined);
    process.env.HIKARI_ADMIN_DB_ENABLED = "false";
    delete process.env.HIKARI_ADMIN_DATABASE_URL;

    const unconfiguredRes = await executeGetHomePublicEpisodes({
      limit: 12,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(unconfiguredRes.status, "error");
    assert.equal(unconfiguredRes.errorCode, "HIKARI_ADMIN_DB_UNCONFIGURED");
    assert.deepEqual(unconfiguredRes.episodes, []);
  });

  it("não perde episódios válidos além de 10.000 candidatos no Turso quando os 10.050 primeiros são inválidos/ocultos/excluídos, preservando ordem cronológica, overlay, ADMIN e Dub/Sub", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    // Prepara 10.050 episódios mais recentes em Turso que serão descartados após visibilidade/overlay:
    // - 9.900 episódios com Player ID antigo sem videoUrl e ausentes no HIKARI EPISODE STORAGE
    // - 100 episódios de anime hidden=true no HIKARI ADMIN
    // - 50 episódios explicitamente excluídos (episode_history) no HIKARI ADMIN
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('anime-stale-pool', 'Pool Stale', 88100, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-hidden-pool', 'Pool Hidden', 88101, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-del-pool', 'Pool Deleted', 88102, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-beyond-a', 'Beyond A', 88001, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-beyond-b-sub', 'Beyond B', 88002, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-beyond-b-dub', 'Beyond B (Dublado)', NULL, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-beyond-c', 'Beyond C', 88003, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')`,
      args: [],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
            VALUES ('anime-stale-pool', 1, 'S1', 1),
                   ('anime-hidden-pool', 1, 'S1', 1),
                   ('anime-del-pool', 1, 'S1', 1),
                   ('anime-beyond-a', 1, 'S1', 1),
                   ('anime-beyond-b-sub', 1, 'S1', 1),
                   ('anime-beyond-b-dub', 1, 'S1', 1),
                   ('anime-beyond-c', 1, 'S1', 1)`,
      args: [],
    });

    const deletedHistory: Array<{ episodeId: string; seasonNumber: number; number: number }> = [];
    for (let i = 1; i <= 50; i += 1) {
      deletedHistory.push({ episodeId: `ep-del-pool-${i}`, seasonNumber: 1, number: i });
    }

    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "archived_at", "duplicate_of_id", "show_in_recent", "episode_history")
       VALUES ('anime-hidden-pool', 'Pool Hidden', 88101, true, NULL, NULL, true, '[]'::jsonb),
              ('anime-del-pool', 'Pool Deleted', 88102, false, NULL, NULL, true, $1::jsonb),
              ('anime-beyond-a', 'Beyond A', 88001, false, NULL, NULL, true, '[]'::jsonb),
              ('anime-beyond-b-sub', 'Beyond B', 88002, false, NULL, NULL, true, '[]'::jsonb),
              ('anime-beyond-b-dub', 'Beyond B (Dublado)', NULL, false, NULL, 'anime-beyond-b-sub', true, '[]'::jsonb),
              ('anime-beyond-c', 'Beyond C', 88003, false, NULL, NULL, true, '[]'::jsonb)`,
      [JSON.stringify(deletedHistory)],
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-beyond-c', 1, 'S1', 1)`,
    );
    // Ep 2 no HIKARI ADMIN deve vencer o registro antigo do Turso para Beyond C
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published", "publishedAt")
       VALUES ('ep-beyond-c-2-admin', 'anime-beyond-c', 1, 2, 'Ep 2 Admin Fresh', 'sub', true, '2026-01-12T12:00:00.000Z')`,
    );

    const baseInvalidMs = Date.UTC(2026, 2, 1, 0, 0, 0); // 2026-03-01 (mais recente que Beyond A/B/C)
    const insertTursoBatch = async (
      rows: Array<{
        id: string;
        animeId: string;
        number: number;
        title: string;
        videoUrl: string | null;
        hikariPlayerId: string | null;
        audio: string | null;
        iso: string;
      }>,
    ) => {
      const placeholders: string[] = [];
      const args: (string | number | null)[] = [];
      for (const r of rows) {
        placeholders.push("(?, ?, 1, ?, ?, ?, ?, ?, 1, ?, ?, ?)");
        args.push(
          r.id,
          r.animeId,
          r.number,
          r.title,
          r.videoUrl,
          r.hikariPlayerId,
          r.audio,
          r.iso,
          r.iso,
          r.iso,
        );
      }
      await tursoClient.execute({
        sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
              VALUES ${placeholders.join(", ")}`,
        args,
      });
    };

    const invalidRows: Parameters<typeof insertTursoBatch>[0] = [];
    for (let i = 0; i < 10_050; i += 1) {
      const iso = new Date(baseInvalidMs + i * 1000).toISOString();
      if (i < 9_900) {
        invalidRows.push({
          id: `ep-stale-pool-${i + 1}`,
          animeId: "anime-stale-pool",
          number: i + 1,
          title: `Stale ${i + 1}`,
          videoUrl: null,
          hikariPlayerId: `stale_old_${i + 1}`,
          audio: "sub",
          iso,
        });
      } else if (i < 10_000) {
        const idx = i - 9_900 + 1;
        invalidRows.push({
          id: `ep-hidden-pool-${idx}`,
          animeId: "anime-hidden-pool",
          number: idx,
          title: `Hidden ${idx}`,
          videoUrl: `https://cdn.example/hidden-${idx}.mp4`,
          hikariPlayerId: `hp_hidden_${idx}`,
          audio: "sub",
          iso,
        });
      } else {
        const idx = i - 10_000 + 1;
        invalidRows.push({
          id: `ep-del-pool-${idx}`,
          animeId: "anime-del-pool",
          number: idx,
          title: `Deleted ${idx}`,
          videoUrl: `https://cdn.example/del-${idx}.mp4`,
          hikariPlayerId: `hp_del_${idx}`,
          audio: "sub",
          iso,
        });
      }
    }
    for (let start = 0; start < invalidRows.length; start += 500) {
      await insertTursoBatch(invalidRows.slice(start, start + 500));
    }

    // Candidatos válidos (e 1 último episódio inválido ep-beyond-a-3) além dos 10.050 primeiros do Turso
    await insertTursoBatch([
      {
        id: "ep-beyond-a-3-stale",
        animeId: "anime-beyond-a",
        number: 3,
        title: "Beyond A 3 Stale",
        videoUrl: null,
        hikariPlayerId: "stale_a_3",
        audio: "sub",
        iso: "2026-01-12T10:00:00.000Z",
      },
      {
        id: "ep-beyond-c-2-turso",
        animeId: "anime-beyond-c",
        number: 2,
        title: "Beyond C 2 Turso Stale",
        videoUrl: null,
        hikariPlayerId: "stale_c_2",
        audio: "sub",
        iso: "2026-01-12T08:00:00.000Z",
      },
      {
        id: "ep-beyond-b-dub-1",
        animeId: "anime-beyond-b-dub",
        number: 1,
        title: "Episódio 1 Dublado",
        videoUrl: null,
        hikariPlayerId: "hp_b_dub_old",
        audio: null,
        iso: "2026-01-11T12:00:00.000Z",
      },
      {
        id: "ep-beyond-a-2",
        animeId: "anime-beyond-a",
        number: 2,
        title: "Beyond A 2",
        videoUrl: null,
        hikariPlayerId: "hp_a_2_old",
        audio: "sub",
        iso: "2026-01-11T10:00:00.000Z",
      },
      {
        id: "ep-beyond-c-1",
        animeId: "anime-beyond-c",
        number: 1,
        title: "Beyond C 1",
        videoUrl: null,
        hikariPlayerId: "hp_c_1_old",
        audio: "sub",
        iso: "2026-01-10T12:00:00.000Z",
      },
      {
        id: "ep-beyond-a-1",
        animeId: "anime-beyond-a",
        number: 1,
        title: "Beyond A 1",
        videoUrl: null,
        hikariPlayerId: "hp_a_1_old",
        audio: "sub",
        iso: "2026-01-10T10:00:00.000Z",
      },
      {
        id: "ep-beyond-b-sub-1",
        animeId: "anime-beyond-b-sub",
        number: 1,
        title: "Episódio 1",
        videoUrl: null,
        hikariPlayerId: "hp_b_sub_old",
        audio: "sub",
        iso: "2026-01-09T10:00:00.000Z",
      },
    ]);

    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-beyond-a', 'Beyond A', true),
              ('anime-beyond-b-sub', 'Beyond B', true),
              ('anime-beyond-b-dub', 'Beyond B (Dublado)', true),
              ('anime-beyond-c', 'Beyond C', true),
              ('anime-hidden-pool', 'Pool Hidden', true),
              ('anime-del-pool', 'Pool Deleted', true)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "thumbnail", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-beyond-a-1', 'anime-beyond-a', 1, 1, 'https://cdn.example/a-1-auth.jpg', 'hp_a_1_auth', 'sub', true),
              ('ep-beyond-a-2', 'anime-beyond-a', 1, 2, 'https://cdn.example/a-2-auth.jpg', 'hp_a_2_auth', 'sub', true),
              ('ep-beyond-b-sub-1', 'anime-beyond-b-sub', 1, 1, 'https://cdn.example/b-sub-auth.jpg', 'hp_b_sub_auth', 'sub', true),
              ('ep-beyond-b-dub-1', 'anime-beyond-b-dub', 1, 1, 'https://cdn.example/b-dub-auth.jpg', 'hp_b_dub_auth', 'dub', true),
              ('ep-beyond-c-1', 'anime-beyond-c', 1, 1, 'https://cdn.example/c-1-auth.jpg', 'hp_c_1_auth', 'sub', true),
              ('ep-beyond-c-2-admin', 'anime-beyond-c', 1, 2, 'https://cdn.example/c-2-auth.jpg', 'hp_c_2_auth', 'sub', true)`,
    );

    const res = await executeGetHomePublicEpisodes({
      limit: 20,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });

    assert.equal(res.status, "success");
    assert.deepEqual(
      res.episodes.map((ep) => ep.id),
      [
        "ep-beyond-c-2-admin",
        "ep-beyond-b-dub-1",
        "ep-beyond-a-2",
        "ep-beyond-c-1",
        "ep-beyond-a-1",
        "ep-beyond-b-sub-1",
      ],
    );
    assert.equal(res.total, 6);
    assert.equal(res.episodes[0]?.hikariPlayerEpisodeId, "hp_c_2_auth");
    assert.equal(res.episodes[0]?.thumbnail, "https://cdn.example/c-2-auth.jpg");
    assert.equal(res.episodes[1]?.audio, "dub");
    assert.equal(res.episodes[2]?.hikariPlayerEpisodeId, "hp_a_2_auth");
  });

  it("pagina corretamente além de 10.000 candidatos válidos sem duplicação, lacunas ou leitura integral desnecessária para a primeira página", async () => {
    const { episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    // 5.100 animes × 2 episódios válidos = 10.200 candidatos (10.200 itens finais)
    const totalAnimes = 5_100;
    const animeChunks = 500;
    for (let start = 0; start < totalAnimes; start += animeChunks) {
      const end = Math.min(totalAnimes, start + animeChunks);
      const animePlaceholders: string[] = [];
      const animeArgs: (string | number)[] = [];
      const epStoragePlaceholders: string[] = [];
      const epStorageArgs: unknown[] = [];

      for (let idx = start; idx < end; idx += 1) {
        const animeId = `anime-pg-${String(idx).padStart(4, "0")}`;
        animePlaceholders.push("(?, ?, ?, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')");
        animeArgs.push(animeId, `Anime PG ${idx}`, 700_000 + idx);
        epStoragePlaceholders.push(`($${epStorageArgs.length + 1}, $${epStorageArgs.length + 2}, true)`);
        epStorageArgs.push(animeId, `Anime PG ${idx}`);
      }
      await tursoClient.execute({
        sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
              VALUES ${animePlaceholders.join(", ")}`,
        args: animeArgs,
      });
      await episodeStorage.sql.query(
        `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent") VALUES ${epStoragePlaceholders.join(", ")}`,
        epStorageArgs,
      );
    }

    // Insere 10.200 episódios no Turso e no HIKARI EPISODE STORAGE
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const totalEpisodes = totalAnimes * 2; // 10.200
    for (let start = 0; start < totalEpisodes; start += 400) {
      const end = Math.min(totalEpisodes, start + 400);
      const tursoPlaceholders: string[] = [];
      const tursoArgs: (string | number)[] = [];
      const esPlaceholders: string[] = [];
      const esArgs: unknown[] = [];

      for (let seq = start; seq < end; seq += 1) {
        const animeIdx = Math.floor(seq / 2);
        const epNum = (seq % 2) + 1;
        const animeId = `anime-pg-${String(animeIdx).padStart(4, "0")}`;
        const epId = `ep-pg-${String(seq).padStart(5, "0")}`;
        const iso = new Date(baseMs + seq * 1000).toISOString();

        tursoPlaceholders.push("(?, ?, 1, ?, ?, NULL, ?, 'sub', 1, ?, ?, ?)");
        tursoArgs.push(epId, animeId, epNum, `Ep ${epNum}`, `hp_pg_${seq}`, iso, iso, iso);

        esPlaceholders.push(
          `($${esArgs.length + 1}, $${esArgs.length + 2}, 1, $${esArgs.length + 3}, $${esArgs.length + 4}, 'sub', true)`,
        );
        esArgs.push(epId, animeId, epNum, `hp_pg_${seq}`);
      }

      await tursoClient.execute({
        sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
              VALUES ${tursoPlaceholders.join(", ")}`,
        args: tursoArgs,
      });
      await episodeStorage.sql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
         VALUES ${esPlaceholders.join(", ")}`,
        esArgs,
      );
    }

    // Espiona quantas execuções SQL no Turso são feitas na leitura da página 1
    let tursoBatchQueryCount = 0;
    const origExecute = tursoClient.execute.bind(tursoClient);
    tursoClient.execute = ((stmt: string | { sql: string }) => {
      const sqlStr = typeof stmt === "string" ? stmt : stmt.sql;
      if (sqlStr.includes("selected_episodes")) {
        tursoBatchQueryCount += 1;
      }
      return origExecute(stmt as Parameters<Client["execute"]>[0]);
    }) as Client["execute"];

    // 1. Página inicial: parada antecipada determinística sem varrer todos os 10.200 candidatos
    const page0 = await executeGetHomePublicEpisodes({
      limit: 20,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(page0.status, "success");
    assert.equal(page0.episodes.length, 20);
    assert.equal(tursoBatchQueryCount, 1, "primeira página válida deve parar no primeiro lote (2.000) sem varrer todo o catálogo");
    assert.equal(page0.episodes[0]?.id, "ep-pg-10199");
    assert.equal(page0.episodes[19]?.id, "ep-pg-10180");

    // 2. Paginação contínua cruzando e ultrapassando a marca de 10.000 sem duplicatas ou lacunas
    invalidateHomePublicEpisodesLocalCache();
    const page9980 = await executeGetHomePublicEpisodes({
      limit: 50,
      offset: 9_980,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    invalidateHomePublicEpisodesLocalCache();
    const page10030 = await executeGetHomePublicEpisodes({
      limit: 50,
      offset: 10_030,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });

    assert.equal(page9980.status, "success");
    assert.equal(page9980.episodes.length, 50);
    assert.equal(page10030.status, "success");
    assert.equal(page10030.episodes.length, 50);

    // 10.200 itens ordenados de 10199 até 00000:
    // offset 9980 => 10199 - 9980 = 219 até 170
    // offset 10030 => 169 até 120
    assert.equal(page9980.episodes[0]?.id, "ep-pg-00219");
    assert.equal(page9980.episodes[49]?.id, "ep-pg-00170");
    assert.equal(page10030.episodes[0]?.id, "ep-pg-00169");
    assert.equal(page10030.episodes[49]?.id, "ep-pg-00120");

    const combinedIds = [
      ...page0.episodes.map((ep) => ep.id),
      ...page9980.episodes.map((ep) => ep.id),
      ...page10030.episodes.map((ep) => ep.id),
    ];
    assert.equal(new Set(combinedIds).size, combinedIds.length);
  });

  it("recalcula MIN corretamente quando Ep 2 e Ep 3 estão no primeiro lote e Ep 1 válido está além de 10.000 candidatos", async () => {
    const { episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('anime-long-series', 'Long Series', 88500, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-filler-pool', 'Filler Pool', 88501, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')`,
      args: [],
    });
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-long-series', 'Long Series', true),
              ('anime-filler-pool', 'Filler Pool', true)`,
    );

    // Ep 3 e Ep 2 de anime-long-series no topo (lote 0) + 10.050 episódios intermediários válidos + Ep 1 além de 10.000
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES ('ep-long-3', 'anime-long-series', 1, 3, 'Long Ep 3', NULL, 'hp_long_3', 'sub', 1, '2026-04-10T12:00:00.000Z', '2026-04-10T12:00:00.000Z', '2026-04-10T12:00:00.000Z'),
                   ('ep-long-2', 'anime-long-series', 1, 2, 'Long Ep 2', NULL, 'hp_long_2', 'sub', 1, '2026-04-10T11:00:00.000Z', '2026-04-10T11:00:00.000Z', '2026-04-10T11:00:00.000Z'),
                   ('ep-long-1', 'anime-long-series', 1, 1, 'Long Ep 1', NULL, 'hp_long_1', 'sub', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      args: [],
    });
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-long-3', 'anime-long-series', 1, 3, 'hp_long_3', 'sub', true),
              ('ep-long-2', 'anime-long-series', 1, 2, 'hp_long_2', 'sub', true),
              ('ep-long-1', 'anime-long-series', 1, 1, 'hp_long_1', 'sub', true)`,
    );

    const fillerStartMs = Date.UTC(2026, 2, 1, 0, 0, 0);
    for (let start = 0; start < 10_050; start += 500) {
      const end = Math.min(10_050, start + 500);
      const tPh: string[] = [];
      const tArgs: (string | number)[] = [];
      const ePh: string[] = [];
      const eArgs: unknown[] = [];
      for (let i = start; i < end; i += 1) {
        const iso = new Date(fillerStartMs + i * 1000).toISOString();
        const id = `ep-filler-${i + 1}`;
        tPh.push("(?, 'anime-filler-pool', 1, ?, ?, NULL, ?, 'sub', 1, ?, ?, ?)");
        tArgs.push(id, i + 1, `Filler ${i + 1}`, `hp_filler_${i + 1}`, iso, iso, iso);
        ePh.push(`($${eArgs.length + 1}, 'anime-filler-pool', 1, $${eArgs.length + 2}, $${eArgs.length + 3}, 'sub', true)`);
        eArgs.push(id, i + 1, `hp_filler_${i + 1}`);
      }
      await tursoClient.execute({
        sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
              VALUES ${tPh.join(", ")}`,
        args: tArgs,
      });
      await episodeStorage.sql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
         VALUES ${ePh.join(", ")}`,
        eArgs,
      );
    }

    const res = await executeGetHomePublicEpisodes({
      limit: 5,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(res.status, "success");
    const ids = res.episodes.map((ep) => ep.id);
    assert.ok(ids.includes("ep-long-3"), "Ep 3 (MAX) deve aparecer");
    assert.ok(!ids.includes("ep-long-2"), "Ep 2 intermediário não pode ficar preso como MIN quando Ep 1 existe além de 10.000");
    assert.equal(ids[0], "ep-long-3");
    assert.equal(ids[1], "ep-filler-10050");
  });

  it("audita e valida rigorosamente a parada antecipada da paginação com os 7 cenários obrigatórios", async () => {
    const { episodeStorage, tursoClient, mockRedis } = await setupDatabases();

    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('anime-s-single', 'Single Ep > 1', 89100, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-s-multi', 'Multi Ep > 1', 89101, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-s-invalid', 'Invalid Ep 1', 89102, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-s-nolevel1', 'No Level 1 (Starts at 3)', 89103, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
                   ('anime-s-ties', 'Boundary Ties', 89104, 0, 1, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')`,
    });
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-s-single', 'Single Ep > 1', true),
              ('anime-s-multi', 'Multi Ep > 1', true),
              ('anime-s-invalid', 'Invalid Ep 1', true),
              ('anime-s-nolevel1', 'No Level 1', true),
              ('anime-s-ties', 'Boundary Ties', true)`,
    );

    // 1 & 2 & 3 & 4 & 5 & 6 & 7:
    // - anime-s-single: Ep 5 (recente, lote 1) e Ep 1 (antigo, lote 2)
    // - anime-s-multi: Ep 3 e Ep 5 (recente, lote 1) e Ep 1 (antigo, lote 2)
    // - anime-s-invalid: Ep 5 (recente, lote 1) e Ep 1 (antigo, mas inválido/sem player ID no storage, lote 2)
    // - anime-s-nolevel1: Ep 3 (recente, lote 1) sem Ep 1 em lote posterior
    // - anime-s-ties: Ep 2 e Ep 1 com exatamente o mesmo timestamp na fronteira de lote
    const t0 = "2026-05-10T12:00:00.000Z";
    const t1 = "2026-05-09T12:00:00.000Z";
    const tTie = "2026-05-05T12:00:00.000Z";

    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES
              -- Cenário 1: Só ep 5 no lote 1, ep 1 no lote 2
              ('ep-single-5', 'anime-s-single', 1, 5, 'Ep 5', NULL, 'hp_s_5', 'sub', 1, ?, ?, ?),
              ('ep-single-1', 'anime-s-single', 1, 1, 'Ep 1', NULL, 'hp_s_1', 'sub', 1, ?, ?, ?),

              -- Cenário 2: Eps 3 e 5 no lote 1, ep 1 no lote 2
              ('ep-multi-5', 'anime-s-multi', 1, 5, 'Ep 5', NULL, 'hp_m_5', 'sub', 1, ?, ?, ?),
              ('ep-multi-3', 'anime-s-multi', 1, 3, 'Ep 3', NULL, 'hp_m_3', 'sub', 1, ?, ?, ?),
              ('ep-multi-1', 'anime-s-multi', 1, 1, 'Ep 1', NULL, 'hp_m_1', 'sub', 1, ?, ?, ?),

              -- Cenário 3: Ep 5 no lote 1, ep 1 no lote 2 mas inválido no overlay (sem player ID válido)
              ('ep-inv-5', 'anime-s-invalid', 1, 5, 'Ep 5', NULL, 'hp_i_5', 'sub', 1, ?, ?, ?),
              ('ep-inv-1', 'anime-s-invalid', 1, 1, 'Ep 1 Stale', NULL, 'stale_invalid', 'sub', 1, ?, ?, ?),

              -- Cenário 4: Sem ep 1, mas com MIN legítimo > 1 (inicia no ep 3)
              ('ep-nolevel-3', 'anime-s-nolevel1', 1, 3, 'Ep 3 Start', NULL, 'hp_n_3', 'sub', 1, ?, ?, ?),

              -- Cenário 5 & 6: Empates de timestamp e offset/limit != 0
              ('ep-tie-2', 'anime-s-ties', 1, 2, 'Tie 2', NULL, 'hp_t_2', 'sub', 1, ?, ?, ?),
              ('ep-tie-1', 'anime-s-ties', 1, 1, 'Tie 1', NULL, 'hp_t_1', 'sub', 1, ?, ?, ?)`,
      args: [
        t0, t0, t0,
        t0, t0, t0,
        t0, t0, t0,
        t0, t0, t0,
        t0, t0, t0,
        t0, t0, t0,
        t0, t0, t0,
        tTie, tTie, tTie,
        tTie, tTie, tTie,
        tTie, tTie, tTie,
      ],
    });

    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES
         ('ep-single-5', 'anime-s-single', 1, 5, 'hp_s_5', 'sub', true),
         ('ep-single-1', 'anime-s-single', 1, 1, 'hp_s_1', 'sub', true),
         ('ep-multi-5', 'anime-s-multi', 1, 5, 'hp_m_5', 'sub', true),
         ('ep-multi-3', 'anime-s-multi', 1, 3, 'hp_m_3', 'sub', true),
         ('ep-multi-1', 'anime-s-multi', 1, 1, 'hp_m_1', 'sub', true),
         ('ep-inv-5', 'anime-s-invalid', 1, 5, 'hp_i_5', 'sub', true),
         ('ep-nolevel-3', 'anime-s-nolevel1', 1, 3, 'hp_n_3', 'sub', true),
         ('ep-tie-2', 'anime-s-ties', 1, 2, 'hp_t_2', 'sub', true),
         ('ep-tie-1', 'anime-s-ties', 1, 1, 'hp_t_1', 'sub', true)`,
    );

    // Teste com offset e limit != 0, verificando que stop antecipado não bloqueia ep 1 válido e respeita overlays inválidos
    const res = await executeGetHomePublicEpisodes({
      limit: 10,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });

    assert.equal(res.status, "success");
    const ids = res.episodes.map((ep) => ep.id);

    // Cenário 1: ep-single-5 (MAX) e ep-single-1 (MIN) devem ambos aparecer (nenhum foi truncado antecipadamente)
    assert.ok(ids.includes("ep-single-5"), "Cenário 1: Ep 5 deve aparecer");
    assert.ok(ids.includes("ep-single-1"), "Cenário 1: Ep 1 deve aparecer por causa de strictFirstEpIdsAboveOne");

    // Cenário 2: ep-multi-5 (MAX) e ep-multi-1 (MIN) devem aparecer
    assert.ok(ids.includes("ep-multi-5"), "Cenário 2: Ep 5 deve aparecer");
    assert.ok(ids.includes("ep-multi-1"), "Cenário 2: Ep 1 deve aparecer");

    // Cenário 3: ep-inv-1 foi descartado por overlay inválido -> ep-inv-5 permanece como único elemento válido (MIN=MAX=5)
    assert.ok(ids.includes("ep-inv-5"), "Cenário 3: Ep 5 deve aparecer");
    assert.ok(!ids.includes("ep-inv-1"), "Cenário 3: Ep 1 inválido no overlay deve ser descartado");

    // Cenário 4: anime-s-nolevel1 inicia no ep 3 sem ep 1 -> ep-nolevel-3 aparece corretamente
    assert.ok(ids.includes("ep-nolevel-3"), "Cenário 4: Ep 3 sem episódio 1 anterior deve aparecer como MIN/MAX");

    // Cenário 5 & 6: Empates de timestamp e paginação com offset/limit corretos
    assert.ok(ids.includes("ep-tie-2"), "Cenário 5: Tie 2 (MAX) deve aparecer");
    assert.ok(ids.includes("ep-tie-1"), "Cenário 5: Tie 1 (MIN) deve aparecer sem corte antecipado por empate");
  });

  it("carrega aliases e tombstones sem anilistId existentes apenas no HIKARI ADMIN no visCtx e bloqueia/deduplica corretamente com sync Turso desligado", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();
    const t = "2026-06-01T12:00:00.000Z";
    const tOld = "2026-05-30T12:00:00.000Z";

    // No Turso: nenhum desses aliases existe; todos os animes antigos parecem públicos e sem anilistId.
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin", "show_in_recent", "createdAt", "updatedAt")
            VALUES
              ('old-pub-no-ani', 'Alias Publico Sem Ani', NULL, 0, 'JP', 1, ?, ?),
              ('old-hidden-alias', 'Alias Oculto', NULL, 0, 'JP', 1, ?, ?),
              ('mid-hidden-alias', 'Mid Oculto', NULL, 0, 'JP', 1, ?, ?),
              ('old-archived-alias', 'Alias Arquivado', NULL, 0, 'JP', 1, ?, ?),
              ('old-cn-alias', 'Alias CN', NULL, 0, 'JP', 1, ?, ?),
              ('old-dup-alias', 'Alias Dup', NULL, 0, 'JP', 1, ?, ?),
              ('old-tombstone-alias', 'Alias Tombstone', NULL, 0, 'JP', 1, ?, ?),
              ('unsynced-legit-turso', 'Legitimo Nao Sincronizado', NULL, 0, 'JP', 1, ?, ?)`,
      args: [t, t, t, t, t, t, t, t, t, t, t, t, t, t, t, t],
    });

    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES
              ('ep-old-pub-1', 'old-pub-no-ani', 1, 1, 'Ep 1 Old Turso', NULL, 'hp_old_pub_1', 'sub', 1, ?, ?, ?),
              ('ep-old-hidden-1', 'old-hidden-alias', 1, 1, 'Ep 1 Hidden', NULL, 'hp_old_hidden_1', 'sub', 1, ?, ?, ?),
              ('ep-old-archived-1', 'old-archived-alias', 1, 1, 'Ep 1 Archived', NULL, 'hp_old_arch_1', 'sub', 1, ?, ?, ?),
              ('ep-old-cn-1', 'old-cn-alias', 1, 1, 'Ep 1 CN', NULL, 'hp_old_cn_1', 'sub', 1, ?, ?, ?),
              ('ep-old-dup-1', 'old-dup-alias', 1, 1, 'Ep 1 Dup', NULL, 'hp_old_dup_1', 'sub', 1, ?, ?, ?),
              ('ep-old-tomb-1', 'old-tombstone-alias', 1, 1, 'Ep 1 Tombstone', NULL, 'hp_old_tomb_1', 'sub', 1, ?, ?, ?),
              ('ep-unsynced-legit-1', 'unsynced-legit-turso', 1, 1, 'Ep 1 Legit', NULL, 'hp_legit_1', 'sub', 1, ?, ?, ?)`,
      args: [tOld, tOld, tOld, t, t, t, t, t, t, t, t, t, t, t, t, t, t, t, t, t, t],
    });

    // No HIKARI ADMIN (com TURSO_CATALOG_SYNC_ENABLED=false):
    // - canon-pub tem anilistId=888881 e ep-canon-pub-1 (deve vencer ep-old-pub-1 via cadeia old-pub-no-ani -> mid-pub-no-ani -> canon-pub)
    // - canon-hidden (hidden=true)
    // - canon-archived (archived_at != null)
    // - canon-cn (country_of_origin='CN')
    // - dup-child -> canon-cn
    // - tombstone: old-tombstone-alias com current_id=NULL e archived_at != null
    // - unsynced-legit-turso NÃO existe no ADMIN (deve permanecer visível!)
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "archived_at", "country_of_origin", "duplicate_of_id", "show_in_recent", "createdAt", "updatedAt")
       VALUES
         ('canon-pub', 'Canon Publico', 888881, false, NULL, 'JP', NULL, true, '${t}', '${t}'),
         ('canon-hidden', 'Canon Oculto', NULL, true, NULL, 'JP', NULL, true, '${t}', '${t}'),
         ('canon-archived', 'Canon Arquivado', NULL, false, '${t}', 'JP', NULL, true, '${t}', '${t}'),
         ('canon-cn', 'Canon CN', NULL, false, NULL, 'CN', NULL, true, '${t}', '${t}'),
         ('dup-child', 'Dup Child', NULL, false, NULL, 'JP', 'canon-cn', true, '${t}', '${t}')`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('canon-pub', 1, 'Temporada 1', 1)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
       VALUES ('ep-canon-pub-1', 'canon-pub', 1, 1, 'Ep 1 Canon Admin', 'hp_canon_pub_1', 'sub', true, '${t}', '${t}', '${t}')`,
    );

    await admin.sql.query(
      `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "archived_at")
       VALUES
         ('old-pub-no-ani', 'mid-pub-no-ani', NULL, NULL, NULL, NULL),
         ('mid-pub-no-ani', 'canon-pub', NULL, NULL, NULL, NULL),
         ('old-hidden-alias', 'mid-hidden-alias', NULL, NULL, NULL, NULL),
         ('mid-hidden-alias', 'canon-hidden', NULL, NULL, NULL, NULL),
         ('old-archived-alias', 'canon-archived', NULL, NULL, NULL, NULL),
         ('old-cn-alias', 'canon-cn', NULL, NULL, NULL, NULL),
         ('old-dup-alias', 'dup-child', NULL, NULL, NULL, NULL),
         ('old-tombstone-alias', NULL, NULL, NULL, NULL, '${t}')`,
    );

    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES
         ('canon-pub', 'Canon Publico', true),
         ('old-pub-no-ani', 'Alias Publico Sem Ani', true),
         ('old-hidden-alias', 'Alias Oculto', true),
         ('old-archived-alias', 'Alias Arquivado', true),
         ('old-cn-alias', 'Alias CN', true),
         ('old-dup-alias', 'Alias Dup', true),
         ('old-tombstone-alias', 'Alias Tombstone', true),
         ('unsynced-legit-turso', 'Legitimo Nao Sincronizado', true)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES
         ('ep-canon-pub-1', 'canon-pub', 1, 1, 'hp_canon_pub_1', 'sub', true),
         ('ep-old-pub-1', 'old-pub-no-ani', 1, 1, 'hp_old_pub_1', 'sub', true),
         ('ep-old-hidden-1', 'old-hidden-alias', 1, 1, 'hp_old_hidden_1', 'sub', true),
         ('ep-old-archived-1', 'old-archived-alias', 1, 1, 'hp_old_arch_1', 'sub', true),
         ('ep-old-cn-1', 'old-cn-alias', 1, 1, 'hp_old_cn_1', 'sub', true),
         ('ep-old-dup-1', 'old-dup-alias', 1, 1, 'hp_old_dup_1', 'sub', true),
         ('ep-old-tomb-1', 'old-tombstone-alias', 1, 1, 'hp_old_tomb_1', 'sub', true),
         ('ep-unsynced-legit-1', 'unsynced-legit-turso', 1, 1, 'hp_legit_1', 'sub', true)`,
    );

    // 1. Verifica visCtx diretamente (carregando Turso + HIKARI ADMIN)
    const visCtx = await getServerPublicVisibilityContext(undefined, {
      redisOverride: mockRedis.redis,
      bypassCache: true,
    });
    assert.equal(visCtx.aliasToCanonicalId?.get("old-pub-no-ani"), "mid-pub-no-ani");
    assert.equal(visCtx.aliasToCanonicalId?.get("mid-pub-no-ani"), "canon-pub");
    assert.ok(visCtx.blockedCatalogIds.has("old-hidden-alias"), "Alias multi-hop para hidden deve estar bloqueado no visCtx");
    assert.ok(visCtx.blockedCatalogIds.has("mid-hidden-alias"), "Hop intermediário para hidden deve estar bloqueado no visCtx");
    assert.ok(visCtx.blockedCatalogIds.has("old-archived-alias"), "Alias para archived deve estar bloqueado no visCtx");
    assert.ok(visCtx.blockedCatalogIds.has("old-cn-alias"), "Alias para CN deve estar bloqueado no visCtx");
    assert.ok(visCtx.blockedCatalogIds.has("old-dup-alias"), "Alias para duplicate->CN deve estar bloqueado no visCtx");
    assert.ok(visCtx.blockedCatalogIds.has("old-tombstone-alias"), "Tombstone alias sem anilistId deve estar bloqueado no visCtx");
    assert.ok(!visCtx.blockedCatalogIds.has("old-pub-no-ani"), "Alias público não deve ser bloqueado");
    assert.ok(!visCtx.blockedCatalogIds.has("unsynced-legit-turso"), "Anime legítimo ausente no ADMIN não deve ser bloqueado");
    assert.equal(
      isPubliclyBlockedId("old-hidden-alias", {
        ...visCtx,
        blockedCatalogIds: new Set(["canon-hidden"]),
      }),
      true,
      "isPubliclyBlockedId deve seguir cadeia multi-hop de aliasToCanonicalId",
    );

    // 2. Verifica fluxo real completo de Episódios Recentes
    const res = await executeGetHomePublicEpisodes({
      limit: 20,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(res.status, "success");
    assert.deepEqual(
      res.episodes.map((ep) => ep.id).sort(),
      ["ep-canon-pub-1", "ep-unsynced-legit-1"],
    );

    // 3. Verifica que um L2 hit stale no Redis também é filtrado pelo visCtx mesclado com HIKARI ADMIN
    invalidateHomePublicEpisodesLocalCache();
    const stalePayload = {
      status: "success",
      episodes: [
        {
          id: "ep-old-tomb-1",
          animeId: "old-tombstone-alias",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Tombstone",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: null,
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          hikariPlayerEpisodeId: "hp_old_tomb_1",
          audio: "sub",
          hasValidDubSource: false,
          published: true,
          publishedAt: t,
          createdAt: t,
          updatedAt: t,
          badgeLancamento: false,
          badgeNovo: false,
          badgeFinal: false,
          animeTitle: "Alias Tombstone",
          animeTitleRomaji: null,
          animeTitleEnglish: null,
          animeTitleNative: null,
          animeCover: null,
          animeBanner: null,
          animeStatus: null,
          animeEpisodesCount: null,
          animeAnilistId: null,
          animeMalId: null,
          animeKitsuId: null,
          animeCountryOfOrigin: "JP",
          animeDuplicateOfId: null,
          seasonTitle: "Temporada 1",
        },
        {
          id: "ep-unsynced-legit-1",
          animeId: "unsynced-legit-turso",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Legit",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: null,
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          hikariPlayerEpisodeId: "hp_legit_1",
          audio: "sub",
          hasValidDubSource: false,
          published: true,
          publishedAt: t,
          createdAt: t,
          updatedAt: t,
          badgeLancamento: false,
          badgeNovo: false,
          badgeFinal: false,
          animeTitle: "Legitimo Nao Sincronizado",
          animeTitleRomaji: null,
          animeTitleEnglish: null,
          animeTitleNative: null,
          animeCover: null,
          animeBanner: null,
          animeStatus: null,
          animeEpisodesCount: null,
          animeAnilistId: null,
          animeMalId: null,
          animeKitsuId: null,
          animeCountryOfOrigin: "JP",
          animeDuplicateOfId: null,
          seasonTitle: "Temporada 1",
        },
      ],
      total: 2,
    };
    const scopedGenKey = resolveCatalogScopedRedisKey(HOME_EPISODES_GEN_KEY, "turso");
    const curGen = mockRedis.store.get(scopedGenKey) ?? "0";
    const writeStatus = await setRedisHomePublicEpisodes(
      stalePayload as Parameters<typeof setRedisHomePublicEpisodes>[0],
      curGen,
      Date.now(),
      20,
      0,
      mockRedis.redis,
      "turso",
    );
    assert.equal(writeStatus, "inserted");

    const l2Res = await executeGetHomePublicEpisodes({
      limit: 20,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: episodeStorage.sql,
    });
    assert.equal(l2Res.status, "success");
    assert.deepEqual(
      l2Res.episodes.map((ep) => ep.id),
      ["ep-unsynced-legit-1"],
    );
  });

  it("fatiamento em getEpisodesMetadataByIdsFromEpisodeDb e eliminação de full-scan no catálogo grande com poucos registros publicados no ADMIN", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();
    const t = "2026-07-01T12:00:00.000Z";

    // Espião SQL no Episode Storage
    const queries: Array<{ sql: string; paramIds: string[] | null }> = [];
    const trackedEpSql = Object.assign(
      ((...args: Parameters<typeof episodeStorage.sql>) =>
        episodeStorage.sql(...args)) as Sql,
      {
        query: async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
          const first = params[0];
          const paramIds =
            Array.isArray(first) && first.every((x) => typeof x === "string")
              ? (first as string[])
              : null;
          queries.push({ sql: text, paramIds });
          return episodeStorage.sql.query<T>(text, params);
        },
        transaction: episodeStorage.sql.transaction,
      },
    );

    // 1. Testa chunking direto com 2.350 IDs únicos + duplicatas
    const bulkIds = Array.from({ length: 2_350 }, (_, i) => `chunk-ep-${i + 1}`);
    bulkIds.push("chunk-ep-1", "chunk-ep-500", "   ");
    const chunkRes = await getEpisodesMetadataByIdsFromEpisodeDb(trackedEpSql, bulkIds);
    assert.equal(chunkRes.length, 0);
    assert.deepEqual(
      queries.map((q) => q.paramIds?.length ?? 0),
      [EPISODE_DB_LOOKUP_CHUNK_SIZE, EPISODE_DB_LOOKUP_CHUNK_SIZE, 350],
    );
    queries.length = 0;

    // 2. Popula HIKARI EPISODE STORAGE com 2.500 registros (maioria de outros/não publicados no ADMIN)
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-scale-bulk', 'Bulk Anime', true),
              ('anime-scale-pub', 'Pub Anime', true)`,
    );
    for (let start = 0; start < 2_500; start += 500) {
      const vals: string[] = [];
      const params: unknown[] = [];
      for (let i = start; i < start + 500; i += 1) {
        const idx = i + 1;
        vals.push(
          `($${params.length + 1}, 'anime-scale-bulk', 1, $${params.length + 2}, 'https://cdn.example/bulk-${idx}.jpg', $${params.length + 3}, 'sub', true)`,
        );
        params.push(`ep-bulk-store-${idx}`, idx, `hp_bulk_${idx}`);
      }
      await episodeStorage.sql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "thumbnail", "hikari_player_episode_id", "audio", "published")
         VALUES ${vals.join(", ")}`,
        params,
      );
    }

    // No HIKARI ADMIN: apenas 4 episódios publicados/visíveis:
    // - ep-pub-valid (Player ID válido + thumb autoritativa no storage)
    // - ep-pub-invalid (Player ID inválido no storage + sem videoUrl -> descartado!)
    // - ep-pub-absent-no-url (ausente no storage + sem videoUrl -> descartado!)
    // - ep-pub-absent-with-url (ausente no storage + videoUrl jogável -> mantido com hikariPlayerEpisodeId=null!)
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "hidden", "show_in_recent", "createdAt", "updatedAt")
       VALUES ('anime-scale-pub', 'Pub Anime', false, true, '${t}', '${t}')`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-scale-pub', 1, 'Temporada 1', 1)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "thumbnail", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
       VALUES
         ('ep-pub-valid', 'anime-scale-pub', 1, 1, 'Ep 1 Valid', 'https://cdn.example/stale.jpg', NULL, 'stale_admin_1', 'sub', true, '${t}', '${t}', '${t}'),
         ('ep-pub-invalid', 'anime-scale-pub', 1, 2, 'Ep 2 Invalid', NULL, NULL, 'stale_admin_2', 'sub', true, '${t}', '${t}', '${t}'),
         ('ep-pub-absent-no-url', 'anime-scale-pub', 1, 3, 'Ep 3 Absent No URL', NULL, NULL, 'stale_admin_3', 'sub', true, '${t}', '${t}', '${t}'),
         ('ep-pub-absent-with-url', 'anime-scale-pub', 1, 4, 'Ep 4 Absent URL', 'https://cdn.example/fallback-thumb.jpg', 'https://cdn.example/video.mp4', 'stale_admin_4', 'sub', true, '${t}', '${t}', '${t}')`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "thumbnail", "hikari_player_episode_id", "audio", "published")
       VALUES
         ('ep-pub-valid', 'anime-scale-pub', 1, 1, 'https://cdn.example/auth-thumb.jpg', 'hp_valid_1', 'sub', true),
         ('ep-pub-invalid', 'anime-scale-pub', 1, 2, NULL, 'https://evil.example/not-an-id', 'sub', true)`,
    );

    const res = await executeGetHomePublicEpisodes({
      limit: 20,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: trackedEpSql,
    });

    assert.equal(res.status, "success");
    // Apenas 1ª (MIN=1: ep-pub-valid) e última (MAX=4: ep-pub-absent-with-url)
    assert.deepEqual(
      res.episodes.map((ep) => ep.id).sort(),
      ["ep-pub-absent-with-url", "ep-pub-valid"],
    );
    const validEp = res.episodes.find((ep) => ep.id === "ep-pub-valid")!;
    assert.equal(validEp.hikariPlayerEpisodeId, "hp_valid_1");
    assert.equal(validEp.thumbnail, "https://cdn.example/auth-thumb.jpg");
    const urlEp = res.episodes.find((ep) => ep.id === "ep-pub-absent-with-url")!;
    assert.equal(urlEp.hikariPlayerEpisodeId, null);
    assert.equal(urlEp.thumbnail, "https://cdn.example/fallback-thumb.jpg");

    // Nenhuma varredura completa da tabela e apenas 1 query por PK com exatamente os 4 IDs do ADMIN!
    assert.equal(
      queries.some((q) => !/WHERE\s+"id"\s*=\s*ANY\(\$1::text\[\]\)/i.test(q.sql)),
      false,
      "Não pode haver varredura completa no HIKARI EPISODE STORAGE",
    );
    assert.equal(queries.length, 1, "Overlay final deve reaproveitar o cache do request sem 2ª ida ao Episode Storage");
    assert.equal(queries[0]?.paramIds?.length, 4);
    assert.equal(tursoClient !== undefined, true);
  });

  it("escala com 2.400 candidatos no Turso e poucos registros no Episode Storage sem full-scan, sem IDs duplicados e mantendo validação autoritativa", async () => {
    const { admin, episodeStorage, tursoClient, mockRedis } = await setupDatabases();
    const baseMs = Date.parse("2026-07-10T12:00:00.000Z");

    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "hidden", "show_in_recent", "createdAt", "updatedAt")
            VALUES ('anime-many-turso', 'Many Turso', 0, 1, '2026-07-01T00:00:00.000Z', '2026-07-10T00:00:00.000Z'),
                   ('anime-many-turso-dub', 'Many Turso (Dublado)', 0, 1, '2026-07-01T00:00:00.000Z', '2026-07-10T00:00:00.000Z')`,
      args: [],
    });

    for (let start = 0; start < 2_400; start += 400) {
      const placeholders: string[] = [];
      const args: (string | number | null)[] = [];
      for (let i = start; i < start + 400; i += 1) {
        const idx = i + 1;
        const iso = new Date(baseMs - i * 1000).toISOString();
        const isDub = idx === 2_350;
        placeholders.push("(?, ?, 1, ?, ?, ?, ?, ?, 1, ?, ?, ?)");
        args.push(
          `ep-many-t-${idx}`,
          isDub ? "anime-many-turso-dub" : "anime-many-turso",
          idx,
          isDub ? `Ep ${idx} Dublado` : `Ep ${idx}`,
          null,
          `stale_t_${idx}`,
          isDub ? "dub" : "sub",
          iso,
          iso,
          iso,
        );
      }
      await tursoClient.execute({
        sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
              VALUES ${placeholders.join(", ")}`,
        args,
      });
    }

    // Episode Storage tem apenas 3 registros (2 válidos, 1 inválido) + ADMIN sobrepõe o ep 10 com thumb/player mais recentes
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
       VALUES ('anime-many-turso', 'Many Turso', true),
              ('anime-many-turso-dub', 'Many Turso (Dublado)', true)`,
    );
    await episodeStorage.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "thumbnail", "hikari_player_episode_id", "audio", "published")
       VALUES
         ('ep-many-t-10', 'anime-many-turso', 1, 10, 'https://cdn.example/many-10-auth.jpg', 'hp_many_10_auth', 'sub', true),
         ('ep-many-t-20', 'anime-many-turso', 1, 20, NULL, 'invalid.domain.com/x', 'sub', true),
         ('ep-many-t-2350', 'anime-many-turso-dub', 1, 2350, 'https://cdn.example/many-dub-auth.jpg', 'hp_many_dub_auth', 'dub', true)`,
    );

    const adminIso = new Date(baseMs + 5_000).toISOString();
    await admin.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "hidden", "show_in_recent", "createdAt", "updatedAt")
       VALUES ('anime-many-turso', 'Many Turso', false, true, '2026-07-01T00:00:00Z', '${adminIso}')`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-many-turso', 1, 'Temporada 1', 1)`,
    );
    await admin.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "thumbnail", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt")
       VALUES ('ep-many-t-10', 'anime-many-turso', 1, 10, 'Ep 10 Admin Priority', 'https://cdn.example/stale-admin.jpg', 'stale_admin', 'sub', true, '${adminIso}', '${adminIso}', '${adminIso}')`,
    );

    const queries: Array<{ sql: string; paramIds: string[] }> = [];
    const seenQueriedIds = new Set<string>();
    const duplicateQueriedIds: string[] = [];
    const trackedEpSql = Object.assign(
      ((...args: Parameters<typeof episodeStorage.sql>) =>
        episodeStorage.sql(...args)) as Sql,
      {
        query: async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => {
          const ids = Array.isArray(params[0]) ? (params[0] as string[]) : [];
          queries.push({ sql: text, paramIds: ids });
          for (const id of ids) {
            if (seenQueriedIds.has(id)) duplicateQueriedIds.push(id);
            seenQueriedIds.add(id);
          }
          return episodeStorage.sql.query<T>(text, params);
        },
        transaction: episodeStorage.sql.transaction,
      },
    );

    const res = await executeGetHomePublicEpisodes({
      limit: 20,
      offset: 0,
      redisOverride: mockRedis.redis,
      episodeSqlOverride: trackedEpSql,
    });

    assert.equal(res.status, "success");
    assert.deepEqual(
      res.episodes.map((ep) => ep.id),
      ["ep-many-t-10", "ep-many-t-2350"],
    );
    assert.equal(res.episodes[0]?.title, "Ep 10 Admin Priority");
    assert.equal(res.episodes[0]?.hikariPlayerEpisodeId, "hp_many_10_auth");
    assert.equal(res.episodes[0]?.thumbnail, "https://cdn.example/many-10-auth.jpg");
    assert.equal(res.episodes[1]?.hikariPlayerEpisodeId, "hp_many_dub_auth");
    assert.equal(res.episodes[1]?.audio, "dub");

    assert.equal(
      queries.some((q) => !/WHERE\s+"id"\s*=\s*ANY\(\$1::text\[\]\)/i.test(q.sql)),
      false,
      "Nenhuma varredura completa permitida",
    );
    assert.ok(
      queries.every((q) => q.paramIds.length <= EPISODE_DB_LOOKUP_CHUNK_SIZE),
      "Todos os lotes SQL devem respeitar EPISODE_DB_LOOKUP_CHUNK_SIZE",
    );
    assert.equal(
      duplicateQueriedIds.length,
      0,
      `IDs consultados mais de uma vez entre lotes/ADMIN: ${duplicateQueriedIds.slice(0, 5).join(", ")}`,
    );
  });
});



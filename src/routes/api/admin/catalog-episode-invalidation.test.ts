import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Sql } from "@/lib/db";
import { setHikariAdminDatabaseTestAdapter } from "@/lib/hikari-admin-db.server";
import {
  handleDeleteCatalogEpisode,
  handlePostCatalogEpisode,
} from "@/routes/api/admin/catalog-episode";

const MOCK_REDIS_ORIGIN = "https://mock-upstash-invalidation.local";
const HOME_EPISODES_GEN_NEON = "hikari:home:episodes:gen:v3";
const HOME_EPISODES_GEN_TURSO = "hikari:home:episodes:gen:v3:src:turso";
const HOME_HERO_KEY_PREFIX = "hikari:home:hero";
const HOME_TRENDING_KEY_PREFIX = "hikari:home:trending";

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

interface RedisEvalCapture {
  keys: string[];
  allEvalKeySets: string[][];
}

function extractEvalKeys(body: unknown): string[] {
  if (!Array.isArray(body)) return [];
  const cmd = String(body[0] ?? "").toUpperCase();
  if (cmd === "EVAL") {
    const numKeys = Number(body[2] ?? 0);
    if (!Number.isFinite(numKeys) || numKeys <= 0) return [];
    return body.slice(3, 3 + numKeys).map(String);
  }
  if (cmd === "DEL") {
    return body.slice(1).map(String);
  }
  return [];
}

function countKeyOccurrences(capture: RedisEvalCapture, targetKey: string): number {
  return capture.keys.filter((k) => k === targetKey).length;
}

describe("catalog-episode — invalidação de cache nos retornos antecipados", () => {
  const prevFetch = globalThis.fetch;
  const prevRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const prevRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const prevTursoSync = process.env.TURSO_CATALOG_SYNC_ENABLED;
  const prevAdminDbEnabled = process.env.HIKARI_ADMIN_DB_ENABLED;

  let capture: RedisEvalCapture;
  let adminDb: { pg: PGlite; sql: Sql };
  let episodeDb: { pg: PGlite; sql: Sql };

  beforeEach(async () => {
    capture = { keys: [], allEvalKeySets: [] };
    process.env.UPSTASH_REDIS_REST_URL = MOCK_REDIS_ORIGIN;
    process.env.UPSTASH_REDIS_REST_TOKEN = "mock-token-for-test";
    process.env.TURSO_CATALOG_SYNC_ENABLED = "false";
    process.env.HIKARI_ADMIN_DB_ENABLED = "true";

    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(MOCK_REDIS_ORIGIN)) {
        const rawBody = typeof init?.body === "string" ? init.body : "";
        let parsed: unknown = [];
        try {
          parsed = rawBody ? JSON.parse(rawBody) : [];
        } catch {
          parsed = [];
        }
        if (url.endsWith("/pipeline") && Array.isArray(parsed)) {
          const results = parsed.map((entry) => {
            const keys = extractEvalKeys(entry);
            if (keys.length > 0) {
              capture.keys.push(...keys);
              capture.allEvalKeySets.push(keys);
            }
            return { result: 1 };
          });
          return new Response(JSON.stringify(results), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        const keys = extractEvalKeys(parsed);
        if (keys.length > 0) {
          capture.keys.push(...keys);
          capture.allEvalKeySets.push(keys);
        }
        return new Response(JSON.stringify({ result: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    };

    adminDb = await createAdminPGlite();
    episodeDb = await createEpisodeStoragePGlite();
    setHikariAdminDatabaseTestAdapter({ sql: adminDb.sql });
  });

  afterEach(async () => {
    setHikariAdminDatabaseTestAdapter(null);
    globalThis.fetch = prevFetch;
    if (prevRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = prevRedisUrl;
    if (prevRedisToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = prevRedisToken;
    if (prevTursoSync === undefined) delete process.env.TURSO_CATALOG_SYNC_ENABLED;
    else process.env.TURSO_CATALOG_SYNC_ENABLED = prevTursoSync;
    if (prevAdminDbEnabled === undefined) delete process.env.HIKARI_ADMIN_DB_ENABLED;
    else process.env.HIKARI_ADMIN_DB_ENABLED = prevAdminDbEnabled;
    await adminDb.pg.close();
    await episodeDb.pg.close();
  });

  it("POST com escrita confirmada no Episode Storage e falha no ADMIN invalida home_episodes nos escopos Neon e Turso sem duplicar hero/trending", async () => {
    const res = await handlePostCatalogEpisode(
      {
        request: new Request("https://hikari.local/api/admin/catalog-episode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "ep-post-partial-1",
            animeId: "anime-post-partial",
            animeTitle: "Anime Partial POST",
            seasonNumber: 1,
            number: 1,
            hikariPlayerEpisodeId: "hp_post_partial_1",
            published: false,
          }),
        }),
      },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-test",
        getSql: async () => adminDb.sql,
        withEpisodeTransaction: (fn) => episodeDb.sql.transaction(fn),
        withTransaction: async () => {
          throw new Error("HIKARI_ADMIN_TX_DOWN");
        },
        triggerTursoSync: async () => ({ skipped: true } as never),
      },
    );

    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.episodeDbConfirmed, true);
    assert.equal(body.coreConfirmed, false);
    assert.equal(body.coreUnavailable, true);
    assert.equal(body.episodeId, "ep-post-partial-1");
    assert.equal(body.hikariPlayerEpisodeId, "hp_post_partial_1");

    const epRows = await episodeDb.sql.query<{ id: string }>(
      `SELECT "id" FROM "catalog_episode" WHERE "id" = $1`,
      ["ep-post-partial-1"],
    );
    assert.equal(epRows.length, 1);

    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_NEON), 1);
    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_TURSO), 1);
    assert.equal(
      capture.keys.some((k) => k.startsWith(HOME_HERO_KEY_PREFIX) || k.startsWith(HOME_TRENDING_KEY_PREFIX)),
      false,
    );
  });

  it("DELETE com exclusão confirmada no Episode Storage e falha no ADMIN invalida home_episodes nos escopos Neon e Turso", async () => {
    await episodeDb.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title") VALUES ('anime-del-partial', 'Anime Partial DEL')`,
    );
    await episodeDb.sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "hikari_player_episode_id", "audio", "published")
       VALUES ('ep-del-partial-1', 'anime-del-partial', 1, 1, 'hp_del_partial_1', 'sub', true)`,
    );

    const res = await handleDeleteCatalogEpisode(
      {
        request: new Request("https://hikari.local/api/admin/catalog-episode", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "ep-del-partial-1",
            animeId: "anime-del-partial",
            seasonNumber: 1,
            number: 1,
            audio: "sub",
          }),
        }),
      },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-test",
        getSql: async () => adminDb.sql,
        withEpisodeTransaction: (fn) => episodeDb.sql.transaction(fn),
        withTransaction: async () => {
          throw new Error("HIKARI_ADMIN_TX_DOWN");
        },
        triggerTursoSync: async () => ({ skipped: true } as never),
      },
    );

    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.episodeDbConfirmed, true);
    assert.equal(body.coreConfirmed, false);
    assert.equal(body.deletedId, "ep-del-partial-1");
    assert.equal(body.found, true);

    const epRows = await episodeDb.sql.query<{ id: string }>(
      `SELECT "id" FROM "catalog_episode" WHERE "id" = $1`,
      ["ep-del-partial-1"],
    );
    assert.equal(epRows.length, 0);

    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_NEON), 1);
    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_TURSO), 1);
  });

  it("caminhos sem escrita ou exclusão confirmada no Episode Storage não fazem invalidação indevida", async () => {
    // 1. POST com falha na transação do Episode Storage (nenhuma escrita confirmada)
    const postRes = await handlePostCatalogEpisode(
      {
        request: new Request("https://hikari.local/api/admin/catalog-episode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "ep-post-fail-epdb",
            animeId: "anime-fail-epdb",
            animeTitle: "Anime Fail EpDb",
            seasonNumber: 1,
            number: 1,
            hikariPlayerEpisodeId: "hp_fail_epdb_1",
            published: false,
          }),
        }),
      },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-test",
        getSql: async () => adminDb.sql,
        withEpisodeTransaction: async () => {
          throw new Error("EPISODE_STORAGE_DOWN");
        },
        triggerTursoSync: async () => ({ skipped: true } as never),
      },
    );
    assert.equal(postRes.status, 500);
    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_NEON), 0);
    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_TURSO), 0);

    // 2. DELETE onde o registro não existe no Episode Storage (episodeDbDeleted = null) e ADMIN falha
    const delRes = await handleDeleteCatalogEpisode(
      {
        request: new Request("https://hikari.local/api/admin/catalog-episode", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "ep-del-missing",
            animeId: "anime-del-missing",
          }),
        }),
      },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-test",
        getSql: async () => adminDb.sql,
        withEpisodeTransaction: (fn) => episodeDb.sql.transaction(fn),
        withTransaction: async () => {
          throw new Error("HIKARI_ADMIN_TX_DOWN");
        },
        triggerTursoSync: async () => ({ skipped: true } as never),
      },
    );
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as Record<string, unknown>;
    assert.equal(delBody.ok, true);
    assert.equal(delBody.coreConfirmed, false);
    assert.equal(delBody.found, false);
    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_NEON), 0);
    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_TURSO), 0);
  });

  it("caminhos normais de POST e DELETE não duplicam chamadas de invalidateHomePublicEpisodesCacheAsync", async () => {
    await adminDb.sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "hidden", "show_in_recent")
       VALUES ('anime-normal-1', 'Anime Normal', false, true)`,
    );
    await adminDb.sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-normal-1', 1, 'Temporada 1', 1)`,
    );

    const postRes = await handlePostCatalogEpisode(
      {
        request: new Request("https://hikari.local/api/admin/catalog-episode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "ep-normal-1",
            animeId: "anime-normal-1",
            animeTitle: "Anime Normal",
            seasonNumber: 1,
            number: 1,
            hikariPlayerEpisodeId: "hp_normal_1",
            audio: "sub",
            published: true,
          }),
        }),
      },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-test",
        getSql: async () => adminDb.sql,
        withEpisodeTransaction: (fn) => episodeDb.sql.transaction(fn),
        withTransaction: (fn) => adminDb.sql.transaction(fn),
        triggerTursoSync: async () => ({ skipped: true } as never),
      },
    );
    assert.equal(postRes.status, 200);
    const postBody = (await postRes.json()) as Record<string, unknown>;
    assert.equal(postBody.ok, true);
    assert.equal(postBody.coreConfirmed, true);

    // No POST normal, invalidateHomePublicEpisodesCacheAsync roda exatamente 1x (turso=1;
    // neon=2 devido à chamada pré-existente e não alterada dentro de invalidateServerCatalogCachesAsync).
    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_TURSO), 1);
    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_NEON), 2);

    capture = { keys: [], allEvalKeySets: [] };

    const delRes = await handleDeleteCatalogEpisode(
      {
        request: new Request("https://hikari.local/api/admin/catalog-episode", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "ep-normal-1",
            animeId: "anime-normal-1",
            seasonNumber: 1,
            number: 1,
            audio: "sub",
          }),
        }),
      },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-test",
        getSql: async () => adminDb.sql,
        withEpisodeTransaction: (fn) => episodeDb.sql.transaction(fn),
        withTransaction: (fn) => adminDb.sql.transaction(fn),
        deleteSources: async () => {},
        triggerTursoSync: async () => ({ skipped: true } as never),
      },
    );
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as Record<string, unknown>;
    assert.equal(delBody.ok, true);
    assert.equal(delBody.coreConfirmed, true);
    assert.equal(delBody.found, true);

    // No DELETE normal, invalidateHomePublicEpisodesCacheAsync também roda exatamente 1x
    // (turso=1; neon=2 devido à chamada pré-existente dentro de invalidateServerCatalogCachesAsync).
    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_TURSO), 1);
    assert.equal(countKeyOccurrences(capture, HOME_EPISODES_GEN_NEON), 2);
  });
});

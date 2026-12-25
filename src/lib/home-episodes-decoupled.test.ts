import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import {
  executeGetHomePublicEpisodes,
  invalidateHomePublicEpisodesLocalCache,
} from "@/lib/home-episodes";
import { resolvePublicRecentEpisodes } from "@/lib/published-episodes";
import { invalidatePublicVisibilityCache } from "@/lib/public-visibility-server";
import { resetTursoCatalogReadinessCacheForTests } from "@/lib/turso-catalog-config";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";
import {
  getTursoCatalogClient,
  resetTursoCatalogClientForTests,
} from "@/lib/turso-catalog";

function createPgliteSql(pg: PGlite): Sql {
  const run = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    const res = await pg.query(text, params);
    return res.rows as T[];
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
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return sql;
}

function installGlobalTursoClient(client: Client | null): void {
  const store = globalThis as unknown as {
    __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
  };
  if (!client) {
    delete store.__hikariTursoCatalogClientEntry__;
    return;
  }
  getTursoCatalogClient();
  assert.ok(store.__hikariTursoCatalogClientEntry__);
  store.__hikariTursoCatalogClientEntry__.client = client;
}

async function createSeededTursoClient(): Promise<Client> {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  await ensureTursoCatalogSchema({ clientOverride: client });

  await client.batch(
    [
      {
        sql: `INSERT INTO "catalog_anime" (
                "id", "title", "titleRomaji", "titleEnglish", "titleNative",
                "cover", "banner", "status", "episodesCount",
                "anilistId", "malId", "kitsuId", "country_of_origin",
                "hidden", "archived_at", "createdAt", "updatedAt"
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
        args: [
          "anime-frieren",
          "Sousou no Frieren",
          "Sousou no Frieren",
          "Frieren: Beyond Journey's End",
          "葬送のフリーレン",
          "https://cdn.example.com/covers/frieren.jpg",
          "https://cdn.example.com/banners/frieren.jpg",
          "FINISHED",
          28,
          154587,
          52991,
          46474,
          "JP",
          "2026-12-01T00:00:00.000Z",
          "2026-12-20T00:00:00.000Z",
        ],
      },
      {
        sql: `INSERT INTO "catalog_anime" (
                "id", "title", "titleRomaji", "titleEnglish", "titleNative",
                "cover", "banner", "status", "episodesCount",
                "anilistId", "malId", "kitsuId", "country_of_origin",
                "hidden", "archived_at", "createdAt", "updatedAt"
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
        args: [
          "anime-dandadan",
          "Dandadan",
          "Dandadan",
          "DAN DA DAN",
          "ダンダダン",
          "https://cdn.example.com/covers/dandadan.jpg",
          "https://cdn.example.com/banners/dandadan.jpg",
          "RELEASING",
          12,
          171018,
          57334,
          48157,
          "JP",
          "2026-12-02T00:00:00.000Z",
          "2026-12-21T00:00:00.000Z",
        ],
      },
      {
        sql: `INSERT INTO "catalog_anime" (
                "id", "title", "titleRomaji", "titleEnglish", "titleNative",
                "cover", "banner", "status", "episodesCount",
                "anilistId", "country_of_origin", "hidden", "archived_at",
                "createdAt", "updatedAt"
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
        args: [
          "anime-donghua",
          "Donghua Bloqueado",
          "Donghua Bloqueado",
          null,
          null,
          "https://cdn.example.com/covers/cn.jpg",
          "https://cdn.example.com/banners/cn.jpg",
          "RELEASING",
          12,
          999001,
          "CN",
          "2026-12-02T00:00:00.000Z",
          "2026-12-21T00:00:00.000Z",
        ],
      },
      {
        sql: `INSERT INTO "catalog_anime" (
                "id", "title", "cover", "banner", "country_of_origin",
                "hidden", "archived_at", "createdAt", "updatedAt"
              ) VALUES ('anime-hidden', 'Anime Oculto', 'https://cdn.example.com/covers/hidden.jpg', NULL, 'JP', 1, NULL, '2026-12-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
        args: [],
      },
      {
        sql: `INSERT INTO "catalog_anime" (
                "id", "title", "cover", "banner", "country_of_origin",
                "hidden", "archived_at", "createdAt", "updatedAt"
              ) VALUES ('anime-archived', 'Anime Arquivado', 'https://cdn.example.com/covers/arch.jpg', NULL, 'JP', 0, '2026-12-10T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
        args: [],
      },
      {
        sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id")
              VALUES (?, ?, ?)`,
        args: ["alias-dandadan-old", "anime-dandadan", 171018],
      },
      // Episódio presente SOMENTE no catalog_episode do Turso: NÃO deve aparecer.
      {
        sql: `INSERT INTO "catalog_episode" (
                "id", "animeId", "seasonNumber", "number", "title",
                "thumbnail", "duration", "videoUrl", "hikari_player_episode_id",
                "audio", "published", "publishedAt", "createdAt", "updatedAt",
                "badge_lancamento", "badge_novo", "badge_final"
              ) VALUES (?, ?, 1, 9, ?, ?, ?, ?, ?, 'sub', 1, ?, ?, ?, 1, 0, 0)`,
        args: [
          "ep-turso-only-should-not-appear",
          "anime-frieren",
          "Somente no Turso",
          "https://turso.example.com/thumbs/turso-only.jpg",
          "24:00",
          "https://cdn.example.com/frieren/9.m3u8",
          "hp_turso_only_f9",
          "2026-12-25T12:00:00.000Z",
          "2026-12-25T12:00:00.000Z",
          "2026-12-25T12:00:00.000Z",
        ],
      },
    ],
    "write",
  );

  return client;
}

async function createEpisodeStoragePg(): Promise<{ pg: PGlite; sql: Sql }> {
  const pg = new PGlite();
  await pg.waitReady;
  await pg.exec(`
    CREATE TABLE "catalog_anime" (
      "id" text PRIMARY KEY,
      "title" text NOT NULL,
      "show_in_recent" boolean NOT NULL DEFAULT true,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE "catalog_episode" (
      "id" text PRIMARY KEY,
      "animeId" text NOT NULL REFERENCES "catalog_anime"("id") ON DELETE CASCADE,
      "seasonNumber" integer NOT NULL DEFAULT 1,
      "number" integer NOT NULL,
      "audio" text,
      "hikari_player_episode_id" text,
      "thumbnail" text,
      "published" boolean NOT NULL DEFAULT false,
      "publishedAt" timestamptz,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "catalog_episode_audio_check"
        CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub'))
    );
    CREATE UNIQUE INDEX "catalog_episode_anime_season_number_audio_key"
      ON "catalog_episode" ("animeId", "seasonNumber", "number", (COALESCE("audio", '')));
  `);
  return { pg, sql: createPgliteSql(pg) };
}

async function createCore2Pg(): Promise<{ pg: PGlite; sql: Sql }> {
  const pg = new PGlite();
  await pg.waitReady;
  await pg.exec(`
    CREATE TABLE "catalog_episode" (
      "id" text PRIMARY KEY,
      "animeId" text NOT NULL,
      "seasonNumber" integer NOT NULL DEFAULT 1,
      "number" integer NOT NULL,
      "audio" text,
      "hikari_player_episode_id" text,
      "thumbnail" text,
      "published" boolean NOT NULL DEFAULT true,
      "publishedAt" timestamptz,
      "sync_source" text,
      "synced_at" timestamptz,
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    );
  `);
  return { pg, sql: createPgliteSql(pg) };
}

describe("CORREÇÃO 1 — Episódios Recentes desacoplado do Neon CORE antigo", () => {
  const savedEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    HIKARI_CATALOG_READ_SOURCE: process.env.HIKARI_CATALOG_READ_SOURCE,
    TURSO_CATALOG_DATABASE_URL: process.env.TURSO_CATALOG_DATABASE_URL,
    TURSO_CATALOG_AUTH_TOKEN: process.env.TURSO_CATALOG_AUTH_TOKEN,
    HIKARI_EPISODE_DATABASE_URL: process.env.HIKARI_EPISODE_DATABASE_URL,
  };

  beforeEach(() => {
    delete process.env.DATABASE_URL;
    process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
    process.env.TURSO_CATALOG_DATABASE_URL = "https://test-turso.local";
    process.env.TURSO_CATALOG_AUTH_TOKEN = "test-token";
    delete process.env.HIKARI_EPISODE_DATABASE_URL;
    invalidateHomePublicEpisodesLocalCache();
    invalidatePublicVisibilityCache();
    resetTursoCatalogReadinessCacheForTests();
    resetTursoCatalogClientForTests();
    installGlobalTursoClient(null);
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    invalidateHomePublicEpisodesLocalCache();
    invalidatePublicVisibilityCache();
    resetTursoCatalogReadinessCacheForTests();
    resetTursoCatalogClientForTests();
    installGlobalTursoClient(null);
  });

  it("1 e 2. Episode Storage é a fonte principal (ignora catalog_episode do Turso) e enriquece metadados/aliases via Turso Catalog", async () => {
    const turso = await createSeededTursoClient();
    const { pg: epPg, sql: epSql } = await createEpisodeStoragePg();
    try {
      await epSql.query(
        `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
         VALUES ('anime-frieren', 'Frieren Stub', true),
                ('alias-dandadan-old', 'Dandadan Stub', true),
                ('anime-donghua', 'Donghua Stub', true),
                ('anime-hidden', 'Oculto Stub', true),
                ('anime-archived', 'Arquivado Stub', true),
                ('anime-inexistente', 'Sem Metadado Stub', true);`,
      );
      await epSql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail", "published", "publishedAt", "createdAt", "updatedAt")
         VALUES
           ('ep-frieren-1', 'anime-frieren', 1, 1, 'sub', 'hp_episode_db_f1', 'https://epdb.example.com/thumbs/frieren-auth.jpg', true, '2026-12-20T12:00:00.000Z', '2026-12-20T12:00:00.000Z', '2026-12-22T12:00:00.000Z'),
           ('ep-dandadan-1', 'alias-dandadan-old', 1, 1, 'sub', 'hp_dandadan_1', 'https://epdb.example.com/thumbs/ddd-1.jpg', true, '2026-12-21T10:00:00.000Z', '2026-12-21T10:00:00.000Z', '2026-12-21T10:00:00.000Z'),
           ('ep-dandadan-2', 'alias-dandadan-old', 1, 2, 'sub', 'hp_dandadan_2', 'https://epdb.example.com/thumbs/ddd-2.jpg', true, '2026-12-22T10:00:00.000Z', '2026-12-22T10:00:00.000Z', '2026-12-22T10:00:00.000Z'),
           ('ep-dandadan-3', 'alias-dandadan-old', 1, 3, 'sub', 'hp_dandadan_3', 'https://epdb.example.com/thumbs/ddd-3.jpg', true, '2026-12-23T10:00:00.000Z', '2026-12-23T10:00:00.000Z', '2026-12-23T10:00:00.000Z'),
           ('ep-dandadan-draft', 'alias-dandadan-old', 1, 4, 'sub', 'hp_dandadan_draft', NULL, false, NULL, '2026-12-24T10:00:00.000Z', '2026-12-24T10:00:00.000Z'),
           ('ep-cn-1', 'anime-donghua', 1, 1, 'sub', 'hp_cn_1', NULL, true, '2026-12-24T11:00:00.000Z', '2026-12-24T11:00:00.000Z', '2026-12-24T11:00:00.000Z'),
           ('ep-hidden-1', 'anime-hidden', 1, 1, 'sub', 'hp_hidden_1', NULL, true, '2026-12-24T11:10:00.000Z', '2026-12-24T11:10:00.000Z', '2026-12-24T11:10:00.000Z'),
           ('ep-archived-1', 'anime-archived', 1, 1, 'sub', 'hp_archived_1', NULL, true, '2026-12-24T11:20:00.000Z', '2026-12-24T11:20:00.000Z', '2026-12-24T11:20:00.000Z'),
           ('ep-orphan-1', 'anime-inexistente', 1, 1, 'sub', 'hp_orphan_1', NULL, true, '2026-12-24T12:00:00.000Z', '2026-12-24T12:00:00.000Z', '2026-12-24T12:00:00.000Z');`,
      );

      // Intercepta queries do Turso para confirmar que catalog_episode nunca é consultada.
      const tursoSqlSeen: string[] = [];
      const wrappedTurso = {
        execute: async (stmt: unknown) => {
          const sqlText =
            typeof stmt === "string"
              ? stmt
              : ((stmt as { sql?: string })?.sql ?? "");
          tursoSqlSeen.push(sqlText);
          return turso.execute(stmt as Parameters<Client["execute"]>[0]);
        },
        batch: (...args: Parameters<Client["batch"]>) => turso.batch(...args),
        close: () => turso.close(),
      } as unknown as Client;

      installGlobalTursoClient(wrappedTurso);
      const res = await executeGetHomePublicEpisodes({
        limit: 33,
        offset: 0,
        episodeSqlOverride: epSql,
        tursoClientOverride: wrappedTurso,
        redisOverride: null,
      });

      assert.equal(res.status, "success");
      // Episódio presente somente no Turso NÃO pode aparecer
      assert.equal(
        res.episodes.some((e) => e.id === "ep-turso-only-should-not-appear"),
        false,
      );
      // Nenhuma query em catalog_episode do Turso deve ser executada
      assert.equal(
        tursoSqlSeen.some((q) => /FROM\s+["']?catalog_episode["']?/i.test(q)),
        false,
      );

      const frieren = res.episodes.find((e) => e.id === "ep-frieren-1");
      assert.ok(frieren);
      assert.equal(frieren.hikariPlayerEpisodeId, "hp_episode_db_f1");
      assert.equal(
        frieren.thumbnail,
        "https://epdb.example.com/thumbs/frieren-auth.jpg",
      );
      assert.equal(frieren.animeTitle, "Sousou no Frieren");
      assert.equal(frieren.animeCover, "https://cdn.example.com/covers/frieren.jpg");
      assert.equal(frieren.animeBanner, "https://cdn.example.com/banners/frieren.jpg");

      const ddd = res.episodes.filter((e) => e.animeId === "anime-dandadan");
      assert.deepEqual(
        ddd.map((e) => e.number).sort((a, b) => a - b),
        [1, 3],
      );
      assert.equal(ddd[0]!.animeTitle, "Dandadan");
      assert.equal(ddd[0]!.animeCover, "https://cdn.example.com/covers/dandadan.jpg");
      assert.equal(ddd[0]!.animeBanner, "https://cdn.example.com/banners/dandadan.jpg");
      assert.equal(res.episodes.some((e) => e.id === "ep-dandadan-draft"), false);
      assert.equal(res.episodes.some((e) => e.animeId === "anime-donghua"), false);
      assert.equal(res.episodes.some((e) => e.animeId === "anime-hidden"), false);
      assert.equal(res.episodes.some((e) => e.animeId === "anime-archived"), false);
      assert.equal(res.episodes.some((e) => e.animeId === "anime-inexistente"), false);

      assert.deepEqual(
        res.episodes.map((e) => e.id),
        ["ep-dandadan-3", "ep-dandadan-1", "ep-frieren-1"],
      );

      const homeView = resolvePublicRecentEpisodes(res, []);
      assert.equal(homeView.length, 3);
      assert.equal(homeView[0]!.animeTitle, "Dandadan");
      assert.equal(homeView[0]!.animeCover, "https://cdn.example.com/covers/dandadan.jpg");
      assert.equal(homeView[0]!.animeBanner, "https://cdn.example.com/banners/dandadan.jpg");
    } finally {
      await epPg.close();
      turso.close();
    }
  });

  it("3. Episode Storage vazio retorna empty mesmo quando Turso possui episódios em catalog_episode", async () => {
    const turso = await createSeededTursoClient();
    const { pg: epPg, sql: epSql } = await createEpisodeStoragePg();
    try {
      installGlobalTursoClient(turso);
      const res = await executeGetHomePublicEpisodes({
        limit: 10,
        episodeSqlOverride: epSql,
        tursoClientOverride: turso,
        redisOverride: null,
      });
      assert.equal(res.status, "empty");
      assert.equal(res.episodes.length, 0);
      assert.equal(res.total, 0);
    } finally {
      await epPg.close();
      turso.close();
    }
  });

  it("4. Hidratação opcional pelo CORE 2 preenche campos ausentes de episódio publicado no Episode Storage sem Neon CORE", async () => {
    const turso = await createSeededTursoClient();
    const { pg: epPg, sql: epSql } = await createEpisodeStoragePg();
    const { pg: c2Pg, sql: c2Sql } = await createCore2Pg();
    try {
      await epSql.query(
        `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
         VALUES ('anime-dandadan', 'Dandadan Stub', true);`,
      );
      await epSql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail", "published", "createdAt", "updatedAt")
         VALUES ('ep-dandadan-c2', 'anime-dandadan', 1, 1, 'sub', NULL, NULL, true, '2026-12-24T12:00:00.000Z', '2026-12-24T12:00:00.000Z');`,
      );
      await c2Sql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail", "published")
         VALUES ('ep-dandadan-c2', 'anime-dandadan', 1, 1, 'sub', 'hp_from_core2', 'https://core2.example.com/ddd-1.jpg', true);`,
      );

      installGlobalTursoClient(turso);
      const res = await executeGetHomePublicEpisodes({
        limit: 10,
        episodeSqlOverride: epSql,
        core2SqlOverride: c2Sql,
        tursoClientOverride: turso,
        redisOverride: null,
      });

      assert.equal(res.status, "success");
      const ep = res.episodes.find((e) => e.id === "ep-dandadan-c2");
      assert.ok(ep);
      assert.equal(ep.hikariPlayerEpisodeId, "hp_from_core2");
      assert.equal(ep.thumbnail, "https://core2.example.com/ddd-1.jpg");
      assert.equal(ep.animeTitle, "Dandadan");
      assert.equal(ep.animeCover, "https://cdn.example.com/covers/dandadan.jpg");
    } finally {
      await c2Pg.close();
      await epPg.close();
      turso.close();
    }
  });

  it("7. Respeita show_in_recent = true vs show_in_recent = false no Episode Storage e no Turso Catalog", async () => {
    const turso = await createClient({ url: ":memory:" }) as unknown as Client;
    await ensureTursoCatalogSchema({ clientOverride: turso });
    const { pg: epPg, sql: epSql } = await createEpisodeStoragePg();
    try {
      await turso.batch([
        {
          sql: `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent", "createdAt", "updatedAt") VALUES ('anime-recent-on', 'Recente ON', 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
          args: [],
        },
        {
          sql: `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent", "createdAt", "updatedAt") VALUES ('anime-recent-off-both', 'Recente OFF Both', 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
          args: [],
        },
        {
          sql: `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent", "createdAt", "updatedAt") VALUES ('anime-recent-off-ep', 'Recente OFF EpDb', 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
          args: [],
        },
        {
          sql: `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent", "createdAt", "updatedAt") VALUES ('anime-recent-off-turso', 'Recente OFF Turso', 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
          args: [],
        },
      ], "write");

      await epSql.query(
        `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
         VALUES ('anime-recent-on', 'ON', true),
                ('anime-recent-off-both', 'OFF Both', false),
                ('anime-recent-off-ep', 'OFF EpDb', false),
                ('anime-recent-off-turso', 'OFF Turso', true);`,
      );
      await epSql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail", "published", "publishedAt", "createdAt", "updatedAt")
         VALUES
           ('ep-on-1', 'anime-recent-on', 1, 1, 'sub', 'hp_on_1', NULL, true, '2026-12-24T12:00:00.000Z', '2026-12-24T12:00:00.000Z', '2026-12-24T12:00:00.000Z'),
           ('ep-off-both-1', 'anime-recent-off-both', 1, 1, 'sub', 'hp_off_b', NULL, true, '2026-12-24T13:00:00.000Z', '2026-12-24T13:00:00.000Z', '2026-12-24T13:00:00.000Z'),
           ('ep-off-ep-1', 'anime-recent-off-ep', 1, 1, 'sub', 'hp_off_e', NULL, true, '2026-12-24T14:00:00.000Z', '2026-12-24T14:00:00.000Z', '2026-12-24T14:00:00.000Z'),
           ('ep-off-turso-1', 'anime-recent-off-turso', 1, 1, 'sub', 'hp_off_t', NULL, true, '2026-12-24T15:00:00.000Z', '2026-12-24T15:00:00.000Z', '2026-12-24T15:00:00.000Z');`,
      );

      installGlobalTursoClient(turso);
      const res = await executeGetHomePublicEpisodes({
        limit: 10,
        episodeSqlOverride: epSql,
        tursoClientOverride: turso,
        redisOverride: null,
      });

      assert.equal(res.status, "success");
      assert.equal(res.episodes.length, 1);
      assert.equal(res.episodes[0]!.id, "ep-on-1");
      assert.equal(res.episodes[0]!.animeId, "anime-recent-on");
    } finally {
      await epPg.close();
      turso.close();
    }
  });

  it("8. Preserva ordenação por publishedAt (ou createdAt se publishedAt não existir): atualizar updatedAt não sobe episódio antigo", async () => {
    const turso = await createClient({ url: ":memory:" }) as unknown as Client;
    await ensureTursoCatalogSchema({ clientOverride: turso });
    const { pg: epPg, sql: epSql } = await createEpisodeStoragePg();
    const minPg = new PGlite();
    await minPg.waitReady;
    await minPg.exec(`
      CREATE TABLE "catalog_anime" (
        "id" text PRIMARY KEY,
        "title" text NOT NULL,
        "show_in_recent" boolean NOT NULL DEFAULT true,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE "catalog_episode" (
        "id" text PRIMARY KEY,
        "animeId" text NOT NULL REFERENCES "catalog_anime"("id") ON DELETE CASCADE,
        "seasonNumber" integer NOT NULL DEFAULT 1,
        "number" integer NOT NULL,
        "audio" text,
        "hikari_player_episode_id" text,
        "thumbnail" text,
        "published" boolean NOT NULL DEFAULT false,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      );
    `);
    const minEpSql = createPgliteSql(minPg);
    try {
      await turso.batch([
        {
          sql: `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent", "createdAt", "updatedAt") VALUES ('anime-ord', 'Anime Ord', 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
          args: [],
        },
      ], "write");

      await epSql.query(
        `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
         VALUES ('anime-ord', 'Ord', true);`,
      );
      await epSql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail", "published", "publishedAt", "createdAt", "updatedAt")
         VALUES
           ('ep-old-updated', 'anime-ord', 1, 1, 'sub', 'hp_old', NULL, true, '2026-12-20T10:00:00.000Z', '2026-12-20T10:00:00.000Z', '2026-12-25T12:00:00.000Z'),
           ('ep-new-pub', 'anime-ord', 1, 2, 'sub', 'hp_new', NULL, true, '2026-12-24T10:00:00.000Z', '2026-12-24T10:00:00.000Z', '2026-12-24T10:00:00.000Z');`,
      );

      installGlobalTursoClient(turso);
      const res = await executeGetHomePublicEpisodes({
        limit: 10,
        episodeSqlOverride: epSql,
        tursoClientOverride: turso,
        redisOverride: null,
      });

      assert.equal(res.status, "success");
      assert.equal(res.episodes.length, 2);
      assert.equal(res.episodes[0]!.id, "ep-new-pub");
      assert.equal(res.episodes[1]!.id, "ep-old-updated");

      // Verifica fallback quando a coluna publishedAt não existe no Episode Storage (schema mínimo)
      await minEpSql.query(
        `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
         VALUES ('anime-ord', 'Ord', true);`,
      );
      await minEpSql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail", "published", "createdAt", "updatedAt")
         VALUES
           ('ep-min-old', 'anime-ord', 1, 1, 'sub', 'hp_old', NULL, true, '2026-12-20T10:00:00.000Z', '2026-12-25T12:00:00.000Z'),
           ('ep-min-new', 'anime-ord', 1, 2, 'sub', 'hp_new', NULL, true, '2026-12-24T10:00:00.000Z', '2026-12-24T10:00:00.000Z');`,
      );
      invalidateHomePublicEpisodesLocalCache();
      const minRes = await executeGetHomePublicEpisodes({
        limit: 10,
        episodeSqlOverride: minEpSql,
        tursoClientOverride: turso,
        redisOverride: null,
      });
      assert.equal(minRes.status, "success");
      assert.deepEqual(
        minRes.episodes.map((e) => e.id),
        ["ep-min-new", "ep-min-old"],
      );
    } finally {
      await minPg.close();
      await epPg.close();
      turso.close();
    }
  });

  it("5. src/lib/home-episodes.ts não importa getSql, não chama getTursoHomePublicEpisodes nem referencia DATABASE_URL em runtime", async () => {
    const src = await readFile("src/lib/home-episodes.ts", "utf8");
    assert.doesNotMatch(src, /\bgetSql\s*\(/);
    assert.doesNotMatch(src, /import\s*\{[^}]*\bgetSql\b[^}]*\}\s*from/);
    assert.doesNotMatch(src, /process\.env\.DATABASE_URL\b/);
    assert.doesNotMatch(src, /\bgetTursoHomePublicEpisodes\b/);
    assert.doesNotMatch(src, /\bapplyAuthoritativeEpisodeOverlay\b/);
  });

  it("6. Episode Storage não configurado, Episode Storage fora do ar e Turso fora do ar retornam erro controlado sem fallback", async () => {
    const turso = await createSeededTursoClient();
    const { pg: epPg, sql: epSql } = await createEpisodeStoragePg();
    const brokenEpisodeSql = {
      query: async () => {
        throw new Error("Episode Storage indisponível");
      },
    } as unknown as Sql;

    const origWarn = console.warn;
    console.warn = () => {};
    try {
      await epSql.query(
        `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent")
         VALUES ('anime-frieren', 'Frieren Stub', true);`,
      );
      await epSql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail", "published")
         VALUES ('ep-frieren-1', 'anime-frieren', 1, 1, 'sub', 'hp_f1', NULL, true);`,
      );

      // (a) Sem HIKARI_EPISODE_DATABASE_URL e sem override
      installGlobalTursoClient(turso);
      const unconfigured = await executeGetHomePublicEpisodes({
        limit: 10,
        tursoClientOverride: turso,
        redisOverride: null,
      });
      assert.equal(unconfigured.status, "error");
      assert.equal(unconfigured.errorCode, "EPISODE_DB_UNCONFIGURED");
      assert.equal(unconfigured.episodes.length, 0);

      // (b) Episode Storage indisponível
      invalidateHomePublicEpisodesLocalCache();
      const epDown = await executeGetHomePublicEpisodes({
        limit: 10,
        episodeSqlOverride: brokenEpisodeSql,
        tursoClientOverride: turso,
        redisOverride: null,
      });
      assert.equal(epDown.status, "error");
      assert.equal(epDown.errorCode, "EPISODE_DB_ERROR");
      assert.equal(epDown.episodes.length, 0);

      // (c) Turso indisponível ao enriquecer episódios do Episode Storage
      invalidateHomePublicEpisodesLocalCache();
      invalidatePublicVisibilityCache();
      resetTursoCatalogReadinessCacheForTests();
      const brokenTurso = {
        execute: async () => {
          throw new Error("Turso indisponível");
        },
        batch: async () => {
          throw new Error("Turso indisponível");
        },
        close: () => {},
      } as unknown as Client;
      installGlobalTursoClient(brokenTurso);

      const tursoDown = await executeGetHomePublicEpisodes({
        limit: 10,
        episodeSqlOverride: epSql,
        tursoClientOverride: brokenTurso,
        redisOverride: null,
      });
      assert.equal(tursoDown.status, "error");
      assert.equal(tursoDown.episodes.length, 0);

      // (d) Turso com schema ausente ao enriquecer episódios do Episode Storage
      invalidateHomePublicEpisodesLocalCache();
      invalidatePublicVisibilityCache();
      resetTursoCatalogReadinessCacheForTests();
      const emptyTurso = createClient({ url: ":memory:" }) as unknown as Client;
      try {
        installGlobalTursoClient(emptyTurso);
        const schemaDown = await executeGetHomePublicEpisodes({
          limit: 10,
          episodeSqlOverride: epSql,
          tursoClientOverride: emptyTurso,
          redisOverride: null,
        });
        assert.equal(schemaDown.status, "error");
        assert.equal(schemaDown.episodes.length, 0);
      } finally {
        emptyTurso.close();
      }
    } finally {
      console.warn = origWarn;
      await epPg.close();
      turso.close();
    }
  });
});

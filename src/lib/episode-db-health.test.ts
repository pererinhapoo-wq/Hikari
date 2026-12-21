import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { AdminGuardError } from "@/lib/auth/admin-guard";
import { CrossSiteRequestError } from "@/lib/auth/isolation.server";
import type { Sql } from "@/lib/db";
import {
  handleEpisodeDbHealthGet,
  type EpisodeDbHealthReport,
} from "@/routes/api/admin/episode-db-health";

function wrapPglite(db: PGlite): { sql: Sql; queries: string[]; resetQueries: () => void } {
  const queries: string[] = [];
  const run = async <T>(text: string, params: unknown[] = []): Promise<T[]> => {
    queries.push(text);
    const res = await db.query(text, params);
    return res.rows as T[];
  };
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1]}`;
    }
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return {
    sql,
    queries,
    resetQueries: () => {
      queries.length = 0;
    },
  };
}

function makeRequest(url = "https://hikari.example/api/admin/episode-db-health"): Request {
  return new Request(url, { method: "GET" });
}

describe("GET /api/admin/episode-db-health", () => {
  let db: PGlite;
  let sql: Sql;
  let queries: string[];
  let resetQueries: () => void;

  before(async () => {
    db = new PGlite();
    const wrapped = wrapPglite(db);
    sql = wrapped.sql;
    queries = wrapped.queries;
    resetQueries = wrapped.resetQueries;
  });

  after(async () => {
    await db.close();
  });

  async function resetSchema(ddl?: string) {
    await db.exec(`
      DROP TABLE IF EXISTS "catalog_episode" CASCADE;
      DROP TABLE IF EXISTS "catalog_anime" CASCADE;
    `);
    if (ddl) {
      await db.exec(ddl);
    }
    resetQueries();
  }

  it("1. Bloqueia requisição sem autenticação (401) sem consultar o banco", async () => {
    let dbCalled = false;
    const res = await handleEpisodeDbHealthGet(makeRequest(), {
      assertSameSite: () => {},
      requireAdmin: async () => {
        throw new AdminGuardError("Não autenticado.", 401);
      },
      isConfigured: () => true,
      getEpisodeSql: async () => {
        dbCalled = true;
        throw new Error("não deveria conectar");
      },
    });

    assert.equal(res.status, 401);
    assert.equal(dbCalled, false);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  });

  it("2. Bloqueia usuário autenticado sem privilégio admin (403) sem consultar o banco", async () => {
    let dbCalled = false;
    const res = await handleEpisodeDbHealthGet(makeRequest(), {
      assertSameSite: () => {},
      requireAdmin: async () => {
        throw new AdminGuardError("Acesso proibido.", 403);
      },
      isConfigured: () => true,
      getEpisodeSql: async () => {
        dbCalled = true;
        throw new Error("não deveria conectar");
      },
    });

    assert.equal(res.status, 403);
    assert.equal(dbCalled, false);
  });

  it("3. Bloqueia requisição cross-site (403) sem consultar o banco", async () => {
    let dbCalled = false;
    const res = await handleEpisodeDbHealthGet(makeRequest(), {
      assertSameSite: () => {
        throw new CrossSiteRequestError();
      },
      requireAdmin: async () => "admin-1",
      isConfigured: () => true,
      getEpisodeSql: async () => {
        dbCalled = true;
        throw new Error("não deveria conectar");
      },
    });

    assert.equal(res.status, 403);
    assert.equal(dbCalled, false);
  });

  it("4. Retorna 503 com configured=false quando HIKARI_EPISODE_DATABASE_URL está ausente", async () => {
    let dbCalled = false;
    const res = await handleEpisodeDbHealthGet(makeRequest(), {
      assertSameSite: () => {},
      requireAdmin: async () => "admin-1",
      isConfigured: () => false,
      getEpisodeSql: async () => {
        dbCalled = true;
        throw new Error("não deveria conectar");
      },
    });

    assert.equal(res.status, 503);
    assert.equal(dbCalled, false);
    const body = (await res.json()) as EpisodeDbHealthReport;
    assert.equal(body.ok, false);
    assert.equal(body.configured, false);
    assert.equal(body.connected, false);
    assert.equal(body.errors[0]?.code, "EPISODE_DB_UNCONFIGURED");
  });

  it("5. Falha de conexão retorna 503 sanitizado sem vazar URL, host, usuário ou senha", async () => {
    const sensitiveUrl =
      "postgresql://super_secret_user:ultra_secret_pass@ep-cool-host-123.neon.tech:5432/neondb";
    const res = await handleEpisodeDbHealthGet(makeRequest(), {
      assertSameSite: () => {},
      requireAdmin: async () => "admin-1",
      isConfigured: () => true,
      getEpisodeSql: async () => {
        throw new Error(`password authentication failed for ${sensitiveUrl}`);
      },
    });

    assert.equal(res.status, 503);
    const raw = await res.text();
    assert.equal(raw.includes("super_secret_user"), false);
    assert.equal(raw.includes("ultra_secret_pass"), false);
    assert.equal(raw.includes("ep-cool-host-123.neon.tech"), false);
    assert.equal(raw.includes("postgresql://"), false);
    assert.equal(raw.includes("neondb"), false);

    const body = JSON.parse(raw) as EpisodeDbHealthReport;
    assert.equal(body.configured, true);
    assert.equal(body.connected, false);
    assert.equal(body.errors[0]?.code, "AUTH_FAILED");
  });

  it("6. Schema completo em PGlite retorna ok=true e executa apenas consultas somente leitura", async () => {
    await resetSchema(`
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
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "catalog_episode_audio_check"
          CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub'))
      );
      CREATE UNIQUE INDEX "catalog_episode_anime_season_number_audio_key"
        ON "catalog_episode" ("animeId", "seasonNumber", "number", (COALESCE("audio", '')));
    `);

    const res = await handleEpisodeDbHealthGet(makeRequest(), {
      assertSameSite: () => {},
      requireAdmin: async () => "admin-1",
      isConfigured: () => true,
      getEpisodeSql: async () => sql,
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as EpisodeDbHealthReport;
    assert.equal(body.ok, true);
    assert.equal(body.configured, true);
    assert.equal(body.connected, true);
    assert.deepEqual(body.tables, {
      catalog_anime: true,
      catalog_episode: true,
    });
    assert.deepEqual(body.columns, {
      catalog_anime: { show_in_recent: true },
      catalog_episode: {
        animeId: true,
        seasonNumber: true,
        number: true,
        audio: true,
        hikari_player_episode_id: true,
        thumbnail: true,
        updatedAt: true,
      },
    });
    assert.deepEqual(body.indexes, {
      catalog_anime_primary_key: true,
      catalog_episode_primary_key: true,
      catalog_episode_slot_unique: true,
    });
    assert.equal(body.errors.length, 0);
    assert.ok(Date.parse(body.checkedAt) > 0);

    for (const q of queries) {
      assert.equal(
        /\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE)\b/i.test(q),
        false,
        `Query não permitida detectada: ${q}`,
      );
    }
  });

  it("7. Schema incompleto (sem show_in_recent, hikari_player_episode_id e UNIQUE de slot) é reportado com precisão", async () => {
    await resetSchema(`
      CREATE TABLE "catalog_anime" (
        "id" text PRIMARY KEY,
        "title" text NOT NULL
      );
      CREATE TABLE "catalog_episode" (
        "id" text PRIMARY KEY,
        "animeId" text NOT NULL,
        "seasonNumber" integer NOT NULL,
        "number" integer NOT NULL,
        "audio" text,
        "thumbnail" text,
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      );
    `);

    const res = await handleEpisodeDbHealthGet(makeRequest(), {
      assertSameSite: () => {},
      requireAdmin: async () => "admin-1",
      isConfigured: () => true,
      getEpisodeSql: async () => sql,
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as EpisodeDbHealthReport;
    assert.equal(body.ok, false);
    assert.equal(body.connected, true);
    assert.equal(body.tables.catalog_anime, true);
    assert.equal(body.tables.catalog_episode, true);
    assert.equal(body.columns.catalog_anime.show_in_recent, false);
    assert.equal(body.columns.catalog_episode.hikari_player_episode_id, false);
    assert.equal(body.columns.catalog_episode.animeId, true);
    assert.equal(body.indexes.catalog_episode_slot_unique, false);
    assert.ok(body.errors.some((e) => e.check === "column:catalog_anime.show_in_recent"));
    assert.ok(
      body.errors.some((e) => e.check === "column:catalog_episode.hikari_player_episode_id"),
    );
    assert.ok(body.errors.some((e) => e.check === "index:catalog_episode_slot_unique"));
  });

  it("8. Banco vazio (tabelas ausentes) reporta tables=false e ok=false", async () => {
    await resetSchema();

    const res = await handleEpisodeDbHealthGet(makeRequest(), {
      assertSameSite: () => {},
      requireAdmin: async () => "admin-1",
      isConfigured: () => true,
      getEpisodeSql: async () => sql,
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as EpisodeDbHealthReport;
    assert.equal(body.ok, false);
    assert.equal(body.connected, true);
    assert.equal(body.tables.catalog_anime, false);
    assert.equal(body.tables.catalog_episode, false);
    assert.equal(body.indexes.catalog_episode_slot_unique, false);
    assert.ok(body.errors.some((e) => e.check === "table:catalog_anime"));
    assert.ok(body.errors.some((e) => e.check === "table:catalog_episode"));
  });

  it("9. Índice parcial UNIQUE em slot+áudio não é aceito como substituto do índice completo", async () => {
    await resetSchema(`
      CREATE TABLE "catalog_anime" (
        "id" text PRIMARY KEY,
        "show_in_recent" boolean NOT NULL DEFAULT true
      );
      CREATE TABLE "catalog_episode" (
        "id" text PRIMARY KEY,
        "animeId" text NOT NULL,
        "seasonNumber" integer NOT NULL,
        "number" integer NOT NULL,
        "audio" text,
        "hikari_player_episode_id" text,
        "thumbnail" text,
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX "idx_partial_slot"
        ON "catalog_episode" ("animeId", "seasonNumber", "number", (COALESCE("audio", '')))
        WHERE "audio" IS NOT NULL;
    `);

    const res = await handleEpisodeDbHealthGet(makeRequest(), {
      assertSameSite: () => {},
      requireAdmin: async () => "admin-1",
      isConfigured: () => true,
      getEpisodeSql: async () => sql,
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as EpisodeDbHealthReport;
    assert.equal(body.ok, false);
    assert.equal(body.indexes.catalog_episode_slot_unique, false);
  });

  it("10. Verificação estática: rota não usa DATABASE_URL, prefixo VITE_ nem queries mutantes", () => {
    const source = readFileSync("src/routes/api/admin/episode-db-health.ts", "utf8");
    assert.equal(/\bDATABASE_URL\b/.test(source), false);
    assert.equal(/VITE_HIKARI_EPISODE_DATABASE_URL/.test(source), false);
    assert.equal(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\s+/i.test(source), false);
    assert.equal(/\b(getSql|withTransaction)\b/.test(source), false);
  });

  it("11. Constraint legada UNIQUE (animeId, seasonNumber, number) sem áudio é rejeitada pelo diagnóstico", async () => {
    await resetSchema(`
      CREATE TABLE "catalog_anime" (
        "id" text PRIMARY KEY,
        "show_in_recent" boolean NOT NULL DEFAULT true
      );
      CREATE TABLE "catalog_episode" (
        "id" text PRIMARY KEY,
        "animeId" text NOT NULL,
        "seasonNumber" integer NOT NULL,
        "number" integer NOT NULL,
        "audio" text,
        "hikari_player_episode_id" text,
        "thumbnail" text,
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        UNIQUE ("animeId", "seasonNumber", "number")
      );
    `);

    const res = await handleEpisodeDbHealthGet(makeRequest(), {
      assertSameSite: () => {},
      requireAdmin: async () => "admin-1",
      isConfigured: () => true,
      getEpisodeSql: async () => sql,
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as EpisodeDbHealthReport;
    assert.equal(body.ok, false);
    assert.equal(body.indexes.catalog_episode_slot_unique, false);
    assert.ok(body.errors.some((e) => e.check === "index:catalog_episode_slot_unique"));
  });
});

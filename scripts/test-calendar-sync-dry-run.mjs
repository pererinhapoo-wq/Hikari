import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { pendingMigrations } from "./migration-plan.mjs";
import {
  assertReadOnlySelectSql,
  createReadOnlyPool,
  createReadOnlySql,
  ReadOnlyGuardError,
  runAdminCalendarSync,
  sanitizeCalendarSyncErrorMessage,
} from "../src/lib/calendar-sync.server.ts";
import {
  createInitialDryRunAccumulator,
  mergeDryRunBatchReport,
} from "../src/components/admin/calendar-dry-run-panel.tsx";

async function createPgliteFixture() {
  const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  await pg.exec(
    "CREATE TABLE IF NOT EXISTS _migrations (name text primary key, applied_at timestamptz not null default now());",
  );

  const migrationsDir = path.join(process.cwd(), "migrations");
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql"));

  for (const { name } of pendingMigrations(files, [])) {
    const sqlText = fs.readFileSync(path.join(migrationsDir, name), "utf8");
    await pg.transaction(async (tx) => {
      await tx.exec(sqlText);
      await tx.query("INSERT INTO _migrations (name) VALUES ($1);", [name]);
    });
  }

  const sql = (async (strings, ...values) => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1]}`;
    }
    const res = await pg.query(text, values);
    return res.rows;
  });
  sql.query = async (text, params = []) => {
    const res = await pg.query(text, params);
    return res.rows;
  };

  return { pg, sql };
}

async function snapshotTables(pg) {
  const [anime, seasons, schedules, settings] = await Promise.all([
    pg.query(`SELECT * FROM "catalog_anime" ORDER BY "id" ASC;`),
    pg.query(`SELECT * FROM "catalog_season" ORDER BY "animeId" ASC, "number" ASC;`),
    pg.query(`SELECT * FROM "catalog_airing_schedule" ORDER BY "id" ASC;`),
    pg.query(`SELECT * FROM "admin_settings" ORDER BY "key" ASC;`),
  ]);
  return JSON.stringify({
    anime: anime.rows,
    seasons: seasons.rows,
    schedules: schedules.rows,
    settings: settings.rows,
  });
}

describe("Simulação Full Dry-Run AniList (Somente Leitura)", () => {
  it("1. Bloqueia qualquer SQL não-SELECT (INSERT/UPDATE/DELETE/DDL/transações/locks) no wrapper somente leitura", async () => {
    const allowedQueries = [
      `SELECT "id", "updatedAt", "delete_flag" FROM "catalog_anime" WHERE "title" = 'UPDATE';`,
      `  /* leitura */ SELECT COUNT(*) FROM "catalog_season"; `,
      `SELECT DISTINCT "animeId" FROM "catalog_season" WHERE "animeId" = ANY($1::text[])`,
    ];
    for (const q of allowedQueries) {
      assert.doesNotThrow(() => assertReadOnlySelectSql(q));
    }

    const blockedQueries = [
      `INSERT INTO "catalog_anime" ("id") VALUES ('x');`,
      `UPDATE "catalog_anime" SET "title" = 'x';`,
      `DELETE FROM "catalog_anime";`,
      `BEGIN;`,
      `COMMIT;`,
      `ROLLBACK;`,
      `SET LOCAL statement_timeout = 1000;`,
      `CREATE TABLE foo (id int);`,
      `DROP TABLE "catalog_anime";`,
      `TRUNCATE TABLE "catalog_anime";`,
      `SELECT * INTO temp_tbl FROM "catalog_anime";`,
      `SELECT * FROM "catalog_anime" FOR UPDATE;`,
      `SELECT pg_try_advisory_lock(849201);`,
      `SELECT 1; DELETE FROM "catalog_anime";`,
      `/* safe */ DELETE FROM "catalog_anime";`,
      `   `,
    ];
    for (const q of blockedQueries) {
      assert.throws(() => assertReadOnlySelectSql(q), ReadOnlyGuardError);
    }

    let underlyingExecutions = 0;
    const baseSql = Object.assign(
      async () => {
        underlyingExecutions += 1;
        return [];
      },
      {
        query: async () => {
          underlyingExecutions += 1;
          return [{ ok: 1 }];
        },
      },
    );

    const audit = {
      selectQueriesCount: 0,
      blockedWritesCount: 0,
      redisWritesCount: 0,
      tursoSyncCallsCount: 0,
    };
    const roSql = createReadOnlySql(baseSql, audit);
    const rows = await roSql.query(`SELECT 1 AS ok;`);
    assert.equal(rows.length, 1);
    assert.equal(underlyingExecutions, 1);
    assert.equal(audit.selectQueriesCount, 1);

    await assert.rejects(
      () => roSql.query(`DELETE FROM "catalog_anime";`),
      ReadOnlyGuardError,
    );
    assert.equal(underlyingExecutions, 1);
    assert.equal(audit.blockedWritesCount, 1);

    const roPool = createReadOnlyPool(
      {
        async connect() {
          return {
            async query() {
              underlyingExecutions += 1;
              return { rows: [{ ok: 1 }] };
            },
            release() {},
          };
        },
      },
      audit,
    );
    const client = await roPool.connect();
    await client.query(`SELECT 1 AS ok;`);
    assert.equal(audit.selectQueriesCount, 2);
    await assert.rejects(
      () => client.query(`UPDATE "admin_settings" SET "value" = '1';`),
      ReadOnlyGuardError,
    );
    assert.equal(underlyingExecutions, 2);
    assert.equal(audit.blockedWritesCount, 2);
    client.release();
  });

  it("2. Sanitiza URLs de banco, Redis, Turso e tokens Bearer nas mensagens de erro", () => {
    const raw =
      "Falha ao conectar em postgresql://neondb_owner:superSecret123@ep-test.neon.tech/neondb?sslmode=require e rediss://default:tok@upstash.io:6379 ou libsql://db-org.turso.io?token=abc123 Bearer eyJhbGciOiJIUzI1NiJ9.secret";
    const sanitized = sanitizeCalendarSyncErrorMessage(raw);
    assert.equal(sanitized.includes("superSecret123"), false);
    assert.equal(sanitized.includes("neondb_owner"), false);
    assert.equal(sanitized.includes("upstash.io"), false);
    assert.equal(sanitized.includes("turso.io"), false);
    assert.equal(sanitized.includes("eyJhbGciOiJIUzI1NiJ9"), false);
    assert.ok(sanitized.includes("[REDACTED_DATABASE_URL]"));
    assert.ok(sanitized.includes("[REDACTED_REDIS_URL]"));
    assert.ok(sanitized.includes("[REDACTED_TURSO_URL]"));
    assert.ok(sanitized.includes("Bearer [REDACTED]"));
  });

  it("3. Executa simulação multi-lote completa com cursor, 429 retry, erro de API e ZERO gravações no Postgres/Redis/Turso", async () => {
    const { pg, sql } = await createPgliteFixture();

    await pg.query(
      `INSERT INTO "catalog_anime" (
         "id", "title", "anilistId", "malId", "format", "year", "status", "manual_fields"
       ) VALUES
         ('anilist-101', 'Anime Existente Com Temporada', 101, 1001, 'TV', 2025, 'RELEASING', ARRAY['synopsis']),
         ('anilist-102', 'Anime Existente Sem Temporada', 102, 1002, 'TV', 2025, 'RELEASING', '{}'::text[]),
         ('custom-303-a', 'Anime Ambiguo', NULL, NULL, 'TV', 2024, 'FINISHED', '{}'::text[]),
         ('custom-303-b', 'Anime Ambiguo', NULL, NULL, 'TV', 2024, 'FINISHED', '{}'::text[]);`,
    );
    await pg.query(
      `INSERT INTO "catalog_anime" (
         "id", "title", "anilistId", "format", "year", "status", "archived_at"
       ) VALUES
         ('anilist-103', 'Anime Arquivado', 103, 'TV', 2023, 'FINISHED', CURRENT_TIMESTAMP);`,
    );
    await pg.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anilist-101', 1, 'Temporada Customizada', 1);`,
    );

    const beforeSnapshot = await snapshotTables(pg);

    let redisCalled = false;
    const guardRedis = {
      async incr() {
        redisCalled = true;
        throw new Error("Redis incr não deveria ser chamado no dry-run");
      },
      async del() {
        redisCalled = true;
        throw new Error("Redis del não deveria ser chamado no dry-run");
      },
      async scan() {
        redisCalled = true;
        throw new Error("Redis scan não deveria ser chamado no dry-run");
      },
    };

    let tursoSyncCalled = false;
    let topAttempts = 0;

    const makeMedia = (id, title, overrides = {}) => ({
      id,
      idMal: overrides.idMal ?? id + 900,
      title: { romaji: title, english: title, native: title },
      coverImage: { extraLarge: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/${id}.jpg` },
      bannerImage: null,
      description: `Sinopse ${title}`,
      format: overrides.format ?? "TV",
      status: overrides.status ?? "RELEASING",
      episodes: 12,
      season: overrides.season ?? "WINTER",
      seasonYear: overrides.seasonYear ?? 2026,
      genres: ["Action"],
      popularity: 1000,
      trending: 200,
      averageScore: 80,
      countryOfOrigin: "JP",
      updatedAt: 1760000000,
      relations: { edges: [] },
    });

    const jsonResponse = (body, status = 200, extraHeaders = {}) =>
      new Response(JSON.stringify(body), {
        status,
        headers: {
          "content-type": "application/json",
          "x-ratelimit-limit": "90",
          "x-ratelimit-remaining": "84",
          "x-ratelimit-reset": "1760000999",
          ...extraHeaders,
        },
      });

    const mockFetch = async (_url, init) => {
      await new Promise((resolve) => setTimeout(resolve, 8));
      const payload = JSON.parse(String(init?.body || "{}"));
      const query = String(payload.query || "");
      const vars = payload.variables || {};
      const sort = Array.isArray(vars.sort) ? vars.sort.join(",") : "";

      if (query.includes("airingSchedules")) {
        return jsonResponse({
          data: {
            Page: {
              pageInfo: { hasNextPage: false },
              airingSchedules: [
                {
                  id: 9001,
                  episode: 5,
                  airingAt: 1770000000,
                  timeUntilAiring: 3600,
                  media: makeMedia(101, "Anime Existente Com Temporada"),
                },
                {
                  id: 9002,
                  episode: 1,
                  airingAt: 1770003600,
                  timeUntilAiring: 7200,
                  media: makeMedia(202, "Anime Novo Promissor"),
                },
                {
                  id: 9003,
                  episode: 2,
                  airingAt: 1770007200,
                  timeUntilAiring: 10800,
                  media: makeMedia(103, "Anime Arquivado"),
                },
              ],
            },
          },
        });
      }

      if (query.includes("$season: MediaSeason")) {
        const isWinter2026 = vars.season === "WINTER" && vars.year === 2026;
        return jsonResponse({
          data: {
            Page: {
              pageInfo: { hasNextPage: false },
              media: isWinter2026 ? [makeMedia(202, "Anime Novo Promissor")] : [],
            },
          },
        });
      }

      if (sort === "TRENDING_DESC,POPULARITY_DESC") {
        return jsonResponse({
          data: {
            Page: {
              pageInfo: { hasNextPage: false },
              media: [
                makeMedia(101, "Anime Existente Com Temporada"),
                makeMedia(202, "Anime Novo Promissor"),
                makeMedia(103, "Anime Arquivado"),
              ],
            },
          },
        });
      }

      if (sort === "POPULARITY_DESC") {
        return new Response("Internal Server Error", {
          status: 500,
          headers: {
            "x-ratelimit-limit": "90",
            "x-ratelimit-remaining": "80",
          },
        });
      }

      if (sort === "SCORE_DESC") {
        topAttempts += 1;
        if (topAttempts === 1) {
          return new Response("Too Many Requests", {
            status: 429,
            headers: {
              "retry-after": "1",
              "x-ratelimit-limit": "90",
              "x-ratelimit-remaining": "0",
            },
          });
        }
        return jsonResponse({
          data: {
            Page: {
              pageInfo: { hasNextPage: false },
              media: [
                makeMedia(303, "Anime Ambiguo", {
                  idMal: 555,
                  format: "TV",
                  seasonYear: 2024,
                }),
              ],
            },
          },
        });
      }

      if (sort === "UPDATED_AT_DESC") {
        return jsonResponse({
          data: {
            Page: {
              pageInfo: { hasNextPage: false },
              media: [makeMedia(102, "Anime Existente Sem Temporada")],
            },
          },
        });
      }

      return jsonResponse({
        data: { Page: { pageInfo: { hasNextPage: false }, media: [] } },
      });
    };

    let acc = createInitialDryRunAccumulator();
    let cursor = null;
    let batches = 0;

    while (batches < 20) {
      batches += 1;
      const res = await runAdminCalendarSync({
        mode: "full",
        dryRun: true,
        dryRunCursor: cursor,
        timeBudgetMs: 12,
        rateLimitDelayMs: 0,
        retries: 2,
        sql,
        redis: guardRedis,
        fetchImpl: mockFetch,
        now: () => new Date("2026-01-15T12:00:00Z"),
        fullLimits: {
          trendingPages: 1,
          popularPages: 1,
          topPages: 1,
          recentPages: 1,
          seasonPages: 1,
          schedulePages: 1,
        },
        tursoSyncOptions: {
          syncFn: async () => {
            tursoSyncCalled = true;
          },
        },
      });

      assert.equal(res.dryRun, true);
      assert.equal(res.readOnlyVerified, true);
      assert.equal(res.timestampUpdated, false);
      assert.equal(res.tursoSync, undefined);
      assert.ok((res.readOnlyAudit?.selectQueriesCount ?? 0) > 0);
      assert.equal(res.readOnlyAudit?.blockedWritesCount ?? -1, 0);

      acc = mergeDryRunBatchReport(acc, res);

      if (!res.paused || !res.nextCursor) {
        break;
      }
      cursor = res.nextCursor;
    }

    assert.ok(batches >= 2, `Esperado múltiplos lotes com pausa por tempo, obteve ${batches}`);
    assert.equal(acc.completed, true);
    assert.equal(acc.incomplete, true);
    assert.equal(redisCalled, false);
    assert.equal(tursoSyncCalled, false);

    const afterSnapshot = await snapshotTables(pg);
    assert.equal(afterSnapshot, beforeSnapshot);

    const updateIds = acc.toUpdate.map((u) => u.id).sort();
    assert.deepEqual(updateIds, ["anilist-101", "anilist-102"]);
    assert.equal(
      acc.toUpdate.find((u) => u.id === "anilist-101")?.hasExistingSeason,
      true,
    );
    assert.equal(
      acc.toUpdate.find((u) => u.id === "anilist-102")?.hasExistingSeason,
      false,
    );

    assert.deepEqual(
      acc.toInsert.map((i) => i.id),
      ["anilist-202"],
    );

    assert.ok(
      acc.ignored.some(
        (i) => i.anilistId === 103 && i.reason === "archived_row_preserved",
      ),
    );
    assert.ok(
      acc.ignored.some(
        (i) =>
          i.anilistId === 103 && i.reason === "schedule_skipped_target_unresolved",
      ),
    );

    assert.ok(
      acc.ambiguous.some(
        (a) => a.anilistId === 303 && a.reason === "ambiguous_title_fallback",
      ),
    );

    assert.ok(
      acc.seasons.some((s) => s.season === "WINTER" && s.year === 2026 && s.mediaCount >= 1),
    );
    assert.equal(acc.wouldCreateDefaultSeasonCount, 2);
    assert.equal(acc.existingSeasonsPreservedCount, 1);

    assert.deepEqual(
      acc.schedules.map((s) => s.animeId).sort(),
      ["anilist-101", "anilist-202"],
    );

    assert.ok(acc.apiDiagnostics.errors.some((e) => e.stage === "popular" && e.status === 500));
    assert.ok(acc.apiDiagnostics.rateLimitHits >= 1);
    assert.ok(acc.apiDiagnostics.retriesCount >= 1);
    assert.equal(acc.apiDiagnostics.rateLimitLimit, 90);
  });

  it("4. Mantém contratos de segurança na rota administrativa, painel UI e ausência de arquivos proibidos", () => {
    const routeSrc = fs.readFileSync(
      path.join(process.cwd(), "src/routes/api/admin/calendar-sync.ts"),
      "utf8",
    );
    assert.ok(routeSrc.includes("assertSameSiteRequest"));
    assert.ok(routeSrc.includes("requireAdminUser"));
    assert.ok(routeSrc.includes("ReadOnlyGuardError"));
    assert.ok(routeSrc.includes("createReadOnlySql"));
    assert.ok(routeSrc.includes("sanitizeCalendarSyncErrorMessage"));

    const maintenanceSrc = fs.readFileSync(
      path.join(process.cwd(), "src/routes/admin.maintenance.tsx"),
      "utf8",
    );
    assert.ok(maintenanceSrc.includes("Simular Full Dry-Run (Somente Leitura)"));
    assert.ok(maintenanceSrc.includes("dryRun: true"));

    const forbiddenFiles = [
      ".github/workflows/anilist-sync.yml",
      "src/routes/api/admin/anilist-sync.ts",
      "src/lib/anilist-sync.server.ts",
      "src/lib/anilist-sync.functions.ts",
      "src/lib/anilist-sync-types.ts",
      "workspace/scripts/anilist-sync.mjs",
    ];
    for (const rel of forbiddenFiles) {
      assert.equal(fs.existsSync(path.join(process.cwd(), rel)), false, `${rel} não deve existir`);
    }
  });
});

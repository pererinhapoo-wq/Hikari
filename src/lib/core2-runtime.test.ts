import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import {
  isCore2Configured,
  isCore2FeatureEnabled,
  readCore2DatabaseUrl,
  resolveCore2AuthDatabaseUrl,
} from "@/lib/core2-db";
import {
  queryDecoupledCalendarEntriesFromCore2,
  searchCalendarAnimeOptionsFromTurso,
  type TursoAnimeCalendarMetadata,
} from "@/lib/core2-calendar.server";
import {
  applyCore2RecentEpisodeHydration,
  collectRecentEpisodeIdsNeedingHydration,
  listMinimalRecentEpisodesFromCore2,
  loadRecentEpisodePlayerIdsFromCore2,
  upsertMinimalRecentEpisodeInCore2,
} from "@/lib/core2-recent-episodes.server";
import {
  CalendarRecurrenceError,
  createCalendarRecurrence,
  deleteCalendarRecurrence,
  listCalendarRecurrences,
  searchCatalogAnimesForRecurrence,
  updateCalendarRecurrence,
} from "@/lib/calendar-schedule.server";
import { getCalendarSyncStatus, runAdminCalendarSync } from "@/lib/calendar-sync.server";

function wrapPgliteAsSql(pg: PGlite): Sql {
  const run = async <T>(text: string, params: unknown[]) => {
    const res = await pg.query<T>(text, params);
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
  return sql;
}

async function createCore2Pglite(): Promise<{ pg: PGlite; sql: Sql }> {
  const pg = new PGlite();
  await pg.waitReady;
  for (const file of [
    "migrations/core2/0001_auth.sql",
    "migrations/core2/0002_calendar_schedule.sql",
    "migrations/core2/0003_recent_episodes_minimal.sql",
  ]) {
    const ddl = await readFile(file, "utf8");
    await pg.exec(ddl);
  }
  return { pg, sql: wrapPgliteAsSql(pg) };
}

describe("HIKARI CORE 2 — conexões, schema seletivo e operações principais", () => {
  it("1. Isolamento de conexão: DATABASE_URL_CORE_2 não faz fallback para DATABASE_URL e exige opt-in explícito", () => {
    const legacyOnly = { DATABASE_URL: "postgres://old/hikari" };
    assert.equal(readCore2DatabaseUrl(legacyOnly), undefined);
    assert.equal(isCore2Configured(legacyOnly), false);
    assert.equal(isCore2FeatureEnabled("auth", legacyOnly), false);
    assert.equal(resolveCore2AuthDatabaseUrl(legacyOnly), undefined);

    const core2PresentWithoutFlag = {
      DATABASE_URL: "postgres://old/hikari",
      DATABASE_URL_CORE_2: "postgres://new/hikari_core_2",
    };
    assert.equal(readCore2DatabaseUrl(core2PresentWithoutFlag), "postgres://new/hikari_core_2");
    assert.equal(isCore2FeatureEnabled("auth", core2PresentWithoutFlag), false);
    assert.equal(isCore2FeatureEnabled("calendar", core2PresentWithoutFlag), false);
    assert.equal(isCore2FeatureEnabled("recent_episodes", core2PresentWithoutFlag), false);

    const authOnly = {
      ...core2PresentWithoutFlag,
      CORE2_AUTH_ENABLED: "true",
    };
    assert.equal(resolveCore2AuthDatabaseUrl(authOnly), "postgres://new/hikari_core_2");
    assert.equal(isCore2FeatureEnabled("calendar", authOnly), false);

    const allEnabled = {
      ...core2PresentWithoutFlag,
      CORE2_RUNTIME_ENABLED: "true",
    };
    assert.equal(isCore2FeatureEnabled("auth", allEnabled), true);
    assert.equal(isCore2FeatureEnabled("calendar", allEnabled), true);
    assert.equal(isCore2FeatureEnabled("recent_episodes", allEnabled), true);
  });

  it("2. Better Auth schema (0001_auth.sql) armazena user, session e account sem depender de outras tabelas", async () => {
    const { pg, sql } = await createCore2Pglite();
    try {
      await sql.query(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified")
         VALUES ($1, $2, $3, $4);`,
        ["admin-1", "Admin Hikari", "admin@hikari.local", true],
      );
      await sql.query(
        `INSERT INTO "session" ("id", "expiresAt", "token", "updatedAt", "userId")
         VALUES ($1, CURRENT_TIMESTAMP + interval '1 day', $2, CURRENT_TIMESTAMP, $3);`,
        ["sess-1", "tok-123", "admin-1"],
      );
      const joined = await sql.query<{ email: string; token: string }>(
        `SELECT u."email", s."token"
         FROM "session" s
         JOIN "user" u ON u."id" = s."userId"
         WHERE s."token" = $1;`,
        ["tok-123"],
      );
      assert.equal(joined.length, 1);
      assert.equal(joined[0].email, "admin@hikari.local");
    } finally {
      await pg.close();
    }
  });

  it("3. Calendário e Episódios de Hoje funcionam sem catalog_anime no CORE 2 usando metadados desacoplados", async () => {
    const { pg, sql } = await createCore2Pglite();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      await sql.query(
        `INSERT INTO "catalog_airing_schedule" ("id", "anilistId", "animeId", "episode", "airingAt")
         VALUES
           ('sched-101-1', 101, '101', 1, to_timestamp($1)),
           ('sched-202-2', 202, '202', 2, to_timestamp($2)),
           ('sched-303-1', 303, '303', 1, to_timestamp($3));`,
        [nowSec + 600, nowSec + 1200, nowSec + 1800],
      );
      await sql.query(
        `INSERT INTO "catalog_weekly_recurrence" ("id", "animeId", "dayOfWeek", "timezone", "active")
         VALUES ('rec-101-0', 'anime-101', 1, 'America/Sao_Paulo', true);`,
      );

      const metaMap = new Map<string, TursoAnimeCalendarMetadata>([
        [
          "anime-101",
          {
            id: "anime-101",
            anilistId: 101,
            malId: 1,
            kitsuId: null,
            title: "Anime Visível",
            titleRomaji: "Anime Visivel",
            titleEnglish: "Visible Anime",
            titleNative: null,
            cover: "https://cdn.example/cover.jpg",
            banner: null,
            synopsis: "Teste",
            score: 85,
            genres: ["Action"],
            format: "TV",
            status: "RELEASING",
            episodesCount: 12,
            season: "FALL",
            year: 2026,
            trailerId: null,
            updatedAt: null,
            countryOfOrigin: "JP",
            duplicateOfId: null,
            hidden: false,
            archivedAt: null,
          },
        ],
        [
          "anime-202",
          {
            id: "anime-202",
            anilistId: 202,
            malId: 2,
            kitsuId: null,
            title: "Anime Oculto",
            titleRomaji: null,
            titleEnglish: null,
            titleNative: null,
            cover: null,
            banner: null,
            synopsis: null,
            score: null,
            genres: ["Drama"],
            format: "TV",
            status: "RELEASING",
            episodesCount: null,
            season: null,
            year: 2026,
            trailerId: null,
            updatedAt: null,
            countryOfOrigin: "JP",
            duplicateOfId: null,
            hidden: true,
            archivedAt: null,
          },
        ],
        [
          "anime-303",
          {
            id: "anime-303",
            anilistId: 303,
            malId: 3,
            kitsuId: null,
            title: "Anime Filtrado",
            titleRomaji: null,
            titleEnglish: null,
            titleNative: null,
            cover: null,
            banner: null,
            synopsis: null,
            score: null,
            genres: ["Hentai"],
            format: "OVA",
            status: "FINISHED",
            episodesCount: 2,
            season: null,
            year: 2025,
            trailerId: null,
            updatedAt: null,
            countryOfOrigin: "JP",
            duplicateOfId: null,
            hidden: false,
            archivedAt: null,
          },
        ],
      ]);

      const entries = await queryDecoupledCalendarEntriesFromCore2({
        sql,
        startTimestamp: nowSec - 60,
        endTimestamp: nowSec + 3600,
        timezone: "America/Sao_Paulo",
        weekdayFilter: 1,
        loadMetadata: async () => {
          const byAnilistId = new Map<number, TursoAnimeCalendarMetadata>();
          for (const m of metaMap.values()) {
            if (m.anilistId) byAnilistId.set(m.anilistId, m);
          }
          return { byAnimeId: metaMap, byAnilistId };
        },
      });

      assert.equal(entries.length, 2);
      assert.equal(entries[0].entryType, "specific");
      assert.equal(entries[0].animeId, "anime-101");
      assert.equal(entries[0].metadata.title, "Anime Visível");
      assert.equal(entries[1].entryType, "recurring");
      assert.equal(entries[1].recurrenceId, "rec-101-0");
    } finally {
      await pg.close();
    }
  });

  it("4. Sync administrativo (schedule) funciona em modo desacoplado sem catalog_anime", async () => {
    const { pg, sql } = await createCore2Pglite();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const fakeFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            data: {
              Page: {
                pageInfo: { hasNextPage: false, currentPage: 1 },
                airingSchedules: [
                  {
                    id: 9001,
                    airingAt: nowSec + 3600,
                    timeUntilAiring: 3600,
                    episode: 5,
                    media: {
                      id: 777,
                      title: { romaji: "Test Anime" },
                    },
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );

      const res = await runAdminCalendarSync({
        mode: "schedule",
        scheduleDaysForward: 7,
        sql,
        redis: null,
        fetchImpl: fakeFetch,
        rateLimitDelayMs: 0,
        retries: 1,
      });

      assert.equal(res.importedSchedulesCount, 1);
      const status = await getCalendarSyncStatus({ sql });
      assert.equal(status.counts.scheduleCount, 1);
      assert.equal(status.counts.animeCount, 0);
      const rows = await sql.query<{ animeId: string; anilistId: number; episode: number }>(
        `SELECT "animeId", "anilistId", "episode" FROM "catalog_airing_schedule";`,
      );
      assert.deepEqual(rows, [{ animeId: "777", anilistId: 777, episode: 5 }]);
    } finally {
      await pg.close();
    }
  });

  it("5. Persistência mínima de Episódios Recentes preserva IDs existentes e hikari_player_episode_id sem URLs de vídeo", async () => {
    const { pg, sql } = await createCore2Pglite();
    try {
      // Confirm videoUrl / subtitles columns are NOT present in CORE 2 catalog_episode
      const cols = await sql.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'catalog_episode';`,
      );
      const colNames = new Set(cols.map((c) => c.column_name));
      assert.equal(colNames.has("videoUrl"), false);
      assert.equal(colNames.has("hikari_player_episode_id"), true);
      assert.equal(colNames.has("audio"), true);
      assert.equal(colNames.has("thumbnail"), true);

      // Insert initial episode with player ID
      const first = await upsertMinimalRecentEpisodeInCore2(sql, {
        id: "ep-orig-1",
        animeId: "anime-101",
        seasonNumber: 1,
        number: 1,
        audio: "sub",
        hikariPlayerEpisodeId: "hp_ep_001",
        thumbnail: "https://cdn.example/ep1.jpg",
        syncSource: "episode_storage_export",
      });
      assert.equal(first.id, "ep-orig-1");
      assert.equal(first.hikariPlayerEpisodeId, "hp_ep_001");

      // Re-upsert same logical slot with a different ID and null player ID must preserve original ID and player ID
      const second = await upsertMinimalRecentEpisodeInCore2(sql, {
        id: "ep-dup-attempt",
        animeId: "anime-101",
        seasonNumber: 1,
        number: 1,
        audio: "sub",
        hikariPlayerEpisodeId: null,
        syncSource: "turso_sync",
      });
      assert.equal(second.id, "ep-orig-1");
      assert.equal(second.hikariPlayerEpisodeId, "hp_ep_001");
      assert.equal(second.thumbnail, "https://cdn.example/ep1.jpg");

      // Enrichment map + listing
      const map = await loadRecentEpisodePlayerIdsFromCore2(sql, ["ep-orig-1"]);
      assert.equal(map.get("ep-orig-1")?.hikariPlayerEpisodeId, "hp_ep_001");
      const list = await listMinimalRecentEpisodesFromCore2(sql, { limit: 10 });
      assert.equal(list.length, 1);
      assert.equal(list[0].id, "ep-orig-1");
    } finally {
      await pg.close();
    }
  });

  it("6. verification.updatedAt em 0001_auth.sql possui DEFAULT CURRENT_TIMESTAMP", async () => {
    const { pg, sql } = await createCore2Pglite();
    try {
      await sql.query(
        `INSERT INTO "verification" ("id", "identifier", "value", "expiresAt")
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP + interval '10 minutes');`,
        ["ver-1", "admin@hikari.local", "token-xyz"],
      );
      const rows = await sql.query<{ id: string; updatedAt: Date | string | null }>(
        `SELECT "id", "updatedAt" FROM "verification" WHERE "id" = $1;`,
        ["ver-1"],
      );
      assert.equal(rows.length, 1);
      assert.ok(rows[0].updatedAt, "verification.updatedAt deve ser preenchido automaticamente");
    } finally {
      await pg.close();
    }
  });

  it("7. Todas as 5 operações administrativas de recorrências funcionam em modo CORE 2 sem catalog_anime", async () => {
    const { pg, sql } = await createCore2Pglite();
    try {
      const sampleMeta: TursoAnimeCalendarMetadata = {
        id: "anime-t1",
        anilistId: 1234,
        malId: 5678,
        kitsuId: null,
        title: "Frieren",
        titleRomaji: "Sousou no Frieren",
        titleEnglish: "Frieren: Beyond Journey's End",
        titleNative: null,
        cover: "https://cdn.example/frieren.jpg",
        banner: null,
        synopsis: null,
        score: 91,
        genres: ["Adventure"],
        format: "TV",
        status: "RELEASING",
        episodesCount: 28,
        season: "FALL",
        year: 2026,
        trailerId: null,
        updatedAt: null,
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hidden: false,
        archivedAt: null,
      };
      const loadMetadata = async ({ animeIds }: { animeIds: string[]; anilistIds: number[] }) => {
        const byAnimeId = new Map<string, TursoAnimeCalendarMetadata>();
        const byAnilistId = new Map<number, TursoAnimeCalendarMetadata>();
        if (animeIds.includes(sampleMeta.id)) {
          byAnimeId.set(sampleMeta.id, sampleMeta);
          byAnilistId.set(sampleMeta.anilistId!, sampleMeta);
        }
        return { byAnimeId, byAnilistId };
      };

      const searched = await searchCatalogAnimesForRecurrence("frieren", sql, {
        useCore2: true,
        searchTurso: async (q) =>
          searchCalendarAnimeOptionsFromTurso(q, {
            runQuery: async (sqlText, args) => {
              assert.match(sqlText, /COALESCE\("hidden", 0\) = 0/);
              assert.equal(args[0], "%frieren%");
              return [
                {
                  id: "anime-t1",
                  anilistId: 1234,
                  title: "Frieren",
                  titleRomaji: "Sousou no Frieren",
                  titleEnglish: "Frieren: Beyond Journey's End",
                  cover: "https://cdn.example/frieren.jpg",
                  format: "TV",
                  status: "RELEASING",
                  year: 2026,
                },
              ];
            },
          }),
      });
      assert.equal(searched.length, 1);
      assert.equal(searched[0].id, "anime-t1");

      await assert.rejects(
        () =>
          createCalendarRecurrence(
            { animeId: "missing-id", dayOfWeek: 4 },
            { sql, redisOverride: null, useCore2: true, loadMetadata },
          ),
        (err: unknown) => err instanceof CalendarRecurrenceError && err.status === 404,
      );

      const created = await createCalendarRecurrence(
        { animeId: "anime-t1", dayOfWeek: 4, active: true },
        { sql, redisOverride: null, useCore2: true, loadMetadata },
      );
      assert.equal(created.animeId, "anime-t1");
      assert.equal(created.dayOfWeek, 4);
      assert.equal(created.anime.title, "Frieren");

      const listed = await listCalendarRecurrences(sql, {
        useCore2: true,
        loadMetadata,
      });
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, created.id);
      assert.equal(listed[0].anime.cover, "https://cdn.example/frieren.jpg");

      const updated = await updateCalendarRecurrence(
        { id: created.id, dayOfWeek: 5, active: false },
        { sql, redisOverride: null, useCore2: true, loadMetadata },
      );
      assert.equal(updated.dayOfWeek, 5);
      assert.equal(updated.active, false);
      assert.equal(updated.anime.title, "Frieren");

      const deleted = await deleteCalendarRecurrence(created.id, {
        sql,
        redisOverride: null,
        useCore2: true,
      });
      assert.equal(deleted.id, created.id);
      assert.equal(deleted.dayOfWeek, 5);
      const afterDelete = await listCalendarRecurrences(sql, {
        useCore2: true,
        loadMetadata,
      });
      assert.equal(afterDelete.length, 0);
    } finally {
      await pg.close();
    }
  });

  it("8. Hidratação Turso-first de Episódios Recentes preenche hikariPlayerEpisodeId e thumbnail ausentes sem sobrescrever Turso", async () => {
    const tursoEpisodes = [
      { id: "ep-a", hikariPlayerEpisodeId: "", thumbnail: "https://turso/a.jpg" },
      { id: "ep-b", hikariPlayerEpisodeId: "hp_turso_b", thumbnail: null },
      { id: "ep-c", hikariPlayerEpisodeId: "hp_turso_c", thumbnail: "https://turso/c.jpg" },
    ];

    assert.deepEqual(
      collectRecentEpisodeIdsNeedingHydration(tursoEpisodes, {
        includeMissingThumbnail: false,
      }),
      ["ep-a"],
    );

    const missingIds = collectRecentEpisodeIdsNeedingHydration(tursoEpisodes, {
      includeMissingThumbnail: true,
    });
    assert.deepEqual(missingIds, ["ep-a", "ep-b"]);

    const { pg, sql } = await createCore2Pglite();
    try {
      await upsertMinimalRecentEpisodeInCore2(sql, {
        id: "ep-a",
        animeId: "anime-1",
        seasonNumber: 1,
        number: 1,
        audio: "sub",
        hikariPlayerEpisodeId: "hp_core2_a",
        thumbnail: "https://core2/a.jpg",
      });
      await upsertMinimalRecentEpisodeInCore2(sql, {
        id: "ep-b",
        animeId: "anime-1",
        seasonNumber: 1,
        number: 2,
        audio: "sub",
        hikariPlayerEpisodeId: "hp_core2_b_should_not_override",
        thumbnail: "https://core2/b.jpg",
      });

      const core2Map = await loadRecentEpisodePlayerIdsFromCore2(sql, missingIds);
      const hydrated = applyCore2RecentEpisodeHydration(tursoEpisodes, core2Map);

      assert.deepEqual(hydrated, [
        { id: "ep-a", hikariPlayerEpisodeId: "hp_core2_a", thumbnail: "https://turso/a.jpg" },
        { id: "ep-b", hikariPlayerEpisodeId: "hp_turso_b", thumbnail: "https://core2/b.jpg" },
        { id: "ep-c", hikariPlayerEpisodeId: "hp_turso_c", thumbnail: "https://turso/c.jpg" },
      ]);
    } finally {
      await pg.close();
    }
  });

  it("9. verify.server.ts e server.ts reconhecem CORE 2 sem depender de DATABASE_URL e preservam fail-closed em produção", async () => {
    const verifySrc = await readFile("src/lib/auth/verify.server.ts", "utf8");
    const serverSrc = await readFile("src/lib/auth/server.ts", "utf8");

    assert.match(verifySrc, /export function isAuthDatabaseConfigured/);
    assert.match(verifySrc, /resolveCore2AuthDatabaseUrl\(envObj\)/);
    assert.match(verifySrc, /if \(isAuthDatabaseConfigured\(\)\)/);
    assert.match(verifySrc, /return DEV_USER_ID;/);

    assert.match(serverSrc, /if \(!resolveCore2AuthDatabaseUrl\(\)\)\s*\{\s*void ensureDbReady\(\);/);
    assert.match(serverSrc, /const databaseUrl = core2AuthDatabaseUrl \?\? env\("DATABASE_URL"\);/);
    assert.match(serverSrc, /isProductionRuntime/);
    assert.match(serverSrc, /Boolean\(core2AuthDatabaseUrl\)/);
    assert.match(serverSrc, /if \(isDeployed && !authDisabled && !betterAuthSecret\)/);

    const prevCore2Url = process.env.DATABASE_URL_CORE_2;
    const prevCore2Auth = process.env.CORE2_AUTH_ENABLED;
    const prevLegacyUrl = process.env.DATABASE_URL;
    const prevAuthDisabled = process.env.VITE_AUTH_ENABLED;
    try {
      delete process.env.DATABASE_URL;
      process.env.DATABASE_URL_CORE_2 = "postgres://user:pass@core2.local/hikari_core_2";
      process.env.CORE2_AUTH_ENABLED = "true";
      process.env.VITE_AUTH_ENABLED = "false";

      assert.equal(resolveCore2AuthDatabaseUrl(), "postgres://user:pass@core2.local/hikari_core_2");
      process.env.CORE2_AUTH_ENABLED = "false";
      assert.equal(resolveCore2AuthDatabaseUrl(), undefined);
      assert.equal(isCore2FeatureEnabled("auth"), false);
    } finally {
      if (prevCore2Url === undefined) delete process.env.DATABASE_URL_CORE_2;
      else process.env.DATABASE_URL_CORE_2 = prevCore2Url;
      if (prevCore2Auth === undefined) delete process.env.CORE2_AUTH_ENABLED;
      else process.env.CORE2_AUTH_ENABLED = prevCore2Auth;
      if (prevLegacyUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevLegacyUrl;
      if (prevAuthDisabled === undefined) delete process.env.VITE_AUTH_ENABLED;
      else process.env.VITE_AUTH_ENABLED = prevAuthDisabled;
    }
  });
});

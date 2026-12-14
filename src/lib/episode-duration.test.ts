import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";

import type { Sql } from "@/lib/db";
import { formatEpisodeDuration } from "@/lib/episode-duration";
import {
  executeGetHomePublicEpisodes,
  invalidateHomePublicEpisodesLocalCache,
} from "@/lib/home-episodes";
import {
  getTodayScheduleFromDbAndRedis,
  invalidateLocalCalendarCaches,
  mapTodayScheduleRowsToSlimAnime,
} from "@/lib/calendar-schedule.server";
import { getTodayRangeSaoPaulo } from "@/lib/calendar-timezone";
import { EMPTY_PUBLIC_VISIBILITY_CONTEXT } from "@/lib/public-visibility";
import { invalidatePublicVisibilityCache } from "@/lib/public-visibility-server";
import {
  resolvePublicRecentEpisodes,
  type PublishedEpisode,
} from "@/lib/published-episodes";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";
import { getTursoHomePublicEpisodes } from "@/lib/turso-catalog-read.server";
import { EpisodeCard } from "@/components/episode-card";
import { AnimeCard } from "@/components/anime-card";
import type { SlimAnime } from "@/lib/types";

async function renderWithRouter(node: React.ReactElement): Promise<string> {
  const rootRoute = createRootRoute({
    component: () => node,
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return renderToStaticMarkup(React.createElement(RouterProvider, { router }));
}

function createPgSqlAdapter(pg: PGlite): Sql {
  return Object.assign(async () => [], {
    query: async <T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ) => {
      const res = await pg.query<T>(text, params);
      return res.rows;
    },
  }) as unknown as Sql;
}

async function setupCatalogSchema(pg: PGlite): Promise<void> {
  await pg.exec(`
    CREATE TABLE "catalog_anime" (
      "id" text PRIMARY KEY,
      "title" text NOT NULL,
      "anilistId" integer,
      "malId" integer,
      "kitsuId" integer,
      "titleRomaji" text,
      "titleEnglish" text,
      "titleNative" text,
      "cover" text,
      "banner" text,
      "synopsis" text,
      "format" text,
      "status" text,
      "episodesCount" integer,
      "year" integer,
      "season" text,
      "genres" text[],
      "trailerId" text,
      "hidden" boolean DEFAULT false,
      "archived_at" timestamptz,
      "score" integer,
      "popularity" integer,
      "trending" integer,
      "country_of_origin" text DEFAULT 'JP',
      "duplicate_of_id" text,
      "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE "catalog_anime_id_alias" (
      "old_id" text PRIMARY KEY,
      "current_id" text NOT NULL,
      "anilist_id" integer
    );
    CREATE TABLE "catalog_season" (
      "animeId" text NOT NULL,
      "number" integer NOT NULL,
      "title" text,
      "position" integer DEFAULT 0
    );
    CREATE TABLE "catalog_episode" (
      "id" text PRIMARY KEY,
      "animeId" text NOT NULL,
      "seasonNumber" integer DEFAULT 1,
      "number" integer NOT NULL,
      "title" text,
      "thumbnail" text,
      "duration" text,
      "synopsis" text,
      "videoUrl" text,
      "videoUrl2" text,
      "videoUrl3" text,
      "videoUrl4" text,
      "videoUrl5" text,
      "hikari_player_episode_id" text,
      "audio" text,
      "badge_lancamento" boolean DEFAULT false,
      "badge_novo" boolean DEFAULT false,
      "badge_final" boolean DEFAULT false,
      "published" boolean DEFAULT true,
      "publishedAt" timestamptz,
      "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE "episode_sources" (
      "id" text PRIMARY KEY,
      "episode_id" text NOT NULL,
      "provider" text,
      "external_id" text,
      "lang" text,
      "quality" text,
      "priority" integer DEFAULT 0,
      "status" text DEFAULT 'active',
      "name_path" text,
      "url_path" text,
      "img_url" text,
      "page_url" text,
      "direct_url" text
    );
    CREATE TABLE "catalog_airing_schedule" (
      "id" text PRIMARY KEY,
      "anilistId" integer NOT NULL,
      "animeId" text NOT NULL,
      "episode" integer NOT NULL,
      "airingAt" timestamptz NOT NULL,
      "timeUntilAiring" integer
    );
    CREATE TABLE "catalog_weekly_recurrence" (
      "id" text PRIMARY KEY,
      "animeId" text NOT NULL,
      "dayOfWeek" smallint NOT NULL,
      "timezone" text NOT NULL DEFAULT 'America/Sao_Paulo',
      "active" boolean NOT NULL DEFAULT true
    );
  `);
}

function makeBaseSlim(overrides: Partial<SlimAnime> = {}): SlimAnime {
  return {
    id: "anime-base",
    titles: {
      romaji: "Anime Base",
      english: "Anime Base",
      native: "",
    },
    cover: "https://cdn.example.com/cover.jpg",
    banner: "",
    synopsis: "",
    score: 85,
    genres: ["Action"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: "SPRING",
    year: 2026,
    trailerId: null,
    source: "local",
    hasEpisode: true,
    isDubbed: false,
    ...overrides,
  };
}

describe("Duração dos episódios na página inicial", () => {
  const tursoClients: Client[] = [];

  beforeEach(() => {
    invalidateHomePublicEpisodesLocalCache();
    invalidateLocalCalendarCaches();
    invalidatePublicVisibilityCache();
  });

  after(() => {
    for (const c of tursoClients) {
      c.close();
    }
  });

  it("Teste C — Formatação centralizada valida formatos reais e rejeita valores nulos/inválidos", () => {
    // Válidos
    assert.equal(formatEpisodeDuration("24"), "24 min");
    assert.equal(formatEpisodeDuration("24 min"), "24 min");
    assert.equal(formatEpisodeDuration("24m"), "24 min");
    assert.equal(formatEpisodeDuration("24:00"), "24 min");
    assert.equal(formatEpisodeDuration("01:00:00"), "1h");
    assert.equal(formatEpisodeDuration("60"), "1h");
    assert.equal(formatEpisodeDuration("60 min"), "1h");
    assert.equal(formatEpisodeDuration("01:24:00"), "1h 24min");
    assert.equal(formatEpisodeDuration("1h"), "1h");
    assert.equal(formatEpisodeDuration("1h 24min"), "1h 24min");
    assert.equal(formatEpisodeDuration("1h 24m"), "1h 24min");
    assert.equal(formatEpisodeDuration("84"), "1h 24min");
    assert.equal(formatEpisodeDuration("84 min"), "1h 24min");
    assert.equal(formatEpisodeDuration("23:45"), "23min 45s");
    assert.equal(formatEpisodeDuration("24m 12s"), "24min 12s");
    assert.equal(formatEpisodeDuration("45s"), "45s");
    assert.equal(formatEpisodeDuration("1440s"), "24 min");

    // Nulos, vazios, zero, negativos e inválidos
    assert.equal(formatEpisodeDuration(null), null);
    assert.equal(formatEpisodeDuration(undefined), null);
    assert.equal(formatEpisodeDuration(""), null);
    assert.equal(formatEpisodeDuration("   "), null);
    assert.equal(formatEpisodeDuration("0"), null);
    assert.equal(formatEpisodeDuration("0 min"), null);
    assert.equal(formatEpisodeDuration("00:00"), null);
    assert.equal(formatEpisodeDuration("00:00:00"), null);
    assert.equal(formatEpisodeDuration("-24"), null);
    assert.equal(formatEpisodeDuration("24:65"), null);
    assert.equal(formatEpisodeDuration("01:65:00"), null);
    assert.equal(formatEpisodeDuration("abc"), null);
    assert.equal(formatEpisodeDuration("N/A"), null);
    assert.equal(formatEpisodeDuration("24 eps"), null);
    assert.equal(formatEpisodeDuration("episódio 24"), null);
    assert.equal(formatEpisodeDuration("24min extra"), null);
    assert.equal(formatEpisodeDuration("1440"), null);
    assert.equal(formatEpisodeDuration(24 as unknown), null);
  });

  it("Teste A — Episódios Recentes (PostgreSQL/PGlite, Turso, resolvePublicRecentEpisodes e EpisodeCard)", async () => {
    const pg = new PGlite();
    try {
      await setupCatalogSchema(pg);
      const sql = createPgSqlAdapter(pg);

      await pg.query(`
        INSERT INTO "catalog_anime" ("id", "title", "anilistId", "titleRomaji", "cover", "country_of_origin", "hidden")
        VALUES
          ('anime-recent-1', 'Anime Com Duração', 810001, 'Anime Com Duração', 'https://cdn.example.com/r1.jpg', 'JP', false),
          ('anime-recent-2', 'Anime Sem Duração', 810002, 'Anime Sem Duração', 'https://cdn.example.com/r2.jpg', 'JP', false);
      `);

      await pg.query(`
        INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "duration", "videoUrl", "published", "publishedAt", "createdAt", "updatedAt")
        VALUES
          ('ep-r1-1', 'anime-recent-1', 1, 1, 'Ep 1', '24:00', 'https://cdn.example.com/r1-1.mp4', true, '2026-04-01T10:00:00.000Z', '2026-04-01T10:00:00.000Z', '2026-04-01T10:00:00.000Z'),
          ('ep-r1-2', 'anime-recent-1', 1, 2, 'Ep 2', '01:24:00', 'https://cdn.example.com/r1-2.mp4', true, '2026-04-02T10:00:00.000Z', '2026-04-02T10:00:00.000Z', '2026-04-02T10:00:00.000Z'),
          ('ep-r1-draft', 'anime-recent-1', 1, 3, 'Ep 3 Draft', '99 min', 'https://cdn.example.com/r1-3.mp4', false, NULL, '2026-04-03T10:00:00.000Z', '2026-04-03T10:00:00.000Z'),
          ('ep-r2-1', 'anime-recent-2', 1, 1, 'Ep 1 Sem Duração', NULL, 'https://cdn.example.com/r2-1.mp4', true, '2026-04-01T12:00:00.000Z', '2026-04-01T12:00:00.000Z', '2026-04-01T12:00:00.000Z');
      `);

      const dbRes = await executeGetHomePublicEpisodes({
        sqlOverride: sql,
        redisOverride: null,
      });

      assert.equal(dbRes.status, "success");
      const epR1First = dbRes.episodes.find((e) => e.id === "ep-r1-1");
      const epR1Last = dbRes.episodes.find((e) => e.id === "ep-r1-2");
      const epR2 = dbRes.episodes.find((e) => e.id === "ep-r2-1");
      const epDraft = dbRes.episodes.find((e) => e.id === "ep-r1-draft");

      assert.ok(epR1First);
      assert.equal(epR1First.duration, "24:00");
      assert.ok(epR1Last);
      assert.equal(epR1Last.duration, "01:24:00");
      assert.ok(epR2);
      assert.equal(epR2.duration, null);
      assert.equal(epDraft, undefined);

      // Serialização até PublishedEpisode
      const resolved = resolvePublicRecentEpisodes(dbRes, []);
      const resolvedR1Last = resolved.find((e) => e.episodeId === "ep-r1-2");
      const resolvedR2 = resolved.find((e) => e.episodeId === "ep-r2-1");
      assert.equal(resolvedR1Last?.duration, "01:24:00");
      assert.equal(resolvedR2?.duration, undefined);

      // Renderização de EpisodeCard (seção Episódios Recentes: exibe apenas "Episódio N", sem duração visual)
      const cardWithDurationHtml = await renderWithRouter(
        React.createElement(EpisodeCard, {
          episode: resolvedR1Last as PublishedEpisode,
        }),
      );
      assert.match(cardWithDurationHtml, /Episódio\s*<!--\s*-->\s*2|Episódio 2/);
      assert.doesNotMatch(cardWithDurationHtml, /data-testid="episode-duration"/);
      assert.doesNotMatch(cardWithDurationHtml, /1h 24min/);

      const cardWithoutDurationHtml = await renderWithRouter(
        React.createElement(EpisodeCard, {
          episode: resolvedR2 as PublishedEpisode,
        }),
      );
      assert.match(cardWithoutDurationHtml, /Episódio\s*<!--\s*-->\s*1|Episódio 1/);
      assert.doesNotMatch(cardWithoutDurationHtml, /data-testid="episode-duration"/);

      const cardInvalidDurationHtml = await renderWithRouter(
        React.createElement(EpisodeCard, {
          episode: {
            ...(resolvedR2 as PublishedEpisode),
            duration: "texto inválido",
          },
        }),
      );
      assert.doesNotMatch(cardInvalidDurationHtml, /data-testid="episode-duration"/);
    } finally {
      await pg.close();
    }

    // Caminho alternativo Turso
    const tursoClient = createClient({ url: ":memory:" }) as unknown as Client;
    tursoClients.push(tursoClient);
    await ensureTursoCatalogSchema({ clientOverride: tursoClient });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "country_of_origin", "hidden", "createdAt", "updatedAt")
            VALUES (?, ?, ?, 'JP', 0, '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
      args: ["turso-dur-1", "Turso Duration Anime", 810099],
    });
    await tursoClient.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "duration", "videoUrl", "published", "publishedAt", "createdAt", "updatedAt")
            VALUES (?, ?, 1, 1, 'Ep 1', '1h', 'https://cdn.example.com/turso.mp4', 1, '2026-04-02T00:00:00.000Z', '2026-04-02T00:00:00.000Z', '2026-04-02T00:00:00.000Z')`,
      args: ["ep-turso-dur-1", "turso-dur-1"],
    });

    const tursoRes = await getTursoHomePublicEpisodes(
      { limit: 20, offset: 0 },
      {
        clientOverride: tursoClient,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
    );
    assert.equal(tursoRes.status, "success");
    assert.equal(tursoRes.episodes[0]?.duration, "1h");
  });

  it("Teste B — Episódios de Hoje (correspondência por animeId + seasonNumber + number, sem duplicação, e AnimeCard)", async () => {
    const pg = new PGlite();
    try {
      await setupCatalogSchema(pg);
      const sql = createPgSqlAdapter(pg);

      const now = new Date("2026-05-15T15:00:00.000Z");
      const { startTimestamp } = getTodayRangeSaoPaulo(now);
      const airingAtA = new Date((startTimestamp + 3600) * 1000).toISOString();
      const airingAtB = new Date((startTimestamp + 7200) * 1000).toISOString();
      const airingAtC = new Date((startTimestamp + 10800) * 1000).toISOString();

      await pg.query(`
        INSERT INTO "catalog_anime" ("id", "title", "anilistId", "titleRomaji", "cover", "country_of_origin", "hidden")
        VALUES
          ('anime-today-a', 'Anime A Multi-Temporada', 820001, 'Anime A Multi-Temporada', 'https://cdn.example.com/a.jpg', 'JP', false),
          ('anime-today-b', 'Anime B Mesmo Número', 820002, 'Anime B Mesmo Número', 'https://cdn.example.com/b.jpg', 'JP', false),
          ('anime-today-c', 'Anime C Sem Episódio', 820003, 'Anime C Sem Episódio', 'https://cdn.example.com/c.jpg', 'JP', false);
      `);

      // Anime A possui temporada 1 (position 10) e temporada 2 (position 20)
      await pg.query(`
        INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
        VALUES
          ('anime-today-a', 2, 'Temporada 2', 20),
          ('anime-today-a', 1, 'Temporada 1', 10),
          ('anime-today-b', 1, 'Temporada 1', 0);
      `);

      // Mesmo número de episódio (5) em animes diferentes e temporadas diferentes
      // Anime C possui apenas rascunho não publicado (não pode vazar duração)
      await pg.query(`
        INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "duration", "videoUrl", "published", "publishedAt", "updatedAt")
        VALUES
          ('ep-a-s1-5', 'anime-today-a', 1, 5, 'A T1 Ep 5', '24 min', 'https://cdn.example.com/a-s1-5.mp4', true, '2026-05-15T12:00:00.000Z', '2026-05-15T12:00:00.000Z'),
          ('ep-a-s2-5', 'anime-today-a', 2, 5, 'A T2 Ep 5', '48 min', 'https://cdn.example.com/a-s2-5.mp4', true, '2026-05-15T12:00:00.000Z', '2026-05-15T12:00:00.000Z'),
          ('ep-b-s1-5', 'anime-today-b', 1, 5, 'B T1 Ep 5', '45 min', 'https://cdn.example.com/b-s1-5.mp4', true, '2026-05-15T12:00:00.000Z', '2026-05-15T12:00:00.000Z'),
          ('ep-c-draft-5', 'anime-today-c', 1, 5, 'C Draft', '30 min', 'https://cdn.example.com/c-draft.mp4', false, NULL, '2026-05-15T12:00:00.000Z');
      `);

      await pg.query(
        `
        INSERT INTO "catalog_airing_schedule" ("id", "anilistId", "animeId", "episode", "airingAt")
        VALUES
          ('sched-a-5', 820001, 'anime-today-a', 5, $1),
          ('sched-b-5', 820002, 'anime-today-b', 5, $2),
          ('sched-c-5', 820003, 'anime-today-c', 5, $3);
        `,
        [airingAtA, airingAtB, airingAtC],
      );

      const todayItems = await getTodayScheduleFromDbAndRedis({
        sql,
        redisOverride: null,
        now,
        skipLocalCache: true,
      });

      const itemsA = todayItems.filter((i) => i.id === "anime-today-a");
      const itemsB = todayItems.filter((i) => i.id === "anime-today-b");
      const itemsC = todayItems.filter((i) => i.id === "anime-today-c");

      // Não duplica cards pelo JOIN
      assert.equal(itemsA.length, 1);
      assert.equal(itemsB.length, 1);
      assert.equal(itemsC.length, 1);

      // Isolamento por animeId e temporada
      assert.equal(itemsA[0].todayEpisode?.number, 5);
      assert.equal(itemsA[0].todayEpisode?.duration, "24 min");
      assert.equal(itemsA[0].todayUpcomingEpisodes?.[0]?.duration, "24 min");

      assert.equal(itemsB[0].todayEpisode?.number, 5);
      assert.equal(itemsB[0].todayEpisode?.duration, "45 min");
      assert.equal(itemsB[0].todayUpcomingEpisodes?.[0]?.duration, "45 min");

      // Sem episódio publicado -> duration null (rascunho não vaza)
      assert.equal(itemsC[0].todayEpisode?.number, 5);
      assert.equal(itemsC[0].todayEpisode?.duration, null);

      // Renderização de AnimeCard (apenas número do episódio, sem duração)
      const cardA = await renderWithRouter(
        React.createElement(AnimeCard, { anime: itemsA[0] }),
      );
      assert.match(cardA, /Episódio 5/);
      assert.doesNotMatch(cardA, /data-testid="today-episode-duration"/);
      assert.doesNotMatch(cardA, /24 min/);

      const cardC = await renderWithRouter(
        React.createElement(AnimeCard, { anime: itemsC[0] }),
      );
      assert.match(cardC, /Episódio 5/);
      assert.doesNotMatch(cardC, /data-testid="today-episode-duration"/);

      const recurringCard = await renderWithRouter(
        React.createElement(AnimeCard, {
          anime: makeBaseSlim({
            todayEpisode: { number: 0, airingAt: 1778860800, duration: "24 min" },
          }),
        }),
      );
      assert.doesNotMatch(recurringCard, /Episódio 0/);
      assert.doesNotMatch(recurringCard, /data-testid="today-episode-duration"/);
    } finally {
      await pg.close();
    }
  });

  it("Teste D — Regressão de ordenação cronológica, deduplicação, horários e visibilidade pública", async () => {
    const pg = new PGlite();
    try {
      await setupCatalogSchema(pg);
      const sql = createPgSqlAdapter(pg);

      const now = new Date("2026-05-15T15:00:00.000Z");
      const { todayKey, startTimestamp } = getTodayRangeSaoPaulo(now);
      const ep1Time = startTimestamp + 3600;
      const ep2Time = startTimestamp + 7200;
      const anime2Time = startTimestamp + 1800;

      await pg.query(`
        INSERT INTO "catalog_anime" ("id", "title", "anilistId", "titleRomaji", "country_of_origin", "hidden", "archived_at", "genres")
        VALUES
          ('vis-ok-1', 'Visível 1', 830001, 'Visível 1', 'JP', false, NULL, ARRAY['Action']),
          ('vis-ok-2', 'Visível 2', 830002, 'Visível 2', 'JP', false, NULL, ARRAY['Drama']),
          ('vis-hidden', 'Oculto', 830003, 'Oculto', 'JP', true, NULL, ARRAY['Action']),
          ('vis-archived', 'Arquivado', 830004, 'Arquivado', 'JP', false, '2026-05-01T00:00:00.000Z', ARRAY['Action']),
          ('vis-cn', 'Donghua', 830005, 'Donghua', 'CN', false, NULL, ARRAY['Action']),
          ('vis-hentai', 'Hentai', 830006, 'Hentai', 'JP', false, NULL, ARRAY['Hentai']);
      `);

      await pg.query(`
        INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "duration", "videoUrl", "published")
        VALUES
          ('ep-vis-1', 'vis-ok-1', 1, 2, '24', 'https://cdn.example.com/v1-2.mp4', true),
          ('ep-vis-2', 'vis-ok-2', 1, 1, '1h', 'https://cdn.example.com/v2-1.mp4', true),
          ('ep-vis-hid', 'vis-hidden', 1, 1, '24', 'https://cdn.example.com/hid.mp4', true);
      `);

      await pg.query(
        `
        INSERT INTO "catalog_airing_schedule" ("id", "anilistId", "animeId", "episode", "airingAt")
        VALUES
          ('s-ok1-2', 830001, 'vis-ok-1', 2, $1),
          ('s-ok1-1', 830001, 'vis-ok-1', 1, $2),
          ('s-ok2-1', 830002, 'vis-ok-2', 1, $3),
          ('s-hid', 830003, 'vis-hidden', 1, $3),
          ('s-arc', 830004, 'vis-archived', 1, $3),
          ('s-cn', 830005, 'vis-cn', 1, $3),
          ('s-hen', 830006, 'vis-hentai', 1, $3);
        `,
        [
          new Date(ep2Time * 1000).toISOString(),
          new Date(ep1Time * 1000).toISOString(),
          new Date(anime2Time * 1000).toISOString(),
        ],
      );

      const items = await getTodayScheduleFromDbAndRedis({
        sql,
        redisOverride: null,
        now,
        skipLocalCache: true,
      });

      // Somente os 2 públicos visíveis aparecem, em ordem cronológica (vis-ok-2 às +30m antes de vis-ok-1 às +1h)
      assert.deepEqual(
        items.map((i) => i.id),
        ["vis-ok-2", "vis-ok-1"],
      );
      assert.equal(items[0].todayEpisode?.airingAt, anime2Time);
      assert.equal(items[0].todayEpisode?.duration, "1h");

      // vis-ok-1 tem 2 episódios ordenados cronologicamente: Ep 1 (+1h, sem duração) depois Ep 2 (+2h, "24")
      assert.equal(items[1].todayEpisode?.number, 1);
      assert.equal(items[1].todayEpisode?.airingAt, ep1Time);
      assert.equal(items[1].todayEpisode?.duration, null);
      assert.deepEqual(
        items[1].todayUpcomingEpisodes?.map((e) => ({
          number: e.number,
          airingAt: e.airingAt,
          duration: e.duration,
        })),
        [
          { number: 1, airingAt: ep1Time, duration: null },
          { number: 2, airingAt: ep2Time, duration: "24" },
        ],
      );

      // Deduplicação em mapTodayScheduleRowsToSlimAnime preserva duration mesmo se linha duplicada chegar sem duration primeiro
      const deduped = mapTodayScheduleRowsToSlimAnime(
        [
          {
            anilistId: 9001,
            animeId: "dup-anime",
            episode: 3,
            airingAtEpoch: ep1Time,
            malId: null,
            kitsuId: null,
            title: "Dup Anime",
            titleRomaji: "Dup Anime",
            titleEnglish: null,
            titleNative: null,
            cover: null,
            banner: null,
            synopsis: null,
            score: null,
            genres: [],
            format: "TV",
            status: "RELEASING",
            episodesCount: 12,
            season: "SPRING",
            year: 2026,
            trailerId: null,
            updatedAt: null,
            hasEpisode: true,
            duration: null,
          },
          {
            anilistId: 9001,
            animeId: "dup-anime",
            episode: 3,
            airingAtEpoch: ep1Time,
            malId: null,
            kitsuId: null,
            title: "Dup Anime",
            titleRomaji: "Dup Anime",
            titleEnglish: null,
            titleNative: null,
            cover: null,
            banner: null,
            synopsis: null,
            score: null,
            genres: [],
            format: "TV",
            status: "RELEASING",
            episodesCount: 12,
            season: "SPRING",
            year: 2026,
            trailerId: null,
            updatedAt: null,
            hasEpisode: true,
            duration: "24 min",
          },
        ],
        todayKey,
      );
      assert.equal(deduped.length, 1);
      assert.equal(deduped[0].todayUpcomingEpisodes?.length, 1);
      assert.equal(deduped[0].todayEpisode?.duration, "24 min");
    } finally {
      await pg.close();
    }
  });
});

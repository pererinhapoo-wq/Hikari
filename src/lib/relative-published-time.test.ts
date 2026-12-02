import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "./db";
import {
  formatEpisodeRelativeTime,
  getNextEpisodeRelativeTickMs,
  parseEpisodePublicationTimestamp,
} from "./relative-published-time";
import {
  resolvePublicRecentEpisodes,
  type PublishedEpisode,
} from "./published-episodes";
import type { PublicEpisodeRow } from "./catalog-episodes";
import {
  executeGetHomePublicEpisodes,
  invalidateHomePublicEpisodesLocalCache,
} from "./home-episodes";
import { EMPTY_PUBLIC_VISIBILITY_CONTEXT } from "./public-visibility";
import { EpisodeCard } from "../components/episode-card";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("Tempo relativo de publicação nos Episódios recentes", () => {
  it("interpreta timestamps ISO e PostgreSQL respeitando fuso horário", () => {
    const utcIso = "2026-11-23T15:30:00.000Z";
    const expectedMs = Date.parse(utcIso);

    assert.equal(parseEpisodePublicationTimestamp(utcIso), expectedMs);
    assert.equal(
      parseEpisodePublicationTimestamp("2026-11-23T12:30:00-03:00"),
      expectedMs,
    );
    assert.equal(
      parseEpisodePublicationTimestamp("2026-11-23 15:30:00+00"),
      expectedMs,
    );
    assert.equal(
      parseEpisodePublicationTimestamp("2026-11-23 15:30:00"),
      expectedMs,
    );

    // Datas sem horário ou inválidas não geram timestamp artificial
    assert.equal(parseEpisodePublicationTimestamp("2026-11-23"), null);
    assert.equal(parseEpisodePublicationTimestamp("23/11/2026"), null);
    assert.equal(parseEpisodePublicationTimestamp(""), null);
    assert.equal(parseEpisodePublicationTimestamp(null), null);
    assert.equal(parseEpisodePublicationTimestamp(undefined), null);
  });

  it("formata corretamente singular, plural, Agora mesmo, dias e semanas", () => {
    const now = Date.UTC(2026, 10, 23, 15, 0, 0);

    assert.equal(
      formatEpisodeRelativeTime(now - 5 * SECOND, now, { published: true }),
      "Agora mesmo",
    );
    assert.equal(
      formatEpisodeRelativeTime(now - 59 * SECOND, now, { published: true }),
      "Agora mesmo",
    );
    assert.equal(
      formatEpisodeRelativeTime(now - 1 * MINUTE, now, { published: true }),
      "Há 1 minuto",
    );
    assert.equal(
      formatEpisodeRelativeTime(now - 5 * MINUTE, now, { published: true }),
      "Há 5 minutos",
    );
    assert.equal(
      formatEpisodeRelativeTime(now - 30 * MINUTE, now, { published: true }),
      "Há 30 minutos",
    );
    assert.equal(
      formatEpisodeRelativeTime(now - 1 * HOUR, now, { published: true }),
      "Há 1 hora",
    );
    assert.equal(
      formatEpisodeRelativeTime(now - 2 * HOUR, now, { published: true }),
      "Há 2 horas",
    );
    assert.equal(
      formatEpisodeRelativeTime(now - 1 * DAY, now, { published: true }),
      "Há 1 dia",
    );
    assert.equal(
      formatEpisodeRelativeTime(now - 3 * DAY, now, { published: true }),
      "Há 3 dias",
    );
    assert.equal(
      formatEpisodeRelativeTime(now - 7 * DAY, now, { published: true }),
      "Há 7 dias",
    );
    assert.equal(
      formatEpisodeRelativeTime(now - 14 * DAY, now, { published: true }),
      "Há 14 dias",
    );

    const oneMonthAgo = Date.UTC(2026, 9, 23, 15, 0, 0);
    assert.equal(
      formatEpisodeRelativeTime(oneMonthAgo, now, { published: true }),
      "Há 1 mês",
    );

    const twoMonthsAgo = Date.UTC(2026, 8, 23, 15, 0, 0);
    assert.equal(
      formatEpisodeRelativeTime(twoMonthsAgo, now, { published: true }),
      "Há 2 meses",
    );

    const oneYearAgo = Date.UTC(2025, 10, 23, 15, 0, 0);
    assert.equal(
      formatEpisodeRelativeTime(oneYearAgo, now, { published: true }),
      "Há 1 ano",
    );
  });

  it("não exibe tempo relativo para episódios futuros, agendados ou não publicados", () => {
    const now = Date.UTC(2026, 10, 23, 15, 0, 0);

    // Futuro / agendado
    assert.equal(
      formatEpisodeRelativeTime(now + 10 * SECOND, now, { published: true }),
      null,
    );
    assert.equal(
      formatEpisodeRelativeTime(now + 2 * HOUR, now, { published: true }),
      null,
    );

    // Não publicado
    assert.equal(
      formatEpisodeRelativeTime(now - 5 * MINUTE, now, { published: false }),
      null,
    );

    // Sem data real de publicação
    assert.equal(
      formatEpisodeRelativeTime(null, now, { published: true }),
      null,
    );
  });

  it("calcula o próximo tick compartilhado apenas para a próxima transição visível", () => {
    const now = Date.UTC(2026, 10, 23, 15, 0, 0);

    assert.equal(getNextEpisodeRelativeTickMs([], now), null);
    assert.equal(
      getNextEpisodeRelativeTickMs(
        [{ published: true, publishedTimestamp: null }],
        now,
      ),
      null,
    );

    // Episódio lançado há 50s muda para "Há 1 minuto" em 10s (+50ms de margem)
    assert.equal(
      getNextEpisodeRelativeTickMs(
        [
          { published: true, publishedTimestamp: now - 3 * DAY },
          { published: true, publishedTimestamp: now - 50 * SECOND },
        ],
        now,
      ),
      10_050,
    );

    // Episódio agendado para daqui a 4s desperta exatamente ao liberar
    assert.equal(
      getNextEpisodeRelativeTickMs(
        [{ published: true, publishedTimestamp: now + 4 * SECOND }],
        now,
      ),
      4_050,
    );
  });

  it("prioriza publishedAt do episódio e faz fallback para createdAt do episódio quando publishedAt for nulo", () => {
    const realPublishedAt = "2026-11-23T14:55:00.000Z";
    const rowWithRealDate: PublicEpisodeRow = {
      id: "ep-real",
      animeId: "anime-1",
      seasonNumber: 1,
      number: 1,
      title: "Episódio 1",
      thumbnail: null,
      duration: null,
      synopsis: null,
      videoUrl: "https://cdn.example.com/ep1.m3u8",
      videoUrl2: null,
      videoUrl3: null,
      videoUrl4: null,
      videoUrl5: null,
      published: true,
      publishedAt: realPublishedAt,
      createdAt: "2026-11-20T10:00:00.000Z",
      updatedAt: "2026-11-23T14:59:50.000Z",
      animeTitle: "Anime Teste",
      animeTitleRomaji: "Anime Teste",
      animeTitleEnglish: null,
      animeTitleNative: null,
      animeCover: "https://cdn.example.com/cover.jpg",
      animeBanner: null,
      animeStatus: "RELEASING",
      animeEpisodesCount: 12,
      animeCreatedAt: "2026-11-01T00:00:00.000Z",
      animeUpdatedAt: "2026-11-23T14:59:59.000Z",
      seasonTitle: "Temporada 1",
    };

    // Episódio sem publishedAt mas com createdAt próprio do episódio
    const rowWithCreatedAtFallback: PublicEpisodeRow = {
      ...rowWithRealDate,
      id: "ep-created-fallback",
      animeId: "anime-2",
      publishedAt: null,
      createdAt: "2026-11-23T14:00:00.000Z",
      updatedAt: "2026-11-23T14:59:00.000Z",
      animeTitle: "Anime Com Fallback",
      animeCreatedAt: "2026-10-01T00:00:00.000Z",
      animeUpdatedAt: "2026-11-23T14:58:00.000Z",
    };

    // Episódio sem publishedAt e com createdAt ausente/inválido
    const rowWithoutAnyDate: PublicEpisodeRow = {
      ...rowWithRealDate,
      id: "ep-no-date",
      animeId: "anime-3",
      publishedAt: null,
      createdAt: "",
      updatedAt: "2026-11-23T14:59:00.000Z",
      animeTitle: "Anime Sem Data",
      animeCreatedAt: "2026-10-01T00:00:00.000Z",
      animeUpdatedAt: "2026-11-23T14:58:00.000Z",
    };

    const recent = resolvePublicRecentEpisodes(
      {
        status: "success",
        episodes: [rowWithRealDate, rowWithCreatedAtFallback, rowWithoutAnyDate],
        total: 3,
      },
      [],
    );

    const epReal = recent.find((e) => e.episodeId === "ep-real");
    const epFallback = recent.find((e) => e.episodeId === "ep-created-fallback");
    const epNoDate = recent.find((e) => e.episodeId === "ep-no-date");

    // 1. Prioridade absoluta para publishedAt do episódio
    assert.equal(epReal?.published, true);
    assert.equal(epReal?.publishedTimestamp, Date.parse(realPublishedAt));
    assert.equal(
      formatEpisodeRelativeTime(
        epReal?.publishedTimestamp,
        Date.UTC(2026, 10, 23, 15, 0, 0),
        { published: epReal?.published },
      ),
      "Há 5 minutos",
    );

    // 2. Quando publishedAt é null, usa fallback seguro em createdAt do próprio episódio (1 hora atrás)
    assert.equal(
      epFallback?.publishedTimestamp,
      Date.parse("2026-11-23T14:00:00.000Z"),
    );
    assert.equal(
      formatEpisodeRelativeTime(
        epFallback?.publishedTimestamp,
        Date.UTC(2026, 10, 23, 15, 0, 0),
        { published: epFallback?.published },
      ),
      "Há 1 hora",
    );

    // 3. NUNCA utiliza updatedAt do episódio nem datas do anime (animeCreatedAt/animeUpdatedAt)
    assert.notEqual(epFallback?.publishedTimestamp, Date.parse(rowWithCreatedAtFallback.updatedAt));
    assert.notEqual(epFallback?.publishedTimestamp, Date.parse(rowWithCreatedAtFallback.animeCreatedAt!));

    // 4. Sem publishedAt e sem createdAt do episódio: publishedTimestamp é null e oculta o indicador
    assert.equal(epNoDate?.publishedTimestamp, null);
    assert.equal(
      formatEpisodeRelativeTime(
        epNoDate?.publishedTimestamp,
        Date.UTC(2026, 10, 23, 15, 0, 0),
        { published: epNoDate?.published },
      ),
      null,
    );
  });

  it("transporta publishedAt real do banco (PGlite) até EpisodeCard, ignora criação de rascunho/edição recente e não confunde com duration", async () => {
    invalidateHomePublicEpisodesLocalCache();
    const pg = new PGlite();
    try {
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
          "status" text,
          "episodesCount" integer,
          "country_of_origin" text DEFAULT 'JP',
          "duplicate_of_id" text,
          "archived_at" timestamptz
        );
        CREATE TABLE "catalog_anime_id_alias" (
          "old_id" text PRIMARY KEY,
          "current_id" text NOT NULL,
          "anilist_id" integer
        );
        CREATE TABLE "catalog_season" (
          "animeId" text NOT NULL,
          "number" integer NOT NULL,
          "title" text
        );
        CREATE TABLE "catalog_episode" (
          "id" text PRIMARY KEY,
          "animeId" text NOT NULL,
          "seasonNumber" integer DEFAULT 1,
          "number" integer NOT NULL,
          "title" text,
          "thumbnail" text,
          "duration" text,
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
          "createdAt" timestamptz,
          "updatedAt" timestamptz
        );
        CREATE TABLE "episode_sources" (
          "id" text PRIMARY KEY,
          "episode_id" text NOT NULL,
          "lang" text,
          "status" text
        );
      `);

      const sql = Object.assign(async () => [], {
        query: async <T = Record<string, unknown>>(
          text: string,
          params: unknown[] = [],
        ) => {
          const res = await pg.query<T>(text, params);
          return res.rows;
        },
      }) as unknown as Sql;

      const baseNow = Date.now();
      const fiveMinAgoIso = new Date(baseNow - 5 * MINUTE).toISOString();
      const threeDaysAgoIso = new Date(baseNow - 3 * DAY).toISOString();
      const draftTenDaysAgoIso = new Date(baseNow - 10 * DAY).toISOString();
      const recentEditTenSecAgoIso = new Date(baseNow - 10 * SECOND).toISOString();

      await pg.query(`
        INSERT INTO "catalog_anime" ("id", "title", "anilistId", "titleRomaji", "cover", "country_of_origin")
        VALUES
          ('anime-rel-1', 'Anime Recente 5m', 950001, 'Anime Recente 5m', 'https://cdn.example.com/1.jpg', 'JP'),
          ('anime-rel-2', 'Anime Publicação Antiga Editada', 950002, 'Anime Publicação Antiga Editada', 'https://cdn.example.com/2.jpg', 'JP');
      `);

      // Ep 1: rascunho criado há 10 dias, publicado há 5 minutos
      // Ep 2: publicado há 3 dias, editado há 10 segundos (updatedAt recente NÃO pode sobrescrever publishedAt)
      await pg.query(
        `
        INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "duration", "videoUrl", "published", "publishedAt", "createdAt", "updatedAt")
        VALUES
          ('ep-rel-1', 'anime-rel-1', 1, 1, 'Ep 1', '24 min', 'https://cdn.example.com/e1.mp4', true, $1, $2, $1),
          ('ep-rel-2', 'anime-rel-2', 1, 4, 'Ep 4', '48 min', 'https://cdn.example.com/e2.mp4', true, $3, $2, $4);
        `,
        [fiveMinAgoIso, draftTenDaysAgoIso, threeDaysAgoIso, recentEditTenSecAgoIso],
      );

      const dbRes = await executeGetHomePublicEpisodes({
        sqlOverride: sql,
        redisOverride: null,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      } as Parameters<typeof executeGetHomePublicEpisodes>[0]);
      assert.equal(dbRes.status, "success");

      const recent = resolvePublicRecentEpisodes(dbRes, []);
      const epRecent = recent.find((e) => e.episodeId === "ep-rel-1") as PublishedEpisode;
      const epEdited = recent.find((e) => e.episodeId === "ep-rel-2") as PublishedEpisode;

      assert.ok(epRecent);
      assert.ok(epEdited);
      // Preserva ordem original (ep-rel-1 publicado há 5m antes de ep-rel-2 publicado há 3d mesmo após edição recente)
      assert.equal(recent[0]?.episodeId, "ep-rel-1");
      assert.equal(recent[1]?.episodeId, "ep-rel-2");

      // Renderiza EpisodeCard em SSR
      const renderCard = async (
        episode: PublishedEpisode,
        relativeTimeNowMs?: number,
      ) => {
        const rootRoute = createRootRoute({
          component: () =>
            React.createElement(EpisodeCard, {
              episode,
              ...(relativeTimeNowMs !== undefined ? { relativeTimeNowMs } : {}),
            }),
        });
        const router = createRouter({
          routeTree: rootRoute,
          history: createMemoryHistory({ initialEntries: ["/"] }),
        });
        await router.load();
        return renderToStaticMarkup(React.createElement(RouterProvider, { router }));
      };

      const html5m = await renderCard(epRecent, baseNow);
      assert.match(html5m, /Episódio 1/);
      assert.doesNotMatch(html5m, /24 min/);
      assert.match(html5m, /data-testid="episode-relative-time"[^>]*>.*Há 5 minutos/);

      // Publicação antiga (3 dias) com edição recente (10s atrás) mostra "Há 3 dias" (não "Agora mesmo")
      const htmlEdited = await renderCard(epEdited, baseNow);
      assert.match(htmlEdited, /Episódio 4/);
      assert.doesNotMatch(htmlEdited, /48 min/);
      assert.match(htmlEdited, /data-testid="episode-relative-time"[^>]*>.*Há 3 dias/);
      assert.doesNotMatch(htmlEdited, /Agora mesmo/);

      // Mesmo sem passar relativeTimeNowMs explicitamente, renderiza usando Date.now()
      const htmlStandalone = await renderCard(epEdited);
      assert.match(htmlStandalone, /data-testid="episode-relative-time"[^>]*>.*Há 3 dias/);

      // Timestamp ausente ou inválido não exibe nada falso
      const htmlNoTimestamp = await renderCard(
        { ...epRecent, publishedTimestamp: null },
        baseNow,
      );
      assert.doesNotMatch(htmlNoTimestamp, /data-testid="episode-relative-time"/);
      assert.match(htmlNoTimestamp, /Episódio 1/);
    } finally {
      await pg.close();
    }
  });
});

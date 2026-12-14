import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";

import { getSql } from "@/lib/db";
import {
  executeAdminUpsertCatalogAnime,
} from "@/lib/catalog-admin-ops.server";
import {
  applyDbCatalogOverlayToHome,
  buildLocalAnimeFromDb,
  invalidateCatalogIndex,
  loadCatalogIndex,
  mergeCurrentSeasonDbItems,
  mergeRowIntoSlim,
  type CatalogIndex,
  type DbCatalogAnimeRow,
} from "@/lib/catalog-server-overlay.server";
import {
  executeGetHomePublicEpisodes,
  invalidateHomePublicEpisodesLocalCache,
} from "@/lib/home-episodes";
import {
  executeGetHomeRecentlyAdded,
  resetHomeRecentlyAddedTestState,
} from "@/lib/home-recently-added.server";
import { getEmergencyFallbackCatalog } from "@/lib/fallback-catalog";
import { overlaySeasonList } from "@/lib/overlay";
import {
  BLOCKED_ANILIST_IDS,
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import { overlaySlim } from "@/lib/store";
import {
  getTursoHomeRecentlyAdded,
} from "@/lib/turso-catalog-read.server";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";
import { resetTursoCatalogReadinessCacheForTests } from "@/lib/turso-catalog-config";
import { HomeRecentlyAddedSection } from "@/components/home-recently-added-section";
import {
  localToAnime,
  type HomeCatalog,
  type LocalAnime,
  type SlimAnime,
} from "@/lib/types";
import {
  currentAnimeSeason,
  matchesAnimeSeasonYear,
  stepAnimeSeason,
} from "@/lib/utils";
import { executeBrowseCatalog, invalidateServerCatalogCaches } from "@/lib/api";

function makeSlim(
  id: string,
  overrides: Partial<SlimAnime> = {},
): SlimAnime {
  return {
    id,
    titles: {
      romaji: overrides.titles?.romaji ?? `Anime ${id}`,
      english: overrides.titles?.english ?? `Anime ${id}`,
      native: overrides.titles?.native ?? "",
    },
    cover: "https://cdn.example.com/cover.jpg",
    banner: "",
    synopsis: "",
    score: 80,
    genres: ["Action"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: null,
    year: null,
    trailerId: null,
    source: "anilist",
    hasEpisode: false,
    isDubbed: false,
    countryOfOrigin: "JP",
    ...overrides,
  };
}

function makeLocal(
  id: string,
  overrides: Partial<LocalAnime> = {},
): LocalAnime {
  return {
    id,
    titleRomaji: overrides.titleRomaji ?? `Local ${id}`,
    titleEnglish: overrides.titleEnglish ?? `Local ${id}`,
    titleNative: "",
    cover: "https://cdn.example.com/local-cover.jpg",
    banner: "",
    synopsis: "",
    score: 80,
    genres: ["Action"],
    format: "TV",
    status: "FINISHED",
    episodesCount: 12,
    season: null,
    year: null,
    trailerId: null,
    hidden: false,
    countryOfOrigin: "JP",
    seasons: [],
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

function buildCatalogIndexFromRows(rows: DbCatalogAnimeRow[]): CatalogIndex {
  const byId = new Map<string, DbCatalogAnimeRow>();
  const byAnilistId = new Map<number, DbCatalogAnimeRow>();
  const byMalId = new Map<number, DbCatalogAnimeRow>();
  const byKitsuId = new Map<number, DbCatalogAnimeRow>();

  for (const row of rows) {
    if (row.hidden) continue;
    byId.set(row.id, row);
    if (row.anilistId && !byAnilistId.has(row.anilistId)) {
      byAnilistId.set(row.anilistId, row);
    }
    if (row.malId && !byMalId.has(row.malId)) {
      byMalId.set(row.malId, row);
    }
    if (row.kitsuId && !byKitsuId.has(row.kitsuId)) {
      byKitsuId.set(row.kitsuId, row);
    }
  }

  return { byId, byAnilistId, byMalId, byKitsuId };
}

function makeBaseHomeCatalog(
  seasonCode: "WINTER" | "SPRING" | "SUMMER" | "FALL",
  seasonYear: number,
  seasonItems: SlimAnime[] = [],
): HomeCatalog {
  return {
    todaySchedule: [],
    trending: [],
    popular: [],
    top: [],
    season: seasonItems,
    releases: [],
    seasonName: "Temporada",
    seasonYear,
    seasonCode,
    source: "anilist",
    genres: [],
  };
}

describe("Separação estrita entre Animes Recém-Adicionados, Episódios Recentes e Animes da Temporada", () => {
  const runId = Date.now();
  const testAnimeIds: string[] = [];
  const testEpisodeIds: string[] = [];
  const tursoClients: Client[] = [];

  const cur = currentAnimeSeason();
  const prevSeason = stepAnimeSeason(cur.season, cur.year, -1);

  beforeEach(() => {
    resetHomeRecentlyAddedTestState();
    invalidateHomePublicEpisodesLocalCache();
    invalidateServerCatalogCaches();
    resetTursoCatalogReadinessCacheForTests();
  });

  after(async () => {
    const sql = await getSql();
    if (testEpisodeIds.length > 0) {
      await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = ANY($1::text[]);`, [
        testEpisodeIds,
      ]);
    }
    if (testAnimeIds.length > 0) {
      await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = ANY($1::text[]);`, [
        testAnimeIds,
      ]);
      await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`, [
        testAnimeIds,
      ]);
    }
    for (const c of tursoClients) {
      c.close();
    }
  });

  it("1. Cadastro de anime sem episódios publicados (temporada nula ou passada) entra em Animes Recém-Adicionados e NÃO entra em Animes da Temporada", async () => {
    const sql = await getSql();
    const idNoSeason = `sep-no-ep-null-${runId}`;
    const idPastSeason = `sep-no-ep-past-${runId}`;
    testAnimeIds.push(idNoSeason, idPastSeason);

    await executeAdminUpsertCatalogAnime({
      id: idNoSeason,
      title: `Sem Temporada Sem Ep ${runId}`,
      anilistId: 991001,
      season: null,
      year: null,
      countryOfOrigin: "JP",
      hidden: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });

    await executeAdminUpsertCatalogAnime({
      id: idPastSeason,
      title: `Temporada Passada Sem Ep ${runId}`,
      anilistId: 991002,
      season: prevSeason.season,
      year: prevSeason.year,
      countryOfOrigin: "JP",
      hidden: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });

    const recentRes = await executeGetHomeRecentlyAdded({
      sqlOverride: sql,
      bypassCache: true,
    });
    assert.equal(
      recentRes.items.some((i) => i.id === idNoSeason),
      false,
      "Anime sem episódio publicado não deve aparecer em Recém-Adicionados",
    );
    assert.equal(
      recentRes.items.some((i) => i.id === idPastSeason),
      false,
      "Anime de temporada passada sem episódio publicado não deve aparecer em Recém-Adicionados",
    );

    const index = buildCatalogIndexFromRows([
      {
        id: idNoSeason,
        title: `Sem Temporada Sem Ep ${runId}`,
        anilistId: 991001,
        malId: null,
        kitsuId: null,
        titleRomaji: `Sem Temporada Sem Ep ${runId}`,
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "FINISHED",
        episodesCount: 12,
        year: null,
        season: null,
        genres: [],
        trailerId: null,
        hidden: false,
        score: null,
        updatedAt: new Date().toISOString(),
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: false,
        hasDubbedEpisode: false,
      },
      {
        id: idPastSeason,
        title: `Temporada Passada Sem Ep ${runId}`,
        anilistId: 991002,
        malId: null,
        kitsuId: null,
        titleRomaji: `Temporada Passada Sem Ep ${runId}`,
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "FINISHED",
        episodesCount: 12,
        year: prevSeason.year,
        season: prevSeason.season,
        genres: [],
        trailerId: null,
        hidden: false,
        score: null,
        updatedAt: new Date().toISOString(),
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: false,
        hasDubbedEpisode: false,
      },
    ]);

    const overlaidHome = await applyDbCatalogOverlayToHome(
      makeBaseHomeCatalog(cur.season, cur.year),
      {
        catalogIndex: index,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
    );
    assert.equal(overlaidHome.season.some((i) => i.id === idNoSeason), false);
    assert.equal(overlaidHome.season.some((i) => i.id === idPastSeason), false);
  });

  it("2. Publicação do primeiro episódio do mesmo anime entra em Episódios Recentes, permanece em Animes Recém-Adicionados e NÃO entra em Animes da Temporada", async () => {
    const sql = await getSql();
    const idNoSeason = `sep-first-ep-${runId}`;
    const epId = `ep-sep-first-${runId}`;
    testAnimeIds.push(idNoSeason);
    testEpisodeIds.push(epId);

    await executeAdminUpsertCatalogAnime({
      id: idNoSeason,
      title: `Primeiro Episódio ${runId}`,
      anilistId: 991003,
      season: null,
      year: null,
      countryOfOrigin: "JP",
      hidden: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });

    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
       VALUES ($1, $2, 1, 1, 'Episódio 1', 'https://cdn.example.com/first-ep.mp4', true, NOW() + INTERVAL '5 minutes');`,
      [epId, idNoSeason],
    );

    const recentRes = await executeGetHomeRecentlyAdded({
      sqlOverride: sql,
      bypassCache: true,
    });
    const foundRecent = recentRes.items.find((i) => i.id === idNoSeason);
    assert.ok(foundRecent, "Anime antigo/sem temporada entra em Recém-Adicionados ao receber episódio publicado");
    assert.equal(foundRecent.hasEpisode, true);

    const epsRes = await executeGetHomePublicEpisodes({ sqlOverride: sql });
    assert.equal(epsRes.status, "success");
    assert.ok(
      epsRes.episodes.some((ep) => ep.id === epId && ep.animeId === idNoSeason),
      "Episódio publicado deve aparecer em Episódios Recentes",
    );

    const index = buildCatalogIndexFromRows([
      {
        id: idNoSeason,
        title: `Primeiro Episódio ${runId}`,
        anilistId: 991003,
        malId: null,
        kitsuId: null,
        titleRomaji: `Primeiro Episódio ${runId}`,
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: null,
        season: null,
        genres: [],
        trailerId: null,
        hidden: false,
        score: null,
        updatedAt: new Date().toISOString(),
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: true,
        hasDubbedEpisode: false,
      },
    ]);
    const overlaidHome = await applyDbCatalogOverlayToHome(
      makeBaseHomeCatalog(cur.season, cur.year),
      {
        catalogIndex: index,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
    );
    assert.equal(overlaidHome.season.some((i) => i.id === idNoSeason), false);
  });

  it("3. Publicação de episódio em anime de temporada passada NÃO o reclassifica para a temporada atual", async () => {
    const pastYear = cur.year - 2;
    const pastSeason = cur.season === "WINTER" ? "FALL" : "WINTER";
    const pastRow: DbCatalogAnimeRow = {
      id: `past-repub-${runId}`,
      title: `Clássico Passado ${runId}`,
      anilistId: 991004,
      malId: null,
      kitsuId: null,
      titleRomaji: `Clássico Passado ${runId}`,
      titleEnglish: null,
      titleNative: null,
      cover: "https://cdn.example.com/past.jpg",
      banner: null,
      synopsis: null,
      format: "TV",
      status: "FINISHED",
      episodesCount: 24,
      year: pastYear,
      season: pastSeason,
      genres: ["Action"],
      trailerId: null,
      hidden: false,
      score: 88,
      updatedAt: new Date().toISOString(),
      countryOfOrigin: "JP",
      duplicateOfId: null,
      hasEpisode: true,
      hasDubbedEpisode: false,
    };

    const index = buildCatalogIndexFromRows([pastRow]);

    const contaminatedRemote = makeSlim("991004", {
      anilistId: 991004,
      season: pastSeason,
      year: pastYear,
      hasEpisode: true,
    });
    const nullSeasonRemote = makeSlim("untagged-remote", {
      season: null,
      year: null,
      hasEpisode: true,
    });

    const overlaidHome = await applyDbCatalogOverlayToHome(
      makeBaseHomeCatalog(cur.season, cur.year, [contaminatedRemote, nullSeasonRemote]),
      {
        catalogIndex: index,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
    );
    assert.equal(overlaidHome.season.length, 0);

    const clientSeason = overlaySeasonList(
      [contaminatedRemote, nullSeasonRemote],
      [
        makeLocal(`past-repub-${runId}`, {
          anilistId: 991004,
          season: pastSeason,
          year: pastYear,
        }),
        makeLocal(`local-no-season-${runId}`, {
          season: null,
          year: cur.year,
        }),
      ],
      cur.season,
      cur.year,
    );
    assert.equal(clientSeason.length, 0);

    const browseSeason = await executeBrowseCatalog(
      { section: "season", season: cur.season, year: cur.year, page: 1 },
      {
        allowBlocked: true,
        fetchFreshFn: async () => ({
          items: [contaminatedRemote, nullSeasonRemote],
          page: 1,
          hasNext: false,
          source: "jikan",
        }),
      },
    );
    assert.equal(
      browseSeason.items.some(
        (i) => i.anilistId === 991004 || i.id === "untagged-remote",
      ),
      false,
    );
  });

  it("4. Anime cadastrado na temporada atual aparece em Animes da Temporada sem quebrar Animes Recém-Adicionados", async () => {
    const sql = await getSql();
    const curId = `sep-current-${runId}`;
    const epId = `ep-sep-current-${runId}`;
    testAnimeIds.push(curId);
    testEpisodeIds.push(epId);

    await executeAdminUpsertCatalogAnime({
      id: curId,
      title: `Temporada Atual ${runId}`,
      anilistId: 991005,
      season: cur.season,
      year: cur.year,
      countryOfOrigin: "JP",
      hidden: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
       VALUES ($1, $2, 1, 1, 'Ep 1', 'https://cdn.example.com/cur.mp4', true, CURRENT_TIMESTAMP);`,
      [epId, curId],
    );

    const recentRes = await executeGetHomeRecentlyAdded({
      sqlOverride: sql,
      bypassCache: true,
    });
    assert.ok(recentRes.items.some((i) => i.id === curId));

    const index = buildCatalogIndexFromRows([
      {
        id: curId,
        title: `Temporada Atual ${runId}`,
        anilistId: 991005,
        malId: null,
        kitsuId: null,
        titleRomaji: `Temporada Atual ${runId}`,
        titleEnglish: null,
        titleNative: null,
        cover: "https://cdn.example.com/cur.jpg",
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: ["Action"],
        trailerId: null,
        hidden: false,
        score: 85,
        updatedAt: new Date().toISOString(),
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: true,
        hasDubbedEpisode: false,
      },
    ]);

    const overlaidHome = await applyDbCatalogOverlayToHome(
      makeBaseHomeCatalog(cur.season, cur.year),
      {
        catalogIndex: index,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
    );
    assert.ok(overlaidHome.season.some((i) => i.id === curId));

    const browseCur = await executeBrowseCatalog(
      { section: "season", season: cur.season, year: cur.year, page: 1 },
      {
        allowBlocked: true,
        fetchFreshFn: async () => ({
          items: [
            makeSlim("991005", {
              anilistId: 991005,
              season: cur.season,
              year: cur.year,
            }),
          ],
          page: 1,
          hasNext: false,
          source: "anilist",
        }),
      },
    );
    assert.ok(browseCur.items.some((i) => i.anilistId === 991005));
  });

  it("5. Atualização de anime preserva classificação legítima de temporadas anteriores", () => {
    const oldRemote = makeSlim("5114", {
      anilistId: 5114,
      season: "SPRING",
      year: 2009,
    });
    const episodeOnlyStubRow: DbCatalogAnimeRow = {
      id: "anilist-5114",
      title: "Fullmetal Alchemist: Brotherhood",
      anilistId: 5114,
      malId: 5114,
      kitsuId: 3936,
      titleRomaji: "Fullmetal Alchemist: Brotherhood",
      titleEnglish: "Fullmetal Alchemist: Brotherhood",
      titleNative: null,
      cover: null,
      banner: null,
      synopsis: null,
      format: "TV",
      status: "FINISHED",
      episodesCount: 64,
      year: null,
      season: null,
      genres: null,
      trailerId: null,
      hidden: false,
      score: 91,
      updatedAt: new Date().toISOString(),
      hasEpisode: true,
      hasDubbedEpisode: false,
    };

    const merged = mergeRowIntoSlim(oldRemote, episodeOnlyStubRow);
    assert.equal(merged.season, "SPRING");
    assert.equal(merged.year, 2009);
    assert.equal(matchesAnimeSeasonYear(merged, "SPRING", 2009), true);
    assert.equal(matchesAnimeSeasonYear(merged, cur.season, cur.year), false);

    const historicalSeason = overlaySeasonList(
      [merged],
      [makeLocal("anilist-5114", { anilistId: 5114, season: "SPRING", year: 2009 })],
      "SPRING",
      2009,
    );
    assert.equal(historicalSeason.length, 1);
    assert.equal(historicalSeason[0].season, "SPRING");
    assert.equal(historicalSeason[0].year, 2009);
  });

  it("6. Não há duplicação nem contaminação indevida entre versões legendada e dublada", async () => {
    const remoteSub = makeSlim("777001", {
      anilistId: 777001,
      titles: { romaji: "Kaguya-sama", english: "Kaguya-sama", native: "" },
      hasEpisode: true,
      isDubbed: false,
      season: cur.season,
      year: cur.year,
    });
    const remoteDub = makeSlim("local-dub-777001", {
      anilistId: 777001,
      duplicateOfId: "777001",
      titles: {
        romaji: "Kaguya-sama (Dublado)",
        english: "Kaguya-sama (Dublado)",
        native: "",
      },
      hasEpisode: true,
      isDubbed: true,
      season: cur.season,
      year: cur.year,
    });
    const localDub = makeLocal("local-dub-777001", {
      anilistId: 777001,
      duplicateOfId: "777001",
      titleRomaji: "Kaguya-sama (Dublado)",
      titleEnglish: "Kaguya-sama (Dublado)",
      season: cur.season,
      year: cur.year,
    });

    const overlaid = overlaySlim([remoteSub, remoteDub], [localDub], localToAnime, {
      includeExtras: false,
    });
    assert.equal(overlaid.length, 2);
    assert.equal(overlaid[0].id, "777001");
    assert.equal(overlaid[0].isDubbed, false);
    assert.equal(overlaid[1].id, "local-dub-777001");
    assert.equal(overlaid.filter((i) => i.id === "local-dub-777001").length, 1);

    const seasonIndex = buildCatalogIndexFromRows([
      {
        id: "777001",
        title: "Kaguya-sama",
        anilistId: 777001,
        malId: null,
        kitsuId: null,
        titleRomaji: "Kaguya-sama",
        titleEnglish: "Kaguya-sama",
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: [],
        trailerId: null,
        hidden: false,
        score: 85,
        updatedAt: new Date().toISOString(),
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: true,
        hasDubbedEpisode: false,
      },
      {
        id: "local-dub-777001",
        title: "Kaguya-sama (Dublado)",
        anilistId: null,
        malId: null,
        kitsuId: null,
        titleRomaji: "Kaguya-sama (Dublado)",
        titleEnglish: "Kaguya-sama (Dublado)",
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: [],
        trailerId: null,
        hidden: false,
        score: 85,
        updatedAt: new Date().toISOString(),
        countryOfOrigin: "JP",
        duplicateOfId: "777001",
        hasEpisode: true,
        hasDubbedEpisode: true,
      },
    ]);
    const homeWithSub = await applyDbCatalogOverlayToHome(
      makeBaseHomeCatalog(cur.season, cur.year, [remoteSub]),
      {
        catalogIndex: seasonIndex,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
    );
    assert.deepEqual(
      homeWithSub.season.map((s) => s.id),
      ["777001"],
    );

    const rootRoute = createRootRoute({
      component: () =>
        React.createElement(HomeRecentlyAddedSection, {
          status: "success",
          initialItems: [remoteSub, remoteSub, remoteDub],
        }),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    const html = renderToStaticMarkup(React.createElement(RouterProvider, { router }));
    assert.equal(html.match(/\/anime\/777001/g)?.length ?? 0, 1);
    assert.equal(html.match(/\/anime\/local-dub-777001/g)?.length ?? 0, 1);
  });

  it("7. Respeito a hidden, archived, CN e blocklist em Recém-Adicionados e Temporada", async () => {
    const sql = await getSql();
    const idHidden = `sep-hid-${runId}`;
    const idArchived = `sep-arc-${runId}`;
    const idCn = `sep-cn-${runId}`;
    const idBlocked = `sep-blk-${runId}`;
    testAnimeIds.push(idHidden, idArchived, idCn, idBlocked);

    await executeAdminUpsertCatalogAnime({
      id: idHidden,
      title: `Oculto ${runId}`,
      anilistId: 991010,
      season: cur.season,
      year: cur.year,
      countryOfOrigin: "JP",
      hidden: true,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await executeAdminUpsertCatalogAnime({
      id: idArchived,
      title: `Arquivado ${runId}`,
      anilistId: 991011,
      season: cur.season,
      year: cur.year,
      countryOfOrigin: "JP",
      hidden: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await sql.query(`UPDATE "catalog_anime" SET "archived_at" = NOW() WHERE "id" = $1;`, [
      idArchived,
    ]);
    await executeAdminUpsertCatalogAnime({
      id: idCn,
      title: `Donghua ${runId}`,
      anilistId: 991012,
      season: cur.season,
      year: cur.year,
      countryOfOrigin: "CN",
      hidden: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await executeAdminUpsertCatalogAnime({
      id: idBlocked,
      title: `Bloqueado ${runId}`,
      anilistId: BLOCKED_ANILIST_IDS[0],
      season: cur.season,
      year: cur.year,
      countryOfOrigin: "JP",
      hidden: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });

    const recentRes = await executeGetHomeRecentlyAdded({
      sqlOverride: sql,
      bypassCache: true,
    });
    for (const forbidden of [idHidden, idArchived, idCn, idBlocked]) {
      assert.equal(recentRes.items.some((i) => i.id === forbidden), false);
    }

    const visCtx: VisibilityIndexContext = {
      ...EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      blockedCatalogIds: new Set([idHidden, idArchived, idCn, idBlocked]),
      blockedAnilistIds: new Set([BLOCKED_ANILIST_IDS[0], 991010, 991011, 991012]),
    };
    const index = buildCatalogIndexFromRows([
      {
        id: idHidden,
        title: "Hidden",
        anilistId: 991010,
        malId: null,
        kitsuId: null,
        titleRomaji: "Hidden",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: [],
        trailerId: null,
        hidden: true,
        score: null,
        updatedAt: new Date().toISOString(),
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: true,
      },
      {
        id: idCn,
        title: "CN",
        anilistId: 991012,
        malId: null,
        kitsuId: null,
        titleRomaji: "CN",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: [],
        trailerId: null,
        hidden: false,
        score: null,
        updatedAt: new Date().toISOString(),
        countryOfOrigin: "CN",
        duplicateOfId: null,
        hasEpisode: true,
      },
      {
        id: idBlocked,
        title: "Blocked",
        anilistId: BLOCKED_ANILIST_IDS[0],
        malId: null,
        kitsuId: null,
        titleRomaji: "Blocked",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: [],
        trailerId: null,
        hidden: false,
        score: null,
        updatedAt: new Date().toISOString(),
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: true,
      },
    ]);

    const homeRes = await applyDbCatalogOverlayToHome(
      makeBaseHomeCatalog(cur.season, cur.year),
      { catalogIndex: index, visCtx },
    );
    assert.equal(homeRes.season.length, 0);
  });

  it("8. Preserva distinção entre erro real e lista vazia em Animes Recém-Adicionados (Neon e Turso)", async () => {
    const mockEmptySql = { query: async () => [] };
    const neonEmpty = await executeGetHomeRecentlyAdded({
      sqlOverride: mockEmptySql as never,
      bypassCache: true,
    });
    assert.equal(neonEmpty.status, "empty");
    assert.deepEqual(neonEmpty.items, []);

    const mockErrorSql = {
      query: async () => {
        throw new Error("Simulated Neon outage");
      },
    };
    const neonError = await executeGetHomeRecentlyAdded({
      sqlOverride: mockErrorSql as never,
      bypassCache: true,
    });
    assert.equal(neonError.status, "error");
    assert.equal(neonError.errorCode, "DB_QUERY_ERROR");
    assert.deepEqual(neonError.items, []);

    const client = createClient({ url: ":memory:" });
    tursoClients.push(client);
    await ensureTursoCatalogSchema({ clientOverride: client });

    const tursoEmpty = await getTursoHomeRecentlyAdded({
      clientOverride: client,
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      bypassCache: true,
    });
    assert.equal(tursoEmpty.status, "empty");
    assert.deepEqual(tursoEmpty.items, []);

    const brokenTurso = {
      execute: async () => {
        throw new Error("Simulated Turso outage");
      },
    } as unknown as Client;
    const tursoError = await getTursoHomeRecentlyAdded({
      clientOverride: brokenTurso,
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      bypassCache: true,
    });
    assert.equal(tursoError.status, "error");
    assert.equal(tursoError.errorCode, "TURSO_QUERY_ERROR");
    assert.deepEqual(tursoError.items, []);
  });

  it("9. Ordem das seções na Home permanece Episódios Recentes -> Animes Recém-Adicionados -> Animes da Temporada", () => {
    const indexSource = readFileSync(
      resolve(process.cwd(), "src/routes/index.tsx"),
      "utf8",
    );
    const recentEpPos = indexSource.indexOf("<RecentEpisodesSection");
    const recentlyAddedPos = indexSource.indexOf("<HomeRecentlyAddedSection");
    const seasonRowPos = indexSource.indexOf("<SeasonAnimeRow");

    assert.ok(recentEpPos > 0);
    assert.ok(recentlyAddedPos > recentEpPos);
    assert.ok(seasonRowPos > recentlyAddedPos);
  });

  it("10. Fallback de contingência e helper estrito matchesAnimeSeasonYear não inferem temporada", () => {
    assert.equal(matchesAnimeSeasonYear({ season: null, year: cur.year }, cur.season, cur.year), false);
    assert.equal(matchesAnimeSeasonYear({ season: "", year: cur.year }, cur.season, cur.year), false);
    assert.equal(matchesAnimeSeasonYear({ season: cur.season, year: null }, cur.season, cur.year), false);
    assert.equal(matchesAnimeSeasonYear({ season: cur.season, year: cur.year }, cur.season, cur.year), true);

    const fallback = getEmergencyFallbackCatalog();
    assert.equal(fallback.seasonCode, cur.season);
    assert.equal(fallback.seasonYear, cur.year);
    for (const item of fallback.season) {
      assert.equal(matchesAnimeSeasonYear(item, cur.season, cur.year), true);
    }
  });

  it("11. Turso: ordenação por última publicação de episódio, retorno ao topo, deduplicação de episódios/aliases e bloqueio de rascunho/fonte inválida", async () => {
    const client = createClient({ url: ":memory:" });
    tursoClients.push(client);
    await ensureTursoCatalogSchema({ clientOverride: client });

    // 1. Anime da temporada atual com ep antigo
    await client.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "season", "year", "country_of_origin", "hidden", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, ?, 'JP', 0, '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')`,
      args: ["turso-season-1", "Season Anime", 500001, cur.season, cur.year],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
            VALUES (?, ?, 1, 1, 'Ep 1', 'https://cdn.example.com/s1.mp4', 1, '2026-03-05T10:00:00.000Z', '2026-03-05T10:00:00.000Z')`,
      args: ["ep-ts-1", "turso-season-1"],
    });

    // 2. Anime antigo fora de temporada com 2 episódios e createdAt antigo, mas ep2 mais recente que todos
    await client.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "season", "year", "country_of_origin", "hidden", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, ?, 'JP', 0, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`,
      args: ["turso-old-1", "Classic Anime", 500002, "WINTER", 2020],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
            VALUES (?, ?, 1, 1, 'Ep 1', 'https://cdn.example.com/o1.mp4', 1, '2026-03-01T10:00:00.000Z', '2026-03-01T10:00:00.000Z')`,
      args: ["ep-to-1", "turso-old-1"],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
            VALUES (?, ?, 1, 2, 'Ep 2', 'https://cdn.example.com/o2.mp4', 1, '2026-03-10T10:00:00.000Z', '2026-03-10T10:00:00.000Z')`,
      args: ["ep-to-2", "turso-old-1"],
    });

    // 3. Anime novo cadastrado SEM episódio publicado (updatedAt muito novo!) -> NÃO deve aparecer
    await client.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "season", "year", "country_of_origin", "hidden", "createdAt", "updatedAt")
            VALUES (?, ?, ?, ?, ?, 'JP', 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      args: ["turso-no-ep", "No Ep Show", 500003, cur.season, cur.year],
    });

    // 4. Anime com episódio apenas draft (published=0) e anime com URL bloqueada -> NÃO devem aparecer
    await client.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "country_of_origin", "hidden", "createdAt", "updatedAt")
            VALUES (?, ?, ?, 'JP', 0, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`,
      args: ["turso-draft", "Draft Only", 500004],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
            VALUES (?, ?, 1, 1, 'Draft', 'https://cdn.example.com/d.mp4', 0, NULL, '2026-11-01T00:00:00.000Z')`,
      args: ["ep-td-1", "turso-draft"],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "country_of_origin", "hidden", "createdAt", "updatedAt")
            VALUES (?, ?, ?, 'JP', 0, '2026-11-02T00:00:00.000Z', '2026-11-02T00:00:00.000Z')`,
      args: ["turso-badsrc", "Blocked Src", 500005],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
            VALUES (?, ?, 1, 1, 'Bad', 'https://www.netflix.com/watch/123', 1, '2026-11-02T00:00:00.000Z', '2026-11-02T00:00:00.000Z')`,
      args: ["ep-tb-1", "turso-badsrc"],
    });

    // 5. Anime alias-linked (episódio ligado ao old_id arquivado) -> deve resolver e aparecer
    await client.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "country_of_origin", "hidden", "archived_at", "createdAt", "updatedAt")
            VALUES (?, ?, NULL, 'JP', 0, '2025-06-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z')`,
      args: ["turso-aliased-old", "Aliased Anime Old"],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "country_of_origin", "hidden", "createdAt", "updatedAt")
            VALUES (?, ?, ?, 'JP', 0, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      args: ["turso-aliased-cur", "Aliased Anime", 500006],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id")
            VALUES (?, ?, ?)`,
      args: ["turso-aliased-old", "turso-aliased-cur", 500006],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
            VALUES (?, ?, 1, 1, 'Alias Ep', 'https://cdn.example.com/alias.mp4', 1, '2026-03-07T10:00:00.000Z', '2026-03-07T10:00:00.000Z')`,
      args: ["ep-tal-1", "turso-aliased-old"],
    });

    let res = await getTursoHomeRecentlyAdded({
      clientOverride: client,
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      bypassCache: true,
    });
    assert.equal(res.status, "success");
    assert.deepEqual(
      res.items.map((i) => i.id),
      ["turso-old-1", "turso-aliased-cur", "turso-season-1"],
    );

    // Nova publicação em turso-season-1 deve movê-lo de volta ao topo
    await client.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt", "createdAt")
            VALUES (?, ?, 1, 2, 'Ep 2', 'https://cdn.example.com/s2.mp4', 1, '2026-03-15T10:00:00.000Z', '2026-03-15T10:00:00.000Z')`,
      args: ["ep-ts-2", "turso-season-1"],
    });

    res = await getTursoHomeRecentlyAdded({
      clientOverride: client,
      visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      bypassCache: true,
    });
    assert.deepEqual(
      res.items.map((i) => i.id),
      ["turso-season-1", "turso-old-1", "turso-aliased-cur"],
    );
  });

  it("12. Publicar episódio de anime da temporada NÃO altera a ordem nem a composição de Animes da Temporada", async () => {
    const itemA = makeSlim("season-a", {
      titles: { romaji: "Anime A", english: "Anime A", native: "" },
      season: cur.season,
      year: cur.year,
      hasEpisode: false,
    });
    const itemB = makeSlim("season-b", {
      titles: { romaji: "Anime B", english: "Anime B", native: "" },
      season: cur.season,
      year: cur.year,
      hasEpisode: false,
    });

    const indexBefore = buildCatalogIndexFromRows([
      {
        id: "season-a",
        title: "Anime A",
        anilistId: 800001,
        malId: null,
        kitsuId: null,
        titleRomaji: "Anime A",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: [],
        trailerId: null,
        hidden: false,
        score: 80,
        updatedAt: "2026-01-01T00:00:00.000Z",
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: false,
      },
      {
        id: "season-b",
        title: "Anime B",
        anilistId: 800002,
        malId: null,
        kitsuId: null,
        titleRomaji: "Anime B",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: [],
        trailerId: null,
        hidden: false,
        score: 85,
        updatedAt: "2026-01-02T00:00:00.000Z",
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: false,
      },
    ]);

    const homeBefore = await applyDbCatalogOverlayToHome(
      makeBaseHomeCatalog(cur.season, cur.year, [itemA, itemB]),
      {
        catalogIndex: indexBefore,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
    );

    assert.deepEqual(
      homeBefore.season.map((i) => i.id),
      ["season-a", "season-b"],
    );

    const indexAfter = buildCatalogIndexFromRows([
      {
        id: "season-a",
        title: "Anime A",
        anilistId: 800001,
        malId: null,
        kitsuId: null,
        titleRomaji: "Anime A",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: [],
        trailerId: null,
        hidden: false,
        score: 80,
        updatedAt: "2026-01-01T00:00:00.000Z",
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: false,
      },
      {
        id: "season-b",
        title: "Anime B",
        anilistId: 800002,
        malId: null,
        kitsuId: null,
        titleRomaji: "Anime B",
        titleEnglish: null,
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: [],
        trailerId: null,
        hidden: false,
        score: 85,
        updatedAt: "2026-01-03T00:00:00.000Z",
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: true,
      },
    ]);

    const homeAfter = await applyDbCatalogOverlayToHome(
      makeBaseHomeCatalog(cur.season, cur.year, [itemA, itemB]),
      {
        catalogIndex: indexAfter,
        visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      },
    );

    assert.deepEqual(
      homeAfter.season.map((i) => i.id),
      ["season-a", "season-b"],
      "Publicar episódio não deve alterar a ordem de Animes da Temporada",
    );
  });

  it("13. Fool Night Dublado NÃO entra em Animes da Temporada (server/client), mas permanece em Animes Recém-Adicionados e no catálogo sem alterar Fool Night original", async () => {
    const sql = await getSql();
    const foolSubId = "anilist-213457";
    const foolDubId = "local-a96d58dd-39a3-438d-af0f-4ee50b78ca1e";
    const foolDubEpId = `ep-fool-dub-${runId}`;
    testAnimeIds.push(foolDubId, foolSubId);
    testEpisodeIds.push(foolDubEpId);

    // 1. Fool Night original (anilist-213457) + Fool Night Dublado (local-*) persistidos no banco com temporada atual
    await executeAdminUpsertCatalogAnime({
      id: foolSubId,
      title: "Fool Night",
      titleRomaji: "Fool Night",
      titleEnglish: "Fool Night",
      anilistId: 213457,
      kitsuId: 50792,
      season: cur.season,
      year: cur.year,
      countryOfOrigin: "JP",
      hidden: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });

    await executeAdminUpsertCatalogAnime({
      id: foolDubId,
      title: "Fool Night Dublado",
      titleRomaji: "Fool Night Dublado",
      titleEnglish: "Fool Night Dublado",
      anilistId: null,
      kitsuId: null,
      duplicateOfId: foolSubId,
      season: cur.season,
      year: cur.year,
      countryOfOrigin: "JP",
      hidden: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });

    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "videoUrl", "published", "publishedAt")
       VALUES ($1, $2, 1, 1, 'Episódio 1', 'dub', 'https://cdn.example.com/fool-night-dub-01.mp4', true, NOW() + INTERVAL '10 minutes');`,
      [foolDubEpId, foolDubId],
    );

    invalidateCatalogIndex();
    resetHomeRecentlyAddedTestState();

    // Deve permanecer em Animes Recém-Adicionados e intacto no catálogo
    const recentRes = await executeGetHomeRecentlyAdded({
      sqlOverride: sql,
      bypassCache: true,
    });
    const recentDub = recentRes.items.find((i) => i.id === foolDubId);
    assert.ok(
      recentDub,
      "Fool Night Dublado deve continuar aparecendo em Animes Recém-Adicionados",
    );
    assert.equal(recentDub.isDubbed, true);

    const catalogDetailDub = await buildLocalAnimeFromDb(foolDubId, {
      includeBlocked: true,
    });
    assert.ok(catalogDetailDub, "Fool Night Dublado deve permanecer no catálogo");
    const catalogDetailSub = await buildLocalAnimeFromDb(foolSubId, {
      includeBlocked: true,
    });
    assert.ok(catalogDetailSub, "Fool Night original deve permanecer inalterado no catálogo");
    assert.equal(catalogDetailSub.titles.romaji, "Fool Night");
    assert.equal(catalogDetailSub.anilistId, 213457);

    // 2. No índice carregado do banco (updatedAt DESC: Dublado vem antes do original),
    // mergeCurrentSeasonDbItems e applyDbCatalogOverlayToHome NÃO devem incluir Fool Night Dublado em Animes da Temporada,
    // mesmo quando o original não está no top-18 do AniList ou tem formato de ID diferente ("213457" vs "anilist-213457").
    const dbIndex = await loadCatalogIndex();
    assert.ok(dbIndex);

    const mergedWithoutOriginalInRemote = mergeCurrentSeasonDbItems(
      [],
      cur.season,
      cur.year,
      { index: dbIndex, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
    );
    assert.equal(
      mergedWithoutOriginalInRemote.some((i) => i.id === foolDubId),
      false,
      "Fool Night Dublado não deve entrar em Animes da Temporada mesmo se o original não vier na página do AniList",
    );
    assert.equal(
      mergedWithoutOriginalInRemote.some((i) => i.id === foolSubId),
      true,
      "Fool Night original da temporada atual deve permanecer preservado",
    );

    const remoteOriginalAni = makeSlim("213457", {
      anilistId: 213457,
      titles: { romaji: "Fool Night", english: "Fool Night", native: "" },
      season: cur.season,
      year: cur.year,
    });
    const homeWithRemoteOriginal = await applyDbCatalogOverlayToHome(
      makeBaseHomeCatalog(cur.season, cur.year, [remoteOriginalAni]),
      { catalogIndex: dbIndex, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
    );
    assert.equal(
      homeWithRemoteOriginal.season.some((i) => i.id === foolDubId),
      false,
      "Fool Night Dublado não deve entrar em home.season junto do original",
    );
    assert.equal(
      homeWithRemoteOriginal.season.some((i) => i.id === "213457"),
      true,
      "Fool Night original deve permanecer intacto em home.season",
    );

    // 3. Mesmo um cadastro Dublado sem duplicateOfId (apenas título "Fool Night Dublado" e anilistId null) NÃO entra em Animes da Temporada
    const orphanDubIndex = buildCatalogIndexFromRows([
      {
        id: "local-fool-dub-no-dup-ref",
        title: "Fool Night Dublado",
        anilistId: null,
        malId: null,
        kitsuId: null,
        titleRomaji: "Fool Night Dublado",
        titleEnglish: "Fool Night Dublado",
        titleNative: null,
        cover: null,
        banner: null,
        synopsis: null,
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: cur.year,
        season: cur.season,
        genres: [],
        trailerId: null,
        hidden: false,
        score: 80,
        updatedAt: new Date().toISOString(),
        countryOfOrigin: "JP",
        duplicateOfId: null,
        hasEpisode: true,
        hasDubbedEpisode: true,
      },
    ]);
    const homeOrphanDub = await applyDbCatalogOverlayToHome(
      makeBaseHomeCatalog(cur.season, cur.year, []),
      { catalogIndex: orphanDubIndex, visCtx: EMPTY_PUBLIC_VISIBILITY_CONTEXT },
    );
    assert.equal(
      homeOrphanDub.season.some((i) => i.id === "local-fool-dub-no-dup-ref"),
      false,
    );

    // 4. Client-side overlaySeasonList também não deve reinjetar Fool Night Dublado em Animes da Temporada via locals
    const localFoolSub = makeLocal(foolSubId, {
      anilistId: 213457,
      titleRomaji: "Fool Night",
      titleEnglish: "Fool Night",
      season: cur.season,
      year: cur.year,
    });
    const localFoolDub = makeLocal(foolDubId, {
      anilistId: undefined,
      duplicateOfId: foolSubId,
      titleRomaji: "Fool Night Dublado",
      titleEnglish: "Fool Night Dublado",
      season: cur.season,
      year: cur.year,
    });
    const clientSeasonWithRemote = overlaySeasonList(
      [remoteOriginalAni],
      [localFoolDub, localFoolSub],
      cur.season,
      cur.year,
    );
    assert.deepEqual(
      clientSeasonWithRemote.map((i) => i.id),
      [foolSubId],
    );

    const clientSeasonEmptyRemote = overlaySeasonList(
      [],
      [localFoolDub],
      cur.season,
      cur.year,
    );
    assert.equal(clientSeasonEmptyRemote.length, 0);
  });
});

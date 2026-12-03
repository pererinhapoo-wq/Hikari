import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createServerEntry } from "@tanstack/react-start/server";
import { dbSource, getSql } from "@/lib/db";
import {
  executeAdminArchiveCatalogAnime,
  executeAdminUpsertCatalogAnime,
} from "@/lib/catalog-admin-ops.server";
import {
  executeGetCatalogEpisodes,
  executeGetPaginatedPublicCatalogEpisodes,
  executeGetPublicCatalogAnimeOptions,
  executeGetPublicCatalogEpisodes,
} from "@/lib/catalog-episodes.server";
import { buildLocalAnimeFromDb } from "@/lib/catalog-server-overlay.server";
import { executeGetHomePublicEpisodes } from "@/lib/home-episodes";
import { executeGetHomeRecentlyAdded } from "@/lib/home-recently-added.server";
import { Route as CatalogAnimeRoute } from "@/routes/api/admin/catalog-anime";
import { Route as CatalogEpisodeRoute } from "@/routes/api/admin/catalog-episode";
import { Route as CatalogSeasonRoute } from "@/routes/api/admin/catalog-season";

type DeleteHandler = (ctx: { request: Request }) => Promise<Response>;

function getDeleteHandler(route: unknown): DeleteHandler {
  const r = route as {
    options?: { server?: { handlers?: { DELETE?: DeleteHandler } } };
  };
  const handler = r?.options?.server?.handlers?.DELETE;
  if (typeof handler !== "function") {
    throw new Error("DELETE handler não encontrado na rota.");
  }
  return handler;
}

async function runDeleteRoute(route: unknown, request: Request): Promise<Response> {
  const handler = getDeleteHandler(route);
  const entry = createServerEntry({
    fetch: (req) => handler({ request: req }),
  });
  return entry.fetch(request);
}

describe("Preservação de Episódios, Temporadas e Fontes Durante o Arquivamento (Testes A–D)", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const adminUserId = `admin-arch-${runTag}`;
  const adminSessionId = `sess-arch-${runTag}`;
  const adminSessionToken = `tok-arch-${runTag}`;
  let prevAdminIds: string | undefined;

  const trackedAnimeIds = new Set<string>();
  const trackedEpisodeIds = new Set<string>();

  function trackAnime(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) trackedAnimeIds.add(id.trim());
    }
  }

  function trackEpisode(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) trackedEpisodeIds.add(id.trim());
    }
  }

  function makeAdminDeleteRequest(url: string, body?: Record<string, unknown>): Request {
    return new Request(url, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${adminSessionToken}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  before(async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();
    prevAdminIds = process.env.ADMIN_USER_IDS;
    process.env.ADMIN_USER_IDS = prevAdminIds
      ? `${prevAdminIds},${adminUserId}`
      : adminUserId;

    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Admin Preservação', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [adminUserId, `${adminUserId}@hikaritv.test`],
    );
    await sql.query(
      `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
       VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3);`,
      [adminSessionId, adminSessionToken, adminUserId],
    );
  });

  after(async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();
    process.env.ADMIN_USER_IDS = prevAdminIds;

    const epIds = Array.from(trackedEpisodeIds);
    const animeIds = Array.from(trackedAnimeIds);

    if (epIds.length > 0) {
      await sql.query(`DELETE FROM "episode_sources" WHERE "episode_id" = ANY($1);`, [epIds]);
      await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = ANY($1);`, [epIds]);
    }
    if (animeIds.length > 0) {
      await sql.query(`DELETE FROM "catalog_episode" WHERE "animeId" = ANY($1);`, [animeIds]);
      await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = ANY($1);`, [animeIds]);
      await sql.query(
        `DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = ANY($1) OR "current_id" = ANY($1);`,
        [animeIds],
      );
      await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = ANY($1);`, [animeIds]);
    }
    await sql.query(`DELETE FROM "session" WHERE "id" = $1;`, [adminSessionId]);
    await sql.query(`DELETE FROM "user" WHERE "id" = $1;`, [adminUserId]);
  });

  it("Testes A, B e C: Arquivamento preserva temporadas, episódios, URLs, episode_sources e estado published; visibilidade pública bloqueia arquivados; reativação e múltiplos ciclos são 100% idempotentes sem novos IDs ou duplicações", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();

    const animeId = `local-arch-pres-${runTag}`;
    const extAnilistId = 880000 + Math.floor(Math.random() * 90000);
    const animeTitle = `Anime Preservação ${runTag}`;

    const epS1E1 = `ep-s1e1-${runTag}`;
    const epS1E2 = `ep-s1e2-${runTag}`;
    const epS2E1 = `ep-s2e1-${runTag}`;
    const epS2E2 = `ep-s2e2-${runTag}`;

    const srcS1E1Sub = "11111111-1111-4111-8111-111111111101";
    const srcS1E1Dub = "11111111-1111-4111-8111-111111111102";
    const srcS1E2Sub = "11111111-1111-4111-8111-111111111103";
    const srcS2E1Dub = "11111111-1111-4111-8111-111111111104";

    trackAnime(animeId);
    trackEpisode(epS1E1, epS1E2, epS2E1, epS2E2);

    await executeAdminUpsertCatalogAnime({
      id: animeId,
      title: animeTitle,
      titleRomaji: `${animeTitle} Romaji`,
      format: "TV",
      year: 2025,
      anilistId: extAnilistId,
      seasons: [
        { number: 1, title: "Temporada 1 — Arco Inicial", position: 0 },
        { number: 2, title: "Temporada 2 — Arco Final", position: 1 },
      ],
    });

    await sql.query(
      `INSERT INTO "catalog_episode" (
         "id", "animeId", "seasonNumber", "number", "title", "thumbnail",
         "duration", "synopsis", "videoUrl", "videoUrl2",
         "hikari_player_episode_id", "audio",
         "badge_lancamento", "published", "publishedAt", "createdAt", "updatedAt"
       )
       VALUES
         ($1, $5, 1, 1, 'Ep 1 Publicado', 'https://cdn.example.com/t1e1.jpg', '24:00', 'Sinopse S1E1',
          'https://cdn.example.com/v/s1e1.mp4', 'https://cdn.example.com/v/s1e1-bkp.mp4',
          'hp-s1e1-${runTag}', 'sub', true, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($2, $5, 1, 2, 'Ep 2 Rascunho', 'https://cdn.example.com/t1e2.jpg', '23:30', 'Sinopse S1E2',
          'https://cdn.example.com/v/s1e2.mp4', NULL,
          NULL, 'sub', false, false, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($3, $5, 2, 1, 'Ep S2E1 Publicado Dub', 'https://cdn.example.com/t2e1.jpg', '24:15', 'Sinopse S2E1',
          'https://cdn.example.com/v/s2e1.mp4', NULL,
          NULL, 'dub', false, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($4, $5, 2, 2, 'Ep S2E2 Rascunho', NULL, '22:45', 'Sinopse S2E2',
          'https://cdn.example.com/v/s2e2.mp4', NULL,
          NULL, 'sub', false, false, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [epS1E1, epS1E2, epS2E1, epS2E2, animeId],
    );

    await sql.query(
      `INSERT INTO "episode_sources" (
         "id", "episode_id", "provider", "external_id", "lang", "quality",
         "priority", "status", "name_path", "url_path", "created_at"
       )
       VALUES
         ($1, $5, 'anitube22', 'src-101', 'sub', '1080p', 0, 'active', 'animes/a/01.mp4', 'https://player.example.com/p/101', CURRENT_TIMESTAMP),
         ($2, $5, 'anitube22', 'src-102', 'dub', '1080p', 1, 'active', 'animes/a/01-dub.mp4', 'https://player.example.com/p/102', CURRENT_TIMESTAMP),
         ($3, $6, 'anitube22', 'src-103', 'sub', '720p', 0, 'active', 'animes/a/02.mp4', 'https://player.example.com/p/103', CURRENT_TIMESTAMP),
         ($4, $7, 'anitube22', 'src-104', 'dub', '1080p', 0, 'active', 'animes/a/s2-01.mp4', 'https://player.example.com/p/104', CURRENT_TIMESTAMP);`,
      [srcS1E1Sub, srcS1E1Dub, srcS1E2Sub, srcS2E1Dub, epS1E1, epS1E2, epS2E1],
    );

    // Aquecer caches públicos antes do arquivamento
    const pubBeforeArchive = await executeGetCatalogEpisodes(animeId);
    assert.deepEqual(
      pubBeforeArchive.episodes.map((e) => e.id),
      [epS1E1, epS2E1],
    );
    await executeGetPublicCatalogEpisodes();
    await executeGetPaginatedPublicCatalogEpisodes({ animeId });
    await executeGetPublicCatalogAnimeOptions();

    // =========================================================================
    // TESTE A — ARQUIVAMENTO PRESERVA TUDO E BLOQUEIA VISIBILIDADE PÚBLICA
    // =========================================================================
    const arch1 = await executeAdminArchiveCatalogAnime(animeId);
    assert.equal(arch1.found, true);
    assert.equal(arch1.targetId, animeId);

    const animeAfterArch1 = await sql<{
      id: string;
      archived_at: string | null;
      hidden: boolean;
      anilistId: number | null;
    }>`
      SELECT "id", "archived_at"::text, "hidden", "anilistId"
      FROM "catalog_anime"
      WHERE "id" = ${animeId}
    `;
    assert.equal(animeAfterArch1.length, 1);
    assert.ok(animeAfterArch1[0].archived_at, "archived_at deve estar preenchido");
    assert.equal(animeAfterArch1[0].hidden, true);
    assert.equal(animeAfterArch1[0].anilistId, null);

    // Temporadas preservadas
    const seasonsAfterArch1 = await sql<{
      animeId: string;
      number: number;
      title: string | null;
      position: number;
    }>`
      SELECT "animeId", "number", "title", "position"
      FROM "catalog_season"
      WHERE "animeId" = ${animeId}
      ORDER BY "number" ASC
    `;
    assert.equal(seasonsAfterArch1.length, 2);
    assert.equal(seasonsAfterArch1[0].title, "Temporada 1 — Arco Inicial");
    assert.equal(seasonsAfterArch1[1].title, "Temporada 2 — Arco Final");

    // Episódios preservados com IDs, URLs, metadados e estado published originais
    const epsAfterArch1 = await sql<{
      id: string;
      seasonNumber: number;
      number: number;
      title: string | null;
      videoUrl: string | null;
      videoUrl2: string | null;
      hikari_player_episode_id: string | null;
      audio: string | null;
      published: boolean;
    }>`
      SELECT "id", "seasonNumber", "number", "title", "videoUrl", "videoUrl2",
             "hikari_player_episode_id", "audio", "published"
      FROM "catalog_episode"
      WHERE "animeId" = ${animeId}
      ORDER BY "seasonNumber" ASC, "number" ASC
    `;
    assert.deepEqual(
      epsAfterArch1.map((e) => e.id),
      [epS1E1, epS1E2, epS2E1, epS2E2],
    );
    assert.equal(epsAfterArch1[0].videoUrl, "https://cdn.example.com/v/s1e1.mp4");
    assert.equal(epsAfterArch1[0].videoUrl2, "https://cdn.example.com/v/s1e1-bkp.mp4");
    assert.equal(epsAfterArch1[0].published, true);
    assert.equal(epsAfterArch1[1].videoUrl, "https://cdn.example.com/v/s1e2.mp4");
    assert.equal(epsAfterArch1[1].published, false);
    assert.equal(epsAfterArch1[2].videoUrl, "https://cdn.example.com/v/s2e1.mp4");
    assert.equal(epsAfterArch1[2].audio, "dub");
    assert.equal(epsAfterArch1[2].published, true);
    assert.equal(epsAfterArch1[3].published, false);

    // episode_sources preservados
    const sourcesAfterArch1 = await sql<{ id: string; episode_id: string; lang: string | null }>`
      SELECT "id"::text, "episode_id", "lang"
      FROM "episode_sources"
      WHERE "episode_id" = ANY(${[epS1E1, epS1E2, epS2E1, epS2E2]})
      ORDER BY "id" ASC
    `;
    assert.deepEqual(
      sourcesAfterArch1.map((s) => s.id),
      [srcS1E1Sub, srcS1E1Dub, srcS1E2Sub, srcS2E1Dub],
    );

    // Painel administrativo continua enxergando todos os episódios e temporadas enquanto arquivado
    const adminWhileArchived = await executeGetCatalogEpisodes(animeId, {
      includeUnpublished: true,
    });
    assert.equal(adminWhileArchived.seasons.length, 2);
    assert.deepEqual(
      adminWhileArchived.episodes.map((e) => e.id),
      [epS1E1, epS1E2, epS2E1, epS2E2],
    );
    assert.equal(adminWhileArchived.episodes[0].hasValidDubSource, true);

    // Consultas públicas NÃO devem retornar o anime ou episódios arquivados
    const pubEpsById = await executeGetCatalogEpisodes(animeId);
    assert.equal(pubEpsById.episodes.length, 0);
    assert.equal(pubEpsById.seasons.length, 0);

    const pubEpsByExtId = await executeGetCatalogEpisodes(String(extAnilistId));
    assert.equal(pubEpsByExtId.episodes.length, 0);
    assert.equal(pubEpsByExtId.seasons.length, 0);

    const pubDetail = await buildLocalAnimeFromDb(animeId);
    assert.equal(pubDetail, null);

    const pubCatalogList = await executeGetPublicCatalogEpisodes();
    assert.equal(
      pubCatalogList.episodes.some((e) => e.animeId === animeId),
      false,
    );

    const pubPaginated = await executeGetPaginatedPublicCatalogEpisodes({ animeId });
    assert.equal(pubPaginated.episodes.length, 0);

    const pubPaginatedSearch = await executeGetPaginatedPublicCatalogEpisodes({
      q: animeTitle,
    });
    assert.equal(
      pubPaginatedSearch.episodes.some((e) => e.animeId === animeId),
      false,
    );

    const pubOptions = await executeGetPublicCatalogAnimeOptions();
    assert.equal(
      pubOptions.some((o) => o.id === animeId),
      false,
    );

    const homePublicEps = await executeGetHomePublicEpisodes();
    assert.equal(
      homePublicEps.episodes.some((e) => e.animeId === animeId),
      false,
    );

    const homeRecent = await executeGetHomeRecentlyAdded();
    assert.equal(
      homeRecent.items.some(
        (item) => item.id === animeId || item.serverCatalogId === animeId,
      ),
      false,
    );

    // =========================================================================
    // TESTE B — REATIVAÇÃO RESTAURA REGISTROS ORIGINAIS SEM NOVOS IDs OU DUPLICAÇÃO
    // =========================================================================
    const tempReregId = `temp-reactivate-${runTag}`;
    trackAnime(tempReregId);
    const rereg1 = await executeAdminUpsertCatalogAnime({
      id: tempReregId,
      title: animeTitle,
      titleRomaji: `${animeTitle} Romaji`,
      format: "TV",
      year: 2025,
      anilistId: extAnilistId,
    });
    assert.equal(rereg1.animeId, animeId);
    assert.equal(rereg1.reusedOriginalId, true);

    const animeAfterRereg1 = await sql<{
      id: string;
      archived_at: string | null;
      hidden: boolean;
      anilistId: number | null;
    }>`
      SELECT "id", "archived_at"::text, "hidden", "anilistId"
      FROM "catalog_anime"
      WHERE "id" = ${animeId}
    `;
    assert.equal(animeAfterRereg1[0].archived_at, null);
    assert.equal(animeAfterRereg1[0].hidden, false);
    assert.equal(animeAfterRereg1[0].anilistId, extAnilistId);

    const epsAfterRereg1 = await sql<{
      id: string;
      videoUrl: string | null;
      published: boolean;
    }>`
      SELECT "id", "videoUrl", "published"
      FROM "catalog_episode"
      WHERE "animeId" = ${animeId}
      ORDER BY "seasonNumber" ASC, "number" ASC
    `;
    assert.deepEqual(
      epsAfterRereg1.map((e) => e.id),
      [epS1E1, epS1E2, epS2E1, epS2E2],
    );

    const sourcesAfterRereg1 = await sql<{ id: string }>`
      SELECT "id"::text FROM "episode_sources"
      WHERE "episode_id" = ANY(${[epS1E1, epS1E2, epS2E1, epS2E2]})
      ORDER BY "id" ASC
    `;
    assert.deepEqual(
      sourcesAfterRereg1.map((s) => s.id),
      [srcS1E1Sub, srcS1E1Dub, srcS1E2Sub, srcS2E1Dub],
    );

    // Público volta a enxergar apenas episódios publicados com os IDs originais
    const pubAfterReregById = await executeGetCatalogEpisodes(animeId);
    assert.equal(pubAfterReregById.seasons.length, 2);
    assert.deepEqual(
      pubAfterReregById.episodes.map((e) => e.id),
      [epS1E1, epS2E1],
    );
    assert.equal(pubAfterReregById.episodes[0].videoUrl, "https://cdn.example.com/v/s1e1.mp4");
    assert.equal(pubAfterReregById.episodes[0].hasValidDubSource, true);

    const pubAfterReregByExt = await executeGetCatalogEpisodes(String(extAnilistId));
    assert.deepEqual(
      pubAfterReregByExt.episodes.map((e) => e.id),
      [epS1E1, epS2E1],
    );

    // Não publicados continuam invisíveis no público, visíveis apenas no Admin
    const adminAfterRereg1 = await executeGetCatalogEpisodes(animeId, {
      includeUnpublished: true,
    });
    assert.deepEqual(
      adminAfterRereg1.episodes.map((e) => e.id),
      [epS1E1, epS1E2, epS2E1, epS2E2],
    );

    const pubPaginatedAfterRereg = await executeGetPaginatedPublicCatalogEpisodes({ animeId });
    assert.deepEqual(
      pubPaginatedAfterRereg.episodes.map((e) => e.id).sort(),
      [epS1E1, epS2E1].sort(),
    );

    // =========================================================================
    // TESTE C — IDEMPOTÊNCIA EM MÚLTIPLOS CICLOS DE ARQUIVAMENTO E REATIVAÇÃO
    // =========================================================================
    await executeAdminArchiveCatalogAnime(animeId);
    // Arquivar duas vezes consecutivas enquanto já arquivado deve ser idempotente
    const archConsecutive = await executeAdminArchiveCatalogAnime(animeId);
    assert.equal(archConsecutive.found, true);

    const pubDuringSecondArch = await executeGetCatalogEpisodes(animeId);
    assert.equal(pubDuringSecondArch.episodes.length, 0);
    assert.equal(pubDuringSecondArch.seasons.length, 0);

    // Reativar passando seasons (deve atualizar sem duplicar)
    const rereg2 = await executeAdminUpsertCatalogAnime({
      id: animeId,
      title: animeTitle,
      titleRomaji: `${animeTitle} Romaji`,
      format: "TV",
      year: 2025,
      anilistId: extAnilistId,
      seasons: [
        { number: 1, title: "Temporada 1 — Arco Inicial", position: 0 },
        { number: 2, title: "Temporada 2 — Arco Final", position: 1 },
      ],
    });
    assert.equal(rereg2.animeId, animeId);

    const seasonsAfterCycle2 = await sql<{ number: number; title: string | null }>`
      SELECT "number", "title" FROM "catalog_season"
      WHERE "animeId" = ${animeId}
      ORDER BY "number" ASC
    `;
    assert.equal(seasonsAfterCycle2.length, 2);

    const epsAfterCycle2 = await sql<{
      id: string;
      videoUrl: string | null;
      published: boolean;
    }>`
      SELECT "id", "videoUrl", "published"
      FROM "catalog_episode"
      WHERE "animeId" = ${animeId}
      ORDER BY "seasonNumber" ASC, "number" ASC
    `;
    assert.deepEqual(
      epsAfterCycle2.map((e) => e.id),
      [epS1E1, epS1E2, epS2E1, epS2E2],
    );
    assert.equal(epsAfterCycle2[0].published, true);
    assert.equal(epsAfterCycle2[1].published, false);
    assert.equal(epsAfterCycle2[2].published, true);
    assert.equal(epsAfterCycle2[3].published, false);

    const sourcesAfterCycle2 = await sql<{ id: string }>`
      SELECT "id"::text FROM "episode_sources"
      WHERE "episode_id" = ANY(${[epS1E1, epS1E2, epS2E1, epS2E2]})
      ORDER BY "id" ASC
    `;
    assert.deepEqual(
      sourcesAfterCycle2.map((s) => s.id),
      [srcS1E1Sub, srcS1E1Dub, srcS1E2Sub, srcS2E1Dub],
    );

    const pubAfterCycle2 = await executeGetCatalogEpisodes(animeId);
    assert.deepEqual(
      pubAfterCycle2.episodes.map((e) => e.id),
      [epS1E1, epS2E1],
    );
  });

  it("Teste D (Isolamento): Exclusão individual de episódio e exclusão de temporada específica continuam removendo fisicamente, enquanto DELETE do anime arquiva preservando episódios", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();

    const isoAnimeId = `local-arch-iso-${runTag}`;
    const ep1 = `ep-iso-1-${runTag}`;
    const ep2 = `ep-iso-2-${runTag}`;
    const ep3 = `ep-iso-3-${runTag}`;
    const src1 = "22222222-2222-4222-8222-222222222201";
    const src2 = "22222222-2222-4222-8222-222222222202";
    const src3 = "22222222-2222-4222-8222-222222222203";

    trackAnime(isoAnimeId);
    trackEpisode(ep1, ep2, ep3);

    await executeAdminUpsertCatalogAnime({
      id: isoAnimeId,
      title: `Anime Isolamento Delete ${runTag}`,
      format: "TV",
      year: 2025,
      seasons: [
        { number: 1, title: "Temporada 1", position: 0 },
        { number: 2, title: "Temporada 2", position: 1 },
      ],
    });

    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published")
       VALUES
         ($1, $4, 1, 1, 'Iso Ep 1', 'https://cdn.example.com/iso1.mp4', true),
         ($2, $4, 1, 2, 'Iso Ep 2', 'https://cdn.example.com/iso2.mp4', true),
         ($3, $4, 2, 1, 'Iso Ep 3', 'https://cdn.example.com/iso3.mp4', true);`,
      [ep1, ep2, ep3, isoAnimeId],
    );

    await sql.query(
      `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "external_id", "lang", "status", "name_path", "url_path")
       VALUES
         ($1, $4, 'anitube22', 'iso-s1', 'sub', 'active', 'iso/1.mp4', 'https://player.example.com/iso/1'),
         ($2, $5, 'anitube22', 'iso-s2', 'sub', 'active', 'iso/2.mp4', 'https://player.example.com/iso/2'),
         ($3, $6, 'anitube22', 'iso-s3', 'sub', 'active', 'iso/3.mp4', 'https://player.example.com/iso/3');`,
      [src1, src2, src3, ep1, ep2, ep3],
    );

    // 1. Exclusão individual de episódio via DELETE /api/admin/catalog-episode continua removendo fisicamente
    const delEpRes = await runDeleteRoute(
      CatalogEpisodeRoute,
      makeAdminDeleteRequest(
        `https://hikaritv.cc.cd/api/admin/catalog-episode?id=${encodeURIComponent(ep1)}&animeId=${encodeURIComponent(isoAnimeId)}`,
      ),
    );
    assert.equal(delEpRes.status, 200);

    const checkEp1 = await sql<{ id: string }>`SELECT "id" FROM "catalog_episode" WHERE "id" = ${ep1}`;
    const checkSrc1 = await sql<{ id: string }>`SELECT "id"::text FROM "episode_sources" WHERE "episode_id" = ${ep1}`;
    assert.equal(checkEp1.length, 0, "Episódio individual excluído deve ser removido fisicamente");
    assert.equal(checkSrc1.length, 0, "Fontes do episódio individual excluído devem ser removidas");

    // Demais episódios permanecem intactos
    const remainingAfterEpDel = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_episode" WHERE "animeId" = ${isoAnimeId} ORDER BY "seasonNumber" ASC, "number" ASC
    `;
    assert.deepEqual(
      remainingAfterEpDel.map((e) => e.id),
      [ep2, ep3],
    );

    // 2. Exclusão de temporada via DELETE /api/admin/catalog-season continua removendo temporada, episódios e fontes dela
    const delSeasonRes = await runDeleteRoute(
      CatalogSeasonRoute,
      makeAdminDeleteRequest("https://hikaritv.cc.cd/api/admin/catalog-season", {
        animeId: isoAnimeId,
        seasonNumber: 2,
      }),
    );
    assert.equal(delSeasonRes.status, 200);

    const checkS2 = await sql<{ number: number }>`
      SELECT "number" FROM "catalog_season" WHERE "animeId" = ${isoAnimeId} AND "number" = 2
    `;
    const checkEp3 = await sql<{ id: string }>`SELECT "id" FROM "catalog_episode" WHERE "id" = ${ep3}`;
    const checkSrc3 = await sql<{ id: string }>`SELECT "id"::text FROM "episode_sources" WHERE "episode_id" = ${ep3}`;
    assert.equal(checkS2.length, 0, "Temporada 2 excluída deve ser removida");
    assert.equal(checkEp3.length, 0, "Episódios da temporada 2 excluída devem ser removidos");
    assert.equal(checkSrc3.length, 0, "Fontes da temporada 2 excluída devem ser removidas");

    // 3. Exclusão de temporada via DELETE /api/admin/catalog-anime?seasonNumber=1 também continua funcionando
    const delAnimeSeasonRes = await runDeleteRoute(
      CatalogAnimeRoute,
      makeAdminDeleteRequest(
        `https://hikaritv.cc.cd/api/admin/catalog-anime?id=${encodeURIComponent(isoAnimeId)}&seasonNumber=1`,
      ),
    );
    assert.equal(delAnimeSeasonRes.status, 200);
    const checkEp2 = await sql<{ id: string }>`SELECT "id" FROM "catalog_episode" WHERE "id" = ${ep2}`;
    const checkSrc2 = await sql<{ id: string }>`SELECT "id"::text FROM "episode_sources" WHERE "episode_id" = ${ep2}`;
    assert.equal(checkEp2.length, 0);
    assert.equal(checkSrc2.length, 0);

    // 4. DELETE /api/admin/catalog-anime?id=... (sem seasonNumber -> arquivamento do anime) preserva temporada, episódio e fontes
    const httpArchAnimeId = `local-arch-http-${runTag}`;
    const httpArchEpId = `ep-http-arch-${runTag}`;
    const httpArchSrcId = "33333333-3333-4333-8333-333333333301";
    trackAnime(httpArchAnimeId);
    trackEpisode(httpArchEpId);

    await executeAdminUpsertCatalogAnime({
      id: httpArchAnimeId,
      title: `Anime HTTP Arquivamento ${runTag}`,
      format: "TV",
      year: 2025,
      seasons: [{ number: 1, title: "Temporada Única", position: 0 }],
    });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published")
       VALUES ($1, $2, 1, 1, 'Ep Preserved', 'https://cdn.example.com/http-arch.mp4', true);`,
      [httpArchEpId, httpArchAnimeId],
    );
    await sql.query(
      `INSERT INTO "episode_sources" ("id", "episode_id", "provider", "external_id", "lang", "status", "name_path", "url_path")
       VALUES ($1, $2, 'anitube22', 'http-s1', 'sub', 'active', 'http/1.mp4', 'https://player.example.com/http/1');`,
      [httpArchSrcId, httpArchEpId],
    );

    const archHttpRes = await runDeleteRoute(
      CatalogAnimeRoute,
      makeAdminDeleteRequest(
        `https://hikaritv.cc.cd/api/admin/catalog-anime?id=${encodeURIComponent(httpArchAnimeId)}`,
      ),
    );
    assert.equal(archHttpRes.status, 200);

    const archHttpAnime = await sql<{ archived_at: string | null; hidden: boolean }>`
      SELECT "archived_at"::text, "hidden" FROM "catalog_anime" WHERE "id" = ${httpArchAnimeId}
    `;
    assert.ok(archHttpAnime[0]?.archived_at);
    assert.equal(archHttpAnime[0]?.hidden, true);

    const archHttpSeason = await sql<{ number: number }>`
      SELECT "number" FROM "catalog_season" WHERE "animeId" = ${httpArchAnimeId}
    `;
    const archHttpEp = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_episode" WHERE "id" = ${httpArchEpId}
    `;
    const archHttpSrc = await sql<{ id: string }>`
      SELECT "id"::text FROM "episode_sources" WHERE "id" = ${httpArchSrcId}
    `;
    assert.equal(archHttpSeason.length, 1);
    assert.equal(archHttpEp.length, 1);
    assert.equal(archHttpSrc.length, 1);
  });
});

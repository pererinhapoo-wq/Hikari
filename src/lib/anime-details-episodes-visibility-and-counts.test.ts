import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { dbSource, getSql, type Sql } from "@/lib/db";
import { executeFetchAnimeUserInitialState } from "@/lib/anime-user-initial-state.server";
import {
  buildResolvedSeasons,
  type CatalogEpisodesResult,
} from "@/lib/catalog-episodes";
import {
  executeGetCatalogEpisodes,
  invalidateCatalogEpisodesCache,
} from "@/lib/catalog-episodes.server";
import {
  resolveEpisodeGridThumbnailDisplay,
  resolvePublicAnimeDetailsEpisodes,
} from "@/lib/published-episodes";
import type { Season } from "@/lib/types";
import { handlePostCatalogEpisode } from "@/routes/api/admin/catalog-episode";

const runTag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

describe("Detalhes de Anime — Visibilidade Pública de Imagens, Quantidade e Contadores", () => {
  const adminUserId = `details-admin-${runTag}`;
  const adminSessionId = `details-admin-sess-${runTag}`;
  const adminSessionToken = `details-admin-token-${runTag}`;
  const userAId = `details-user-a-${runTag}`;
  const userBId = `details-user-b-${runTag}`;
  const anime10Id = `details-anime-10-${runTag}`;
  const anime12Id = `details-anime-12-${runTag}`;

  let prevAdminIds: string | undefined;
  let sql: Sql;

  async function ensureTestUser(userId: string, name: string) {
    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [userId, name, `${userId}@hikaritv.test`],
    );
  }

  async function postEpisode(body: Record<string, unknown>): Promise<Response> {
    return handlePostCatalogEpisode(
      {
        request: new Request("https://localhost/api/admin/catalog-episode", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${adminSessionToken}`,
          },
          body: JSON.stringify(body),
        }),
      },
      { assertSameSite: () => {} },
    );
  }

  before(async () => {
    sql = await getSql();
    prevAdminIds = process.env.ADMIN_USER_IDS;
    process.env.ADMIN_USER_IDS = prevAdminIds
      ? `${prevAdminIds},${adminUserId}`
      : adminUserId;

    await ensureTestUser(adminUserId, "Admin Details Test");
    await ensureTestUser(userAId, "User A Details Test");
    await ensureTestUser(userBId, "User B Details Test");

    await sql.query(
      `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
       VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3)
       ON CONFLICT ("id") DO NOTHING;`,
      [adminSessionId, adminSessionToken, adminUserId],
    );

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "episodesCount", "format", "year", "createdAt", "updatedAt")
       VALUES
         ($1, $2, 12, 'TV', 2026, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($3, $4, 12, 'TV', 2026, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO UPDATE SET "archived_at" = NULL, "hidden" = false;`,
      [anime10Id, `Anime 10 Eps ${runTag}`, anime12Id, `Anime 12 Eps ${runTag}`],
    );

    await sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES
         ($1, 1, 'Temporada 1', 1),
         ($1, 2, 'Temporada 2', 2),
         ($2, 1, 'Temporada 1', 1)
       ON CONFLICT DO NOTHING;`,
      [anime10Id, anime12Id],
    );

    // 10 episódios publicados na Temporada 1 de anime10Id com thumbnails distintas
    for (let epNum = 1; epNum <= 10; epNum++) {
      const thumb =
        epNum === 7
          ? null
          : `https://cdn.hikaritest.com/thumbs/${anime10Id}/ep-${epNum}.jpg`;
      const hikariEpId = epNum === 7 ? "hp-ep-custom-7" : null;
      const res = await postEpisode({
        id: `${anime10Id}-s1-ep-${epNum}`,
        animeId: anime10Id,
        seasonNumber: 1,
        number: epNum,
        title: `Episódio ${epNum}`,
        thumbnail: thumb,
        hikariPlayerEpisodeId: hikariEpId,
        videoUrl:
          epNum === 7 ? null : `https://cdn.hikaritest.com/videos/${anime10Id}/ep-${epNum}.mp4`,
        published: true,
      });
      assert.equal(res.status, 200);
    }

    // Rascunho não publicado (ep 11) na Temporada 1: NÃO deve aparecer publicamente
    const draftRes = await postEpisode({
      id: `${anime10Id}-s1-ep-11-draft`,
      animeId: anime10Id,
      seasonNumber: 1,
      number: 11,
      title: "Episódio 11 Rascunho",
      thumbnail: `https://cdn.hikaritest.com/thumbs/${anime10Id}/ep-11-draft.jpg`,
      videoUrl: `https://cdn.hikaritest.com/videos/${anime10Id}/ep-11.mp4`,
      published: false,
    });
    assert.equal(draftRes.status, 200);

    // 2 episódios publicados na Temporada 2 de anime10Id: NÃO devem misturar na Temporada 1
    for (let epNum = 1; epNum <= 2; epNum++) {
      const res = await postEpisode({
        id: `${anime10Id}-s2-ep-${epNum}`,
        animeId: anime10Id,
        seasonNumber: 2,
        number: epNum,
        title: `T2 Episódio ${epNum}`,
        thumbnail: `https://cdn.hikaritest.com/thumbs/${anime10Id}/s2-ep-${epNum}.jpg`,
        videoUrl: `https://cdn.hikaritest.com/videos/${anime10Id}/s2-ep-${epNum}.mp4`,
        published: true,
      });
      assert.equal(res.status, 200);
    }

    // 12 episódios publicados na Temporada 1 de anime12Id
    for (let epNum = 1; epNum <= 12; epNum++) {
      const res = await postEpisode({
        id: `${anime12Id}-s1-ep-${epNum}`,
        animeId: anime12Id,
        seasonNumber: 1,
        number: epNum,
        title: `Episódio ${epNum}`,
        thumbnail: `https://cdn.hikaritest.com/thumbs/${anime12Id}/ep-${epNum}.jpg`,
        videoUrl: `https://cdn.hikaritest.com/videos/${anime12Id}/ep-${epNum}.mp4`,
        published: true,
      });
      assert.equal(res.status, 200);
    }

    // Progresso assistido apenas para userAId (3 eps da Temporada 1 + 1 ep da Temporada 2)
    await sql.query(
      `INSERT INTO "user_watched_episode" ("userId", "animeId", "episodeId", "episodeNumber", "origin")
       VALUES
         ($1, $2, $3, 1, 'playback'),
         ($1, $2, $4, 3, 'playback'),
         ($1, $2, $5, 7, 'manual'),
         ($1, $2, $6, 1, 'playback')
       ON CONFLICT ("userId", "animeId", "episodeId") DO NOTHING;`,
      [
        userAId,
        anime10Id,
        `${anime10Id}-s1-ep-1`,
        `${anime10Id}-s1-ep-3`,
        `${anime10Id}-s1-ep-7`,
        `${anime10Id}-s2-ep-1`,
      ],
    );
  });

  after(async () => {
    invalidateCatalogEpisodesCache(anime10Id, anime12Id);
    await sql.query(`DELETE FROM "user_watched_episode" WHERE "userId" = ANY($1::text[]);`, [
      [adminUserId, userAId, userBId],
    ]);
    await sql.query(`DELETE FROM "catalog_episode" WHERE "animeId" = ANY($1::text[]);`, [
      [anime10Id, anime12Id],
    ]);
    await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = ANY($1::text[]);`, [
      [anime10Id, anime12Id],
    ]);
    await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`, [
      [anime10Id, anime12Id],
    ]);
    await sql.query(`DELETE FROM "session" WHERE "id" = $1;`, [adminSessionId]);
    await sql.query(`DELETE FROM "user" WHERE "id" = ANY($1::text[]);`, [
      [adminUserId, userAId, userBId],
    ]);

    if (prevAdminIds !== undefined) {
      process.env.ADMIN_USER_IDS = prevAdminIds;
    } else {
      delete process.env.ADMIN_USER_IDS;
    }
  });

  it("1 & 2 & 3. Admin e usuário comum visualizam as mesmas imagens públicas, exatamente 10 episódios (sem placeholders 11-12 da AniList)", async () => {
    const publicCatalog = await executeGetCatalogEpisodes(anime10Id, {
      includeUnpublished: false,
    });

    // Base externa simulando retorno da AniList com 12 episódios e thumbnails externas distintas
    const externalAniListSeasons: Season[] = [
      {
        id: "anilist-s1",
        number: 1,
        title: "Temporada 1",
        episodes: Array.from({ length: 12 }, (_, idx) => ({
          id: `anilist-ep-${idx + 1}`,
          number: idx + 1,
          title: `AniList Ep ${idx + 1}`,
          thumbnail: `https://s4.anilist.co/external/ep-${idx + 1}.jpg`,
          published: false,
        })),
      },
    ];

    // Base local simulando estado do navegador do Administrador (com rascunhos locais)
    const adminLocalSeasons: Season[] = [
      {
        id: `s-${anime10Id}-1`,
        number: 1,
        title: "Temporada 1",
        episodes: [
          ...Array.from({ length: 10 }, (_, idx) => ({
            id: `${anime10Id}-s1-ep-${idx + 1}`,
            number: idx + 1,
            title: `Episódio ${idx + 1}`,
            thumbnail:
              idx + 1 === 7
                ? undefined
                : `https://cdn.hikaritest.com/thumbs/${anime10Id}/ep-${idx + 1}.jpg`,
            hikariPlayerEpisodeId: idx + 1 === 7 ? "hp-ep-custom-7" : undefined,
            videoUrl:
              idx + 1 === 7
                ? undefined
                : `https://cdn.hikaritest.com/videos/${anime10Id}/ep-${idx + 1}.mp4`,
            published: true,
          })),
          {
            id: `${anime10Id}-s1-ep-11-draft`,
            number: 11,
            title: "Episódio 11 Rascunho",
            thumbnail: `https://cdn.hikaritest.com/thumbs/${anime10Id}/ep-11-draft.jpg`,
            videoUrl: `https://cdn.hikaritest.com/videos/${anime10Id}/ep-11.mp4`,
            published: false,
          },
        ],
      },
    ];

    const visitorResolvedSeasons = buildResolvedSeasons(
      anime10Id,
      publicCatalog,
      externalAniListSeasons,
      { outbox: [], tombstones: [] },
    );
    const adminResolvedSeasons = buildResolvedSeasons(
      anime10Id,
      publicCatalog,
      adminLocalSeasons,
      { outbox: [], tombstones: [] },
    );

    const visitorDetails = resolvePublicAnimeDetailsEpisodes({
      seasons: visitorResolvedSeasons,
    });
    const adminDetails = resolvePublicAnimeDetailsEpisodes({
      seasons: adminResolvedSeasons,
    });

    // Quantidade exata: 10 (nunca 12)
    assert.equal(visitorDetails.episodeCount, 10);
    assert.equal(adminDetails.episodeCount, 10);
    assert.equal(visitorDetails.episodes.length, 10);
    assert.equal(adminDetails.episodes.length, 10);
    assert.deepEqual(
      visitorDetails.episodes.map((e) => e.number),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );

    // Visibilidade idêntica das imagens cadastradas entre Admin e Visitante comum
    for (let idx = 0; idx < 10; idx++) {
      const epNum = idx + 1;
      const visEp = visitorDetails.episodes[idx];
      const admEp = adminDetails.episodes[idx];

      assert.equal(visEp.id, `${anime10Id}-s1-ep-${epNum}`);
      assert.equal(visEp.thumbnail, admEp.thumbnail);
      assert.equal(visEp.hikariPlayerEpisodeId, admEp.hikariPlayerEpisodeId);

      if (epNum === 7) {
        // Ep 7 sem thumbnail manual e com hikariPlayerEpisodeId não deve pegar thumbnail da AniList
        assert.equal(visEp.thumbnail, undefined);
        assert.equal(visEp.hikariPlayerEpisodeId, "hp-ep-custom-7");
        const hpDisplay = resolveEpisodeGridThumbnailDisplay(
          visEp,
          "https://hikari-player.example.com/posters/ep-7.jpg",
          320,
        );
        assert.equal(hpDisplay.imgSrc, "https://hikari-player.example.com/posters/ep-7.jpg");
      } else {
        const expectedThumb = `https://cdn.hikaritest.com/thumbs/${anime10Id}/ep-${epNum}.jpg`;
        assert.equal(visEp.thumbnail, expectedThumb);
        assert.equal(visEp.thumbnail?.includes("anilist.co"), false);
        const gridDisplay = resolveEpisodeGridThumbnailDisplay(visEp, null, 320);
        assert.ok(gridDisplay.imgSrc);
        assert.equal(gridDisplay.rawThumb, expectedThumb);
      }
    }
  });

  it("4. Temporada com 12 episódios cadastrados exibe exatamente 12 episódios", async () => {
    const publicCatalog = await executeGetCatalogEpisodes(anime12Id, {
      includeUnpublished: false,
    });
    const resolvedSeasons = buildResolvedSeasons(anime12Id, publicCatalog, [], {
      outbox: [],
      tombstones: [],
    });
    const details = resolvePublicAnimeDetailsEpisodes({ seasons: resolvedSeasons });

    assert.equal(details.episodeCount, 12);
    assert.equal(details.episodes.length, 12);
    assert.deepEqual(
      details.episodes.map((e) => e.number),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    );
  });

  it("5 & 6. Contadores de disponíveis e assistidos usam a mesma lista da temporada, isolados por usuário e sem misturar temporadas", async (t) => {
    const publicCatalog = await executeGetCatalogEpisodes(anime10Id, {
      includeUnpublished: false,
    });
    const resolvedSeasons = buildResolvedSeasons(anime10Id, publicCatalog, [], {
      outbox: [],
      tombstones: [],
    });

    if (dbSource !== "pglite") {
      return t.skip("Validação com estado de usuário no banco requer PGLite isolado");
    }

    const stateUserA = await executeFetchAnimeUserInitialState(
      { userId: userAId, data: { animeId: anime10Id } },
      {
        getSql: async () => sql,
        currentRequestHasPotentialCredentials: () => true,
        markCurrentSsrResponsePrivate: () => {},
      },
    );
    const stateUserB = await executeFetchAnimeUserInitialState(
      { userId: userBId, data: { animeId: anime10Id } },
      {
        getSql: async () => sql,
        currentRequestHasPotentialCredentials: () => true,
        markCurrentSsrResponsePrivate: () => {},
      },
    );

    const detailsA = resolvePublicAnimeDetailsEpisodes({
      seasons: resolvedSeasons,
      watchedEpisodeIds: stateUserA?.watchedEpisodeIds ?? [],
    });
    const detailsB = resolvePublicAnimeDetailsEpisodes({
      seasons: resolvedSeasons,
      watchedEpisodeIds: stateUserB?.watchedEpisodeIds ?? [],
    });

    // User A assistiu 3 eps da Temporada 1 + 1 ep da Temporada 2 -> contador da Temporada 1 deve ser 3/10 (não 4/12!)
    assert.equal(detailsA.episodeCount, 10);
    assert.equal(detailsA.watchedCount, 3);
    assert.equal(detailsA.hasAvailableEpisodes, true);

    // User B não assistiu nenhum episódio
    assert.equal(detailsB.episodeCount, 10);
    assert.equal(detailsB.watchedCount, 0);
  });

  it("7 & 8. Deduplicação não duplica episódios, preserva thumbnails após edição de outro episódio e mantém fallback direto", () => {
    const duplicateInput: CatalogEpisodesResult = {
      animeId: "dup-anime",
      seasons: [{ animeId: "dup-anime", number: 1, title: "Temporada 1", position: 1 }],
      episodes: [
        {
          id: "dup-ep-1",
          animeId: "dup-anime",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1",
          thumbnail: "https://cdn.hikaritest.com/ep1.jpg?v=123",
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.hikaritest.com/ep1.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          published: true,
          publishedAt: null,
        },
        {
          id: "dup-ep-1-copy",
          animeId: "dup-anime",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Duplicado",
          thumbnail: "https://cdn.hikaritest.com/ep1-other.jpg",
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.hikaritest.com/ep1.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          published: true,
          publishedAt: null,
        },
        {
          id: "dup-ep-2",
          animeId: "dup-anime",
          seasonNumber: 1,
          number: 2,
          title: "Ep 2",
          thumbnail: "https://cdn.hikaritest.com/ep2.jpg",
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.hikaritest.com/ep2.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          published: true,
          publishedAt: null,
        },
      ],
    };

    const seasons = buildResolvedSeasons("dup-anime", duplicateInput, [], {
      outbox: [],
      tombstones: [],
    });
    const resolved = resolvePublicAnimeDetailsEpisodes({ seasons });

    assert.equal(resolved.episodeCount, 2);
    assert.deepEqual(
      resolved.episodes.map((e) => e.id),
      ["dup-ep-1", "dup-ep-2"],
    );
    assert.equal(resolved.episodes[0].thumbnail, "https://cdn.hikaritest.com/ep1.jpg?v=123");
    assert.equal(resolved.episodes[1].thumbnail, "https://cdn.hikaritest.com/ep2.jpg");

    const ep1Display = resolveEpisodeGridThumbnailDisplay(resolved.episodes[0], null, 320);
    assert.equal(ep1Display.rawThumb, "https://cdn.hikaritest.com/ep1.jpg?v=123");
    assert.ok(ep1Display.imgSrc);
  });

  it("9. Estrutura da página anime.$id.tsx usa resolvePublicAnimeDetailsEpisodes e EpisodeGridItem unificado", () => {
    const animeRoute = readFileSync(resolve(process.cwd(), "src/routes/anime.$id.tsx"), "utf-8");

    assert.match(animeRoute, /resolvePublicAnimeDetailsEpisodes\(/);
    assert.match(animeRoute, /<EpisodeGrid[\s\S]*?episodes=\{availableSeasonEpisodes\}/);
    assert.match(animeRoute, /\{watchedCount\}\/\{episodeCount\} assistidos/);
    assert.match(animeRoute, /resolveEpisodeGridThumbnailDisplay\(/);
    assert.match(animeRoute, /resolveHikariPlayerPosterClient\(/);
    assert.doesNotMatch(
      animeRoute,
      /const rawEpisodeCount\s*=\s*effectiveEpisodes\?\.length\s*\|\|\s*anime\?\.episodesCount/,
    );
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getRecentEpisodesSection,
  getAllPublishedEpisodes,
  isPersistablePlayableVideoUrl,
  sanitizePlayableVideoUrl,
  isEpisodePublished,
  resolvePublicEpisodes,
  resolvePublicRecentEpisodes,
  resolvePrimaryBadgeFromRecentBadges,
  isPublishedEpisodeDubbed,
  hasEpisodePlayableSource,
  sanitizeEpisodeThumbnailUrl,
  resolveEpisodeThumbnailUrl,
  getCloudinaryThumbnailCandidates,
  getYouTubeThumbnailCandidates,
  isYouTubeMediaUrl,
  isWatchPlayableMediaUrl,
  resolvePlayableStreamUrl,
  resolveEpisodePlayerSources,
  selectEpisodeForWatch,
} from "./published-episodes";
import { persistEpisode } from "./episode-writer";
import { getSql } from "./db";
import {
  buildResolvedSeasons,
  executeGetCatalogEpisodes,
  mergeAdminEpisodesWithServer,
  invalidateCatalogEpisodesCache,
  primeCatalogEpisodesCache,
  type PublicEpisodesResult,
} from "./catalog-episodes.server";
import {
  executeGetHomePublicEpisodes,
  invalidateHomePublicEpisodesCache,
} from "./home-episodes";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import {
  getTursoCatalogClient,
  resetTursoCatalogClientForTests,
} from "./turso-catalog";
import { resetTursoCatalogReadinessCacheForTests } from "./turso-catalog-config";
import { ensureTursoCatalogSchema } from "./turso-schema.server";
import { invalidatePublicVisibilityCache } from "./public-visibility-server";
import {
  buildAdminCatalogAnimeSavePayload,
  mergeDetail,
  mergeSeasonsWithRemote,
  resolveAdminAnimeWithRemote,
  resolveAdminDisplayMedia,
  resolveSavedMediaFromServer,
  resolveSavedRecentBadgesFromServer,
  shouldPreferRemoteMedia,
} from "./overlay";
import {
  DEFAULT_ANIME_RECENT_BADGES,
  areAnimeRecentBadgesEqual,
  isKitsuImageUrl,
  normalizeAnimeRecentBadges,
  resolveCatalogAnimeBadgesWrite,
  resolveCatalogAnimeMediaWrite,
  type Anime,
  type AnimeRecentBadges,
  type Episode,
  type LocalAnime,
} from "./types";
import { hasAdminCustomBanner, selectViewportBanner } from "./season-banner";

function createMockAnime(overrides: Partial<LocalAnime> = {}): LocalAnime {
  return {
    id: "anime-1",
    titleRomaji: "Frieren: Beyond Journey's End",
    titleEnglish: "Frieren: Beyond Journey's End",
    titleNative: "葬送のフリーレン",
    cover: "https://example.com/cover.jpg",
    banner: "https://example.com/banner.jpg",
    synopsis: "Sinopse do anime",
    score: 95,
    genres: ["Aventura", "Fantasia"],
    format: "TV",
    status: "FINISHED",
    episodesCount: 28,
    season: "FALL",
    year: 2023,
    trailerId: null,
    hidden: false,
    createdAt: 1700000000000,
    updatedAt: 1700000050000,
    seasons: [
      {
        id: "s-1",
        number: 1,
        title: "Temporada 1",
        episodes: [
          {
            id: "ep-1",
            number: 1,
            title: "O Fim da Jornada",
            videoUrl: "https://example.com/videos/ep1.mp4",
            published: true,
          },
          {
            id: "ep-2",
            number: 2,
            title: "Não Precisava Ser Magia",
            videoUrl: "https://example.com/videos/ep2.mp4",
            published: true,
          },
          {
            id: "ep-28",
            number: 28,
            title: "Seria Vergonhoso Quando Nos Reencontrarmos",
            videoUrl: "https://example.com/videos/ep28.mp4",
            published: true,
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("Lógica de exibição da seção 'Episódios Recentes'", () => {
  it("Regra 1: Selos manuais (LANÇAMENTO, NOVO, FINAL) não são ativados automaticamente e seguem ativação manual", () => {
    const animeSemSelo = createMockAnime({
      status: "RELEASING",
      episodesCount: 12,
      seasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            { id: "e1", number: 1, title: "Episódio 1", videoUrl: "https://example.com/e1.mp4", published: true },
            { id: "e2", number: 2, title: "Episódio 2", videoUrl: "https://example.com/e2.mp4", published: true },
          ],
        },
      ],
    });

    const recentSemSelo = getRecentEpisodesSection([animeSemSelo]);
    assert.equal(recentSemSelo.length, 2);
    assert.equal(recentSemSelo[0]?.badge, null);
    assert.equal(recentSemSelo[1]?.badge, null);
    assert.deepEqual(recentSemSelo[0]?.recentBadges, DEFAULT_ANIME_RECENT_BADGES);

    const animeComLancamento = createMockAnime({
      ...animeSemSelo,
      recentBadges: { lancamento: true, novo: true, final: true },
      seasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "e1",
              number: 1,
              title: "Episódio 1",
              videoUrl: "https://example.com/e1.mp4",
              recentBadges: { lancamento: true, novo: false, final: false },
              published: true,
            },
            {
              id: "e2",
              number: 2,
              title: "Episódio 2",
              videoUrl: "https://example.com/e2.mp4",
              published: true,
            },
          ],
        },
      ],
    });
    const recentComLancamento = getRecentEpisodesSection([animeComLancamento]);
    const ep1 = recentComLancamento.find((e) => e.episodeNumber === 1);
    const ep2 = recentComLancamento.find((e) => e.episodeNumber === 2);
    assert.equal(ep1?.badge, "LANÇAMENTO");
    assert.equal(ep1?.recentBadges?.lancamento, true);
    assert.equal(ep2?.badge, null, "Selo de anime ou de outro episódio não deve vazar para Ep 2");
    assert.deepEqual(ep2?.recentBadges, DEFAULT_ANIME_RECENT_BADGES);
  });

  it("Regra 2 e 4: Em cadastro em massa de 300 episódios, seleciona apenas o primeiro (1) e o último (300) sem inferir selos automaticamente", () => {
    const episodes = Array.from({ length: 300 }, (_, i) => ({
      id: `ep-${i + 1}`,
      number: i + 1,
      title: `Episódio ${i + 1}`,
      videoUrl: `https://example.com/episodes/ep${i + 1}.mp4`,
      published: true,
    }));

    const anime = createMockAnime({
      id: "anime-300",
      status: "FINISHED",
      episodesCount: 300,
      seasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes,
        },
      ],
    });

    const recent = getRecentEpisodesSection([anime]);

    // Seleciona somente o último (300) e o primeiro (1), omitindo os intermediários
    assert.equal(recent.length, 2, "Deve exibir somente o primeiro e o último episódio na seção");
    assert.deepEqual(
      recent.map((e) => e.episodeNumber),
      [300, 1],
    );

    for (const ep of recent) {
      assert.equal(ep.badge, null, "Sem ativação manual, episódios não devem receber selos automáticos");
    }
  });

  it("Regra 3: FINAL nunca é inferido automaticamente por status FINISHED ou contagem de episódios", () => {
    const ongoingAnime = createMockAnime({
      id: "anime-ongoing",
      status: "RELEASING",
      episodesCount: null,
      seasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            { id: "e1", number: 1, title: "Episódio 1", videoUrl: "https://example.com/e1.mp4", published: true },
            { id: "e2", number: 2, title: "Episódio 2", videoUrl: "https://example.com/e2.mp4", published: true },
            { id: "e10", number: 10, title: "Episódio 10", videoUrl: "https://example.com/e10.mp4", published: true },
          ],
        },
      ],
    });

    const ongoingRecent = getRecentEpisodesSection([ongoingAnime]);
    const latestOngoing = ongoingRecent.find((e) => e.episodeNumber === 10);
    assert.ok(latestOngoing);
    assert.equal(latestOngoing.badge, null);

    const finishedAnimeWithoutManualFinal = createMockAnime({
      id: "anime-finished",
      status: "FINISHED",
      episodesCount: 12,
      seasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            { id: "e1", number: 1, title: "Episódio 1", videoUrl: "https://example.com/e1.mp4", published: true },
            { id: "e12", number: 12, title: "Episódio 12", videoUrl: "https://example.com/e12.mp4", published: true },
          ],
        },
      ],
    });

    const finishedWithoutManual = getRecentEpisodesSection([finishedAnimeWithoutManualFinal]);
    assert.equal(finishedWithoutManual.find((e) => e.episodeNumber === 12)?.badge, null);

    const finishedWithManualFinal = createMockAnime({
      ...finishedAnimeWithoutManualFinal,
      seasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            { id: "e1", number: 1, title: "Episódio 1", videoUrl: "https://example.com/e1.mp4", published: true },
            {
              id: "e12",
              number: 12,
              title: "Episódio 12",
              videoUrl: "https://example.com/e12.mp4",
              recentBadges: { lancamento: false, novo: false, final: true },
              published: true,
            },
          ],
        },
      ],
    });
    const finishedRecent = getRecentEpisodesSection([finishedWithManualFinal]);
    assert.equal(finishedRecent.find((e) => e.episodeNumber === 12)?.badge, "FINAL");
    assert.equal(finishedRecent.find((e) => e.episodeNumber === 1)?.badge, null);
  });

  it("Regra 5: Todos os episódios continuam acessíveis no catálogo completo e na página do anime", () => {
    const episodes = Array.from({ length: 50 }, (_, i) => ({
      id: `ep-${i + 1}`,
      number: i + 1,
      title: `Episódio ${i + 1}`,
      videoUrl: `https://example.com/episodes/ep${i + 1}.mp4`,
      published: true,
    }));

    const anime = createMockAnime({
      id: "anime-50",
      status: "FINISHED",
      episodesCount: 50,
      seasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes,
        },
      ],
    });

    // getAllPublishedEpisodes preserva todos os 50 episódios para navegação e busca
    const all = getAllPublishedEpisodes([anime]);
    assert.equal(all.length, 50, "Todos os 50 episódios devem permanecer disponíveis");

    // A estrutura do anime permanece com todos os episódios para a página de detalhes (/anime/$id)
    assert.equal(anime.seasons[0].episodes.length, 50);
  });
});

describe("Regras de publicação explícita e fonte válida de reprodução", () => {
  it("Aceita URLs HTTP/HTTPS válidas (inclusive esquema em maiúsculas) e rejeita URLs inválidas ou blocklist", () => {
    assert.equal(isPersistablePlayableVideoUrl("https://cdn.example.com/ep1.mp4"), true);
    assert.equal(isPersistablePlayableVideoUrl("HTTPS://cdn.example.com/ep1.m3u8"), true);
    assert.equal(isPersistablePlayableVideoUrl("http://media.example.com/stream.mp4"), true);

    assert.equal(isPersistablePlayableVideoUrl(""), false);
    assert.equal(isPersistablePlayableVideoUrl("   "), false);
    assert.equal(isPersistablePlayableVideoUrl("https://"), false);
    assert.equal(isPersistablePlayableVideoUrl("ftp://cdn.example.com/ep1.mp4"), false);
    assert.equal(isPersistablePlayableVideoUrl("javascript:alert(1)"), false);
    assert.equal(isPersistablePlayableVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), false);
    assert.equal(isPersistablePlayableVideoUrl("https://www.crunchyroll.com/watch/123"), false);
    assert.equal(isPersistablePlayableVideoUrl("nao-e-url"), false);
  });

  it("Detecta fonte válida em qualquer player (Player 1 a Player 5)", () => {
    assert.equal(hasEpisodePlayableSource({}), false);
    assert.equal(hasEpisodePlayableSource({ videoUrl: "https://www.youtube.com/watch?v=abc" }), false);
    assert.equal(hasEpisodePlayableSource({ videoUrl4: "https://cdn.example.com/ep4.mp4" }), true);
    assert.equal(hasEpisodePlayableSource({ videoUrl5: "HTTPS://cdn.example.com/ep5.m3u8" }), true);
  });

  it("Bloqueia publicação quando não há fonte válida e nunca auto-publica rascunhos", async () => {
    const blocked = await persistEpisode("anime-test", 1, {
      id: "ep-invalid",
      number: 1,
      title: "Sem Fonte",
      videoUrl: "",
      published: true,
    });
    assert.equal(blocked.confirmed, false);
    assert.equal(blocked.queued, false);
    assert.equal(blocked.status, "conflict");
    assert.ok(blocked.error?.includes("fonte válida"));

    const originalFetch = globalThis.fetch;
    let sentPublished: boolean | undefined;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}"));
      sentPublished = body.published;
      return new Response(
        JSON.stringify({
          ok: true,
          published: Boolean(body.published),
          publishedAt: body.published ? "2026-01-01T00:00:00.000Z" : null,
          episodeId: body.id,
          canonicalId: body.id,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const draftWithSource = await persistEpisode("anime-test", 1, {
        id: "ep-draft",
        number: 2,
        title: "Rascunho com URL",
        videoUrl: "https://cdn.example.com/ep2.mp4",
        published: false,
      });
      assert.equal(sentPublished, false);
      assert.equal(draftWithSource.confirmed, true);
      assert.equal(draftWithSource.published, false);

      const omittedPublished = await persistEpisode("anime-test", 1, {
        id: "ep-omitted",
        number: 3,
        title: "Sem aprovação explícita",
        videoUrl: "https://cdn.example.com/ep3.mp4",
      });
      assert.equal(sentPublished, false);
      assert.equal(omittedPublished.confirmed, true);
      assert.equal(omittedPublished.published, false);

      const approved = await persistEpisode("anime-test", 1, {
        id: "ep-pub",
        number: 4,
        title: "Publicado",
        videoUrl: "https://cdn.example.com/ep4.mp4",
        published: true,
      });
      assert.equal(sentPublished, true);
      assert.equal(approved.confirmed, true);
      assert.equal(approved.published, true);
      assert.ok(approved.publishedAt);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("Não rejeita falsos positivos por substring e bloqueia domínios proibidos e esquemas inseguros", () => {
    // Casos válidos antes rejeitados indevidamente por substring matching
    assert.equal(sanitizePlayableVideoUrl("https://streammax.com/ep1.mp4"), "https://streammax.com/ep1.mp4");
    assert.equal(sanitizePlayableVideoUrl("https://vidmax.com/ep1.mp4"), "https://vidmax.com/ep1.mp4");
    assert.equal(sanitizePlayableVideoUrl("https://pixiq.com/ep1.m3u8"), "https://pixiq.com/ep1.m3u8");
    assert.equal(sanitizePlayableVideoUrl("https://cdn.example.com/max.com/ep1.mp4"), "https://cdn.example.com/max.com/ep1.mp4");
    assert.equal(sanitizePlayableVideoUrl("https://cdn.example.com/ep1.mp4?ref=viz.com"), "https://cdn.example.com/ep1.mp4?ref=viz.com");
    assert.equal(sanitizePlayableVideoUrl("https://stream.mux.com/abc123.m3u8"), "https://stream.mux.com/abc123.m3u8");
    assert.equal(sanitizePlayableVideoUrl("https://vz-123.b-cdn.net/video/playlist.m3u8"), "https://vz-123.b-cdn.net/video/playlist.m3u8");

    // Domínios de terceiros proibidos (raiz e subdomínios)
    assert.equal(sanitizePlayableVideoUrl("https://max.com/watch/123"), null);
    assert.equal(sanitizePlayableVideoUrl("https://play.max.com/video/123"), null);
    assert.equal(sanitizePlayableVideoUrl("https://www.iq.com/play/123"), null);
    assert.equal(sanitizePlayableVideoUrl("https://viz.com/watch"), null);
    assert.equal(sanitizePlayableVideoUrl("https://vrv.co/watch/123"), null);
    assert.equal(sanitizePlayableVideoUrl("https://youtu.be/dQw4w9WgXcQ"), null);
    assert.equal(sanitizePlayableVideoUrl("https://vimeo.com/123456"), null);

    // Esquemas inseguros
    assert.equal(sanitizePlayableVideoUrl("javascript:alert(1)"), null);
    assert.equal(sanitizePlayableVideoUrl("data:text/html,<script>alert(1)</script>"), null);
    assert.equal(sanitizePlayableVideoUrl("vbscript:msgbox(1)"), null);
  });

  it("Nunca auto-publica episódios com published undefined ou false", () => {
    assert.equal(
      isEpisodePublished({
        id: "ep-undef",
        number: 1,
        videoUrl: "https://cdn.example.com/ep1.mp4",
      }),
      false,
    );
    assert.equal(
      isEpisodePublished({
        id: "ep-false",
        number: 1,
        videoUrl: "https://cdn.example.com/ep1.mp4",
        published: false,
      }),
      false,
    );

    const publicFromServer = resolvePublicEpisodes(
      {
        status: "success",
        total: 1,
        episodes: [
          {
            id: "ep-srv-draft",
            animeId: "a1",
            seasonNumber: 1,
            number: 1,
            title: "Ep 1",
            thumbnail: null,
            duration: null,
            synopsis: null,
            videoUrl: "https://cdn.example.com/ep1.mp4",
            videoUrl2: null,
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            published: false,
            publishedAt: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            animeTitle: "Anime Teste",
            animeTitleRomaji: "Anime Teste",
            animeTitleEnglish: "Anime Teste",
            animeTitleNative: null,
            animeCover: "",
            animeBanner: "",
            animeStatus: "RELEASING",
            animeEpisodesCount: 12,
            animeCreatedAt: null,
            animeUpdatedAt: null,
            seasonTitle: "Temporada 1",
          },
        ],
      },
      [
        createMockAnime({
          id: "a1",
          seasons: [
            {
              id: "s1",
              number: 1,
              title: "Temporada 1",
              episodes: [
                {
                  id: "ep-local-undef",
                  number: 2,
                  title: "Ep 2",
                  videoUrl: "https://cdn.example.com/ep2.mp4",
                },
              ],
            },
          ],
        }),
      ],
      { outbox: [], tombstones: [] },
    );
    assert.equal(publicFromServer.length, 0);
  });

  it("Envia replaceSources=true e Authorization Bearer quando presente no persistEpisode", async () => {
    const originalFetch = globalThis.fetch;
    let capturedBody: { replaceSources?: boolean; published?: boolean } = {};
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return new Response(
        JSON.stringify({
          ok: true,
          published: false,
          publishedAt: null,
          episodeId: "ep-rep",
          canonicalId: "ep-rep",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      await persistEpisode("anime-test", 1, {
        id: "ep-rep",
        number: 5,
        title: "Ep 5",
        videoUrl: "",
        published: false,
      });
      assert.equal(capturedBody.replaceSources, true);
      assert.equal(capturedBody.published, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("Imagem manual do episódio (Episode.thumbnail) e prioridade", () => {
  it("Sanitiza URLs válidas de imagem e rejeita esquemas inseguros ou vazios", () => {
    assert.equal(
      sanitizeEpisodeThumbnailUrl("  https://cdn.example.com/thumbs/ep1.jpg  "),
      "https://cdn.example.com/thumbs/ep1.jpg",
    );
    assert.equal(
      sanitizeEpisodeThumbnailUrl("http://media.example.com/ep2.webp"),
      "http://media.example.com/ep2.webp",
    );
    assert.equal(
      sanitizeEpisodeThumbnailUrl("//media.kitsu.app/ep1.jpg"),
      "https://media.kitsu.app/ep1.jpg",
    );
    assert.equal(
      sanitizeEpisodeThumbnailUrl("/images/ep3.png"),
      "/images/ep3.png",
    );
    assert.equal(
      sanitizeEpisodeThumbnailUrl("data:image/jpeg;base64,/9j/4AAQSkZJRg=="),
      "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
    );

    assert.equal(sanitizeEpisodeThumbnailUrl(""), null);
    assert.equal(sanitizeEpisodeThumbnailUrl("   "), null);
    assert.equal(sanitizeEpisodeThumbnailUrl(null), null);
    assert.equal(sanitizeEpisodeThumbnailUrl("javascript:alert(1)"), null);
    assert.equal(sanitizeEpisodeThumbnailUrl("vbscript:msgbox(1)"), null);
    assert.equal(sanitizeEpisodeThumbnailUrl("blob:https://example.com/123"), null);
    assert.equal(
      sanitizeEpisodeThumbnailUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="),
      null,
    );
    assert.equal(sanitizeEpisodeThumbnailUrl("data:text/html,<script>1</script>"), null);
  });

  it("Respeita prioridade: 1) manual, 2) automática do vídeo, 3) undefined (fallback padrão)", () => {
    // Prioridade 1: imagem manual vence YouTube e Cloudinary
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: "https://cdn.example.com/manual-ep1.jpg",
        videoUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ",
        videoUrl2: "https://res.cloudinary.com/demo/video/upload/sample.mp4",
      }),
      "https://cdn.example.com/manual-ep1.jpg",
    );

    // Prioridade 2: sem imagem manual, usa captura automática do YouTube/Cloudinary
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: "",
        videoUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ",
      }),
      "https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    );
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: null,
        videoUrl: "https://cdn.example.com/ep.mp4",
        videoUrl2: "https://res.cloudinary.com/demo/video/upload/v1/ep2.mp4",
      }),
      "https://res.cloudinary.com/demo/video/upload/so_15,w_640,c_scale/v1/ep2.jpg",
    );

    // Prioridade 3: sem imagem manual e sem auto-thumbnail, retorna undefined para fallback do Hikari
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: "   ",
        videoUrl: "https://cdn.example.com/ep3.mp4",
      }),
      undefined,
    );
  });

  it("persistEpisode envia thumbnail manual e só envia replaceThumbnail=true quando explicitamente alterado ou limpo", async () => {
    const originalFetch = globalThis.fetch;
    const sentPayloads: Array<{
      thumbnail?: string | null;
      replaceSources?: boolean;
      replaceThumbnail?: boolean;
    }> = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}"));
      sentPayloads.push(body);
      return new Response(
        JSON.stringify({
          ok: true,
          published: Boolean(body.published),
          publishedAt: null,
          episodeId: body.id,
          canonicalId: body.id,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      await persistEpisode("anime-test", 1, {
        id: "ep-thumb-set",
        number: 1,
        title: "Ep 1",
        thumbnail: "  https://cdn.example.com/thumb-1.jpg  ",
        videoUrl: "https://cdn.example.com/ep1.mp4",
        published: true,
      }, undefined, { replaceThumbnail: true });

      await persistEpisode("anime-test", 1, {
        id: "ep-thumb-untouched",
        number: 2,
        title: "Ep 2",
        thumbnail: undefined,
        videoUrl: "https://cdn.example.com/ep2.mp4",
        published: true,
      });

      await persistEpisode("anime-test", 1, {
        id: "ep-thumb-clear",
        number: 3,
        title: "Ep 3",
        thumbnail: "   ",
        videoUrl: "https://cdn.example.com/ep3.mp4",
        published: true,
      }, undefined, { replaceThumbnail: true });

      assert.equal(sentPayloads[0]?.thumbnail, "https://cdn.example.com/thumb-1.jpg");
      assert.equal(sentPayloads[0]?.replaceSources, true);
      assert.equal(sentPayloads[0]?.replaceThumbnail, true);

      assert.equal(sentPayloads[1]?.thumbnail, undefined);
      assert.equal(
        Object.prototype.hasOwnProperty.call(sentPayloads[1] ?? {}, "thumbnail"),
        false,
      );
      assert.equal(sentPayloads[1]?.replaceSources, true);
      assert.equal(sentPayloads[1]?.replaceThumbnail, false);

      assert.equal(sentPayloads[2]?.thumbnail, null);
      assert.equal(sentPayloads[2]?.replaceSources, true);
      assert.equal(sentPayloads[2]?.replaceThumbnail, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("resolvePublicEpisodes mantém imagem manual por episódio e respeita limpeza pendente no Outbox", () => {
    const serverResult = {
      status: "success" as const,
      total: 2,
      episodes: [
        {
          id: "ep-1",
          animeId: "a1",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1",
          thumbnail: "https://cdn.example.com/ep1-manual.jpg",
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.example.com/ep1.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          published: true,
          publishedAt: "2026-01-01T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          animeTitle: "Anime Teste",
          animeTitleRomaji: "Anime Teste",
          animeTitleEnglish: "Anime Teste",
          animeTitleNative: null,
          animeCover: "https://cdn.example.com/cover.jpg",
          animeBanner: "https://cdn.example.com/banner.jpg",
          animeStatus: "RELEASING",
          animeEpisodesCount: 12,
          animeCreatedAt: null,
          animeUpdatedAt: null,
          seasonTitle: "Temporada 1",
        },
        {
          id: "ep-2",
          animeId: "a1",
          seasonNumber: 1,
          number: 2,
          title: "Ep 2",
          thumbnail: "https://cdn.example.com/ep2-antiga.jpg",
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.example.com/ep2.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          published: true,
          publishedAt: "2026-01-02T00:00:00.000Z",
          createdAt: "2026-01-02T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          animeTitle: "Anime Teste",
          animeTitleRomaji: "Anime Teste",
          animeTitleEnglish: "Anime Teste",
          animeTitleNative: null,
          animeCover: "https://cdn.example.com/cover.jpg",
          animeBanner: "https://cdn.example.com/banner.jpg",
          animeStatus: "RELEASING",
          animeEpisodesCount: 12,
          animeCreatedAt: null,
          animeUpdatedAt: null,
          seasonTitle: "Temporada 1",
        },
      ],
    };

    // Sem outbox: preserva cada thumbnail em seu respectivo episódio
    const normal = resolvePublicEpisodes(serverResult, [], { outbox: [], tombstones: [] });
    const nEp1 = normal.find((e) => e.episodeId === "ep-1");
    const nEp2 = normal.find((e) => e.episodeId === "ep-2");
    assert.equal(nEp1?.thumbnail, "https://cdn.example.com/ep1-manual.jpg");
    assert.equal(nEp2?.thumbnail, "https://cdn.example.com/ep2-antiga.jpg");

    // Com upsert pendente no outbox sem replaceThumbnail=true, preserva a thumbnail existente no servidor
    const withPendingUntouched = resolvePublicEpisodes(serverResult, [], {
      outbox: [
        {
          id: "op-untouched-2",
          type: "upsert",
          animeId: "a1",
          seasonNumber: 1,
          episodeNumber: 2,
          episodeId: "ep-2",
          status: "pending",
          attempts: 0,
          createdAt: Date.now(),
          payload: {
            id: "ep-2",
            animeId: "a1",
            seasonNumber: 1,
            number: 2,
            thumbnail: null,
            replaceThumbnail: false,
          },
        },
      ],
      tombstones: [],
    });
    const uEp2 = withPendingUntouched.find((e) => e.episodeId === "ep-2");
    assert.equal(uEp2?.thumbnail, "https://cdn.example.com/ep2-antiga.jpg");

    // Com limpeza pendente explícita (replaceThumbnail: true, thumbnail: null), não volta à thumbnail antiga do servidor
    const withPendingClear = resolvePublicEpisodes(serverResult, [], {
      outbox: [
        {
          id: "op-clear-2",
          type: "upsert",
          animeId: "a1",
          seasonNumber: 1,
          episodeNumber: 2,
          episodeId: "ep-2",
          status: "pending",
          attempts: 0,
          createdAt: Date.now(),
          payload: {
            id: "ep-2",
            animeId: "a1",
            seasonNumber: 1,
            number: 2,
            thumbnail: null,
            replaceThumbnail: true,
          },
        },
      ],
      tombstones: [],
    });
    const cEp1 = withPendingClear.find((e) => e.episodeId === "ep-1");
    const cEp2 = withPendingClear.find((e) => e.episodeId === "ep-2");
    assert.equal(cEp1?.thumbnail, "https://cdn.example.com/ep1-manual.jpg");
    assert.equal(cEp2?.thumbnail, undefined);
  });

  it("mergeAdminEpisodesWithServer preserva thumbnail existente no servidor ou no local quando sincronizado", () => {
    const merged = mergeAdminEpisodesWithServer({
      animeId: "a1",
      localSeasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-1",
              number: 1,
              title: "Ep 1 Local",
              thumbnail: "https://cdn.example.com/ep1-local.jpg",
              videoUrl: "https://cdn.example.com/ep1.mp4",
              published: true,
            },
            {
              id: "ep-2",
              number: 2,
              title: "Ep 2 Local",
              videoUrl: "https://cdn.example.com/ep2.mp4",
              published: true,
            },
          ],
        },
      ],
      serverResult: {
        animeId: "a1",
        seasons: [],
        episodes: [
          {
            id: "ep-1",
            animeId: "a1",
            seasonNumber: 1,
            number: 1,
            title: "Ep 1 Servidor",
            thumbnail: null,
            duration: null,
            synopsis: null,
            videoUrl: "https://cdn.example.com/ep1.mp4",
            videoUrl2: null,
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            published: true,
            publishedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            id: "ep-2",
            animeId: "a1",
            seasonNumber: 1,
            number: 2,
            title: "Ep 2 Servidor",
            thumbnail: "https://cdn.example.com/ep2-server.jpg",
            duration: null,
            synopsis: null,
            videoUrl: "https://cdn.example.com/ep2.mp4",
            videoUrl2: null,
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            published: true,
            publishedAt: "2026-01-02T00:00:00.000Z",
          },
        ],
      },
      outboxOps: [],
    });

    const eps = merged.seasons[0]?.episodes || [];
    assert.equal(eps[0]?.thumbnail, "https://cdn.example.com/ep1-local.jpg");
    assert.equal(eps[1]?.thumbnail, "https://cdn.example.com/ep2-server.jpg");
  });
});

describe("Escolha de múltiplas thumbnails do vídeo, preservação de episódios e sincronização Admin/Site", () => {
  it("Extrai múltiplas opções reais e distintas para Cloudinary e YouTube sem duplicatas", () => {
    const cloudinary = getCloudinaryThumbnailCandidates(
      "https://res.cloudinary.com/demo/video/upload/v123/episode-2.mp4",
    );
    assert.ok(cloudinary.length >= 3);
    assert.equal(
      new Set(cloudinary.map((c) => c.previewUrl)).size,
      cloudinary.length,
      "Opções do Cloudinary devem ser todas distintas",
    );

    const youtube = getYouTubeThumbnailCandidates(
      "https://www.youtube.com/embed/dQw4w9WgXcQ",
    );
    assert.ok(youtube.length >= 4);
    assert.equal(
      new Set(youtube.map((c) => c.previewUrl)).size,
      youtube.length,
      "Opções do YouTube devem ser todas distintas",
    );
  });

  it("Salvar/publicar 1 episódio no Bakemonogatari preserva os outros 14 episódios e suas thumbnails no site e no Admin", () => {
    const remoteBakemonogatari: Anime = {
      id: "5081",
      anilistId: 5081,
      malId: 5081,
      titles: {
        romaji: "Bakemonogatari",
        english: "Bakemonogatari",
        native: "化物語",
      },
      cover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx5081.jpg",
      banner: "https://s4.anilist.co/file/anilistcdn/media/anime/banner/5081.jpg",
      synopsis: "Sinopse",
      score: 83,
      genres: ["Mystery", "Supernatural"],
      format: "TV",
      status: "FINISHED",
      episodesCount: 15,
      season: "SUMMER",
      year: 2009,
      trailerId: null,
      source: "anilist",
      studios: ["Shaft"],
      streamingEpisodes: [],
      seasons: [
        {
          id: "s1-5081",
          number: 1,
          title: "Temporada 1",
          episodes: Array.from({ length: 15 }, (_, idx) => ({
            id: `kitsu-5081-${idx + 1}`,
            number: idx + 1,
            title: `Episódio ${idx + 1}`,
            thumbnail: `https://media.kitsu.app/episodes/thumbnails/bakemonogatari-${idx + 1}.jpg`,
            videoUrl: `https://www.crunchyroll.com/watch/bake-${idx + 1}`,
          })),
        },
      ],
      recommendations: [],
      characters: [],
      staff: [],
    };

    // Caso 1: Admin salvou apenas o Episódio 1 localmente/no banco
    const localOnlyEp1 = createMockAnime({
      id: "5081",
      anilistId: 5081,
      titleRomaji: "Bakemonogatari",
      titleEnglish: "Bakemonogatari",
      seasons: [
        {
          id: "s1-5081",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-1-saved",
              number: 1,
              title: "Hitagi Crab Parte 1",
              thumbnail: "https://cdn.example.com/custom-bake-ep1.jpg",
              videoUrl: "https://cdn.example.com/bake-ep1.mp4",
              published: true,
            },
          ],
        },
      ],
    });

    const detail = mergeDetail(remoteBakemonogatari, "5081", [localOnlyEp1]);
    assert.ok(detail);
    assert.equal(detail.seasons[0]?.episodes.length, 15, "Todos os 15 episódios devem permanecer no detalhe");
    assert.equal(
      detail.seasons[0]?.episodes[0]?.thumbnail,
      "https://cdn.example.com/custom-bake-ep1.jpg",
    );
    assert.equal(detail.seasons[0]?.episodes[0]?.videoUrl, "https://cdn.example.com/bake-ep1.mp4");
    for (let i = 1; i < 15; i++) {
      assert.equal(
        detail.seasons[0]?.episodes[i]?.thumbnail,
        `https://media.kitsu.app/episodes/thumbnails/bakemonogatari-${i + 1}.jpg`,
        `Episódio ${i + 1} deve preservar sua thumbnail original`,
      );
    }

    // Caso 2: No Admin, resolveAdminAnimeWithRemote traz todos os 15 episódios sem auto-publicar os demais
    const adminAnime = resolveAdminAnimeWithRemote(localOnlyEp1, remoteBakemonogatari);
    assert.ok(adminAnime);
    assert.equal(adminAnime.seasons[0]?.episodes.length, 15);
    assert.equal(adminAnime.seasons[0]?.episodes[0]?.published, true);
    assert.equal(adminAnime.seasons[0]?.episodes[1]?.published, false);
    assert.equal(
      adminAnime.seasons[0]?.episodes[1]?.videoUrl,
      undefined,
      "Links externos como Crunchyroll não devem vazar como URL inválida no Admin",
    );
    assert.equal(
      adminAnime.seasons[0]?.episodes[13]?.thumbnail,
      "https://media.kitsu.app/episodes/thumbnails/bakemonogatari-14.jpg",
    );

    // Caso 3: Vitrine pública só lista o Episódio 1 efetivamente publicado
    const publishedList = getAllPublishedEpisodes([adminAnime]);
    assert.equal(publishedList.length, 1);
    assert.equal(publishedList[0]?.episodeNumber, 1);

    // Caso 4: Limpeza intencional da thumbnail do Episódio 1 permanece respeitada sem apagar os demais
    const clearedEp1Merged = mergeSeasonsWithRemote(
      [
        {
          id: "s1-5081",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-1-saved",
              number: 1,
              title: "Hitagi Crab Parte 1",
              thumbnail: undefined,
              videoUrl: "https://cdn.example.com/bake-ep1.mp4",
              published: true,
            },
          ],
        },
      ],
      remoteBakemonogatari.seasons,
    );
    assert.equal(clearedEp1Merged[0]?.episodes[0]?.thumbnail, undefined);
    assert.equal(
      clearedEp1Merged[0]?.episodes[4]?.thumbnail,
      "https://media.kitsu.app/episodes/thumbnails/bakemonogatari-5.jpg",
    );
  });

  it("resolveAdminAnimeWithRemote sincroniza capa/banner do Admin com o site (ex.: Black Clover) sem apagar edições locais não sincronizadas", () => {
    const publicRemote: Anime = {
      id: "97940",
      anilistId: 97940,
      titles: {
        romaji: "Black Clover",
        english: "Black Clover",
        native: "ブラッククローバー",
      },
      cover: "https://cdn.hikari.app/black-clover-canonical.jpg",
      banner: "https://cdn.hikari.app/black-clover-banner-canonical.jpg",
      synopsis: "Asta e Yuno",
      score: 81,
      genres: ["Action", "Fantasy"],
      format: "TV",
      status: "FINISHED",
      episodesCount: 170,
      season: "FALL",
      year: 2017,
      trailerId: null,
      source: "anilist",
      studios: ["Pierrot"],
      streamingEpisodes: [],
      seasons: [],
      recommendations: [],
      characters: [],
      staff: [],
      catalogUpdatedAt: 1700000100000,
      serverCatalogId: "97940",
    };

    // Registro em IndexedDB com imagem antiga do CDN padrão (divergente da usada no site)
    const staleStored = createMockAnime({
      id: "97940",
      anilistId: 97940,
      titleRomaji: "Black Clover",
      titleEnglish: "Black Clover",
      cover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/old-black-clover.jpg",
      banner: "https://s4.anilist.co/file/anilistcdn/media/anime/banner/old-black-clover.jpg",
      updatedAt: 1700000200000,
      syncedAt: undefined,
    });

    const syncedAdmin = resolveAdminAnimeWithRemote(staleStored, publicRemote);
    assert.equal(
      syncedAdmin?.cover,
      "https://cdn.hikari.app/black-clover-canonical.jpg",
      "Admin deve exibir a mesma capa canônica exibida no site público",
    );
    assert.equal(
      syncedAdmin?.banner,
      "https://cdn.hikari.app/black-clover-banner-canonical.jpg",
    );

    // Registro com edição personalizada intencional feita localmente após o último sync
    const customUnsynced = createMockAnime({
      id: "97940",
      anilistId: 97940,
      titleRomaji: "Black Clover",
      titleEnglish: "Black Clover",
      cover: "https://cdn.hikari.app/nova-capa-manual.jpg",
      banner: "https://cdn.hikari.app/black-clover-banner-canonical.jpg",
      updatedAt: 1700000500000,
      syncedAt: 1700000200000,
    });

    const preservedCustom = resolveAdminAnimeWithRemote(customUnsynced, publicRemote);
    assert.equal(
      preservedCustom?.cover,
      "https://cdn.hikari.app/nova-capa-manual.jpg",
      "Edição manual não sincronizada feita pelo admin deve ser preservada",
    );
  });
});

describe("Regressão de reprodução: Assistir episódio real vs trailer do YouTube", () => {
  it("1) Seleciona exclusivamente o episódio solicitado e reproduz sua fonte cadastrada sem fallback para outro episódio", () => {
    const episodes: Episode[] = [
      {
        id: "ep-1",
        number: 1,
        title: "Episódio 1",
        videoUrl: "https://pub-123456.r2.dev/stream/ep1",
        published: true,
      },
      {
        id: "ep-2",
        number: 2,
        title: "Episódio 2",
        videoUrl: "https://cdn.custom-anime.net/hls/ep2/master.m3u8",
        published: true,
      },
      {
        id: "ep-3",
        number: 3,
        title: "Episódio 3",
        videoUrl: "https://player.mux.com/AbCdEfGhIjKlMnOpQrStUvWx01",
        published: true,
      },
      {
        id: "ep-4",
        number: 4,
        title: "Episódio 4",
        videoUrl:
          "https://iframe.mediadelivery.net/embed/12345/12345678-1234-1234-1234-1234567890ab",
        published: true,
      },
    ];

    // Episódio 2 deve reproduzir o vídeo do Episódio 2 (não do Episódio 1)
    const selected2 = selectEpisodeForWatch(episodes, "ep-2", 2);
    assert.equal(selected2?.id, "ep-2");
    assert.deepEqual(resolveEpisodePlayerSources(selected2), [
      {
        id: "player-1",
        name: "Player 1",
        url: "https://cdn.custom-anime.net/hls/ep2/master.m3u8",
      },
    ]);

    // URL sem extensão (.r2.dev) e normalização de Mux / Bunny continuam funcionando
    const selected1 = selectEpisodeForWatch(episodes, "ep-1", 1);
    assert.equal(
      resolveEpisodePlayerSources(selected1)[0]?.url,
      "https://pub-123456.r2.dev/stream/ep1",
    );

    const selected3 = selectEpisodeForWatch(episodes, "ep-3", 3);
    assert.equal(
      resolveEpisodePlayerSources(selected3)[0]?.url,
      "https://stream.mux.com/AbCdEfGhIjKlMnOpQrStUvWx01.m3u8",
    );

    assert.equal(
      resolvePlayableStreamUrl(
        "https://player.mediadelivery.net/embed/12345/12345678-1234-1234-1234-1234567890ab",
      ),
      "https://vz-12345.b-cdn.net/12345678-1234-1234-1234-1234567890ab/playlist.m3u8",
    );
    assert.equal(isWatchPlayableMediaUrl("/api/video-proxy?url=https%3A%2F%2Fcdn.example.com%2Fep1.mp4"), true);

    // Episódio inexistente NÃO deve cair no Episódio 1
    assert.equal(selectEpisodeForWatch(episodes, "ep-99", 99), null);
  });

  it("2) Nunca utiliza trailer ou URLs do YouTube / catálogos externos como fonte de reprodução do episódio", () => {
    const youtubeUrls = [
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://youtu.be/dQw4w9WgXcQ",
      "https://www.youtube.com/embed/dQw4w9WgXcQ",
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
      "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    ];

    for (const ytUrl of youtubeUrls) {
      assert.equal(isYouTubeMediaUrl(ytUrl), true);
      assert.equal(isWatchPlayableMediaUrl(ytUrl), false);
    }

    // Episódio sem vídeo real (mesmo que o anime possua trailerId) resulta em 0 fontes (exibe indisponibilidade)
    const noSourceEp: Episode = {
      id: "ep-sem-video",
      number: 5,
      title: "Episódio 5",
      videoUrl: "https://www.youtube.com/embed/dQw4w9WgXcQ",
      videoUrl2: "https://www.crunchyroll.com/watch/G12345",
      published: false,
    };
    assert.deepEqual(resolveEpisodePlayerSources(noSourceEp), []);

    // Se Player 1 tiver URL do YouTube (referência) e Player 2 tiver stream válido, ignora Player 1 e usa Player 2
    const mixedEp: Episode = {
      id: "ep-misto",
      number: 6,
      title: "Episódio 6",
      videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      videoUrl2: "https://cdn.hikari.app/streams/ep6.mp4",
      published: true,
    };
    assert.deepEqual(resolveEpisodePlayerSources(mixedEp), [
      {
        id: "player-2",
        name: "Player 2",
        url: "https://cdn.hikari.app/streams/ep6.mp4",
      },
    ]);
  });

  it("3) Mantém extração de thumbnails totalmente independente da resolução de reprodução", () => {
    const ytRef = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    // Não é reproduzível como episódio
    assert.equal(isWatchPlayableMediaUrl(ytRef), false);
    // Mas continua gerando opções reais de thumbnail e respeitando imagem manual com prioridade 1
    assert.ok(getYouTubeThumbnailCandidates(ytRef).length >= 4);
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: "https://cdn.hikari.app/thumbs/ep7-manual.jpg",
        videoUrl: ytRef,
        videoUrl2: "https://cdn.hikari.app/videos/ep7.mp4",
      }),
      "https://cdn.hikari.app/thumbs/ep7-manual.jpg",
    );
  });

  it("4) Preserva outros episódios e impede que links externos remotos ou locais obsoletos poluam fontes canônicas", () => {
    const remoteEp1WithCrunchyroll: Episode = {
      id: "remote-1",
      number: 1,
      title: "Episódio 1",
      thumbnail: "https://media.kitsu.app/ep1.jpg",
      videoUrl: "https://www.crunchyroll.com/watch/ep1",
    };
    const remoteEp2WithCrunchyroll: Episode = {
      id: "remote-2",
      number: 2,
      title: "Episódio 2",
      thumbnail: "https://media.kitsu.app/ep2.jpg",
      videoUrl: "https://www.crunchyroll.com/watch/ep2",
    };

    const merged = mergeSeasonsWithRemote(
      [
        {
          id: "s1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-1",
              number: 1,
              title: "Episódio 1",
              videoUrl: "https://cdn.hikari.app/ep1.mp4",
              published: true,
            },
          ],
        },
      ],
      [
        {
          id: "s1",
          number: 1,
          title: "Temporada 1",
          episodes: [remoteEp1WithCrunchyroll, remoteEp2WithCrunchyroll],
        },
      ],
    );

    // Ep 1 preserva sua fonte real; Ep 2 não vaza Crunchyroll como fonte reproduzível mas preserva thumbnail
    assert.equal(merged[0]?.episodes[0]?.videoUrl, "https://cdn.hikari.app/ep1.mp4");
    assert.equal(merged[0]?.episodes[1]?.videoUrl, undefined);
    assert.equal(merged[0]?.episodes[1]?.thumbnail, "https://media.kitsu.app/ep2.jpg");
    assert.deepEqual(resolveEpisodePlayerSources(merged[0]?.episodes[1]), []);

    // buildResolvedSeasons: quando o PostgreSQL confirma Player 2 sem Player 1, não ressuscita YouTube/antigo local no Player 1
    const resolved = buildResolvedSeasons(
      "anime-sync",
      {
        animeId: "anime-sync",
        seasons: [{ animeId: "anime-sync", number: 1, title: "Temporada 1", position: 1 }],
        episodes: [
          {
            id: "db-ep-1",
            animeId: "anime-sync",
            seasonNumber: 1,
            number: 1,
            title: "Ep 1 Confirmado",
            thumbnail: "https://cdn.hikari.app/db-ep1.jpg",
            duration: "24:00",
            synopsis: null,
            videoUrl: null,
            videoUrl2: "https://cdn.hikari.app/db-ep1-p2.mp4",
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            published: true,
            publishedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
      [
        {
          id: "s1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "db-ep-1",
              number: 1,
              title: "Ep 1 Local Antigo",
              videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
              published: true,
            },
          ],
        },
      ],
      { outbox: [], tombstones: [] },
    );

    const resolvedEp1 = resolved[0]?.episodes[0];
    assert.equal(resolvedEp1?.videoUrl, undefined);
    assert.equal(resolvedEp1?.videoUrl2, "https://cdn.hikari.app/db-ep1-p2.mp4");
    assert.deepEqual(resolveEpisodePlayerSources(resolvedEp1), [
      {
        id: "player-2",
        name: "Player 2",
        url: "https://cdn.hikari.app/db-ep1-p2.mp4",
      },
    ]);
  });

  it("5) Preserva seleção de servidores (Player 1 a Player 5) em ordem e com múltiplos links válidos", () => {
    const multiServerEp: Episode = {
      id: "ep-multi",
      number: 10,
      title: "Batalha Decisiva",
      videoUrl: "https://cdn1.example.com/ep10-1080p.mp4",
      videoUrl2: "https://cdn2.example.com/ep10/master.m3u8",
      videoUrl3: "https://player.mux.com/ZxYvWuTsRqPoNmLkJiHgFe01",
      videoUrl4:
        "https://player.mediadelivery.net/embed/999/abcdefab-cdef-4123-8123-abcdefabcdef",
      videoUrl5: "https://cdn5.example.com/ep10-backup.mp4",
      published: true,
    };

    assert.deepEqual(resolveEpisodePlayerSources(multiServerEp), [
      {
        id: "player-1",
        name: "Player 1",
        url: "https://cdn1.example.com/ep10-1080p.mp4",
      },
      {
        id: "player-2",
        name: "Player 2",
        url: "https://cdn2.example.com/ep10/master.m3u8",
      },
      {
        id: "player-3",
        name: "Player 3",
        url: "https://stream.mux.com/ZxYvWuTsRqPoNmLkJiHgFe01.m3u8",
      },
      {
        id: "player-4",
        name: "Player 4",
        url: "https://vz-999.b-cdn.net/abcdefab-cdef-4123-8123-abcdefabcdef/playlist.m3u8",
      },
      {
        id: "player-5",
        name: "Player 5",
        url: "https://cdn5.example.com/ep10-backup.mp4",
      },
    ]);

    // Em caso de episódios duplicados entre temporadas, prioriza a ocorrência que possui fonte reproduzível
    const duplicateAcrossSeasons: Episode[] = [
      { id: "ep-1-s1", number: 1, title: "Ep 1 S1", published: false },
      {
        id: "ep-1-s2",
        number: 1,
        title: "Ep 1 S2",
        videoUrl: "https://cdn.example.com/ep1-playable.mp4",
        published: true,
      },
    ];
    const picked = selectEpisodeForWatch(duplicateAcrossSeasons, "ep-1", 1);
    assert.equal(picked?.id, "ep-1-s2");
  });
});

describe("Auditoria de Publicação, Cache e Navegação de Episódios", () => {
  it("1 & 2. Associa episódio ao serverCatalogId correto e exige publicação explícita com fonte válida", async () => {
    // Tentar publicar sem fonte válida bloqueia
    const blocked = await persistEpisode("server-catalog-999", 1, {
      id: "ep-draft",
      number: 1,
      title: "Rascunho Sem Fonte",
      videoUrl: "",
      published: true,
    });
    assert.equal(blocked.confirmed, false);
    assert.ok(blocked.error?.includes("fonte válida"));

    // Rascunho sem published explícito fica como não publicado
    assert.equal(isEpisodePublished({ id: "ep-1", number: 1, videoUrl: "https://cdn.example.com/ep1.mp4", published: false }), false);
    assert.equal(isEpisodePublished({ id: "ep-1", number: 1, videoUrl: "https://cdn.example.com/ep1.mp4" }), false);
  });

  it("3 & 4. Preserva rascunhos e reconhece fontes válidas pelo filtro público", () => {
    const epValid = { id: "ep-1", number: 1, title: "Ep 1", videoUrl: "https://cdn.example.com/ep1.mp4", published: true };
    const epDraft = { id: "ep-2", number: 2, title: "Ep 2", videoUrl: "https://cdn.example.com/ep2.mp4", published: false };

    assert.equal(isEpisodePublished(epValid), true);
    assert.equal(isEpisodePublished(epDraft), false);

    const publicList = resolvePublicEpisodes(
      {
        status: "success",
        total: 1,
        episodes: [
          {
            id: "ep-1",
            animeId: "a1",
            seasonNumber: 1,
            number: 1,
            title: "Ep 1",
            thumbnail: null,
            duration: null,
            synopsis: null,
            videoUrl: "https://cdn.example.com/ep1.mp4",
            videoUrl2: null,
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            published: true,
            publishedAt: "2026-01-01T00:00:00.000Z",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            animeTitle: "Anime 1",
            animeTitleRomaji: "Anime 1",
            animeTitleEnglish: null,
            animeTitleNative: null,
            animeCover: null,
            animeBanner: null,
            animeStatus: "RELEASING",
            animeEpisodesCount: 12,
            animeCreatedAt: "2026-01-01T00:00:00.000Z",
            animeUpdatedAt: "2026-01-01T00:00:00.000Z",
            seasonTitle: "T1",
          },
        ],
      },
      [],
      { outbox: [], tombstones: [] },
    );
    assert.equal(publicList.length, 1);
    assert.equal(publicList[0]?.episodeNumber, 1);
  });

  it("5 & 6. Invalidação de cache e inclusão do episódio recém-publicado nos detalhes do anime", () => {
    const cacheKey = "anime-cache-test";
    primeCatalogEpisodesCache(cacheKey, {
      animeId: cacheKey,
      seasons: [{ animeId: cacheKey, number: 1, title: "T1", position: 1 }],
      episodes: [],
    });

    // Invalida o cache
    invalidateCatalogEpisodesCache(cacheKey);

    // buildResolvedSeasons integra corretamente o novo episódio publicado
    const resolved = buildResolvedSeasons(
      cacheKey,
      {
        animeId: cacheKey,
        seasons: [{ animeId: cacheKey, number: 1, title: "T1", position: 1 }],
        episodes: [
          {
            id: "ep-new-1",
            animeId: cacheKey,
            seasonNumber: 1,
            number: 1,
            title: "Novo Ep Publicado",
            thumbnail: "https://cdn.example.com/thumb.jpg",
            duration: "24:00",
            synopsis: null,
            videoUrl: "https://cdn.example.com/new1.mp4",
            videoUrl2: null,
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            published: true,
            publishedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
      [],
    );

    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]?.episodes.length, 1);
    assert.equal(resolved[0]?.episodes[0]?.title, "Novo Ep Publicado");
    assert.equal(resolved[0]?.episodes[0]?.videoUrl, "https://cdn.example.com/new1.mp4");
  });

  it("7 & 8. Inclusão correta na navegação do player e preservação dos demais episódios e thumbnails", () => {
    const episodes = [
      { id: "ep-1", number: 1, title: "Ep 1", videoUrl: "https://cdn.example.com/1.mp4", published: true },
      { id: "ep-2", number: 2, title: "Ep 2", videoUrl: "https://cdn.example.com/2.mp4", published: true },
      { id: "ep-3", number: 3, title: "Ep 3", videoUrl: "https://cdn.example.com/3.mp4", published: true },
    ];

    const current = selectEpisodeForWatch(episodes, "ep-2", 2);
    assert.equal(current?.id, "ep-2");
    assert.equal(current?.number, 2);

    const sources = resolveEpisodePlayerSources(current);
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.url, "https://cdn.example.com/2.mp4");
  });
});

describe("Preservação de imagens Kitsu/AniList e salvamento explícito no Admin", () => {
  it("1 & 9. Black Clover (195604): Admin exibe capa/banner corretos e resolvedMobileBanner Kitsu sem converter arte sazonal em banner permanente", () => {
    const kitsuMobileUrl =
      "https://media.kitsu.app/anime/50024/cover_image/c344242518d97e6a4dd5fb0a79c8ca43.jpg";
    const aniCover =
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx195604-cover.jpg";
    const aniBanner =
      "https://s4.anilist.co/file/anilistcdn/media/anime/banner/195604-lQpCzTziSA17.jpg";

    const blackCloverRemote: Anime = {
      id: "195604",
      anilistId: 195604,
      malId: 60462,
      kitsuId: 50024,
      titles: {
        romaji: "Black Clover 2nd Season",
        english: "Black Clover Season 2",
        native: "ブラッククローバー 第2期",
      },
      cover: aniCover,
      banner: aniBanner,
      synopsis: "Black Clover S2",
      score: 82,
      genres: ["Action", "Fantasy"],
      format: "TV",
      status: "NOT_YET_RELEASED",
      episodesCount: 12,
      season: "FALL",
      year: 2026,
      trailerId: null,
      source: "anilist",
      studios: ["Pierrot"],
      streamingEpisodes: [],
      seasons: [],
      recommendations: [],
      characters: [],
      staff: [],
      resolvedMobileBanner: {
        url: kitsuMobileUrl,
        isAlternative: true,
        source: "kitsu-season",
        initialObjectPosition: "50% 24%",
      },
    };

    const form = resolveAdminAnimeWithRemote(undefined, blackCloverRemote);
    assert.ok(form);
    assert.equal(form.cover, aniCover);
    assert.equal(form.banner, aniBanner, "Banner desktop não pode ser sobrescrito por banner mobile sazonal");

    const preview = resolveAdminDisplayMedia(form, blackCloverRemote);
    assert.equal(preview.cover, aniCover);
    assert.equal(preview.desktopBanner, aniBanner);
    assert.equal(preview.hasCustomDesktopBanner, false);
    assert.equal(preview.mobileBanner?.url, kitsuMobileUrl);
    assert.equal(preview.mobileBanner?.source, "kitsu-season");

    // Na página pública, não foi criado banner customizado de admin -> mobile continua Kitsu e desktop continua AniList
    assert.equal(hasAdminCustomBanner(form, blackCloverRemote), false);
    const mobileViewport = selectViewportBanner({
      animeId: "195604",
      isMobileViewport: true,
      isAdminBanner: false,
      baseSeasonBanner: form.banner,
      mobileBannerState: {
        forId: "195604",
        url: kitsuMobileUrl,
        isAlternative: true,
        initialObjectPosition: "50% 24%",
      },
      failedBannerUrls: {},
    });
    const desktopViewport = selectViewportBanner({
      animeId: "195604",
      isMobileViewport: false,
      isAdminBanner: false,
      baseSeasonBanner: form.banner,
      mobileBannerState: {
        forId: "195604",
        url: kitsuMobileUrl,
        isAlternative: true,
        initialObjectPosition: "50% 24%",
      },
      failedBannerUrls: {},
    });
    assert.equal(mobileViewport.effectiveBannerUrl, kitsuMobileUrl);
    assert.equal(desktopViewport.effectiveBannerUrl, aniBanner);
  });

  it("2 & 8. Adicionar episódio sem editar mídia omite cover/banner do payload mesmo sem serverCatalogId e impede gravação no PostgreSQL", () => {
    const animeWithoutServerId = createMockAnime({
      id: "local-bc-1",
      anilistId: 195604,
      kitsuId: 50024,
      cover: "https://media.kitsu.app/anime/poster_images/50024/large.jpg",
      banner: "https://media.kitsu.app/anime/50024/cover_image/c344242518d97e6a4dd5fb0a79c8ca43.jpg",
      seasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-new-1",
              number: 1,
              title: "Episódio 1",
              videoUrl: "https://cdn.example.com/bc-ep1.mp4",
              published: true,
            },
          ],
        },
      ],
    });

    const payload = buildAdminCatalogAnimeSavePayload(animeWithoutServerId, {
      cover: false,
      banner: false,
    });

    assert.equal("cover" in payload, false, "cover deve ser omitido quando não editado");
    assert.equal("banner" in payload, false, "banner deve ser omitido quando não editado");
    assert.equal(payload.coverExplicitlyEdited, false);
    assert.equal(payload.bannerExplicitlyEdited, false);

    // No backend (novo registro ou registro já existente), campos omitidos nunca gravam nem sobrescrevem imagens
    const newRowDecision = resolveCatalogAnimeMediaWrite({
      cover: payload.cover,
      banner: payload.banner,
      coverExplicitlyEdited: payload.coverExplicitlyEdited,
      bannerExplicitlyEdited: payload.bannerExplicitlyEdited,
      targetExists: false,
      cleanCover: null,
      cleanBanner: null,
    });
    assert.equal(newRowDecision.shouldWriteCover, false);
    assert.equal(newRowDecision.shouldWriteBanner, false);
    assert.equal(newRowDecision.insertCover, null);
    assert.equal(newRowDecision.insertBanner, null);

    // Mesmo se uma chamada externa enviar URLs antigas sem flag explícita em registro existente, o backend bloqueia sobrescrita
    const implicitUpdateBlocked = resolveCatalogAnimeMediaWrite({
      cover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx195604.jpg",
      banner: "https://s4.anilist.co/file/anilistcdn/media/anime/banner/195604.jpg",
      coverExplicitlyEdited: undefined,
      bannerExplicitlyEdited: false,
      targetExists: true,
      cleanCover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx195604.jpg",
      cleanBanner: "https://s4.anilist.co/file/anilistcdn/media/anime/banner/195604.jpg",
    });
    assert.equal(implicitUpdateBlocked.shouldWriteCover, false);
    assert.equal(implicitUpdateBlocked.shouldWriteBanner, false);
  });

  it("3 & 4. Imagens Kitsu válidas armazenadas localmente são preservadas contra AniList na sincronização inicial e na reconciliação do editor", () => {
    const kitsuCover = "https://media.kitsu.app/anime/poster_images/13209/large.jpg";
    const kitsuBanner = "https://media.kitsu.app/anime/cover_images/13209/original.jpg";
    const anilistCover = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx97940.jpg";
    const anilistBanner = "https://s4.anilist.co/file/anilistcdn/media/anime/banner/97940.jpg";

    assert.equal(isKitsuImageUrl(kitsuCover), true);
    assert.equal(isKitsuImageUrl(anilistCover), false);

    const localKitsuAnime = createMockAnime({
      id: "97940",
      anilistId: 97940,
      kitsuId: 13209,
      cover: kitsuCover,
      banner: kitsuBanner,
      updatedAt: 1700000000000,
      syncedAt: undefined,
    });

    // Sincronização inicial da listagem (admin.index.tsx) não pode substituir Kitsu por AniList
    assert.equal(
      shouldPreferRemoteMedia(localKitsuAnime.cover, anilistCover, localKitsuAnime, 1700000900000),
      false,
    );
    assert.equal(
      shouldPreferRemoteMedia(localKitsuAnime.banner, anilistBanner, localKitsuAnime, 1700000900000),
      false,
    );

    // Abertura no editor (resolveAdminAnimeWithRemote) preserva Kitsu mesmo com catalogUpdatedAt mais recente
    const remoteWithAniFallback: Anime = {
      id: "97940",
      anilistId: 97940,
      kitsuId: 13209,
      titles: { romaji: "Black Clover", english: "Black Clover", native: "ブラッククローバー" },
      cover: anilistCover,
      banner: anilistBanner,
      synopsis: "Asta",
      score: 82,
      genres: ["Action"],
      format: "TV",
      status: "FINISHED",
      episodesCount: 170,
      season: "FALL",
      year: 2017,
      trailerId: null,
      source: "anilist",
      studios: [],
      streamingEpisodes: [],
      seasons: [],
      recommendations: [],
      characters: [],
      staff: [],
      catalogUpdatedAt: 1700000900000,
      serverCatalogId: "97940",
    };

    const resolvedAdmin = resolveAdminAnimeWithRemote(localKitsuAnime, remoteWithAniFallback);
    assert.equal(resolvedAdmin?.cover, kitsuCover);
    assert.equal(resolvedAdmin?.banner, kitsuBanner);

    // Resposta do servidor com fallback legado AniList não sobrescreve Kitsu local quando mídia não foi editada
    assert.equal(resolveSavedMediaFromServer(kitsuCover, anilistCover, false), kitsuCover);
    assert.equal(resolveSavedMediaFromServer(kitsuBanner, anilistBanner, false), kitsuBanner);

    // Rota pública kitsu-* também preserva arte Kitsu se o registro local contiver apenas CDN AniList padrão
    const remoteKitsuRoute: Anime = {
      ...remoteWithAniFallback,
      id: "kitsu-13209",
      cover: kitsuCover,
      banner: kitsuBanner,
      source: "kitsu",
    };
    const localWithDefaultAni = createMockAnime({
      id: "local-kitsu-check",
      anilistId: 97940,
      kitsuId: 13209,
      cover: anilistCover,
      banner: anilistBanner,
    });
    const publicDetail = mergeDetail(remoteKitsuRoute, "kitsu-13209", [localWithDefaultAni]);
    assert.equal(publicDetail?.cover, kitsuCover);
    assert.equal(publicDetail?.banner, kitsuBanner);
  });

  it("5 & 6 & 7. Edição manual envia somente o campo alterado e criação de novo anime persiste imagens iniciais", () => {
    const baseAnime = createMockAnime({
      id: "97940",
      anilistId: 97940,
      cover: "https://cdn.hikari.app/new-cover.jpg",
      banner: "https://s4.anilist.co/file/anilistcdn/media/anime/banner/97940.jpg",
    });

    // 5. Editar apenas capa
    const coverOnlyPayload = buildAdminCatalogAnimeSavePayload(baseAnime, {
      cover: true,
      banner: false,
    });
    assert.equal(coverOnlyPayload.cover, "https://cdn.hikari.app/new-cover.jpg");
    assert.equal("banner" in coverOnlyPayload, false);
    assert.equal(coverOnlyPayload.coverExplicitlyEdited, true);
    assert.equal(coverOnlyPayload.bannerExplicitlyEdited, false);

    const coverOnlyDb = resolveCatalogAnimeMediaWrite({
      cover: coverOnlyPayload.cover,
      banner: coverOnlyPayload.banner,
      coverExplicitlyEdited: coverOnlyPayload.coverExplicitlyEdited,
      bannerExplicitlyEdited: coverOnlyPayload.bannerExplicitlyEdited,
      targetExists: true,
      cleanCover: "https://cdn.hikari.app/new-cover.jpg",
      cleanBanner: null,
    });
    assert.equal(coverOnlyDb.shouldWriteCover, true);
    assert.equal(coverOnlyDb.shouldWriteBanner, false);

    // 6. Editar apenas banner
    const customBanner = "https://cdn.hikari.app/new-banner.jpg";
    const bannerOnlyPayload = buildAdminCatalogAnimeSavePayload(
      { ...baseAnime, banner: customBanner },
      { cover: false, banner: true },
    );
    assert.equal("cover" in bannerOnlyPayload, false);
    assert.equal(bannerOnlyPayload.banner, customBanner);
    assert.equal(bannerOnlyPayload.coverExplicitlyEdited, false);
    assert.equal(bannerOnlyPayload.bannerExplicitlyEdited, true);

    const bannerOnlyDb = resolveCatalogAnimeMediaWrite({
      cover: bannerOnlyPayload.cover,
      banner: bannerOnlyPayload.banner,
      coverExplicitlyEdited: bannerOnlyPayload.coverExplicitlyEdited,
      bannerExplicitlyEdited: bannerOnlyPayload.bannerExplicitlyEdited,
      targetExists: true,
      cleanCover: null,
      cleanBanner: customBanner,
    });
    assert.equal(bannerOnlyDb.shouldWriteCover, false);
    assert.equal(bannerOnlyDb.shouldWriteBanner, true);

    const customPreview = resolveAdminDisplayMedia(
      { cover: baseAnime.cover, banner: customBanner },
      {
        cover: "https://s4.anilist.co/cover.jpg",
        banner: "https://s4.anilist.co/banner.jpg",
        resolvedMobileBanner: {
          url: "https://media.kitsu.app/anime/50024/cover_image/x.jpg",
          isAlternative: true,
          source: "kitsu-season",
          initialObjectPosition: "50% 24%",
        },
      },
    );
    assert.equal(customPreview.hasCustomDesktopBanner, true);
    assert.equal(customPreview.mobileBanner?.source, "admin");
    assert.equal(customPreview.mobileBanner?.url, customBanner);

    // 7. Criação de anime novo com imagens informadas
    const brandNew = createMockAnime({
      id: "local-brand-new",
      cover: "https://cdn.hikari.app/brand-new-cover.jpg",
      banner: "https://cdn.hikari.app/brand-new-banner.jpg",
    });
    const newAnimePayload = buildAdminCatalogAnimeSavePayload(brandNew, {
      cover: true,
      banner: true,
    });
    const newAnimeDb = resolveCatalogAnimeMediaWrite({
      cover: newAnimePayload.cover,
      banner: newAnimePayload.banner,
      coverExplicitlyEdited: newAnimePayload.coverExplicitlyEdited,
      bannerExplicitlyEdited: newAnimePayload.bannerExplicitlyEdited,
      targetExists: false,
      cleanCover: "https://cdn.hikari.app/brand-new-cover.jpg",
      cleanBanner: "https://cdn.hikari.app/brand-new-banner.jpg",
    });
    assert.equal(newAnimeDb.shouldWriteCover, true);
    assert.equal(newAnimeDb.shouldWriteBanner, true);
    assert.equal(newAnimeDb.insertCover, "https://cdn.hikari.app/brand-new-cover.jpg");
    assert.equal(newAnimeDb.insertBanner, "https://cdn.hikari.app/brand-new-banner.jpg");
  });
});

describe("Selos em Episódios Recentes, controles do Admin e regra de 50+ episódios", () => {
  function makeServerEpisodeRow(
    animeId: string,
    epNum: number,
    overrides: Partial<PublicEpisodesResult["episodes"][number]> = {},
  ): PublicEpisodesResult["episodes"][number] {
    return {
      id: `${animeId}-ep-${epNum}`,
      animeId,
      seasonNumber: 1,
      number: epNum,
      title: `Episódio ${epNum}`,
      thumbnail: `https://cdn.example.com/${animeId}-${epNum}.jpg`,
      duration: "24:00",
      synopsis: null,
      videoUrl: `https://cdn.example.com/${animeId}-${epNum}.mp4`,
      videoUrl2: null,
      videoUrl3: null,
      videoUrl4: null,
      videoUrl5: null,
      published: true,
      publishedAt: new Date(1700000000000 + epNum * 60_000).toISOString(),
      createdAt: new Date(1700000000000 + epNum * 60_000).toISOString(),
      updatedAt: new Date(1700000000000 + epNum * 60_000).toISOString(),
      animeTitle: "Anime Teste",
      animeTitleRomaji: "Anime Teste",
      animeTitleEnglish: "Anime Test",
      animeTitleNative: null,
      animeCover: "https://cdn.example.com/cover.jpg",
      animeBanner: "https://cdn.example.com/banner.jpg",
      animeStatus: "FINISHED",
      animeEpisodesCount: null,
      animeCreatedAt: null,
      animeUpdatedAt: null,
      seasonTitle: "Temporada 1",
      ...overrides,
    };
  }

  it("1 & 2. DUB reflete apenas o episódio exibido (sem confundir anime dublado com episódio legendado ou vice-versa)", () => {
    // Anime marcado como Dublado no título, mas episódio exibido explicitamente é legendado
    assert.equal(
      isPublishedEpisodeDubbed({
        animeTitle: "Naruto Shippuden Dublado",
        animeAltTitles: ["Naruto Shippuden (Dublado)"],
        seasonTitle: "Temporada 1",
        episodeTitle: "Episódio 10 — Legendado",
        audio: "sub",
      }),
      false,
    );

    // Anime marcado como Dublado no título, mas título do episódio indica Legendado (sem campo audio)
    assert.equal(
      isPublishedEpisodeDubbed({
        animeTitle: "Solo Leveling Dublado",
        animeAltTitles: [],
        seasonTitle: "Temporada 1",
        episodeTitle: "Episódio 5 (Legendado)",
      }),
      false,
    );

    // Anime padrão (legendado no título), porém o episódio exibido tem áudio dublado explícito
    assert.equal(
      isPublishedEpisodeDubbed({
        animeTitle: "Frieren",
        animeAltTitles: [],
        seasonTitle: "Temporada 1",
        episodeTitle: "Episódio 3",
        audio: "dub",
      }),
      true,
    );

    // Episódio de anime dublado sem override de legendado continua recebendo DUB
    assert.equal(
      isPublishedEpisodeDubbed({
        animeTitle: "Black Clover Dublado",
        animeAltTitles: ["Black Clover (PT-BR)"],
        seasonTitle: "Temporada 1",
        episodeTitle: "Episódio 1",
      }),
      true,
    );
  });

  it("3, 4, 5 & 6. Selos manuais LANÇAMENTO, NOVO e FINAL funcionam independentemente por episódio e não são auto-inferidos", () => {
    const baseAnime = createMockAnime({
      id: "manual-badges-1",
      status: "FINISHED",
      episodesCount: 3,
    });

    // Padrão sem ação do admin: todos desativados (Home inclui apenas o primeiro e o último episódio; catálogo completo mantém os 3)
    const noneActive = resolvePublicRecentEpisodes(null, [baseAnime]);
    assert.equal(noneActive.length, 2);
    assert.deepEqual(
      noneActive.map((e) => e.episodeNumber),
      [28, 1],
    );
    assert.deepEqual(noneActive[0]?.recentBadges, DEFAULT_ANIME_RECENT_BADGES);
    assert.equal(resolvePrimaryBadgeFromRecentBadges(noneActive[0]?.recentBadges), null);

    // Apenas LANÇAMENTO ativo no Ep 1 (Ep 2 e 28 permanecem sem selo)
    const onlyLancamentoAnime: LocalAnime = {
      ...baseAnime,
      seasons: [
        {
          ...baseAnime.seasons[0]!,
          episodes: baseAnime.seasons[0]!.episodes.map((ep) =>
            ep.number === 1
              ? { ...ep, recentBadges: { lancamento: true, novo: false, final: false } }
              : ep,
          ),
        },
      ],
    };
    const onlyLancamento = resolvePublicRecentEpisodes(null, [onlyLancamentoAnime]);
    const onlyLancamentoAll = resolvePublicEpisodes(null, [onlyLancamentoAnime]);
    assert.deepEqual(onlyLancamento.find((e) => e.episodeNumber === 1)?.recentBadges, {
      lancamento: true,
      novo: false,
      final: false,
    });
    assert.deepEqual(
      onlyLancamentoAll.find((e) => e.episodeNumber === 2)?.recentBadges,
      DEFAULT_ANIME_RECENT_BADGES,
    );

    // Apenas NOVO ativo no Ep 2 (verificado no catálogo completo e em temporada com 2 episódios onde Ep 2 é o último)
    const onlyNovoAnime: LocalAnime = {
      ...baseAnime,
      seasons: [
        {
          ...baseAnime.seasons[0]!,
          episodes: baseAnime.seasons[0]!.episodes.map((ep) =>
            ep.number === 2
              ? { ...ep, recentBadges: { lancamento: false, novo: true, final: false } }
              : ep,
          ),
        },
      ],
    };
    const onlyNovoAll = resolvePublicEpisodes(null, [onlyNovoAnime]);
    assert.deepEqual(onlyNovoAll.find((e) => e.episodeNumber === 2)?.recentBadges, {
      lancamento: false,
      novo: true,
      final: false,
    });
    const onlyNovoTwoEps = resolvePublicRecentEpisodes(null, [
      {
        ...onlyNovoAnime,
        seasons: [
          {
            ...onlyNovoAnime.seasons[0]!,
            episodes: onlyNovoAnime.seasons[0]!.episodes.filter((ep) => ep.number <= 2),
          },
        ],
      },
    ]);
    assert.deepEqual(onlyNovoTwoEps.find((e) => e.episodeNumber === 2)?.recentBadges, {
      lancamento: false,
      novo: true,
      final: false,
    });

    // Múltiplos selos ativos simultaneamente no mesmo episódio
    const multipleActive = resolvePublicRecentEpisodes(null, [
      {
        ...baseAnime,
        seasons: [
          {
            ...baseAnime.seasons[0]!,
            episodes: baseAnime.seasons[0]!.episodes.map((ep) =>
              ep.number === 28
                ? { ...ep, recentBadges: { lancamento: true, novo: true, final: true } }
                : ep,
            ),
          },
        ],
      },
    ]);
    assert.deepEqual(multipleActive.find((e) => e.episodeNumber === 28)?.recentBadges, {
      lancamento: true,
      novo: true,
      final: true,
    });

    // Desativar FINAL remove completamente o flag que alimenta imagem e título
    const finalTurnedOff = resolvePublicRecentEpisodes(null, [
      {
        ...baseAnime,
        seasons: [
          {
            ...baseAnime.seasons[0]!,
            episodes: baseAnime.seasons[0]!.episodes.map((ep) =>
              ep.number === 28
                ? { ...ep, recentBadges: { lancamento: true, novo: false, final: false } }
                : ep,
            ),
          },
        ],
      },
    ]);
    const ep28Off = finalTurnedOff.find((e) => e.episodeNumber === 28);
    assert.equal(ep28Off?.recentBadges?.final, false);
    assert.equal(ep28Off?.recentBadges?.lancamento, true);
  });

  it("7. Persistência após recarregamento preserva os selos individuais gravados no servidor", () => {
    const persisted: AnimeRecentBadges = {
      lancamento: false,
      novo: true,
      final: true,
    };

    const serverResult: PublicEpisodesResult = {
      status: "success",
      episodes: [
        makeServerEpisodeRow("anime-db-1", 1, {
          badgeLancamento: persisted.lancamento,
          badgeNovo: persisted.novo,
          badgeFinal: persisted.final,
        }),
        makeServerEpisodeRow("anime-db-1", 2, {
          badgeLancamento: false,
          badgeNovo: false,
          badgeFinal: false,
        }),
      ],
      total: 2,
    };

    // Simula recarregamento com loja local vazia
    const publicRecent = resolvePublicRecentEpisodes(serverResult, []);
    assert.equal(publicRecent.length, 2);
    assert.deepEqual(publicRecent.find((e) => e.episodeNumber === 1)?.recentBadges, persisted);
    assert.deepEqual(
      publicRecent.find((e) => e.episodeNumber === 2)?.recentBadges,
      DEFAULT_ANIME_RECENT_BADGES,
    );

    // Reabertura no editor do Admin preserva o estado individual de cada episódio
    const mergedAdmin = mergeAdminEpisodesWithServer({
      animeId: "anime-db-1",
      localSeasons: [],
      serverResult: {
        animeId: "anime-db-1",
        seasons: [{ animeId: "anime-db-1", number: 1, title: "Temporada 1", position: 0 }],
        episodes: [
          {
            id: "anime-db-1-ep-1",
            animeId: "anime-db-1",
            seasonNumber: 1,
            number: 1,
            title: "Episódio 1",
            thumbnail: null,
            duration: "24:00",
            synopsis: null,
            videoUrl: "https://cdn.example.com/anime-db-1-1.mp4",
            videoUrl2: null,
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            badgeLancamento: persisted.lancamento,
            badgeNovo: persisted.novo,
            badgeFinal: persisted.final,
            published: true,
            publishedAt: new Date().toISOString(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          {
            id: "anime-db-1-ep-2",
            animeId: "anime-db-1",
            seasonNumber: 1,
            number: 2,
            title: "Episódio 2",
            thumbnail: null,
            duration: "24:00",
            synopsis: null,
            videoUrl: "https://cdn.example.com/anime-db-1-2.mp4",
            videoUrl2: null,
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            badgeLancamento: false,
            badgeNovo: false,
            badgeFinal: false,
            published: true,
            publishedAt: new Date().toISOString(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      },
      outboxOps: [],
    });

    assert.deepEqual(mergedAdmin.seasons[0]?.episodes[0]?.recentBadges, persisted);
    assert.deepEqual(
      mergedAdmin.seasons[0]?.episodes[1]?.recentBadges,
      DEFAULT_ANIME_RECENT_BADGES,
    );
  });

  it("8. Salvar ou publicar episódios sem mexer nos selos preserva integralmente os selos no servidor", () => {
    const currentBadges: AnimeRecentBadges = {
      lancamento: true,
      novo: false,
      final: true,
    };

    const anime = createMockAnime({
      id: "anime-preserve-badges",
      recentBadges: currentBadges,
    });

    //dirtyBadges = false ao adicionar/salvar episódio
    const episodeOnlyPayload = buildAdminCatalogAnimeSavePayload(
      anime,
      { cover: false, banner: false },
      false,
    );
    assert.equal(episodeOnlyPayload.badgesExplicitlyEdited, false);
    assert.equal("recentBadges" in episodeOnlyPayload, false);

    // Backend NÃO sobrescreve quando badgesExplicitlyEdited === false
    const dbDecisionWithoutEdit = resolveCatalogAnimeBadgesWrite({
      recentBadges: episodeOnlyPayload.recentBadges,
      badgesExplicitlyEdited: episodeOnlyPayload.badgesExplicitlyEdited,
    });
    assert.equal(dbDecisionWithoutEdit.shouldWriteBadges, false);

    // Reconciliação no cliente preserva estado retornado pelo servidor (ou local se omitido)
    assert.deepEqual(
      resolveSavedRecentBadgesFromServer(
        DEFAULT_ANIME_RECENT_BADGES,
        currentBadges,
        false,
      ),
      currentBadges,
    );

    // Quando o administrador altera explicitamente um selo, o envio e a gravação são autorizados
    const updatedBadges: AnimeRecentBadges = {
      lancamento: false,
      novo: true,
      final: true,
    };
    const explicitBadgePayload = buildAdminCatalogAnimeSavePayload(
      { ...anime, recentBadges: updatedBadges },
      { cover: false, banner: false },
      true,
    );
    assert.equal(explicitBadgePayload.badgesExplicitlyEdited, true);
    assert.deepEqual(explicitBadgePayload.recentBadges, updatedBadges);

    const dbDecisionWithEdit = resolveCatalogAnimeBadgesWrite({
      recentBadges: explicitBadgePayload.recentBadges,
      badgesExplicitlyEdited: explicitBadgePayload.badgesExplicitlyEdited,
    });
    assert.equal(dbDecisionWithEdit.shouldWriteBadges, true);
    assert.deepEqual(dbDecisionWithEdit.normalizedBadges, updatedBadges);
    assert.equal(areAnimeRecentBadgesEqual(updatedBadges, normalizeAnimeRecentBadges(updatedBadges)), true);
  });

  it("9. Animes com 49 episódios publicados exibem apenas o último (49) e o primeiro (1) em ordem cronológica", () => {
    const rows49 = Array.from({ length: 49 }, (_, i) =>
      makeServerEpisodeRow("anime-49", i + 1),
    );
    const recent = resolvePublicRecentEpisodes({ status: "success", episodes: rows49, total: rows49.length }, []);
    assert.equal(recent.length, 2);
    assert.deepEqual(
      recent.map((e) => e.episodeNumber),
      [49, 1],
    );
  });

  it("10, 11 & 12. Seleção primeiro/último respeita data de publicação, deduplica slots e ignora rascunhos", () => {
    // Exatamente 50 episódios publicados -> apenas último (50) e primeiro (1)
    const rows50 = Array.from({ length: 50 }, (_, i) =>
      makeServerEpisodeRow("anime-50-exact", i + 1),
    );
    const recent50 = resolvePublicRecentEpisodes({ status: "success", episodes: rows50, total: rows50.length }, []);
    assert.equal(recent50.length, 2);
    assert.deepEqual(
      recent50.map((e) => e.episodeNumber),
      [50, 1],
    );

    // One Piece com 1000 episódios publicados + rascunhos 1001/1002 + duplicatas -> seleciona Ep 1000 e Ep 1 (intermediários e rascunhos ocultos)
    const onePiecePublished = Array.from({ length: 1000 }, (_, i) => {
      const epNum = 1000 - i; // inseridos em ordem inversa
      return makeServerEpisodeRow("one-piece", epNum, {
        animeTitle: "One Piece",
        publishedAt: new Date(1700000000000 + (epNum === 1 ? 99_999_999 : epNum * 1000)).toISOString(),
      });
    });
    const onePieceDrafts = [
      makeServerEpisodeRow("one-piece", 1001, { animeTitle: "One Piece", published: false }),
      makeServerEpisodeRow("one-piece", 1002, { animeTitle: "One Piece", videoUrl: "" }),
    ];
    // Duplicata do slot 1 (mais antigo) e slot 1000 (mesma data)
    const duplicates = [
      makeServerEpisodeRow("one-piece", 1, {
        id: "one-piece-ep-1-dup-older",
        animeTitle: "One Piece",
        publishedAt: new Date(1700000000000 + 100).toISOString(),
      }),
      makeServerEpisodeRow("one-piece", 1000, {
        id: "one-piece-ep-1000-dup",
        animeTitle: "One Piece",
        publishedAt: new Date(1700000000000 + 1000 * 1000).toISOString(),
      }),
    ];

    const allOnePieceRows = [...onePiecePublished, ...onePieceDrafts, ...duplicates];
    const onePieceRecent = resolvePublicRecentEpisodes(
      {
        status: "success",
        episodes: allOnePieceRows,
        total: allOnePieceRows.length,
      },
      [],
    );

    assert.equal(onePieceRecent.length, 2, "Deve exibir somente o primeiro e o último episódio publicado");
    assert.deepEqual(
      onePieceRecent.map((e) => e.episodeNumber),
      [1, 1000],
      "Ep 1 (mais recente cronologicamente) e Ep 1000 (último publicado) aparecem sem intermediários e com rascunhos 1001/1002 ocultos",
    );

    // Caso de anime com 55 entradas duplicadas no mesmo slot -> deduplica para 1 único card sem duplicar primeiro/último
    const singleUniqueFromLocal = resolvePublicRecentEpisodes(null, [
      createMockAnime({
        id: "dup-single",
        seasons: [
          {
            id: "s-1",
            number: 1,
            title: "Temporada 1",
            episodes: Array.from({ length: 55 }, (_, i) => ({
              id: `ep-dup-${i}`,
              number: 1,
              title: "Episódio 1",
              videoUrl: "https://cdn.example.com/ep1.mp4",
              published: true,
            })),
          },
        ],
      }),
    ]);
    assert.equal(singleUniqueFromLocal.length, 1);
    assert.equal(singleUniqueFromLocal[0]?.episodeNumber, 1);
  });

  it("13. Suporta múltiplas temporadas em ordem cronológica (primeiro e último por temporada) e agrupa corretamente IDs distintos do mesmo anime", () => {
    const t1Rows = Array.from({ length: 4 }, (_, i) =>
      makeServerEpisodeRow("multi-season-anime", i + 1, {
        id: `ms-s1-${i + 1}`,
        seasonNumber: 1,
        animeAnilistId: 77777,
        publishedAt: new Date(1700000000000 + (i + 1) * 1000).toISOString(),
      }),
    );
    const t2Rows = Array.from({ length: 4 }, (_, i) =>
      makeServerEpisodeRow("77777", i + 1, {
        id: `ms-s2-${i + 1}`,
        seasonNumber: 2,
        animeAnilistId: 77777,
        publishedAt: new Date(1700000000000 + (10 + i + 1) * 1000).toISOString(),
      }),
    );

    const localMeta = createMockAnime({
      id: "multi-season-anime",
      serverCatalogId: "multi-season-anime",
      anilistId: 77777,
      recentBadges: { lancamento: false, novo: false, final: true },
      seasons: [],
    });

    const combinedMulti = [...t1Rows, ...t2Rows];
    const recentMulti = resolvePublicRecentEpisodes(
      { status: "success", episodes: combinedMulti, total: combinedMulti.length },
      [localMeta],
    );

    assert.equal(recentMulti.length, 4);
    assert.deepEqual(
      recentMulti.map((e) => [e.seasonNumber, e.episodeNumber]),
      [
        [2, 4],
        [2, 1],
        [1, 4],
        [1, 1],
      ],
    );
  });

  it("14. /episodes, página de detalhes do anime e player continuam recebendo todos os 1000 episódios", () => {
    const onePieceRows = Array.from({ length: 1000 }, (_, i) =>
      makeServerEpisodeRow("one-piece-full", i + 1, { animeTitle: "One Piece" }),
    );
    const serverPayload: PublicEpisodesResult = {
      status: "success",
      episodes: onePieceRows,
      total: onePieceRows.length,
    };

    // Catálogo completo (/episodes)
    const allEpisodesCatalog = resolvePublicEpisodes(serverPayload, []);
    assert.equal(allEpisodesCatalog.length, 1000);

    // Página de detalhes (/anime/$id) e player (/watch/$id/$ep)
    const resolvedSeasons = buildResolvedSeasons(
      "one-piece-full",
      {
        animeId: "one-piece-full",
        seasons: [{ animeId: "one-piece-full", number: 1, title: "Temporada 1", position: 1 }],
        episodes: onePieceRows.map((r) => ({
          id: r.id,
          animeId: r.animeId,
          seasonNumber: r.seasonNumber,
          number: r.number,
          title: r.title,
          thumbnail: r.thumbnail,
          duration: r.duration,
          synopsis: r.synopsis,
          videoUrl: r.videoUrl,
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          published: true,
          publishedAt: r.publishedAt,
        })),
      },
      [],
    );
    assert.equal(resolvedSeasons[0]?.episodes.length, 1000);

    const ep542 = selectEpisodeForWatch(resolvedSeasons[0]!.episodes, "one-piece-full-ep-542", 542);
    assert.equal(ep542?.number, 542);
    assert.equal(ep542?.videoUrl, "https://cdn.example.com/one-piece-full-542.mp4");
  });
});

describe("Episódios Recentes por (anime, temporada, áudio) — regra universal e consulta PostgreSQL", () => {
  function makeRow(
    animeId: string,
    seasonNumber: number,
    epNum: number,
    overrides: Partial<PublicEpisodesResult["episodes"][number]> = {},
  ): PublicEpisodesResult["episodes"][number] {
    return {
      id: `${animeId}-s${seasonNumber}-ep-${epNum}`,
      animeId,
      seasonNumber,
      number: epNum,
      title: `Episódio ${epNum}`,
      thumbnail: `https://cdn.example.com/${animeId}-s${seasonNumber}-${epNum}.jpg`,
      duration: "24:00",
      synopsis: null,
      videoUrl: `https://cdn.example.com/${animeId}-s${seasonNumber}-${epNum}.mp4`,
      videoUrl2: null,
      videoUrl3: null,
      videoUrl4: null,
      videoUrl5: null,
      published: true,
      publishedAt: new Date(1700000000000 + seasonNumber * 1_000_000 + epNum * 60_000).toISOString(),
      createdAt: new Date(1700000000000 + seasonNumber * 1_000_000 + epNum * 60_000).toISOString(),
      updatedAt: new Date(1700000000000 + seasonNumber * 1_000_000 + epNum * 60_000).toISOString(),
      animeTitle: "Anime Teste",
      animeTitleRomaji: "Anime Teste",
      animeTitleEnglish: "Anime Test",
      animeTitleNative: null,
      animeCover: "https://cdn.example.com/cover.jpg",
      animeBanner: "https://cdn.example.com/banner.jpg",
      animeStatus: "FINISHED",
      animeEpisodesCount: null,
      animeCreatedAt: null,
      animeUpdatedAt: null,
      seasonTitle: `Temporada ${seasonNumber}`,
      ...overrides,
    };
  }

  it("1 a 6. Seleciona apenas primeiro e último episódio publicado (1, 2, 8, 12, 24, 30, 49, 50) sem duplicar nem mostrar intermediários", () => {
    const cases: Array<{ count: number; expected: number[] }> = [
      { count: 1, expected: [1] },
      { count: 2, expected: [2, 1] },
      { count: 8, expected: [8, 1] },
      { count: 12, expected: [12, 1] },
      { count: 24, expected: [24, 1] },
      { count: 30, expected: [30, 1] },
      { count: 49, expected: [49, 1] },
      { count: 50, expected: [50, 1] },
    ];

    for (const { count, expected } of cases) {
      const animeId = `count-case-${count}`;
      const rows = Array.from({ length: count }, (_, idx) =>
        makeRow(animeId, 1, idx + 1),
      );
      const resolved = resolvePublicRecentEpisodes(
        { status: "success", episodes: rows, total: rows.length },
        [],
      );
      assert.deepEqual(
        resolved.map((e) => e.episodeNumber),
        expected,
        `Falha na seleção para ${count} episódios`,
      );

      // Também valida o caminho local (getRecentEpisodesSection)
      const localAnime = createMockAnime({
        id: animeId,
        seasons: [
          {
            id: `${animeId}-s1`,
            number: 1,
            title: "Temporada 1",
            episodes: Array.from({ length: count }, (_, idx) => ({
              id: `${animeId}-local-ep-${idx + 1}`,
              number: idx + 1,
              title: `Episódio ${idx + 1}`,
              videoUrl: `https://cdn.example.com/${animeId}-${idx + 1}.mp4`,
              published: true,
            })),
          },
        ],
      });
      const localRecent = getRecentEpisodesSection([localAnime]);
      assert.deepEqual(
        localRecent.map((e) => e.episodeNumber),
        expected,
        `Falha na seleção local para ${count} episódios`,
      );
    }
  });

  it("7 & 8. Multi-temporada e separação Sub vs Dub preservam primeiro e último episódio por (anime, temporada, áudio) em ordem cronológica", () => {
    const subS1 = Array.from({ length: 3 }, (_, i) =>
      makeRow("naruto-sub", 1, i + 1, {
        animeTitle: "Naruto",
        audio: "sub",
        publishedAt: new Date(1700000000000 + (i + 1) * 1000).toISOString(),
      }),
    );
    const subS2 = Array.from({ length: 2 }, (_, i) =>
      makeRow("naruto-sub", 2, i + 1, {
        animeTitle: "Naruto",
        audio: "sub",
        publishedAt: new Date(1700000000000 + (10 + i + 1) * 1000).toISOString(),
      }),
    );
    const dubS1 = Array.from({ length: 3 }, (_, i) =>
      makeRow("naruto-dub", 1, i + 1, {
        animeTitle: "Naruto (Dublado)",
        audio: "dub",
        publishedAt: new Date(1700000000000 + (20 + i + 1) * 1000).toISOString(),
      }),
    );
    const dubS2 = Array.from({ length: 2 }, (_, i) =>
      makeRow("naruto-dub", 2, i + 1, {
        animeTitle: "Naruto (Dublado)",
        audio: "dub",
        publishedAt: new Date(1700000000000 + (30 + i + 1) * 1000).toISOString(),
      }),
    );

    const allRows = [...subS1, ...subS2, ...dubS1, ...dubS2];
    const recent = resolvePublicRecentEpisodes(
      { status: "success", episodes: allRows, total: allRows.length },
      [],
    );

    const summary = recent.map(
      (e) => `${e.animeId}:s${e.seasonNumber}:e${e.episodeNumber}:${isPublishedEpisodeDubbed(e) ? "dub" : "sub"}`,
    );

    assert.deepEqual(summary, [
      "naruto-dub:s2:e2:dub",
      "naruto-dub:s2:e1:dub",
      "naruto-dub:s1:e3:dub",
      "naruto-dub:s1:e1:dub",
      "naruto-sub:s2:e2:sub",
      "naruto-sub:s2:e1:sub",
      "naruto-sub:s1:e3:sub",
      "naruto-sub:s1:e1:sub",
    ]);

    // Mesmo animeId com episódios mistos de áudio (sub Ep 1..4 e dub Ep 5..7 na mesma temporada)
    const mixedAudioSameSeason = [
      ...Array.from({ length: 4 }, (_, i) =>
        makeRow("mixed-audio-anime", 1, i + 1, {
          animeTitle: "Mixed Anime",
          audio: "sub",
        }),
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        makeRow("mixed-audio-anime", 1, i + 5, {
          animeTitle: "Mixed Anime",
          audio: "dub",
        }),
      ),
    ];
    const recentMixed = resolvePublicRecentEpisodes(
      { status: "success", episodes: mixedAudioSameSeason, total: mixedAudioSameSeason.length },
      [],
    );
    assert.deepEqual(
      recentMixed
        .map((e) => `${isPublishedEpisodeDubbed(e) ? "dub" : "sub"}:${e.episodeNumber}`)
        .sort(),
      ["dub:5", "dub:7", "sub:1", "sub:4"],
    );

    // Também valida multi-temporada + áudio misto em getRecentEpisodesSection
    const localMixed = createMockAnime({
      id: "local-mixed",
      titleRomaji: "Local Mixed",
      titleEnglish: "Local Mixed",
      seasons: [
        {
          id: "lm-s1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            ...[1, 2, 3, 4].map((n) => ({
              id: `lm-s1-sub-${n}`,
              number: n,
              title: `Episódio ${n}`,
              videoUrl: `https://cdn.example.com/lm-s1-sub-${n}.mp4`,
              audio: "sub" as const,
              published: true,
            })),
            ...[5, 6, 7].map((n) => ({
              id: `lm-s1-dub-${n}`,
              number: n,
              title: `Episódio ${n}`,
              videoUrl: `https://cdn.example.com/lm-s1-dub-${n}.mp4`,
              audio: "dub" as const,
              published: true,
            })),
          ],
        },
        {
          id: "lm-s2",
          number: 2,
          title: "Temporada 2",
          episodes: [1, 2, 3].map((n) => ({
            id: `lm-s2-sub-${n}`,
            number: n,
            title: `Episódio ${n}`,
            videoUrl: `https://cdn.example.com/lm-s2-sub-${n}.mp4`,
            audio: "sub" as const,
            published: true,
          })),
        },
      ],
    });
    const localMixedRecent = getRecentEpisodesSection([localMixed]);
    assert.deepEqual(
      localMixedRecent
        .map((e) => `s${e.seasonNumber}:${isPublishedEpisodeDubbed(e) ? "dub" : "sub"}:${e.episodeNumber}`)
        .sort(),
      [
        "s1:dub:5",
        "s1:dub:7",
        "s1:sub:1",
        "s1:sub:4",
        "s2:sub:1",
        "s2:sub:3",
      ],
    );
  });

  it("9 & 10. Temporada sem Ep 1 publicado exibe apenas o primeiro e o último episódio elegíveis e ignora rascunhos/não reproduzíveis", () => {
    const rows = [
      makeRow("missing-ep1", 1, 1, { published: false }), // rascunho
      makeRow("missing-ep1", 1, 2, { videoUrl: "" }), // sem stream reproduzível
      makeRow("missing-ep1", 1, 3),
      makeRow("missing-ep1", 1, 4),
      makeRow("missing-ep1", 1, 5),
      makeRow("missing-ep1", 1, 6),
      makeRow("missing-ep1", 1, 7, { published: false }), // rascunho no fim
    ];

    const recent = resolvePublicRecentEpisodes(
      { status: "success", episodes: rows, total: rows.length },
      [],
    );
    assert.deepEqual(
      recent.map((e) => e.episodeNumber),
      [6, 3],
    );
  });

  it("11 & 12. Integração PostgreSQL (PGlite): query na Home retorna apenas primeiro e último publicado (incluindo The Apothecary Diaries com Hikari Player ID), exclui rascunhos/intermediários, deduplica aliases e ordena por data efetiva", async () => {
    const sql = await getSql();
    const suffix = Date.now().toString(36);
    const animeSubId = `home-rule-sub-${suffix}`;
    const animeDubId = `home-rule-dub-${suffix}`;
    const animeAliasOldId = `home-rule-alias-old-${suffix}`;
    const sharedAnilistId = 900000 + Math.floor(Math.random() * 90000);
    const futureBaseMs = Date.now() - 10_000;

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "titleRomaji", "titleEnglish", "anilistId", "status")
       VALUES ($1, $2, $2, $2, $3, 'RELEASING')`,
      [animeSubId, `Anime Regra Sub ${suffix}`, sharedAnilistId],
    );

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "titleRomaji", "titleEnglish", "status")
       VALUES ($1, $2, $2, $2, 'FINISHED')`,
      [animeDubId, `Anime Regra Dublado ${suffix}`],
    );

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "titleRomaji", "titleEnglish", "status")
       VALUES ($1, $2, $2, $2, 'RELEASING')`,
      [animeAliasOldId, `Anime Regra Sub ${suffix}`],
    );
    await sql.query(
      `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id", "is_dubbed")
       VALUES ($1, $2, $3, false)`,
      [animeAliasOldId, animeSubId, sharedAnilistId],
    );

    const insertEpisode = async (params: {
      id: string;
      animeId: string;
      seasonNumber: number;
      number: number;
      published: boolean;
      videoUrl?: string | null;
      videoUrl2?: string | null;
      hikariPlayerEpisodeId?: string | null;
      audio?: string | null;
      tsMs: number | null;
      createdAtMs?: number;
    }) => {
      const publishedIso = params.tsMs !== null ? new Date(params.tsMs).toISOString() : null;
      const createdIso = new Date(params.createdAtMs ?? params.tsMs ?? futureBaseMs).toISOString();
      await sql.query(
        `INSERT INTO "catalog_episode" (
           "id", "animeId", "seasonNumber", "number", "title",
           "videoUrl", "videoUrl2", "hikari_player_episode_id", "audio", "published", "publishedAt", "createdAt", "updatedAt"
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
        [
          params.id,
          params.animeId,
          params.seasonNumber,
          params.number,
          `Episódio ${params.number}`,
          params.videoUrl ?? null,
          params.videoUrl2 ?? null,
          params.hikariPlayerEpisodeId ?? null,
          params.audio ?? null,
          params.published,
          publishedIso,
          createdIso,
        ],
      );
    };

    // animeSubId S1: Ep 1 unpublished, Ep 2 unplayable (YouTube), Ep 3..8 playable
    await insertEpisode({
      id: `${animeSubId}-s1-1`,
      animeId: animeSubId,
      seasonNumber: 1,
      number: 1,
      published: false,
      videoUrl: `https://cdn.example.com/${animeSubId}/s1-1.mp4`,
      tsMs: futureBaseMs + 1,
    });
    await insertEpisode({
      id: `${animeSubId}-s1-2`,
      animeId: animeSubId,
      seasonNumber: 1,
      number: 2,
      published: true,
      videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      tsMs: futureBaseMs + 2,
    });
    for (let ep = 3; ep <= 8; ep += 1) {
      await insertEpisode({
        id: `${animeSubId}-s1-${ep}`,
        animeId: animeSubId,
        seasonNumber: 1,
        number: ep,
        published: true,
        videoUrl: ep === 3 ? null : `https://cdn.example.com/${animeSubId}/s1-${ep}.mp4`,
        videoUrl2: ep === 3 ? `https://cdn.example.com/${animeSubId}/s1-3-slot2.mp4` : null,
        tsMs: futureBaseMs + ep,
      });
    }
    // Episódio 8 duplicado via old_id alias (mais antigo) + Episódio 9 publicado via old_id alias -> Ep 3 (primeiro) e Ep 9 (último)
    await insertEpisode({
      id: `${animeAliasOldId}-s1-8-dup`,
      animeId: animeAliasOldId,
      seasonNumber: 1,
      number: 8,
      published: true,
      videoUrl: `https://cdn.example.com/${animeSubId}/s1-8-dup.mp4`,
      tsMs: futureBaseMs - 5000,
    });
    await insertEpisode({
      id: `${animeAliasOldId}-s1-9`,
      animeId: animeAliasOldId,
      seasonNumber: 1,
      number: 9,
      published: true,
      videoUrl: `https://cdn.example.com/${animeSubId}/s1-9.mp4`,
      tsMs: futureBaseMs + 9,
    });

    // animeSubId S2: Ep 1..5, onde Ep 3 tem fonte ativa 'dub' em episode_sources
    for (let ep = 1; ep <= 5; ep += 1) {
      const epId = `${animeSubId}-s2-${ep}`;
      await insertEpisode({
        id: epId,
        animeId: animeSubId,
        seasonNumber: 2,
        number: ep,
        published: true,
        videoUrl: `https://cdn.example.com/${animeSubId}/s2-${ep}.mp4`,
        tsMs: futureBaseMs + 100 + ep,
      });
      if (ep === 3) {
        await sql.query(
          `INSERT INTO "episode_sources" ("episode_id", "lang", "provider", "page_url", "direct_url", "status")
           VALUES ($1, 'dub', 'hikari', $2, $2, 'active')`,
          [epId, `https://cdn.example.com/${animeSubId}/s2-${ep}-dub.mp4`],
        );
      }
    }

    // animeDubId S1 (3 eps) + S2 (1 ep)
    for (let ep = 1; ep <= 3; ep += 1) {
      await insertEpisode({
        id: `${animeDubId}-s1-${ep}`,
        animeId: animeDubId,
        seasonNumber: 1,
        number: ep,
        published: true,
        videoUrl: `https://cdn.example.com/${animeDubId}/s1-${ep}.mp4`,
        audio: "dub",
        tsMs: futureBaseMs + 200 + ep,
      });
    }
    await insertEpisode({
      id: `${animeDubId}-s2-1`,
      animeId: animeDubId,
      seasonNumber: 2,
      number: 1,
      published: true,
      videoUrl: `https://cdn.example.com/${animeDubId}/s2-1.mp4`,
      audio: "dub",
      tsMs: futureBaseMs + 300,
    });

    // Caso de reprodução: The Apothecary Diaries (Eps 1..10 publicados com hikari_player_episode_id + Ep 11 rascunho;
    // inclui Ep 10 com publishedAt NULL usando createdAt recente)
    const apothecaryId = `apothecary-${suffix}`;
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "titleRomaji", "titleEnglish", "anilistId", "status")
       VALUES ($1, 'Kusuriya no Hitorigoto', 'Kusuriya no Hitorigoto', 'The Apothecary Diaries', $2, 'RELEASING')`,
      [apothecaryId, sharedAnilistId + 500],
    );
    for (let ep = 1; ep <= 10; ep += 1) {
      await insertEpisode({
        id: `${apothecaryId}-ep-${ep}`,
        animeId: apothecaryId,
        seasonNumber: 1,
        number: ep,
        published: true,
        videoUrl: null,
        hikariPlayerEpisodeId: `hp_apo_${suffix}_${ep}`,
        tsMs: ep === 10 ? null : futureBaseMs + 5000 + (ep === 4 ? 900 : ep * 10),
        createdAtMs: futureBaseMs + 5000 + (ep === 10 ? 1200 : ep * 10),
      });
    }
    await insertEpisode({
      id: `${apothecaryId}-ep-11-draft`,
      animeId: apothecaryId,
      seasonNumber: 1,
      number: 11,
      published: false,
      videoUrl: null,
      hikariPlayerEpisodeId: `hp_apo_${suffix}_11_draft`,
      tsMs: futureBaseMs + 99999,
    });

    invalidateHomePublicEpisodesCache();
    let homeRes = await executeGetHomePublicEpisodes({ limit: 10000, offset: 0 });
    const relatedIds = new Set([animeSubId, animeAliasOldId, animeDubId]);
    let dbSelected = homeRes.episodes
      .filter((e) => relatedIds.has(e.animeId))
      .map((e) => `${e.animeId === animeDubId ? "dubAnime" : "subAnime"}:s${e.seasonNumber}:e${e.number}:${e.hasValidDubSource || e.audio === "dub" ? "dub" : "sub"}`)
      .sort();

    assert.deepEqual(dbSelected, [
      "dubAnime:s1:e1:dub",
      "dubAnime:s1:e3:dub",
      "dubAnime:s2:e1:dub",
      "subAnime:s1:e3:sub",
      "subAnime:s1:e9:sub",
      "subAnime:s2:e1:sub",
      "subAnime:s2:e3:dub",
      "subAnime:s2:e5:sub",
    ]);

    // Valida The Apothecary Diaries: apenas Ep 10 (via createdAt fallback) e Ep 1, preservando hikariPlayerEpisodeId e ocultando intermediários/rascunho
    const apoRows = homeRes.episodes.filter((e) => e.animeId === apothecaryId);
    assert.deepEqual(
      apoRows.map((e) => e.number),
      [10, 1],
    );
    assert.equal(apoRows[0]?.hikariPlayerEpisodeId, `hp_apo_${suffix}_10`);
    assert.equal(apoRows[1]?.hikariPlayerEpisodeId, `hp_apo_${suffix}_1`);
    const apoShowcase = resolvePublicRecentEpisodes(
      { status: "success", episodes: apoRows, total: apoRows.length },
      [],
    );
    assert.deepEqual(
      apoShowcase.map((e) => e.episodeNumber),
      [10, 1],
    );

    // Publica um novo episódio (Ep 4 do animeDubId S1) e invalida cache -> Ep 4 passa a ser o último, substituindo Ep 3 e mantendo Ep 1
    await insertEpisode({
      id: `${animeDubId}-s1-4`,
      animeId: animeDubId,
      seasonNumber: 1,
      number: 4,
      published: true,
      videoUrl: `https://cdn.example.com/${animeDubId}/s1-4.mp4`,
      audio: "dub",
      tsMs: futureBaseMs + 400,
    });

    invalidateHomePublicEpisodesCache();
    homeRes = await executeGetHomePublicEpisodes({ limit: 10000, offset: 0 });
    dbSelected = homeRes.episodes
      .filter((e) => relatedIds.has(e.animeId))
      .map((e) => `${e.animeId === animeDubId ? "dubAnime" : "subAnime"}:s${e.seasonNumber}:e${e.number}:${e.hasValidDubSource || e.audio === "dub" ? "dub" : "sub"}`)
      .sort();

    assert.equal(dbSelected.includes("dubAnime:s1:e4:dub"), true);
    assert.equal(dbSelected.includes("dubAnime:s1:e1:dub"), true);
    assert.equal(dbSelected.includes("dubAnime:s1:e3:dub"), false);
  });

  it("13. Regra Primeiro & Último: Noragami (12 eps -> 1 e 12), complementação Turso+Neon (TURSO_CATALOG_SYNC_ENABLED=false) preserva hikariPlayerEpisodeId e mantém detalhes completos", async () => {
    const prevReadSource = process.env.HIKARI_CATALOG_READ_SOURCE;
    const prevSync = process.env.TURSO_CATALOG_SYNC_ENABLED;
    const prevTursoUrl = process.env.TURSO_CATALOG_DATABASE_URL;
    const prevTursoToken = process.env.TURSO_CATALOG_AUTH_TOKEN;
    const tursoClient = createClient({ url: ":memory:" }) as unknown as Client;

    try {
      await ensureTursoCatalogSchema({ clientOverride: tursoClient });
      process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
      process.env.TURSO_CATALOG_SYNC_ENABLED = "false";
      process.env.TURSO_CATALOG_DATABASE_URL = "https://unit-test.turso.io";
      process.env.TURSO_CATALOG_AUTH_TOKEN = "unit-test-token-not-real";

      getTursoCatalogClient();
      const globalRef = globalThis as unknown as {
        __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
      };
      assert.ok(globalRef.__hikariTursoCatalogClientEntry__);
      globalRef.__hikariTursoCatalogClientEntry__.client = tursoClient;

      const sql = await getSql();
      const suffix = `${Date.now().toString(36)}n`;
      const noragamiId = `noragami-${suffix}`;
      const noragamiAnilistId = 800000 + Math.floor(Math.random() * 50000);
      const baseMs = Date.now() - 5000;

      // Noragami no Neon CORE: 12 episódios publicados com hikari_player_episode_id + Ep 13 rascunho
      await sql.query(
        `INSERT INTO "catalog_anime" ("id", "title", "titleRomaji", "titleEnglish", "anilistId", "status")
         VALUES ($1, 'Noragami', 'Noragami', 'Noragami', $2, 'FINISHED')`,
        [noragamiId, noragamiAnilistId],
      );
      await tursoClient.execute({
        sql: `INSERT INTO "catalog_anime" ("id", "title", "titleRomaji", "titleEnglish", "anilistId", "status", "hidden", "country_of_origin", "genres")
              VALUES (?, 'Noragami', 'Noragami', 'Noragami', ?, 'FINISHED', 0, 'JP', '[]')`,
        args: [noragamiId, noragamiAnilistId],
      });

      for (let ep = 1; ep <= 12; ep += 1) {
        const tsIso = new Date(baseMs + ep * 1000).toISOString();
        await sql.query(
          `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "published", "publishedAt", "createdAt", "updatedAt")
           VALUES ($1, $2, 1, $3, $4, $5, true, $6, $6, $6)`,
          [
            `${noragamiId}-ep-${ep}`,
            noragamiId,
            ep,
            `Noragami Episódio ${ep}`,
            `hp_nora_${suffix}_${ep}`,
            tsIso,
          ],
        );

        // Turso desatualizado: possui apenas Eps 1..10 e SEM hikari_player_episode_id nos registros replicados
        if (ep <= 10) {
          await tursoClient.execute({
            sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "hikari_player_episode_id", "published", "publishedAt", "createdAt", "updatedAt")
                  VALUES (?, ?, 1, ?, ?, ?, NULL, 1, ?, ?, ?)`,
            args: [
              `${noragamiId}-ep-${ep}`,
              noragamiId,
              ep,
              `Noragami Episódio ${ep}`,
              `https://cdn.example.com/${noragamiId}/${ep}.m3u8`,
              tsIso,
              tsIso,
              tsIso,
            ],
          });
        }
      }

      // Ep 13 rascunho no Neon não pode aparecer na Home nem nos detalhes públicos
      await sql.query(
        `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "published", "publishedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, 1, 13, 'Noragami Rascunho 13', $3, false, $4, $4, $4)`,
        [
          `${noragamiId}-ep-13-draft`,
          noragamiId,
          `hp_nora_${suffix}_13_draft`,
          new Date(baseMs + 99999).toISOString(),
        ],
      );

      invalidateHomePublicEpisodesCache();
      invalidateCatalogEpisodesCache(noragamiId);
      invalidatePublicVisibilityCache();

      // 1) Home (Turso ativo + complementação Neon com TURSO_CATALOG_SYNC_ENABLED=false):
      // Turso tinha 1..10, Neon tem 1..12 -> Home retorna apenas Ep 12 e Ep 1, descarta Ep 10 intermediário e recupera hikariPlayerEpisodeId do Neon
      const homeRes = await executeGetHomePublicEpisodes({ limit: 50, offset: 0 });
      const noragamiHome = homeRes.episodes.filter((e) => e.animeId === noragamiId);
      assert.deepEqual(
        noragamiHome.map((e) => e.number),
        [12, 1],
      );
      assert.equal(
        noragamiHome.find((e) => e.number === 1)?.hikariPlayerEpisodeId,
        `hp_nora_${suffix}_1`,
      );
      assert.equal(
        noragamiHome.find((e) => e.number === 12)?.hikariPlayerEpisodeId,
        `hp_nora_${suffix}_12`,
      );

      const showcase = resolvePublicRecentEpisodes(homeRes, []);
      const showcaseNoragami = showcase.filter((e) => e.animeId === noragamiId);
      assert.deepEqual(
        showcaseNoragami.map((e) => e.episodeNumber),
        [12, 1],
      );

      // 2) Página de detalhes do anime continua recebendo TODOS os 12 episódios publicados (sem Ep 13 rascunho)
      const detailsRes = await executeGetCatalogEpisodes(noragamiId);
      assert.equal(detailsRes.animeId, noragamiId);
      assert.deepEqual(
        detailsRes.episodes.map((e) => e.number).sort((a, b) => a - b),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      );
    } finally {
      try {
        tursoClient.close();
      } catch {
        // ignore close errors
      }
      resetTursoCatalogClientForTests();
      resetTursoCatalogReadinessCacheForTests();
      invalidateHomePublicEpisodesCache();
      invalidatePublicVisibilityCache();
      if (prevReadSource === undefined) delete process.env.HIKARI_CATALOG_READ_SOURCE;
      else process.env.HIKARI_CATALOG_READ_SOURCE = prevReadSource;
      if (prevSync === undefined) delete process.env.TURSO_CATALOG_SYNC_ENABLED;
      else process.env.TURSO_CATALOG_SYNC_ENABLED = prevSync;
      if (prevTursoUrl === undefined) delete process.env.TURSO_CATALOG_DATABASE_URL;
      else process.env.TURSO_CATALOG_DATABASE_URL = prevTursoUrl;
      if (prevTursoToken === undefined) delete process.env.TURSO_CATALOG_AUTH_TOKEN;
      else process.env.TURSO_CATALOG_AUTH_TOKEN = prevTursoToken;
    }
  });
});

describe("Recuperação automática de miniaturas do Hikari Player (prioridade, cache e proteção)", () => {
  it("Respeita prioridade obrigatória: 1) manual, 2) Hikari Player, 3) Cloudinary/YouTube, 4) undefined", () => {
    // 1. Manual vence Hikari Player e YouTube/Cloudinary
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: "https://cdn.example.com/manual.jpg",
        thumbnailSource: "manual",
        hikariPlayerEpisodeId: "hp_ep_1",
        hikariPlayerPosterUrl: "https://cdn.hikariplayer.cc.cd/poster-1.jpg",
        videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      }),
      "https://cdn.example.com/manual.jpg",
    );

    // 2. Sem manual, Hikari Player poster vence YouTube e Cloudinary quando hikariPlayerEpisodeId existe
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: null,
        hikariPlayerEpisodeId: "hp_ep_2",
        hikariPlayerPosterUrl: "https://cdn.hikariplayer.cc.cd/poster-2.jpg",
        videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        videoUrl2: "https://res.cloudinary.com/demo/video/upload/sample.mp4",
      }),
      "https://cdn.hikariplayer.cc.cd/poster-2.jpg",
    );

    // Mesmo quando PublishedEpisode veio pré-populado com thumbnail do YouTube/Cloudinary, Hikari Player tem prioridade 2
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: "https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
        thumbnailSource: "youtube",
        hikariPlayerEpisodeId: "hp_ep_2b",
        hikariPlayerPosterUrl: "https://cdn.hikariplayer.cc.cd/poster-2b.jpg",
        videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      }),
      "https://cdn.hikariplayer.cc.cd/poster-2b.jpg",
    );

    // Sem hikariPlayerEpisodeId válido, hikariPlayerPosterUrl não é usado e cai para YouTube/Cloudinary
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: null,
        hikariPlayerEpisodeId: "",
        hikariPlayerPosterUrl: "https://cdn.hikariplayer.cc.cd/ignored.jpg",
        videoUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      }),
      "https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    );

    // 3. Sem Hikari Player poster, extrator automático (Cloudinary/YouTube) preservado
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: null,
        hikariPlayerEpisodeId: "hp_ep_3",
        hikariPlayerPosterUrl: null,
        videoUrl: "https://res.cloudinary.com/demo/video/upload/v1/ep3.mp4",
      }),
      "https://res.cloudinary.com/demo/video/upload/so_15,w_640,c_scale/v1/ep3.jpg",
    );

    // 4. Sem nenhuma imagem ou extrator, retorna undefined para fallback visual
    assert.equal(
      resolveEpisodeThumbnailUrl({
        thumbnail: null,
        hikariPlayerEpisodeId: "hp_ep_4",
        hikariPlayerPosterUrl: null,
        videoUrl: "https://cdn.example.com/stream.mp4",
      }),
      undefined,
    );
  });

  it("fetchHikariPlayerEpisodePosterCached aplica singleflight, cache TTL renovável, backoff de erro e circuit breaker sem vazar segredos", async () => {
    const {
      fetchHikariPlayerEpisodePosterCached,
      resetHikariPlayerPosterCacheForTesting,
    } = await import("./hikari-player-api.server");

    resetHikariPlayerPosterCacheForTesting();
    let nowMs = 1_000_000;
    let fetchCalls = 0;
    const secretToken = "secret-token-never-expose";

    // 1. Singleflight: 10 chamadas simultâneas disparam apenas 1 requisição HTTP
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetchHikariPlayerEpisodePosterCached("hp_concurrent_1", {
          baseUrl: "https://hikariplayer.cc.cd",
          apiToken: secretToken,
          now: () => nowMs,
          positiveTtlMs: 5_000,
          fetchImpl: async () => {
            fetchCalls += 1;
            await new Promise((r) => setTimeout(r, 15));
            return new Response(
              JSON.stringify({
                id: "hp_concurrent_1",
                poster_url: "https://cdn.hikariplayer.cc.cd/p1.jpg",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          },
        }),
      ),
    );
    assert.equal(fetchCalls, 1);
    for (const res of concurrent) {
      assert.deepEqual(res, {
        ok: true,
        id: "hp_concurrent_1",
        posterUrl: "https://cdn.hikariplayer.cc.cd/p1.jpg",
      });
      assert.equal(JSON.stringify(res).includes(secretToken), false);
    }

    // 2. Cache hit dentro do TTL não consulta novamente; após expirar TTL, atualiza sem deixar miniatura obsoleta permanente
    await fetchHikariPlayerEpisodePosterCached("hp_concurrent_1", {
      baseUrl: "https://hikariplayer.cc.cd",
      apiToken: secretToken,
      now: () => nowMs + 2_000,
      positiveTtlMs: 5_000,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 500 });
      },
    });
    assert.equal(fetchCalls, 1);

    nowMs += 6_000;
    const refreshed = await fetchHikariPlayerEpisodePosterCached("hp_concurrent_1", {
      baseUrl: "https://hikariplayer.cc.cd",
      apiToken: secretToken,
      now: () => nowMs,
      positiveTtlMs: 5_000,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            id: "hp_concurrent_1",
            poster_url: "https://cdn.hikariplayer.cc.cd/p1-updated.jpg",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    assert.equal(fetchCalls, 2);
    assert.deepEqual(refreshed, {
      ok: true,
      id: "hp_concurrent_1",
      posterUrl: "https://cdn.hikariplayer.cc.cd/p1-updated.jpg",
    });

    // 3. Falha não é cacheada permanentemente e abre circuit breaker após 3 falhas consecutivas
    resetHikariPlayerPosterCacheForTesting();
    nowMs = 2_000_000;
    let errorFetches = 0;
    const failingFetch = async () => {
      errorFetches += 1;
      return new Response("Upstream down", { status: 503 });
    };

    for (const epId of ["hp_err_1", "hp_err_2", "hp_err_3"]) {
      const r = await fetchHikariPlayerEpisodePosterCached(epId, {
        baseUrl: "https://hikariplayer.cc.cd",
        apiToken: secretToken,
        now: () => nowMs,
        failureCooldownMs: 2_000,
        circuitBreakerOpenMs: 10_000,
        fetchImpl: failingFetch,
      });
      assert.equal(r.ok, false);
    }
    assert.equal(errorFetches, 3);

    // Com circuito aberto, novas consultas retornam indisponível imediatamente sem chamar fetch
    const blockedByCircuit = await fetchHikariPlayerEpisodePosterCached("hp_err_4", {
      baseUrl: "https://hikariplayer.cc.cd",
      apiToken: secretToken,
      now: () => nowMs + 1_000,
      failureCooldownMs: 2_000,
      circuitBreakerOpenMs: 10_000,
      fetchImpl: failingFetch,
    });
    assert.equal(blockedByCircuit.ok, false);
    assert.equal(errorFetches, 3);

    // Após expirar janela do circuit breaker e cooldown, volta a consultar e recupera pôster
    nowMs += 15_000;
    const recovered = await fetchHikariPlayerEpisodePosterCached("hp_err_1", {
      baseUrl: "https://hikariplayer.cc.cd",
      apiToken: secretToken,
      now: () => nowMs,
      fetchImpl: async () => {
        errorFetches += 1;
        return new Response(
          JSON.stringify({
            id: "hp_err_1",
            poster_url: "https://cdn.hikariplayer.cc.cd/recovered.jpg",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    assert.equal(errorFetches, 4);
    assert.deepEqual(recovered, {
      ok: true,
      id: "hp_err_1",
      posterUrl: "https://cdn.hikariplayer.cc.cd/recovered.jpg",
    });

    resetHikariPlayerPosterCacheForTesting();
  });

  it("resolveHikariPlayerPosterClient deduplica no cliente e trata erro silenciosamente sem cache permanente", async () => {
    const {
      resolveHikariPlayerPosterClient,
      peekCachedHikariPlayerPoster,
      resetClientHikariPlayerPosterCacheForTesting,
    } = await import("./published-episodes");

    resetClientHikariPlayerPosterCacheForTesting();
    const nowMs = 3_000_000;
    let calls = 0;

    // Chamadas simultâneas compartilham 1 requisição
    const [a, b, c] = await Promise.all([
      resolveHikariPlayerPosterClient("hp_client_1", {
        now: () => nowMs,
        fetcher: async () => {
          calls += 1;
          return {
            id: "hp_client_1",
            posterUrl: "https://cdn.hikariplayer.cc.cd/client-p1.jpg",
            status: "ok",
          };
        },
      }),
      resolveHikariPlayerPosterClient("hp_client_1", { now: () => nowMs }),
      resolveHikariPlayerPosterClient("hp_client_1", { now: () => nowMs }),
    ]);

    assert.equal(calls, 1);
    assert.equal(a, "https://cdn.hikariplayer.cc.cd/client-p1.jpg");
    assert.equal(b, a);
    assert.equal(c, a);
    assert.equal(
      peekCachedHikariPlayerPoster("hp_client_1", () => nowMs),
      "https://cdn.hikariplayer.cc.cd/client-p1.jpg",
    );

    // Erro de rede retorna null silenciosamente e permite nova tentativa após cooldown
    const failed = await resolveHikariPlayerPosterClient("hp_client_err", {
      now: () => nowMs,
      fetcher: async () => {
        calls += 1;
        throw new Error("Network down");
      },
    });
    assert.equal(failed, null);
    assert.equal(calls, 2);

    // Dentro do cooldown (60s) não repete requisição
    const cooledDown = await resolveHikariPlayerPosterClient("hp_client_err", {
      now: () => nowMs + 10_000,
      fetcher: async () => {
        calls += 1;
        return { id: "hp_client_err", posterUrl: "https://cdn.hikariplayer.cc.cd/never.jpg", status: "ok" };
      },
    });
    assert.equal(cooledDown, null);
    assert.equal(calls, 2);

    // Após cooldown (61s), tenta novamente e recupera
    const retried = await resolveHikariPlayerPosterClient("hp_client_err", {
      now: () => nowMs + 61_000,
      fetcher: async () => {
        calls += 1;
        return {
          id: "hp_client_err",
          posterUrl: "https://cdn.hikariplayer.cc.cd/recovered-client.jpg",
          status: "ok",
        };
      },
    });
    assert.equal(calls, 3);
    assert.equal(retried, "https://cdn.hikariplayer.cc.cd/recovered-client.jpg");

    resetClientHikariPlayerPosterCacheForTesting();
  });

  it("resolvePublicEpisodes preserva thumbnailSource para distinguir manual de extrator automático sem quebrar episódios sem Player", () => {
    const serverResult: PublicEpisodesResult = {
      status: "success",
      total: 3,
      episodes: [
        {
          id: "ep-manual-hp",
          animeId: "a1",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1",
          thumbnail: "https://cdn.example.com/manual.jpg",
          duration: null,
          synopsis: null,
          videoUrl: null,
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          hikariPlayerEpisodeId: "hp_1",
          published: true,
          publishedAt: "2026-01-01T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          animeTitle: "Anime A",
          animeTitleRomaji: "Anime A",
          animeTitleEnglish: "Anime A",
          animeTitleNative: null,
          animeCover: "",
          animeBanner: "",
          animeStatus: "RELEASING",
          animeEpisodesCount: 12,
          animeCreatedAt: null,
          animeUpdatedAt: null,
          seasonTitle: "Temporada 1",
        },
        {
          id: "ep-no-thumb-hp",
          animeId: "a1",
          seasonNumber: 1,
          number: 2,
          title: "Ep 2",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: null,
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          hikariPlayerEpisodeId: "hp_2",
          published: true,
          publishedAt: "2026-01-02T00:00:00.000Z",
          createdAt: "2026-01-02T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          animeTitle: "Anime A",
          animeTitleRomaji: "Anime A",
          animeTitleEnglish: "Anime A",
          animeTitleNative: null,
          animeCover: "",
          animeBanner: "",
          animeStatus: "RELEASING",
          animeEpisodesCount: 12,
          animeCreatedAt: null,
          animeUpdatedAt: null,
          seasonTitle: "Temporada 1",
        },
        {
          id: "ep-cloudinary-no-hp",
          animeId: "a1",
          seasonNumber: 1,
          number: 3,
          title: "Ep 3",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: "https://res.cloudinary.com/demo/video/upload/v1/ep3.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          hikariPlayerEpisodeId: null,
          published: true,
          publishedAt: "2026-01-03T00:00:00.000Z",
          createdAt: "2026-01-03T00:00:00.000Z",
          updatedAt: "2026-01-03T00:00:00.000Z",
          animeTitle: "Anime A",
          animeTitleRomaji: "Anime A",
          animeTitleEnglish: "Anime A",
          animeTitleNative: null,
          animeCover: "",
          animeBanner: "",
          animeStatus: "RELEASING",
          animeEpisodesCount: 12,
          animeCreatedAt: null,
          animeUpdatedAt: null,
          seasonTitle: "Temporada 1",
        },
      ],
    };

    const resolved = resolvePublicEpisodes(serverResult, [], { outbox: [], tombstones: [] });
    const ep1 = resolved.find((e) => e.episodeId === "ep-manual-hp");
    const ep2 = resolved.find((e) => e.episodeId === "ep-no-thumb-hp");
    const ep3 = resolved.find((e) => e.episodeId === "ep-cloudinary-no-hp");

    assert.equal(ep1?.thumbnail, "https://cdn.example.com/manual.jpg");
    assert.equal(ep1?.thumbnailSource, "manual");
    assert.equal(ep2?.thumbnail, undefined);
    assert.equal(ep2?.thumbnailSource, undefined);
    assert.equal(ep2?.hikariPlayerEpisodeId, "hp_2");
    assert.equal(
      ep3?.thumbnail,
      "https://res.cloudinary.com/demo/video/upload/so_15,w_640,c_scale/v1/ep3.jpg",
    );
    assert.equal(ep3?.thumbnailSource, "cloudinary");
    assert.equal(ep3?.hikariPlayerEpisodeId, undefined);
  });

  it("EpisodeCard exibe miniatura manual sobre Hikari Player, renderiza placeholder sem bloquear e preserva lazy loading sem expor tokens", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const {
      RouterProvider,
      createMemoryHistory,
      createRootRoute,
      createRouter,
    } = await import("@tanstack/react-router");
    const { EpisodeCard } = await import("../components/episode-card");

    const renderCard = async (props: React.ComponentProps<typeof EpisodeCard>) => {
      const rootRoute = createRootRoute({
        component: () => React.createElement(EpisodeCard, props),
      });
      const router = createRouter({
        routeTree: rootRoute,
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      await router.load();
      return renderToStaticMarkup(React.createElement(RouterProvider, { router }));
    };

    const baseEp = {
      animeId: "ep-card-thumb-test",
      animeTitle: "Anime Teste",
      animeCover: "https://cdn.example.com/cover.jpg",
      seasonId: "s-1",
      seasonNumber: 1,
      seasonTitle: "Temporada 1",
      episodeId: "ep-1",
      episodeNumber: 1,
      episodeTitle: "Episódio 1",
      publishedAt: 1700000000000,
      published: true,
    };

    // 1. Miniatura manual prevalece mesmo com hikariPlayerEpisodeId definido e lazy loading preservado
    const manualHtml = await renderCard({
      episode: {
        ...baseEp,
        thumbnail: "https://cdn.example.com/manual-ep.jpg",
        thumbnailSource: "manual",
        hikariPlayerEpisodeId: "hp_should_not_override",
      },
    });
    assert.match(manualHtml, /src="https:\/\/cdn\.example\.com\/manual-ep\.jpg"/);
    assert.match(manualHtml, /loading="lazy"/);
    assert.equal(manualHtml.includes("HIKARI_PLAYER_API_TOKEN"), false);

    // 2. Sem imagem manual mas com hikariPlayerEpisodeId: renderiza placeholder imediatamente sem bloquear SSR
    const fallbackHtml = await renderCard({
      episode: {
        ...baseEp,
        thumbnail: undefined,
        hikariPlayerEpisodeId: "hp_pending_poster",
      },
    });
    assert.match(fallbackHtml, /lucide-film/);
    assert.doesNotMatch(fallbackHtml, /<img\b/);
    assert.equal(fallbackHtml.includes("HIKARI_PLAYER_API_TOKEN"), false);

    // 3. priority/first preserva loading="eager"
    const eagerHtml = await renderCard({
      first: true,
      episode: {
        ...baseEp,
        thumbnail: "https://cdn.example.com/manual-eager.jpg",
        thumbnailSource: "manual",
      },
    });
    assert.match(eagerHtml, /loading="eager"/);
  });
});








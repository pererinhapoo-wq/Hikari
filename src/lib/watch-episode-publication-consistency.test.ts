import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { getSql, type Sql } from "@/lib/db";
import {
  findCanonicalCatalogAnime,
  resolveAnimeCandidateIdsFromDb,
} from "@/lib/anime-identity";
import {
  executeGetCatalogEpisodes,
  executeGetWatchCatalogEpisodes,
  invalidateCatalogEpisodesCacheScopedAsync,
  invalidateCatalogEpisodesLocalCache,
} from "@/lib/catalog-episodes.server";
import {
  buildResolvedSeasons,
  getCachedWatchCatalogEpisodes,
  primeWatchCatalogEpisodesCache,
} from "@/lib/catalog-episodes";
import {
  catalogEpisodesRedisCooldownState,
  visibilityRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";
import { executeGetHomePublicEpisodes } from "@/lib/home-episodes";
import {
  resolvePublicRecentEpisodes,
  selectEpisodeForWatch,
} from "@/lib/published-episodes";
import { ElizabethHikariPlayerBanner } from "@/components/player/ElizabethHikariPlayerBanner";
import { EpisodeCard } from "@/components/episode-card";
import type { Episode, LocalAnime } from "@/lib/types";

async function renderEpisodeCard(
  props: React.ComponentProps<typeof EpisodeCard>,
): Promise<string> {
  const rootRoute = createRootRoute({
    component: () => React.createElement(EpisodeCard, props),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return renderToStaticMarkup(React.createElement(RouterProvider, { router }));
}

describe("watch-episode-publication-consistency — 9 cenários obrigatórios", () => {
  let sql: Sql;

  const APOTHECARY_CANONICAL_ID = "apothecary-diaries-sub";
  const APOTHECARY_DUB_ID = "apothecary-diaries-dub";
  const APOTHECARY_ALIAS_OLD_ID = "apothecary-diaries-legacy-alias";
  const APOTHECARY_ANILIST_ID = 195516;

  before(async () => {
    sql = await getSql();

    await sql.query(`DELETE FROM "episode_sources";`);
    await sql.query(`DELETE FROM "catalog_episode";`);
    await sql.query(`DELETE FROM "catalog_season";`);
    await sql.query(`DELETE FROM "catalog_anime_id_alias";`);
    await sql.query(`DELETE FROM "catalog_anime";`);

    // The Apothecary Diaries: Legendado (canônico, anilistId = 195516) + Dublado (duplicate_of_id -> canônico)
    await sql.query(
      `INSERT INTO "catalog_anime" (
         "id", "title", "titleRomaji", "titleEnglish", "titleNative",
         "anilistId", "duplicate_of_id", "status", "episodesCount"
       ) VALUES
       ($1, $2, $3, $4, $5, $6, NULL, 'RELEASING', 24),
       ($7, $8, $9, $10, $11, NULL, $1, 'RELEASING', 24);`,
      [
        APOTHECARY_CANONICAL_ID,
        "Kusuriya no Hitorigoto",
        "Kusuriya no Hitorigoto",
        "The Apothecary Diaries",
        "薬屋のひとりごと",
        APOTHECARY_ANILIST_ID,
        APOTHECARY_DUB_ID,
        "Kusuriya no Hitorigoto (Dublado)",
        "Kusuriya no Hitorigoto",
        "The Apothecary Diaries (Dub)",
        "薬屋のひとりごと",
      ],
    );

    await sql.query(
      `INSERT INTO "catalog_anime_id_alias" (
         "old_id", "current_id", "anilist_id", "is_dubbed", "created_at", "updated_at"
       ) VALUES ($1, $2, $3, false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [APOTHECARY_ALIAS_OLD_ID, APOTHECARY_CANONICAL_ID, APOTHECARY_ANILIST_ID],
    );

    await sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES
       ($1, 1, 'Temporada 1', 1),
       ($2, 1, 'Temporada 1 (Dublado)', 1);`,
      [APOTHECARY_CANONICAL_ID, APOTHECARY_DUB_ID],
    );

    const baseTime = Date.UTC(2026, 2, 1, 10, 0, 0);

    // Ep 1: Publicado com hikariPlayerEpisodeId válido e fontes de vídeo
    await sql.query(
      `INSERT INTO "catalog_episode" (
         "id", "animeId", "seasonNumber", "number", "title", "thumbnail", "duration",
         "videoUrl", "videoUrl2", "hikari_player_episode_id", "audio",
         "published", "publishedAt", "createdAt", "updatedAt"
       ) VALUES (
         'ep-apo-1', $1, 1, 1, 'Maomao', 'https://cdn.hikari.test/apo/ep1.jpg', '24:00',
         'https://cdn.hikari.test/apo/ep1-main.m3u8',
         'https://cdn.hikari.test/apo/ep1-backup.mp4',
         'hp_apo_ep1_pub',
         'sub',
         true, $2::timestamptz, $2::timestamptz, $2::timestamptz
       );`,
      [APOTHECARY_CANONICAL_ID, new Date(baseTime + 60_000).toISOString()],
    );

    // Eps 2..10: Cadastrados no Admin (thumbnails, hikariPlayerEpisodeId e fontes), MAS published = false
    for (let ep = 2; ep <= 10; ep++) {
      const ts = new Date(baseTime + ep * 60_000).toISOString();
      await sql.query(
        `INSERT INTO "catalog_episode" (
           "id", "animeId", "seasonNumber", "number", "title", "thumbnail", "duration",
           "videoUrl", "videoUrl2", "hikari_player_episode_id", "audio",
           "published", "publishedAt", "createdAt", "updatedAt"
         ) VALUES (
           $1, $2, 1, $3, $4, $5, '24:10',
           $6, $7, $8, 'sub',
           false, NULL, $9::timestamptz, $9::timestamptz
         );`,
        [
          `ep-apo-${ep}`,
          APOTHECARY_CANONICAL_ID,
          ep,
          `Caso ${ep} do Palácio`,
          `https://cdn.hikari.test/apo/ep${ep}.jpg`,
          `https://cdn.hikari.test/apo/ep${ep}-main.m3u8`,
          `https://cdn.hikari.test/apo/ep${ep}-alt.mp4`,
          `hp_apo_ep${ep}_draft`,
          ts,
        ],
      );
    }

    // Episódio 11 no canônico para validar recuperação via alias antigo
    await sql.query(
      `INSERT INTO "catalog_episode" (
         "id", "animeId", "seasonNumber", "number", "title", "thumbnail",
         "videoUrl", "hikari_player_episode_id", "audio",
         "published", "publishedAt", "createdAt", "updatedAt"
       ) VALUES (
         'ep-apo-11-alias', $1, 1, 11, 'Sussurros da Corte',
         'https://cdn.hikari.test/apo/ep11-alias.jpg',
         'https://cdn.hikari.test/apo/ep11-main.m3u8',
         'hp_apo_ep11_alias',
         'sub',
         false, NULL, $2::timestamptz, $2::timestamptz
       );`,
      [APOTHECARY_CANONICAL_ID, new Date(baseTime + 11 * 60_000).toISOString()],
    );

    // Episódios dublados (Ep 1 publicado e Ep 2 rascunho) no registro DUBLADO
    await sql.query(
      `INSERT INTO "catalog_episode" (
         "id", "animeId", "seasonNumber", "number", "title", "thumbnail",
         "videoUrl", "hikari_player_episode_id", "audio",
         "published", "publishedAt", "createdAt", "updatedAt"
       ) VALUES
       (
         'ep-apo-dub-1', $1, 1, 1, 'Maomao (Dub)',
         'https://cdn.hikari.test/apo-dub/ep1.jpg',
         'https://cdn.hikari.test/apo-dub/ep1.m3u8',
         'hp_apo_dub_ep1',
         'dub',
         true, $2::timestamptz, $2::timestamptz, $2::timestamptz
       ),
       (
         'ep-apo-dub-2', $1, 1, 2, 'Aprendiz (Dub)',
         'https://cdn.hikari.test/apo-dub/ep2.jpg',
         'https://cdn.hikari.test/apo-dub/ep2.m3u8',
         'hp_apo_dub_ep2',
         'dub',
         false, NULL, $3::timestamptz, $3::timestamptz
       );`,
      [
        APOTHECARY_DUB_ID,
        new Date(baseTime + 12 * 60_000).toISOString(),
        new Date(baseTime + 13 * 60_000).toISOString(),
      ],
    );
  });

  it("Cenários 5 & 6: Resolve ID AniList numérico (195516) e alias para o canônico preservando registro dublado separado", async () => {
    // Busca numérica pura (/watch/195516/ep-10) não deve falhar por ambiguidade com versão dublada
    const canonicalLookup = await findCanonicalCatalogAnime(sql, {
      id: String(APOTHECARY_ANILIST_ID),
      anilistId: APOTHECARY_ANILIST_ID,
    });
    assert.equal(canonicalLookup.ambiguous, false);
    assert.equal(canonicalLookup.canonicalId, APOTHECARY_CANONICAL_ID);
    assert.equal(canonicalLookup.row?.id, APOTHECARY_CANONICAL_ID);

    // Alias antigo também resolve para o canônico e agrega o conjunto completo de candidateIds
    const candidatesFromAniList = await resolveAnimeCandidateIdsFromDb(
      sql,
      String(APOTHECARY_ANILIST_ID),
    );
    assert.equal(candidatesFromAniList.canonicalId, APOTHECARY_CANONICAL_ID);
    assert.ok(candidatesFromAniList.candidateIds.includes(APOTHECARY_CANONICAL_ID));
    assert.ok(candidatesFromAniList.candidateIds.includes(APOTHECARY_ALIAS_OLD_ID));

    const candidatesFromAlias = await resolveAnimeCandidateIdsFromDb(
      sql,
      APOTHECARY_ALIAS_OLD_ID,
    );
    assert.equal(candidatesFromAlias.canonicalId, APOTHECARY_CANONICAL_ID);
    assert.ok(candidatesFromAlias.candidateIds.includes(APOTHECARY_CANONICAL_ID));
    assert.ok(candidatesFromAlias.candidateIds.includes(APOTHECARY_ALIAS_OLD_ID));

    // O registro dublado permanece acessível pelo seu ID próprio sem colisão
    const dubWatch = await executeGetWatchCatalogEpisodes(APOTHECARY_DUB_ID, {
      isAdmin: true,
      sqlOverride: sql,
      redisOverride: null,
    });
    assert.equal(dubWatch.animeId, APOTHECARY_DUB_ID);
    assert.equal(dubWatch.episodes.length, 2);
    assert.equal(dubWatch.episodes[0]?.audio, "dub");
    assert.equal(dubWatch.episodes[1]?.published, false);
  });

  it("Cenários 1, 2, 3, 4, 7, 8 & 9: /watch/195516/ep-10 recupera metadados/imagem e diferencia Admin vs Visitante Anônimo sem liberar reprodução não publicada", async () => {
    // 1. Consulta de visitante anônimo por ID AniList numérico (195516)
    const visitorWatch = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      {
        isAdmin: false,
        sqlOverride: sql,
        redisOverride: null,
      },
    );
    assert.equal(visitorWatch.animeId, APOTHECARY_CANONICAL_ID);
    // Ep 1..10 + Ep 11 (recuperado via alias!) = 11 episódios
    assert.equal(visitorWatch.episodes.length, 11);

    const visitorSeasons = buildResolvedSeasons(
      visitorWatch.animeId,
      visitorWatch,
      [],
      { aliasIds: [String(APOTHECARY_ANILIST_ID), APOTHECARY_ALIAS_OLD_ID] },
    );
    const visitorAllEps = visitorSeasons.flatMap((s) => s.episodes);

    // Ep 1 publicado: disponível normalmente com hikariPlayerEpisodeId e fontes
    const visitorEp1 = selectEpisodeForWatch(visitorAllEps, "ep-1", 1);
    assert.ok(visitorEp1);
    assert.equal(visitorEp1.published, true);
    assert.equal(visitorEp1.thumbnail, "https://cdn.hikari.test/apo/ep1.jpg");
    assert.equal(visitorEp1.hikariPlayerEpisodeId, "hp_apo_ep1_pub");
    assert.equal(
      visitorEp1.videoUrl,
      "https://cdn.hikari.test/apo/ep1-main.m3u8",
    );

    // Ep 10 (e Eps 2..10): visitante recupera imagem e título cadastrados, mas SEM ID/fontes reproduzíveis
    for (let num = 2; num <= 10; num++) {
      const ep = selectEpisodeForWatch(visitorAllEps, `ep-${num}`, num);
      assert.ok(ep, `Ep ${num} deve existir para visitante`);
      assert.equal(ep.title, `Caso ${num} do Palácio`);
      assert.equal(ep.thumbnail, `https://cdn.hikari.test/apo/ep${num}.jpg`);
      assert.equal(ep.published, false);
      assert.equal(ep.hikariPlayerEpisodeId, undefined);
      assert.equal(ep.videoUrl, undefined);
      assert.equal(ep.videoUrl2, undefined);
    }

    // Ep 11 acessado pelo alias antigo também recupera metadados/imagem sem expor stream para visitante
    const aliasWatch = await executeGetWatchCatalogEpisodes(
      APOTHECARY_ALIAS_OLD_ID,
      {
        isAdmin: false,
        sqlOverride: sql,
        redisOverride: null,
      },
    );
    assert.equal(aliasWatch.animeId, APOTHECARY_CANONICAL_ID);
    const visitorEp11 = selectEpisodeForWatch(
      buildResolvedSeasons(aliasWatch.animeId, aliasWatch, [], {
        aliasIds: [APOTHECARY_ALIAS_OLD_ID],
      }).flatMap((s) => s.episodes),
      "ep-11",
      11,
    );
    assert.ok(visitorEp11);
    assert.equal(visitorEp11.thumbnail, "https://cdn.hikari.test/apo/ep11-alias.jpg");
    assert.equal(visitorEp11.published, false);
    assert.equal(visitorEp11.hikariPlayerEpisodeId, undefined);
    assert.equal(visitorEp11.videoUrl, undefined);

    // 2. Consulta de Admin por ID AniList numérico (195516): recupera também hikariPlayerEpisodeId e fontes salvas
    const adminWatch = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      {
        isAdmin: true,
        sqlOverride: sql,
        redisOverride: null,
      },
    );
    const adminSeasons = buildResolvedSeasons(adminWatch.animeId, adminWatch, [], {
      aliasIds: [String(APOTHECARY_ANILIST_ID), APOTHECARY_ALIAS_OLD_ID],
    });
    const adminAllEps = adminSeasons.flatMap((s) => s.episodes);
    const adminEp10 = selectEpisodeForWatch(adminAllEps, "ep-10", 10);
    assert.ok(adminEp10);
    assert.equal(adminEp10.published, false);
    assert.equal(adminEp10.title, "Caso 10 do Palácio");
    assert.equal(adminEp10.thumbnail, "https://cdn.hikari.test/apo/ep10.jpg");
    assert.equal(adminEp10.hikariPlayerEpisodeId, "hp_apo_ep10_draft");
    assert.equal(
      adminEp10.videoUrl,
      "https://cdn.hikari.test/apo/ep10-main.m3u8",
    );
    assert.equal(
      adminEp10.videoUrl2,
      "https://cdn.hikari.test/apo/ep10-alt.mp4",
    );

    // 3. Banner do Hikari Player bloqueia reprodução quando published === false mesmo se ID for passado
    const lockedBannerHtml = renderToStaticMarkup(
      React.createElement(ElizabethHikariPlayerBanner, {
        animeTitle: "The Apothecary Diaries",
        episodeNumber: 10,
        episodeTitle: adminEp10.title,
        hikariPlayerEpisodeId: adminEp10.hikariPlayerEpisodeId,
        isPublished: false,
      }),
    );
    assert.match(lockedBannerHtml, /data-hikari-player-available="false"/);
    assert.doesNotMatch(lockedBannerHtml, /<a\b/);
    assert.doesNotMatch(lockedBannerHtml, /href=/);
    assert.doesNotMatch(lockedBannerHtml, /hp_apo_ep10_draft/);

    // 4. Banner do Hikari Player continua funcionando normalmente para Ep 1 publicado
    const publishedBannerHtml = renderToStaticMarkup(
      React.createElement(ElizabethHikariPlayerBanner, {
        animeTitle: "The Apothecary Diaries",
        episodeNumber: 1,
        episodeTitle: visitorEp1.title,
        hikariPlayerEpisodeId: visitorEp1.hikariPlayerEpisodeId,
        isPublished: true,
      }),
    );
    assert.match(publishedBannerHtml, /data-hikari-player-available="true"/);
    assert.match(
      publishedBannerHtml,
      /href="https:\/\/hikariplayer\.cc\.cd\/e\/hp_apo_ep1_pub"/,
    );
  });

  it("Cenários 7, 8 & 9: Consulta pública e Episódios Recentes da Home nunca vazam rascunhos locais do Admin e preservam published=false no banco", async () => {
    // 1. Consulta pública de episódios do catálogo só retorna Ep 1 (sub) e Ep 1 (dub)
    const publicAnimeEps = await executeGetCatalogEpisodes(
      APOTHECARY_CANONICAL_ID,
      { includeUnpublished: false, sqlOverride: sql, redisOverride: null },
    );
    assert.deepEqual(
      publicAnimeEps.episodes.map((e) => e.number),
      [1],
    );

    // 2. Consulta da Home (Neon CORE autoritativo) retorna somente publicados (Ep 1 Sub e Ep 1 Dub)
    const homeServerRes = await executeGetHomePublicEpisodes({
      limit: 50,
      offset: 0,
      sqlOverride: sql,
      redisOverride: null,
    });
    assert.equal(homeServerRes.status, "success");
    const returnedEpNumbers = new Set(
      homeServerRes.episodes.map((e) => `${e.animeId}#${e.number}`),
    );
    assert.ok(returnedEpNumbers.has(`${APOTHECARY_CANONICAL_ID}#1`));
    assert.ok(returnedEpNumbers.has(`${APOTHECARY_DUB_ID}#1`));
    for (let ep = 2; ep <= 10; ep++) {
      assert.equal(
        returnedEpNumbers.has(`${APOTHECARY_CANONICAL_ID}#${ep}`),
        false,
        `Ep ${ep} não publicado não pode estar na consulta pública da Home`,
      );
    }

    // 3. Mesmo que o navegador do Admin tenha Eps 2..10 no store local (locals) — inclusive com flag local equivocada —
    // a Home pública autoritativa NÃO os injeta em "Episódios Recentes"
    const adminLocalDraftAndStaleEpisodes: Episode[] = Array.from(
      { length: 10 },
      (_, i) => ({
        id: `ep-apo-${i + 1}`,
        number: i + 1,
        title: `Caso ${i + 1} do Palácio`,
        thumbnail: `https://cdn.hikari.test/apo/ep${i + 1}.jpg`,
        videoUrl: `https://cdn.hikari.test/apo/ep${i + 1}-main.m3u8`,
        hikariPlayerEpisodeId: `hp_apo_ep${i + 1}_draft`,
        published: i === 0 || i === 9, // simulação: editor local do Admin tinha ep 10 marcado localmente
        publishedAt: new Date(Date.now() - 1000).toISOString(),
      }),
    );

    const adminLocalCatalog: LocalAnime[] = [
      {
        id: APOTHECARY_CANONICAL_ID,
        titleRomaji: "Kusuriya no Hitorigoto",
        titleEnglish: "The Apothecary Diaries",
        titleNative: "薬屋のひとりごと",
        titles: {
          romaji: "Kusuriya no Hitorigoto",
          english: "The Apothecary Diaries",
          native: "薬屋のひとりごと",
        },
        cover: "https://cdn.hikari.test/apo/cover.jpg",
        banner: "",
        synopsis: "",
        score: null,
        genres: [],
        format: "TV",
        status: "RELEASING",
        episodesCount: 24,
        season: null,
        year: 2023,
        trailerId: null,
        source: "local",
        studios: [],
        streamingEpisodes: [],
        seasons: [
          {
            id: "s-1",
            number: 1,
            title: "Temporada 1",
            episodes: adminLocalDraftAndStaleEpisodes,
          },
        ],
        recommendations: [],
        characters: [],
        staff: [],
        hidden: false,
        updatedAt: Date.now(),
      },
    ];

    const publicRecent = resolvePublicRecentEpisodes(
      homeServerRes,
      adminLocalCatalog,
      {
        outbox: [],
        tombstones: [],
        authoritativeServerOnly: true,
      },
    );

    const subRecentNumbers = publicRecent
      .filter((e) => e.animeId === APOTHECARY_CANONICAL_ID)
      .map((e) => e.episodeNumber);
    assert.deepEqual(subRecentNumbers, [1]);

    // 4. Verifica no banco que `published` NÃO foi alterado automaticamente para Eps 2..10
    const dbCheck = await sql.query<{ number: number; published: boolean }>(
      `SELECT "number", "published"
       FROM "catalog_episode"
       WHERE "animeId" = $1
       ORDER BY "number" ASC;`,
      [APOTHECARY_CANONICAL_ID],
    );
    for (const row of dbCheck) {
      if (row.number === 1) {
        assert.equal(row.published, true);
      } else {
        assert.equal(
          row.published,
          false,
          `Ep ${row.number} deve permanecer com published = false no Neon CORE`,
        );
      }
    }

    // 5. EpisodeCard diferencia visualmente estados não publicado e aguardando sincronização sem afetar publicados
    const publishedCardHtml = await renderEpisodeCard({
      episode: publicRecent[0]!,
      syncStatus: "published",
    });
    assert.doesNotMatch(publishedCardHtml, /data-episode-status=/);

    const unpublishedCardHtml = await renderEpisodeCard({
      episode: { ...publicRecent[0]!, episodeNumber: 10, published: false },
      syncStatus: "unpublished",
    });
    assert.match(unpublishedCardHtml, /data-episode-status="unpublished"/);
    assert.match(unpublishedCardHtml, /Não publicado/);

    const pendingSyncCardHtml = await renderEpisodeCard({
      episode: { ...publicRecent[0]!, episodeNumber: 10, published: false },
      syncStatus: "pending_sync",
    });
    assert.match(pendingSyncCardHtml, /data-episode-status="pending_sync"/);
    assert.match(pendingSyncCardHtml, /Aguardando sincronização/);
  });

  it("Otimização 1: Cache L1/L2 público, isolamento Admin vs visitante, singleflight, invalidação, envelope corrompido e falha Redis", async () => {
    class MockWatchRedis implements RedisEvalClient {
      store = new Map<string, string>();
      ttlByKey = new Map<string, number>();
      evalCalls = 0;
      shouldThrow = false;

      private bumpGen(key: string): number {
        const next = (Number(this.store.get(key) ?? "0") || 0) + 1;
        this.store.set(key, String(next));
        return next;
      }

      async del(...keys: string[]): Promise<number> {
        if (this.shouldThrow) throw new Error("Simulated Redis failure on DEL");
        let count = 0;
        for (const k of keys) {
          if (this.store.delete(k)) count += 1;
        }
        return count;
      }

      async eval<TArgs extends unknown[], TData = unknown>(
        script: string,
        keys: string[],
        args: TArgs,
      ): Promise<TData> {
        this.evalCalls += 1;
        if (this.shouldThrow) {
          throw new Error("Simulated Redis failure");
        }
        const strArgs = (args ?? []).map((a) => String(a));

        if (
          script.includes('redis.call("GET", KEYS[1])') &&
          script.includes("out = { v")
        ) {
          const v = this.store.get(keys[0]) ?? null;
          const out: string[] = [v ? `:${v}` : ""];
          for (let i = 1; i < keys.length; i += 1) {
            const g = this.store.get(keys[i]) ?? "0";
            out.push(`:${g}`);
          }
          return out as TData;
        }

        if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
          for (let i = 1; i < keys.length; i += 1) {
            const curGen = this.store.get(keys[i]) ?? "0";
            if (curGen !== strArgs[i + 1]) {
              return ["fenced"] as TData;
            }
          }
          this.store.set(keys[0], strArgs[0]);
          const ttl = Number(strArgs[1]);
          if (Number.isFinite(ttl) && ttl > 0) {
            this.ttlByKey.set(keys[0], ttl);
          }
          return ["inserted"] as TData;
        }

        if (
          script.includes("tonumber(ARGV[1])") &&
          script.includes('redis.call("DEL"')
        ) {
          const n = Number(strArgs[0] ?? "0") || 0;
          for (let i = 0; i < Math.min(n, keys.length); i += 1) {
            this.bumpGen(keys[i]);
          }
          for (let i = n; i < keys.length; i += 1) {
            this.store.delete(keys[i]);
          }
          return n as TData;
        }

        if (script.trim() === 'return ":" .. tostring(redis.call("INCR", KEYS[1]))') {
          return `:${this.bumpGen(keys[0])}` as TData;
        }

        return [] as unknown as TData;
      }
    }

    function wrapCountingSql(baseSql: Sql) {
      let queryCalls = 0;
      const proxySql = Object.assign(
        (strings: TemplateStringsArray, ...values: unknown[]) => {
          queryCalls += 1;
          return baseSql(strings, ...values);
        },
        {
          query: <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
            queryCalls += 1;
            return baseSql.query<T>(text, params);
          },
        },
      ) as Sql;
      return {
        sql: proxySql,
        getCount: () => queryCalls,
        reset: () => {
          queryCalls = 0;
        },
      };
    }

    catalogEpisodesRedisCooldownState.cooldownUntil = 0;
    visibilityRedisCooldownState.cooldownUntil = 0;
    invalidateCatalogEpisodesLocalCache();

    const mockRedis = new MockWatchRedis();
    const counted = wrapCountingSql(sql);

    // 1. Primeira chamada pública: miss -> Neon + grava L1 e Redis L2
    const firstPublic = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      { isAdmin: false, sqlOverride: counted.sql, redisOverride: mockRedis },
    );
    await new Promise((r) => setTimeout(r, 20));
    const dbCallsOnColdMiss = counted.getCount();
    assert.ok(dbCallsOnColdMiss > 0);
    const ep10First = firstPublic.episodes.find((e) => e.number === 10);
    assert.ok(ep10First);
    assert.equal(ep10First.hikariPlayerEpisodeId, null);
    assert.equal(ep10First.videoUrl, null);
    assert.equal(ep10First.thumbnail, "https://cdn.hikari.test/apo/ep10.jpg");

    const watchRedisKey = `hikari:watch:episodes:public:v1:${APOTHECARY_ANILIST_ID}`;
    assert.ok(mockRedis.store.has(watchRedisKey));
    assert.equal(mockRedis.ttlByKey.get(watchRedisKey), 120);

    // 2. Segunda chamada pública: HIT no L1 RAM -> 0 consultas Neon e 0 chamadas Redis
    counted.reset();
    const evalsBeforeL1 = mockRedis.evalCalls;
    const secondPublic = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      { isAdmin: false, sqlOverride: counted.sql, redisOverride: mockRedis },
    );
    assert.equal(counted.getCount(), 0);
    assert.equal(mockRedis.evalCalls, evalsBeforeL1);
    assert.equal(secondPublic.episodes.find((e) => e.number === 10)?.hikariPlayerEpisodeId, null);

    // 3. Limpar apenas L1 local -> HIT no Redis L2 -> 0 consultas Neon
    invalidateCatalogEpisodesLocalCache();
    counted.reset();
    const l2Public = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      { isAdmin: false, sqlOverride: counted.sql, redisOverride: mockRedis },
    );
    assert.equal(counted.getCount(), 0);
    assert.ok(mockRedis.evalCalls > evalsBeforeL1);
    assert.equal(l2Public.episodes.find((e) => e.number === 10)?.hikariPlayerEpisodeId, null);

    // 4. Chamada Admin NUNCA lê cache público e sempre recupera fontes de rascunho direto do Neon
    counted.reset();
    const adminResult = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      { isAdmin: true, sqlOverride: counted.sql, redisOverride: mockRedis },
    );
    assert.ok(counted.getCount() > 0);
    const adminEp10 = adminResult.episodes.find((e) => e.number === 10);
    assert.equal(adminEp10?.hikariPlayerEpisodeId, "hp_apo_ep10_draft");
    assert.equal(adminEp10?.videoUrl, "https://cdn.hikari.test/apo/ep10-main.m3u8");

    // Chamada pública logo após Admin continua recebendo apenas dados sanitizados
    const visitorAfterAdmin = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      { isAdmin: false, sqlOverride: counted.sql, redisOverride: mockRedis },
    );
    assert.equal(
      visitorAfterAdmin.episodes.find((e) => e.number === 10)?.hikariPlayerEpisodeId,
      null,
    );

    // 5. Singleflight: N requisições públicas simultâneas para chave fria disparam apenas 1 ida ao Neon
    invalidateCatalogEpisodesLocalCache();
    mockRedis.store.clear();
    counted.reset();
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    const gatedSql = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        await gate;
        return counted.sql(strings, ...values);
      },
      {
        query: async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
          await gate;
          return counted.sql.query<T>(text, params);
        },
      },
    ) as Sql;

    const concurrentPublic = Promise.all([
      executeGetWatchCatalogEpisodes(String(APOTHECARY_ANILIST_ID), {
        isAdmin: false,
        sqlOverride: gatedSql,
        redisOverride: mockRedis,
      }),
      executeGetWatchCatalogEpisodes(String(APOTHECARY_ANILIST_ID), {
        isAdmin: false,
        sqlOverride: gatedSql,
        redisOverride: mockRedis,
      }),
      executeGetWatchCatalogEpisodes(String(APOTHECARY_ANILIST_ID), {
        isAdmin: false,
        sqlOverride: gatedSql,
        redisOverride: mockRedis,
      }),
    ]);
    const concurrentAdmin = executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      {
        isAdmin: true,
        sqlOverride: gatedSql,
        redisOverride: mockRedis,
      },
    );
    resolveGate();
    const [pubBatch, admRes] = await Promise.all([concurrentPublic, concurrentAdmin]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(counted.getCount(), dbCallsOnColdMiss * 2);
    for (const r of pubBatch) {
      assert.equal(r.episodes.find((e) => e.number === 10)?.hikariPlayerEpisodeId, null);
    }
    assert.equal(
      admRes.episodes.find((e) => e.number === 10)?.hikariPlayerEpisodeId,
      "hp_apo_ep10_draft",
    );

    // 6. Invalidação limpa L1 (mesmo indexado por AniList ID) e avança geração Redis
    await invalidateCatalogEpisodesCacheScopedAsync({
      animeIds: [APOTHECARY_CANONICAL_ID, String(APOTHECARY_ANILIST_ID)],
      sourceScope: "neon",
      redisOverride: mockRedis,
      skipJikan: true,
    });
    counted.reset();
    await executeGetWatchCatalogEpisodes(String(APOTHECARY_ANILIST_ID), {
      isAdmin: false,
      sqlOverride: counted.sql,
      redisOverride: mockRedis,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(counted.getCount() > 0, "Após invalidação deve reconsultar Neon CORE");

    // 7. Rejeição de payload Redis corrompido/não sanitizado (nunca expõe draft stream)
    invalidateCatalogEpisodesLocalCache();
    const rawEnvelope = mockRedis.store.get(watchRedisKey);
    assert.ok(rawEnvelope);
    const parsedEnv = JSON.parse(rawEnvelope) as {
      v: number;
      gens: string[];
      cachedAt: number;
      data: { animeId: string; seasons: unknown[]; episodes: Array<Record<string, unknown>> };
    };
    const ep10Poison = parsedEnv.data.episodes.find((e) => e.number === 10);
    assert.ok(ep10Poison);
    ep10Poison.hikariPlayerEpisodeId = "LEAKED_DRAFT_ID";
    ep10Poison.videoUrl = "https://leaked.test/draft.m3u8";
    mockRedis.store.set(watchRedisKey, JSON.stringify(parsedEnv));

    counted.reset();
    const afterPoison = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      { isAdmin: false, sqlOverride: counted.sql, redisOverride: mockRedis },
    );
    assert.ok(counted.getCount() > 0, "Envelope contaminado deve ser rejeitado e reconstruído do Neon");
    assert.equal(afterPoison.episodes.find((e) => e.number === 10)?.hikariPlayerEpisodeId, null);
    assert.equal(afterPoison.episodes.find((e) => e.number === 10)?.videoUrl, null);

    // 8. Falha de Redis faz fail-open seguro sem expor fontes privadas
    invalidateCatalogEpisodesLocalCache();
    catalogEpisodesRedisCooldownState.cooldownUntil = 0;
    visibilityRedisCooldownState.cooldownUntil = 0;
    mockRedis.shouldThrow = true;
    counted.reset();
    const onRedisFailure = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      { isAdmin: false, sqlOverride: counted.sql, redisOverride: mockRedis },
    );
    assert.ok(counted.getCount() > 0);
    assert.equal(onRedisFailure.episodes.find((e) => e.number === 10)?.hikariPlayerEpisodeId, null);
    assert.equal(onRedisFailure.episodes.find((e) => e.number === 10)?.videoUrl, null);
    catalogEpisodesRedisCooldownState.cooldownUntil = 0;
    visibilityRedisCooldownState.cooldownUntil = 0;
  });

  it("Otimização 2: Reuso do cache cliente de 2min preserva escopo (público vs admin) e expiração/invalidação", async () => {
    invalidateCatalogEpisodesLocalCache();

    const publicPayload = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      { isAdmin: false, sqlOverride: sql, redisOverride: null },
    );
    const adminPayload = await executeGetWatchCatalogEpisodes(
      String(APOTHECARY_ANILIST_ID),
      { isAdmin: true, sqlOverride: sql, redisOverride: null },
    );

    primeWatchCatalogEpisodesCache(String(APOTHECARY_ANILIST_ID), publicPayload, false);

    const reusedPublic = getCachedWatchCatalogEpisodes(String(APOTHECARY_ANILIST_ID), false);
    assert.ok(reusedPublic);
    assert.equal(reusedPublic.episodes.find((e) => e.number === 10)?.hikariPlayerEpisodeId, null);

    assert.equal(getCachedWatchCatalogEpisodes(String(APOTHECARY_ANILIST_ID), true), null);

    primeWatchCatalogEpisodesCache(APOTHECARY_CANONICAL_ID, adminPayload, true);
    const reusedAdmin = getCachedWatchCatalogEpisodes(APOTHECARY_CANONICAL_ID, true);
    assert.equal(
      reusedAdmin?.episodes.find((e) => e.number === 10)?.hikariPlayerEpisodeId,
      "hp_apo_ep10_draft",
    );
    assert.equal(getCachedWatchCatalogEpisodes(APOTHECARY_CANONICAL_ID, false), null);

    const realDateNow = Date.now;
    try {
      const future = realDateNow() + 121_000;
      Date.now = () => future;
      assert.equal(getCachedWatchCatalogEpisodes(String(APOTHECARY_ANILIST_ID), false), null);
    } finally {
      Date.now = realDateNow;
    }

    invalidateCatalogEpisodesLocalCache(String(APOTHECARY_ANILIST_ID));
    assert.equal(getCachedWatchCatalogEpisodes(String(APOTHECARY_ANILIST_ID), false), null);
  });

  it("Otimização 3: findCanonicalCatalogAnime reutiliza resolveAliasChainTarget quando lookupId === rawId", async () => {
    let aliasChainOldIdQueries = 0;
    let aliasTableQueries = 0;
    const countQuery = (text: string) => {
      if (text.includes('FROM "catalog_anime_id_alias"')) {
        aliasTableQueries += 1;
        if (text.includes('WHERE "old_id" =')) {
          aliasChainOldIdQueries += 1;
        }
      }
    };
    const trackedSql = Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        countQuery(strings.join(" "));
        return sql(strings, ...values);
      },
      {
        query: <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
          countQuery(text);
          return sql.query<T>(text, params);
        },
      },
    ) as Sql;

    const res = await findCanonicalCatalogAnime(trackedSql, {
      id: String(APOTHECARY_ANILIST_ID),
      anilistId: APOTHECARY_ANILIST_ID,
    });
    assert.equal(res.canonicalId, APOTHECARY_CANONICAL_ID);
    assert.equal(res.ambiguous, false);
    assert.equal(aliasChainOldIdQueries, 1);
    assert.equal(aliasTableQueries, 3);

    aliasChainOldIdQueries = 0;
    aliasTableQueries = 0;
    const aliasRes = await findCanonicalCatalogAnime(trackedSql, {
      id: APOTHECARY_ALIAS_OLD_ID,
    });
    assert.equal(aliasRes.canonicalId, APOTHECARY_CANONICAL_ID);
    assert.equal(aliasRes.matchedBy, "alias");
  });
});

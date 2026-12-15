import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  mergeDetail,
  overlayList,
  overlaySeasonList,
  resolveAdminAnimeWithRemote,
  shouldPreferRemoteMedia,
} from "./overlay.ts";
import { getRecentEpisodesSection } from "./published-episodes.ts";
import { overlaySlim, useHikariStore } from "./store.ts";
import {
  animeToLocal,
  localToAnime,
  type Anime,
  type LocalAnime,
  type SlimAnime,
} from "./types.ts";

function makeSlim(id: string, overrides: Partial<SlimAnime> = {}): SlimAnime {
  const numeric = Number(id);
  return {
    id,
    anilistId: Number.isFinite(numeric) && numeric > 0 ? numeric : undefined,
    titles: {
      romaji: `Anime ${id}`,
      english: `Anime ${id}`,
      native: `アニメ ${id}`,
    },
    cover: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/${id}-official.jpg`,
    banner: `https://s4.anilist.co/file/anilistcdn/media/anime/banner/${id}-official.jpg`,
    synopsis: `Sinopse oficial ${id}`,
    score: 86,
    genres: ["Drama", "Mystery"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 24,
    season: "SPRING",
    year: 2025,
    trailerId: null,
    source: "anilist",
    countryOfOrigin: "JP",
    hasEpisode: false,
    ...overrides,
  };
}

function makeFullAnime(id: string, overrides: Partial<Anime> = {}): Anime {
  const slim = makeSlim(id, overrides);
  return {
    ...slim,
    studios: ["TOHO animation STUDIO", "OLM"],
    recommendations: [],
    seasons: [],
    ...overrides,
  };
}

function makeLocal(id: string, overrides: Partial<LocalAnime> = {}): LocalAnime {
  return {
    id,
    titleRomaji: `Local ${id}`,
    titleEnglish: `Local ${id}`,
    titleNative: `ローカル ${id}`,
    cover: `https://draft.example.com/${id}-cover.jpg`,
    banner: `https://draft.example.com/${id}-banner.jpg`,
    synopsis: `Sinopse local ${id}`,
    score: 84,
    genres: ["Drama"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 24,
    season: "SPRING",
    year: 2025,
    trailerId: null,
    hidden: false,
    seasons: [],
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

afterEach(() => {
  useHikariStore.setState({ animes: [] });
});

describe("Temporada, ID canônico e precedência de mídia (overlaySlim / overlaySeasonList)", () => {
  it("1. ID canônico remoto é preservado na correspondência por AniList ID", () => {
    const remote = makeSlim("151807", {
      anilistId: 151807,
      titles: {
        romaji: "Kusuriya no Hitorigoto",
        english: "The Apothecary Diaries",
        native: "薬屋のひとりごと",
      },
      cover: "https://s4.anilist.co/official-apothecary-cover.jpg",
      banner: "https://s4.anilist.co/official-apothecary-banner.jpg",
    });

    const local = makeLocal("local-apothecary-1", {
      anilistId: 151807,
      titleRomaji: "Kusuriya no Hitorigoto",
      titleEnglish: "The Apothecary Diaries",
    });

    const result = overlaySlim([remote], [local], localToAnime);
    assert.equal(result.length, 1);
    assert.equal(result[0]?.id, "151807");
    assert.equal(result[0]?.anilistId, 151807);
  });

  it('2. Registro local "local-..." com AniList ID correspondente não substitui ID canônico remoto', () => {
    const remote = makeSlim("182001", { anilistId: 182001 });
    const local = makeLocal("local-draft-182001", {
      anilistId: 182001,
      synopsis: "Sinopse editada pelo admin",
      hasEpisode: true,
      seasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-1",
              number: 1,
              title: "Episódio 1",
              videoUrl: "https://cdn.example.com/ep1.m3u8",
              published: true,
            },
          ],
        },
      ],
    });

    const [item] = overlaySlim([remote], [local], localToAnime);
    assert.equal(item?.id, "182001");
    assert.equal(item?.synopsis, "Sinopse editada pelo admin");
    assert.equal(item?.hasEpisode, true);
  });

  it('3. Registro "temp-..." não substitui ID canônico remoto', () => {
    const remote = makeSlim("182002", { anilistId: 182002 });
    const local = makeLocal("temp-import-182002", {
      anilistId: 182002,
      synopsis: "Sinopse temporária legítima",
    });

    const [item] = overlaySlim([remote], [local], localToAnime);
    assert.equal(item?.id, "182002");
    assert.equal(item?.synopsis, "Sinopse temporária legítima");
  });

  it("4. Banner oficial remoto prevalece quando bannerExplicitlyEdited está ausente ou false", () => {
    const remote = makeSlim("182003", {
      anilistId: 182003,
      banner: "https://s4.anilist.co/official-182003-banner.jpg",
    });

    const withoutFlag = makeLocal("local-182003-a", {
      anilistId: 182003,
      banner: "https://draft.example.com/inherited-banner.jpg",
      updatedAt: 9999999999999,
      syncedAt: 1,
    });
    const withFalseFlag = makeLocal("local-182003-b", {
      anilistId: 182003,
      banner: "https://draft.example.com/inherited-banner-b.jpg",
      bannerExplicitlyEdited: false,
      updatedAt: 9999999999999,
    });

    const [resA] = overlaySlim([remote], [withoutFlag], localToAnime);
    const [resB] = overlaySlim([remote], [withFalseFlag], localToAnime);

    assert.equal(resA?.banner, "https://s4.anilist.co/official-182003-banner.jpg");
    assert.equal(resB?.banner, "https://s4.anilist.co/official-182003-banner.jpg");
  });

  it("5. Banner administrativo personalizado prevalece quando bannerExplicitlyEdited === true", () => {
    const remote = makeSlim("182004", {
      anilistId: 182004,
      cover: "https://s4.anilist.co/official-182004-cover.jpg",
      banner: "https://s4.anilist.co/official-182004-banner.jpg",
    });
    const local = makeLocal("local-182004", {
      anilistId: 182004,
      cover: "https://draft.example.com/old-draft-cover.jpg",
      banner: "https://cdn.hikari.test/admin-custom-banner.jpg",
      coverExplicitlyEdited: false,
      bannerExplicitlyEdited: true,
    });

    const [item] = overlaySlim([remote], [local], localToAnime);
    assert.equal(item?.id, "182004");
    assert.equal(item?.banner, "https://cdn.hikari.test/admin-custom-banner.jpg");
    assert.equal(item?.cover, "https://s4.anilist.co/official-182004-cover.jpg");
  });

  it("6. Capa oficial remota prevalece quando coverExplicitlyEdited está ausente ou false", () => {
    const remote = makeSlim("182005", {
      anilistId: 182005,
      cover: "https://s4.anilist.co/official-182005-cover.jpg",
    });

    const withoutFlag = makeLocal("182005", {
      anilistId: 182005,
      cover: "https://draft.example.com/inherited-cover.jpg",
      updatedAt: 9999999999999,
    });
    const withFalseFlag = makeLocal("182005", {
      anilistId: 182005,
      cover: "https://draft.example.com/inherited-cover.jpg",
      coverExplicitlyEdited: false,
      updatedAt: 9999999999999,
    });

    const [resA] = overlaySlim([remote], [withoutFlag], localToAnime);
    const [resB] = overlaySlim([remote], [withFalseFlag], localToAnime);

    assert.equal(resA?.cover, "https://s4.anilist.co/official-182005-cover.jpg");
    assert.equal(resB?.cover, "https://s4.anilist.co/official-182005-cover.jpg");
  });

  it("7. Capa administrativa personalizada prevalece quando coverExplicitlyEdited === true", () => {
    const remote = makeSlim("182006", {
      anilistId: 182006,
      cover: "https://s4.anilist.co/official-182006-cover.jpg",
      banner: "https://s4.anilist.co/official-182006-banner.jpg",
    });
    const local = makeLocal("local-182006", {
      anilistId: 182006,
      cover: "https://cdn.hikari.test/admin-custom-cover.jpg",
      banner: "https://draft.example.com/old-draft-banner.jpg",
      coverExplicitlyEdited: true,
      bannerExplicitlyEdited: false,
    });

    const [item] = overlaySlim([remote], [local], localToAnime);
    assert.equal(item?.id, "182006");
    assert.equal(item?.cover, "https://cdn.hikari.test/admin-custom-cover.jpg");
    assert.equal(item?.banner, "https://s4.anilist.co/official-182006-banner.jpg");
  });

  it("8. Registro antigo sem flags prioriza mídia oficial na exibição sem apagar nem mutar a mídia local", () => {
    const legacyLocal = makeLocal("local-legacy-1", {
      anilistId: 182007,
      cover: "https://legacy.example.com/stored-cover.jpg",
      banner: "https://legacy.example.com/stored-banner.jpg",
      updatedAt: 1750000000000,
      syncedAt: 1700000000000,
    });
    // Garantir ausência explícita das flags
    delete legacyLocal.coverExplicitlyEdited;
    delete legacyLocal.bannerExplicitlyEdited;

    const remote = makeSlim("182007", {
      anilistId: 182007,
      cover: "https://s4.anilist.co/official-182007-cover.jpg",
      banner: "https://s4.anilist.co/official-182007-banner.jpg",
    });

    const snapshotBefore = structuredClone(legacyLocal);
    const seasonResult = overlaySeasonList([remote], [legacyLocal], "SPRING", 2025);

    assert.equal(seasonResult.length, 1);
    assert.equal(seasonResult[0]?.id, "182007");
    assert.equal(seasonResult[0]?.cover, "https://s4.anilist.co/official-182007-cover.jpg");
    assert.equal(seasonResult[0]?.banner, "https://s4.anilist.co/official-182007-banner.jpg");

    // Registro local original não foi apagado nem modificado
    assert.deepEqual(legacyLocal, snapshotBefore);
    assert.equal(legacyLocal.cover, "https://legacy.example.com/stored-cover.jpg");
    assert.equal(legacyLocal.banner, "https://legacy.example.com/stored-banner.jpg");
  });

  it("9. Alteração de episódio, título ou outros campos não ativa bannerExplicitlyEdited nem coverExplicitlyEdited", () => {
    const imported = animeToLocal(
      makeFullAnime("182008", {
        anilistId: 182008,
        cover: "https://s4.anilist.co/official-182008-cover.jpg",
        banner: "https://s4.anilist.co/official-182008-banner.jpg",
      }),
    );
    assert.equal(imported.coverExplicitlyEdited, false);
    assert.equal(imported.bannerExplicitlyEdited, false);

    useHikariStore.getState().upsertAnime(imported);

    // Edita apenas título e episódios, sem alterar cover/banner
    const current = useHikariStore.getState().animes.find((a) => a.id === "182008")!;
    useHikariStore.getState().upsertAnime({
      ...current,
      titleRomaji: "Título Ajustado Manualmente",
      seasons: [
        {
          id: "s1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep1",
              number: 1,
              title: "Ep 1",
              videoUrl: "https://cdn.example.com/1.m3u8",
              published: true,
            },
          ],
        },
      ],
      updatedAt: Date.now(),
    });

    const afterEpisodeEdit = useHikariStore
      .getState()
      .animes.find((a) => a.id === "182008")!;
    assert.equal(afterEpisodeEdit.coverExplicitlyEdited, false);
    assert.equal(afterEpisodeEdit.bannerExplicitlyEdited, false);
    assert.equal(afterEpisodeEdit.titleRomaji, "Título Ajustado Manualmente");

    // Mesmo se uma atualização posterior omitir as flags, as flags existentes (true ou false) são preservadas
    const withExplicitBanner: LocalAnime = {
      ...afterEpisodeEdit,
      banner: "https://cdn.hikari.test/reconfirmed-banner.jpg",
      bannerExplicitlyEdited: true,
    };
    useHikariStore.getState().upsertAnime(withExplicitBanner);

    const updateWithoutFlags = {
      ...withExplicitBanner,
      synopsis: "Nova sinopse",
    };
    delete updateWithoutFlags.coverExplicitlyEdited;
    delete updateWithoutFlags.bannerExplicitlyEdited;
    useHikariStore.getState().upsertAnime(updateWithoutFlags);

    const finalStored = useHikariStore
      .getState()
      .animes.find((a) => a.id === "182008")!;
    assert.equal(finalStored.coverExplicitlyEdited, false);
    assert.equal(finalStored.bannerExplicitlyEdited, true);
    assert.equal(finalStored.banner, "https://cdn.hikari.test/reconfirmed-banner.jpg");
  });

  it("10. Fallback preserva mídia local quando não houver mídia oficial remota disponível", () => {
    const remoteNoMedia = makeSlim("182009", {
      anilistId: 182009,
      cover: "",
      banner: "",
    });
    const localWithDraftMedia = makeLocal("local-182009", {
      anilistId: 182009,
      cover: "https://draft.example.com/fallback-cover.jpg",
      banner: "https://draft.example.com/fallback-banner.jpg",
      coverExplicitlyEdited: false,
      bannerExplicitlyEdited: false,
    });

    const [item] = overlaySlim([remoteNoMedia], [localWithDraftMedia], localToAnime);
    assert.equal(item?.id, "182009");
    assert.equal(item?.cover, "https://draft.example.com/fallback-cover.jpg");
    assert.equal(item?.banner, "https://draft.example.com/fallback-banner.jpg");
  });

  it('11. Mesma proteção funciona na Home ("Animes da Temporada") e em "/browse/season"', () => {
    const remoteSeason: SlimAnime[] = [
      makeSlim("182010", {
        anilistId: 182010,
        season: "SPRING",
        year: 2025,
        cover: "https://s4.anilist.co/official-182010-cover.jpg",
        banner: "https://s4.anilist.co/official-182010-banner.jpg",
      }),
      makeSlim("182011", {
        anilistId: 182011,
        season: "SPRING",
        year: 2025,
        cover: "https://s4.anilist.co/official-182011-cover.jpg",
        banner: "https://s4.anilist.co/official-182011-banner.jpg",
      }),
    ];

    const locals: LocalAnime[] = [
      makeLocal("local-182010", {
        anilistId: 182010,
        season: "SPRING",
        year: 2025,
        cover: "https://draft.example.com/182010-draft-cover.jpg",
        banner: "https://draft.example.com/182010-draft-banner.jpg",
      }),
      makeLocal("temp-182011", {
        anilistId: 182011,
        season: "SPRING",
        year: 2025,
        cover: "https://cdn.hikari.test/182011-admin-cover.jpg",
        banner: "https://cdn.hikari.test/182011-admin-banner.jpg",
        coverExplicitlyEdited: true,
        bannerExplicitlyEdited: true,
      }),
    ];

    // Home utiliza slice(0, 18) sobre overlaySeasonList; /browse/season utiliza overlaySeasonList diretamente
    const browseSeason = overlaySeasonList(remoteSeason, locals, "SPRING", 2025);
    const homeSeason = browseSeason.slice(0, 18);

    for (const list of [homeSeason, browseSeason]) {
      assert.deepEqual(
        list.map((i) => i.id),
        ["182010", "182011"],
      );
      assert.equal(list[0]?.cover, "https://s4.anilist.co/official-182010-cover.jpg");
      assert.equal(list[0]?.banner, "https://s4.anilist.co/official-182010-banner.jpg");
      assert.equal(list[1]?.cover, "https://cdn.hikari.test/182011-admin-cover.jpg");
      assert.equal(list[1]?.banner, "https://cdn.hikari.test/182011-admin-banner.jpg");
    }
  });

  it("12. overlaySeasonList não duplica cards quando existem rascunho local e entrada canônica com mesmo AniList ID", () => {
    const remote = makeSlim("182012", {
      anilistId: 182012,
      season: "SPRING",
      year: 2025,
      cover: "https://s4.anilist.co/official-182012-cover.jpg",
      banner: "https://s4.anilist.co/official-182012-banner.jpg",
    });
    const canonicalLocal = makeLocal("182012", {
      anilistId: 182012,
      season: "SPRING",
      year: 2025,
      cover: "https://draft.example.com/182012-old-cover.jpg",
      banner: "https://draft.example.com/182012-old-banner.jpg",
    });
    const staleDraftLocal = makeLocal("local-stale-182012", {
      anilistId: 182012,
      season: "SPRING",
      year: 2025,
      cover: "https://draft.example.com/stale-cover.jpg",
      banner: "https://draft.example.com/stale-banner.jpg",
    });

    const result = overlaySeasonList(
      [remote],
      [canonicalLocal, staleDraftLocal],
      "SPRING",
      2025,
    );

    assert.equal(result.length, 1);
    assert.equal(result[0]?.id, "182012");
    assert.equal(result[0]?.cover, "https://s4.anilist.co/official-182012-cover.jpg");
    assert.equal(result[0]?.banner, "https://s4.anilist.co/official-182012-banner.jpg");
  });

  it("13. Sem regressão em /anime/$id (mergeDetail), Pesquisa (overlayList) e Episódios Recentes", () => {
    const remoteDetail = makeFullAnime("182013", {
      anilistId: 182013,
      cover: "https://s4.anilist.co/official-182013-cover.jpg",
      banner: "https://s4.anilist.co/official-182013-banner.jpg",
    });
    const localWithEp = makeLocal("local-182013", {
      anilistId: 182013,
      titleRomaji: "Anime Pesquisa 182013",
      cover: "https://cdn.hikari.test/182013-custom-cover.jpg",
      coverExplicitlyEdited: true,
      bannerExplicitlyEdited: false,
      seasons: [
        {
          id: "s1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep1",
              number: 1,
              title: "Episódio 1",
              videoUrl: "https://cdn.example.com/182013-ep1.m3u8",
              published: true,
              publishedAt: 1750000000000,
            },
          ],
        },
      ],
    });

    const searchList = overlayList(
      [
        makeSlim("182013", {
          anilistId: 182013,
          cover: "https://s4.anilist.co/official-182013-cover.jpg",
          banner: "https://s4.anilist.co/official-182013-banner.jpg",
        }),
      ],
      [localWithEp],
    );
    assert.equal(searchList.length, 1);
    assert.equal(searchList[0]?.id, "182013");
    assert.equal(searchList[0]?.cover, "https://cdn.hikari.test/182013-custom-cover.jpg");
    assert.equal(searchList[0]?.banner, "https://s4.anilist.co/official-182013-banner.jpg");

    const detail = mergeDetail(remoteDetail, "182013", [localWithEp]);
    assert.ok(detail);
    assert.equal(detail.id, "182013");
    assert.equal(detail.seasons[0]?.episodes.length, 1);

    const recentEps = getRecentEpisodesSection([localWithEp]);
    assert.equal(recentEps.length, 1);
    assert.equal(recentEps[0]?.episodeId, "ep1");
  });

  it("14. Persistência das flags no store/serialização e reconciliação administrativa sem heurísticas de data", () => {
    const initial = makeLocal("182014", {
      anilistId: 182014,
      cover: "https://cdn.hikari.test/admin-cover-182014.jpg",
      banner: "https://cdn.hikari.test/admin-banner-182014.jpg",
      coverExplicitlyEdited: true,
      bannerExplicitlyEdited: true,
      updatedAt: 1700000000000,
      syncedAt: 1700000000000,
    });

    useHikariStore.getState().upsertAnimesBatch([initial]);

    // Simula round-trip de persistência JSON (IndexedDB / fallback localStorage)
    const persistedJson = JSON.stringify(useHikariStore.getState().animes);
    const rehydrated = JSON.parse(persistedJson) as LocalAnime[];
    assert.equal(rehydrated[0]?.coverExplicitlyEdited, true);
    assert.equal(rehydrated[0]?.bannerExplicitlyEdited, true);

    // Reconciliação no editor (resolveAdminAnimeWithRemote) respeita flags mesmo quando catalogUpdatedAt é maior
    const remoteNewer = makeFullAnime("182014", {
      anilistId: 182014,
      cover: "https://s4.anilist.co/official-182014-cover.jpg",
      banner: "https://s4.anilist.co/official-182014-banner.jpg",
      catalogUpdatedAt: 1999999999999,
    });
    assert.equal(
      shouldPreferRemoteMedia(
        rehydrated[0]!.banner,
        remoteNewer.banner,
        rehydrated[0]!,
        remoteNewer.catalogUpdatedAt,
        rehydrated[0]!.bannerExplicitlyEdited,
      ),
      false,
    );

    const reconciled = resolveAdminAnimeWithRemote(rehydrated[0], remoteNewer);
    assert.equal(reconciled?.cover, "https://cdn.hikari.test/admin-cover-182014.jpg");
    assert.equal(reconciled?.banner, "https://cdn.hikari.test/admin-banner-182014.jpg");
    assert.equal(reconciled?.coverExplicitlyEdited, true);
    assert.equal(reconciled?.bannerExplicitlyEdited, true);

    // animeToLocal numa nova sincronização remota não perde as flags nem imagens explícitas
    const syncedLocal = animeToLocal(remoteNewer, rehydrated[0]);
    assert.equal(syncedLocal.coverExplicitlyEdited, true);
    assert.equal(syncedLocal.bannerExplicitlyEdited, true);
    assert.equal(syncedLocal.cover, "https://cdn.hikari.test/admin-cover-182014.jpg");
    assert.equal(syncedLocal.banner, "https://cdn.hikari.test/admin-banner-182014.jpg");
  });
});

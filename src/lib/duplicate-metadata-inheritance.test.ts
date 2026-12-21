import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createClient } from "@libsql/client";
import type { Client } from "@libsql/client/web";
import {
  mergeCharacterListsPreservingOwn,
  mergeInheritedAnimeMetadata,
  resolveDuplicateOfInheritance,
  stripDubbedTitleSuffix,
} from "./duplicate-metadata-inheritance";
import {
  mergeCreditsIntoAnime,
  resolveSafeCreditsDetailAliasIds,
} from "./api";
import { buildLocalAnimeFromDb } from "./catalog-server-overlay.server";
import { executeAdminUpsertCatalogAnime } from "./catalog-admin-ops.server";
import { invalidateCatalogEpisodesCacheAsync } from "./catalog-episodes.server";
import { buildTursoLocalAnimeById } from "./turso-catalog-read.server";
import { ensureTursoCatalogSchema } from "./turso-schema.server";
import { mergeDetail } from "./overlay";
import { getSql } from "./db";
import type { Anime, LocalAnime } from "./types";

function makeFullSubbedAnime(id = "195604", overrides: Partial<Anime> = {}): Anime {
  return {
    id,
    anilistId: 195604,
    malId: 61517,
    kitsuId: 49901,
    titles: {
      romaji: "Black Clover 2",
      english: "Black Clover Season 2",
      native: "ブラッククローバー 2nd Season",
    },
    cover: "https://cdn.example.com/bc2-cover.jpg",
    banner: "https://cdn.example.com/bc2-banner.jpg",
    resolvedMobileBanner: {
      url: "https://cdn.example.com/bc2-mobile-banner.jpg",
      source: "jikan-season",
      isAlternative: true,
      initialObjectPosition: "50% 25%",
    },
    synopsis: "Sinopse original completa do Black Clover 2.",
    score: 86,
    popularity: 120000,
    trending: 450,
    favourites: 8900,
    genres: ["Action", "Adventure", "Fantasy"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: "FALL",
    year: 2026,
    trailerId: "abcXYZ123",
    color: "#1e293b",
    isAdult: false,
    countryOfOrigin: "JP",
    duration: 24,
    originSource: "MANGA",
    rating: "PG-13 - Teens 13 or older",
    broadcast: "Tuesdays at 18:25 (JST)",
    startDate: { year: 2026, month: 10, day: 1 },
    endDate: { year: 2026, month: 12, day: 24 },
    tags: ["Magic", "Shounen"],
    synonyms: ["Burakku Kuroba 2"],
    customSynonyms: ["BC2"],
    images: ["https://cdn.example.com/bc2-gal-1.jpg", "https://cdn.example.com/bc2-gal-2.jpg"],
    relations: [
      {
        id: "21234",
        relationType: "PREQUEL",
        title: "Black Clover",
        format: "TV",
        status: "FINISHED",
        episodesCount: 170,
        year: 2017,
        cover: "https://cdn.example.com/bc1-cover.jpg",
      },
    ],
    recommendations: [
      {
        id: "101",
        titles: { romaji: "Naruto", english: "Naruto", native: "ナルト" },
        cover: "https://cdn.example.com/naruto.jpg",
        banner: "https://cdn.example.com/naruto-banner.jpg",
        synopsis: "Naruto",
        genres: ["Action"],
        status: "FINISHED",
        season: "FALL",
        trailerId: null,
        score: 81,
        year: 2002,
        episodesCount: 220,
        format: "TV",
      },
    ],
    seasonNavigation: {
      previous: { id: "21234", title: "Black Clover" },
      items: [
        { id: "21234", title: "Black Clover" },
        { id, title: "Black Clover 2" },
      ],
    },
    studios: ["Studio Pierrot"],
    producers: ["TV Tokyo", "Shueisha"],
    licensors: ["Crunchyroll"],
    characters: [
      {
        id: 5001,
        name: { full: "Asta", native: "アスタ" },
        role: "MAIN",
        image: "https://cdn.example.com/asta.jpg",
        voiceActors: [
          {
            id: 7001,
            name: { full: "Gakuto Kajiwara", native: "梶原岳人" },
            language: "Japanese",
            image: "https://cdn.example.com/kajiwara.jpg",
          },
        ],
      },
      {
        id: 5002,
        name: { full: "Yuno", native: "ユノ" },
        role: "MAIN",
        image: "https://cdn.example.com/yuno.jpg",
        voiceActors: [
          {
            id: 7002,
            name: { full: "Nobunaga Shimazaki", native: "島崎信長" },
            language: "Japanese",
            image: "https://cdn.example.com/shimazaki.jpg",
          },
        ],
      },
    ],
    staff: [
      {
        id: 9001,
        name: "Ayataka Tanemura",
        role: "Director",
      },
    ],
    streamingEpisodes: [],
    seasons: [
      {
        id: `s1-${id}`,
        number: 1,
        title: "Temporada 1",
        episodes: Array.from({ length: 12 }, (_, idx) => ({
          id: `ep-sub-${id}-${idx + 1}`,
          number: idx + 1,
          title: `Episódio Sub ${idx + 1}`,
          thumbnail: `https://cdn.example.com/sub-thumb-${idx + 1}.jpg`,
          hikariPlayerEpisodeId: `hp-sub-${idx + 1}`,
          audio: "sub" as const,
          published: true,
        })),
      },
    ],
    ...overrides,
  };
}

function makeMinimalDubbedAnime(
  id: string,
  duplicateOfId: string,
  overrides: Partial<Anime> = {},
): Anime {
  return {
    id,
    duplicateOfId,
    isDubbed: true,
    titles: {
      romaji: "Black Clover 2 Dublado",
      english: "Black Clover Season 2 Dublado",
      native: "ブラッククローバー 2nd Season",
    },
    cover: "https://cdn.example.com/bc2-cover.jpg",
    banner: "",
    synopsis: "Sinopse original completa do Black Clover 2.",
    score: null,
    genres: [],
    format: "",
    status: "",
    episodesCount: 9,
    season: null,
    year: null,
    trailerId: null,
    color: null,
    countryOfOrigin: "JP",
    studios: [],
    characters: [],
    staff: [],
    streamingEpisodes: [],
    recommendations: [],
    seasons: [
      {
        id: `s1-${id}`,
        number: 1,
        title: "Temporada 1",
        episodes: Array.from({ length: 9 }, (_, idx) => ({
          id: `ep-dub-${id}-${idx + 1}`,
          number: idx + 1,
          title: `Episódio Dublado ${idx + 1}`,
          thumbnail: `https://cdn.example.com/dub-thumb-${idx + 1}.jpg`,
          hikariPlayerEpisodeId: `hp-dub-bc2-${idx + 1}`,
          audio: "dub" as const,
          published: idx < 8,
        })),
      },
    ],
    ...overrides,
  };
}

async function cleanupDbAnime(animeId: string): Promise<void> {
  const sql = await getSql();
  await sql`DELETE FROM catalog_episode WHERE "animeId" = ${animeId}`;
  await sql`DELETE FROM catalog_season WHERE "animeId" = ${animeId}`;
  await sql`DELETE FROM catalog_anime WHERE id = ${animeId}`;
  await invalidateCatalogEpisodesCacheAsync(animeId);
}

describe("duplicateOfId read-only metadata inheritance", () => {
  const createdIds = new Set<string>();

  after(async () => {
    for (const id of createdIds) {
      await cleanupDbAnime(id);
    }
  });

  it("1. Herda todos os metadados ausentes no PostgreSQL sem copiar IDs UNIQUE nem tocar episódios", async () => {
    const suffix = Date.now().toString(36);
    const subId = `195604${Math.floor(Math.random() * 90) + 10}`;
    const dubId = `local-dub-inh-${suffix}`;
    createdIds.add(subId);
    createdIds.add(dubId);

    const subAnilist = 995600 + Math.floor(Math.random() * 300);
    const subMal = 885600 + Math.floor(Math.random() * 300);

    const subUpsert = await executeAdminUpsertCatalogAnime({
      id: subId,
      title: "Black Clover 2",
      titleRomaji: "Black Clover 2",
      titleEnglish: "Black Clover Season 2",
      titleNative: "ブラッククローバー 2nd Season",
      anilistId: subAnilist,
      malId: subMal,
      cover: "https://cdn.example.com/bc2-sub-cover.jpg",
      banner: "https://cdn.example.com/bc2-sub-banner.jpg",
      coverExplicitlyEdited: true,
      bannerExplicitlyEdited: true,
      synopsis: "Sinopse original completa do Black Clover 2.",
      genres: ["Action", "Fantasy"],
      format: "TV",
      status: "RELEASING",
      year: 2026,
      season: "FALL",
      score: 86,
      trailerId: "abcXYZ123",
      seasons: [
        {
          number: 1,
          title: "Temporada 1",
          position: 0,
        },
      ],
    });
    assert.equal(subUpsert.animeId, subId);

    const dubUpsert = await executeAdminUpsertCatalogAnime({
      id: dubId,
      title: "Black Clover 2 Dublado",
      titleRomaji: "Black Clover 2 Dublado",
      titleEnglish: "Black Clover Season 2 Dublado",
      titleNative: "ブラッククローバー 2nd Season",
      duplicateOfId: subId,
      cover: "https://cdn.example.com/bc2-sub-cover.jpg",
      banner: "",
      synopsis: "Sinopse original completa do Black Clover 2.",
      genres: [],
      format: "",
      status: null,
      seasons: [
        {
          number: 1,
          title: "Temporada 1",
          position: 0,
        },
      ],
    });
    assert.equal(dubUpsert.animeId, dubId);

    const sql = await getSql();
    for (let idx = 0; idx < 12; idx++) {
      await sql`
        INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "thumbnail", "hikari_player_episode_id", "audio", "published")
        VALUES (
          ${`ep-sub-${subId}-${idx + 1}`},
          ${subId},
          1,
          ${idx + 1},
          ${`Episódio Sub ${idx + 1}`},
          ${`https://cdn.example.com/sub-${idx + 1}.jpg`},
          ${`hp-sub-${subId}-${idx + 1}`},
          'sub',
          true
        )
      `;
    }
    for (let idx = 0; idx < 9; idx++) {
      await sql`
        INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "thumbnail", "hikari_player_episode_id", "audio", "published")
        VALUES (
          ${`ep-dub-${dubId}-${idx + 1}`},
          ${dubId},
          1,
          ${idx + 1},
          ${`Episódio Dub ${idx + 1}`},
          ${`https://cdn.example.com/dub-${idx + 1}.jpg`},
          ${`hp-dub-${dubId}-${idx + 1}`},
          'dub',
          ${idx < 8}
        )
      `;
    }

    const loadedDbOnly = await buildLocalAnimeFromDb(dubId, {
      includeBlocked: true,
      resolveExternalSource: null,
    });
    assert.ok(loadedDbOnly, "Deveria carregar o anime dublado via PG");
    assert.equal(loadedDbOnly.banner, "https://cdn.example.com/bc2-sub-banner.jpg");
    assert.equal(loadedDbOnly.score, 86);
    assert.equal(loadedDbOnly.year, 2026);
    assert.equal(loadedDbOnly.season, "FALL");
    assert.equal(loadedDbOnly.format, "TV");
    assert.equal(loadedDbOnly.status, "RELEASING");
    assert.equal(loadedDbOnly.trailerId, "abcXYZ123");
    assert.deepEqual(loadedDbOnly.genres, ["Action", "Fantasy"]);
    assert.equal(loadedDbOnly.anilistId, undefined);
    assert.equal(loadedDbOnly.malId, undefined);
    assert.deepEqual(loadedDbOnly.sourceExternalIds, {
      anilistId: subAnilist,
      malId: subMal,
    });

    const loaded = await buildLocalAnimeFromDb(dubId, {
      includeBlocked: true,
      resolveExternalSource: async (extId) =>
        extId === String(subAnilist)
          ? makeFullSubbedAnime(extId, { anilistId: subAnilist, malId: subMal })
          : null,
    });
    assert.ok(loaded);
    assert.equal(loaded.banner, "https://cdn.example.com/bc2-sub-banner.jpg");
    assert.equal(loaded.duration, 24);
    assert.equal(loaded.originSource, "MANGA");
    assert.equal(loaded.rating, "PG-13 - Teens 13 or older");
    assert.equal(loaded.broadcast, "Tuesdays at 18:25 (JST)");
    assert.deepEqual(loaded.startDate, { year: 2026, month: 10, day: 1 });
    assert.deepEqual(loaded.endDate, { year: 2026, month: 12, day: 24 });
    assert.deepEqual(loaded.studios, ["Studio Pierrot"]);
    assert.deepEqual(loaded.producers, ["TV Tokyo", "Shueisha"]);
    assert.deepEqual(loaded.licensors, ["Crunchyroll"]);
    assert.deepEqual(loaded.tags, ["Magic", "Shounen"]);
    assert.deepEqual(loaded.synonyms, ["Burakku Kuroba 2"]);
    assert.deepEqual(loaded.images, [
      "https://cdn.example.com/bc2-gal-1.jpg",
      "https://cdn.example.com/bc2-gal-2.jpg",
    ]);
    assert.equal(loaded.relations?.length, 1);
    assert.equal(loaded.characters?.length, 2);
    assert.equal(loaded.characters?.[0]?.voiceActors?.[0]?.name.full, "Gakuto Kajiwara");
    assert.equal(loaded.staff?.length, 1);

    assert.equal(loaded.id, dubId);
    assert.equal(loaded.duplicateOfId, subId);
    assert.equal(loaded.anilistId, undefined);
    assert.equal(loaded.malId, undefined);
    assert.equal(loaded.kitsuId, undefined);

    assert.equal(loaded.seasons.length, 1);
    assert.equal(loaded.seasons[0].episodes.length, 8);
    assert.equal(loaded.seasons[0].episodes[7].id, `ep-dub-${dubId}-8`);
    assert.equal(loaded.seasons[0].episodes[7].hikariPlayerEpisodeId, `hp-dub-${dubId}-8`);
    assert.equal(loaded.seasons[0].episodes[7].audio, "dub");
    assert.equal(loaded.seasons[0].episodes[7].published, true);

    const rows = (await sql`
      SELECT "anilistId", "malId", banner FROM catalog_anime WHERE id = ${dubId} LIMIT 1
    `) as Array<{ anilistId: number | null; malId: number | null; banner: string | null }>;
    assert.equal(rows[0]?.anilistId ?? null, null);
    assert.equal(rows[0]?.malId ?? null, null);
    assert.equal(rows[0]?.banner ?? "", "");
    const ep9Rows = (await sql`
      SELECT id, audio, published, "hikari_player_episode_id" FROM "catalog_episode"
      WHERE "animeId" = ${dubId} AND number = 9 LIMIT 1
    `) as Array<{ id: string; audio: string; published: boolean; hikari_player_episode_id: string }>;
    assert.equal(ep9Rows[0]?.id, `ep-dub-${dubId}-9`);
    assert.equal(ep9Rows[0]?.published, false);
    assert.equal(ep9Rows[0]?.hikari_player_episode_id, `hp-dub-${dubId}-9`);
  });

  it("2. Completa via fallback externo em memória quando registro original do banco tem metadados básicos", async () => {
    const subAnime = makeFullSubbedAnime("local-sub-basic", {
      banner: "",
      score: null,
      genres: [],
      tags: [],
      images: [],
      relations: [],
      recommendations: [],
      studios: [],
      characters: [],
      staff: [],
      anilistId: 195604,
      malId: 61517,
    });
    const externalFull = makeFullSubbedAnime("195604");
    const dubAnime = makeMinimalDubbedAnime("local-dub-ext", "local-sub-basic");

    const resolved = await resolveDuplicateOfInheritance(dubAnime, {
      readLocalById: async (lookupId) => (lookupId === "local-sub-basic" ? subAnime : null),
      resolveExternalById: async (externalId) =>
        externalId === "195604" ? externalFull : null,
    });

    assert.equal(resolved.banner, "https://cdn.example.com/bc2-banner.jpg");
    assert.equal(resolved.resolvedMobileBanner?.url, "https://cdn.example.com/bc2-mobile-banner.jpg");
    assert.equal(resolved.score, 86);
    assert.equal(resolved.year, 2026);
    assert.equal(resolved.season, "FALL");
    assert.deepEqual(resolved.genres, ["Action", "Adventure", "Fantasy"]);
    assert.deepEqual(resolved.studios, ["Studio Pierrot"]);
    assert.equal(resolved.characters?.length, 2);
    assert.equal(resolved.recommendations?.length, 1);
    assert.equal(resolved.seasonNavigation?.previous?.id, "21234");
    assert.equal(resolved.anilistId, undefined);
    assert.equal(resolved.malId, undefined);
    assert.deepEqual(resolved.sourceExternalIds, {
      anilistId: 195604,
      malId: 61517,
      kitsuId: 49901,
    });
    assert.equal(resolved.seasons[0].episodes.length, 9);
  });

  it("3. Preserva campos próprios da versão Dublada e dubladores PT-BR mesclando dubladores japoneses", () => {
    const subAnime = makeFullSubbedAnime("195604");
    const dubAnime = makeMinimalDubbedAnime("local-dub-own", "195604", {
      banner: "https://cdn.example.com/custom-dub-banner.jpg",
      resolvedMobileBanner: {
        url: "https://cdn.example.com/custom-dub-mobile.jpg",
        source: "custom",
        isAlternative: true,
        initialObjectPosition: "50% 40%",
      },
      synopsis: "Sinopse customizada exclusiva da versão dublada.",
      score: 91,
      genres: ["Ação", "Fantasia Dublada"],
      characters: [
        {
          id: 5001,
          name: { full: "Asta" },
          role: "MAIN",
          voiceActors: [
            {
              id: 88001,
              name: { full: "Yan Gesteira" },
              language: "Portuguese (Brazil)",
              image: "https://cdn.example.com/yan.jpg",
            },
          ],
        },
      ],
    });

    const merged = mergeInheritedAnimeMetadata(dubAnime, subAnime);

    assert.equal(merged.titles.romaji, "Black Clover 2 Dublado");
    assert.equal(merged.banner, "https://cdn.example.com/custom-dub-banner.jpg");
    assert.equal(merged.resolvedMobileBanner?.url, "https://cdn.example.com/custom-dub-mobile.jpg");
    assert.equal(merged.synopsis, "Sinopse customizada exclusiva da versão dublada.");
    assert.equal(merged.score, 91);
    assert.deepEqual(merged.genres, ["Ação", "Fantasia Dublada"]);

    assert.equal(merged.characters?.length, 2);
    const astaVas = merged.characters?.[0]?.voiceActors ?? [];
    assert.equal(astaVas.length, 2);
    assert.equal(astaVas[0].name.full, "Yan Gesteira");
    assert.equal(astaVas[1].name.full, "Gakuto Kajiwara");
    assert.equal(merged.characters?.[1]?.name.full, "Yuno");
  });

  it("4 & 5. Protege contra ciclo A -> B -> A e respeita profundidade máxima sem recursão infinita", async () => {
    const animeA = makeMinimalDubbedAnime("local-a", "local-b");
    const animeB = makeMinimalDubbedAnime("local-b", "local-a", {
      banner: "https://cdn.example.com/b-banner.jpg",
      score: 79,
    });

    let reads = 0;
    const resolvedA = await resolveDuplicateOfInheritance(animeA, {
      readLocalById: async (lookupId, visited) => {
        reads++;
        if (lookupId === "local-b" && !visited.has("local-b")) {
          return resolveDuplicateOfInheritance(animeB, {
            visitedDuplicateIds: visited,
            readLocalById: async (innerId, innerVisited) => {
              reads++;
              if (innerId === "local-a" && !innerVisited.has("local-a")) {
                return animeA;
              }
              return null;
            },
          });
        }
        return null;
      },
    });

    assert.equal(resolvedA.banner, "https://cdn.example.com/b-banner.jpg");
    assert.equal(resolvedA.score, 79);
    assert.ok(reads <= 3, `Leituras inesperadas em ciclo: ${reads}`);
  });

  it("6. Remove sufixos Dublado/Dublada/Dub somente para busca auxiliar em memória", () => {
    assert.equal(stripDubbedTitleSuffix("Black Clover 2 Dublado"), "Black Clover 2");
    assert.equal(stripDubbedTitleSuffix("Solo Leveling (Dublado)"), "Solo Leveling");
    assert.equal(stripDubbedTitleSuffix("Frieren - Dublada"), "Frieren");
    assert.equal(stripDubbedTitleSuffix("Naruto Shippuden Dub"), "Naruto Shippuden");
  });

  it("7. Preserva metadados herdados no mergeDetail do cliente mesmo com campos vazios no cache local", () => {
    const subLocal: LocalAnime = {
      id: "195604",
      titleRomaji: "Black Clover 2",
      titleEnglish: "Black Clover Season 2",
      titleNative: "ブラッククローバー 2nd Season",
      cover: "https://cdn.example.com/bc2-cover.jpg",
      banner: "https://cdn.example.com/bc2-banner.jpg",
      synopsis: "Sinopse original",
      genres: ["Action"],
      format: "TV",
      status: "RELEASING",
      year: 2026,
      season: "FALL",
      score: 86,
      episodesCount: 12,
      trailerId: null,
      hidden: false,
      studios: ["Studio Pierrot"],
      seasons: [],
      createdAt: 1,
      updatedAt: 1,
    };

    const dubLocal: LocalAnime = {
      id: "local-dub-client",
      duplicateOfId: "195604",
      titleRomaji: "Black Clover 2 Dublado",
      titleEnglish: "Black Clover Season 2 Dublado",
      titleNative: "ブラッククローバー 2nd Season",
      cover: "https://cdn.example.com/bc2-cover.jpg",
      banner: "",
      synopsis: "Sinopse original",
      genres: [],
      format: "",
      status: "",
      score: null,
      episodesCount: 9,
      year: null,
      season: null,
      trailerId: null,
      hidden: false,
      studios: [],
      characters: [],
      staff: [],
      recommendations: [],
      seasons: makeMinimalDubbedAnime("local-dub-client", "195604").seasons,
      createdAt: 2,
      updatedAt: 2,
    };

    const serverInheritedRemote = makeFullSubbedAnime("local-dub-client", {
      anilistId: undefined,
      malId: undefined,
      kitsuId: undefined,
      duplicateOfId: "195604",
      isDubbed: true,
      titles: {
        romaji: "Black Clover 2 Dublado",
        english: "Black Clover Season 2 Dublado",
        native: "ブラッククローバー 2nd Season",
      },
      sourceExternalIds: { anilistId: 195604, malId: 61517, kitsuId: 49901 },
      seasons: makeMinimalDubbedAnime("local-dub-client", "195604").seasons,
    });

    const merged = mergeDetail(
      serverInheritedRemote,
      "local-dub-client",
      [subLocal, dubLocal],
    );

    assert.ok(merged);
    assert.equal(merged.banner, "https://cdn.example.com/bc2-banner.jpg");
    assert.equal(merged.score, 86);
    assert.equal(merged.year, 2026);
    assert.equal(merged.season, "FALL");
    assert.equal(merged.format, "TV");
    assert.equal(merged.status, "RELEASING");
    assert.deepEqual(merged.genres, ["Action", "Adventure", "Fantasy"]);
    assert.deepEqual(merged.studios, ["Studio Pierrot"]);
    assert.equal(merged.characters?.length, 2);
    assert.equal(merged.staff?.length, 1);
    assert.equal(merged.recommendations?.length, 1);
    assert.equal(merged.anilistId, undefined);
    assert.equal(merged.malId, undefined);
    assert.equal(merged.kitsuId, undefined);
    assert.equal(merged.seasons[0].episodes.length, 9);
    assert.equal(merged.seasons[0].episodes[8].hikariPlayerEpisodeId, "hp-dub-bc2-9");

    const offlineMerged = mergeDetail(null, "local-dub-client", [subLocal, dubLocal]);
    assert.ok(offlineMerged);
    assert.equal(offlineMerged.banner, "https://cdn.example.com/bc2-banner.jpg");
    assert.equal(offlineMerged.score, 86);
    assert.deepEqual(offlineMerged.studios, ["Studio Pierrot"]);
  });

  it("8. Resolve herança equivalente no leitor do Turso preservando episódios dublados isolados", async () => {
    const client = createClient({ url: ":memory:" }) as unknown as Client;
    await ensureTursoCatalogSchema({ clientOverride: client });

    await client.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "malId", "kitsuId",
        "titleRomaji", "titleEnglish", "titleNative",
        "cover", "banner", "synopsis", "format", "status",
        "episodesCount", "year", "season", "genres", "score", "country_of_origin"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "195604",
        "Black Clover 2",
        195604,
        61517,
        49901,
        "Black Clover 2",
        "Black Clover Season 2",
        "ブラッククローバー 2nd Season",
        "https://cdn.example.com/bc2-cover.jpg",
        "https://cdn.example.com/bc2-turso-banner.jpg",
        "Sinopse Turso Sub",
        "TV",
        "RELEASING",
        12,
        2026,
        "FALL",
        JSON.stringify(["Action", "Fantasy"]),
        87,
        "JP",
      ],
    });

    await client.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES (?, ?, ?, ?)`,
      args: ["195604", 1, "Temporada 1", 0],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "audio", "published")
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["ep-sub-turso-1", "195604", 1, 1, "Ep Sub 1", "hp-sub-t1", "sub", 1],
    });

    await client.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "titleRomaji", "titleEnglish", "titleNative",
        "cover", "banner", "synopsis", "format", "status",
        "genres", "duplicate_of_id", "country_of_origin"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "local-dub-turso",
        "Black Clover 2 Dublado",
        "Black Clover 2 Dublado",
        "Black Clover Season 2 Dublado",
        "ブラッククローバー 2nd Season",
        "https://cdn.example.com/bc2-cover.jpg",
        "",
        "Sinopse Turso Sub",
        "",
        "",
        JSON.stringify([]),
        "195604",
        "JP",
      ],
    });

    await client.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position") VALUES (?, ?, ?, ?)`,
      args: ["local-dub-turso", 1, "Temporada 1", 0],
    });
    await client.execute({
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "audio", "published")
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "ep-dub-turso-1",
        "local-dub-turso",
        1,
        1,
        "Ep Dublado 1",
        "hp-dub-t1",
        "dub",
        1,
      ],
    });

    const tursoDub = await buildTursoLocalAnimeById("local-dub-turso", {
      clientOverride: client,
      bypassCache: true,
      resolveExternalSource: null,
    });

    assert.ok(tursoDub);
    assert.equal(tursoDub.banner, "https://cdn.example.com/bc2-turso-banner.jpg");
    assert.equal(tursoDub.score, 87);
    assert.equal(tursoDub.year, 2026);
    assert.equal(tursoDub.season, "FALL");
    assert.equal(tursoDub.format, "TV");
    assert.equal(tursoDub.status, "RELEASING");
    assert.deepEqual(tursoDub.genres, ["Action", "Fantasy"]);
    assert.equal(tursoDub.anilistId, undefined);
    assert.equal(tursoDub.malId, undefined);
    assert.deepEqual(tursoDub.sourceExternalIds, {
      anilistId: 195604,
      malId: 61517,
      kitsuId: 49901,
    });
    assert.equal(tursoDub.seasons[0].episodes.length, 1);
    assert.equal(tursoDub.seasons[0].episodes[0].id, "ep-dub-turso-1");
    assert.equal(tursoDub.seasons[0].episodes[0].hikariPlayerEpisodeId, "hp-dub-t1");
    assert.equal(tursoDub.seasons[0].episodes[0].audio, "dub");
  });

  it("9, 10 & 11. Isola aliases de cache Redis para local-*/duplicateOfId e mescla créditos preservando dubladores PT-BR", () => {
    const aliases = resolveSafeCreditsDetailAliasIds("local-dub-redis", {
      duplicateOfId: "195604",
      anilistId: 195604,
      malId: 61517,
      kitsuId: 49901,
    });
    assert.deepEqual(aliases, []);

    const dubbedWithPtBr = makeMinimalDubbedAnime("local-dub-redis", "195604", {
      characters: [
        {
          id: 5001,
          name: { full: "Asta" },
          role: "MAIN",
          voiceActors: [
            {
              id: 88001,
              name: { full: "Yan Gesteira" },
              language: "Portuguese (Brazil)",
            },
          ],
        },
      ],
    });

    const updated = mergeCreditsIntoAnime(dubbedWithPtBr, {
      studios: ["Studio Pierrot"],
      characters: makeFullSubbedAnime("195604").characters ?? [],
      staff: makeFullSubbedAnime("195604").staff ?? [],
      anilistId: 195604,
      malId: 61517,
    });

    assert.ok(updated);
    assert.deepEqual(updated.studios, ["Studio Pierrot"]);
    assert.equal(updated.staff?.length, 1);
    assert.equal(updated.characters?.length, 2);
    assert.equal(updated.characters?.[0]?.voiceActors?.[0]?.name.full, "Yan Gesteira");
    assert.equal(updated.characters?.[0]?.voiceActors?.[1]?.name.full, "Gakuto Kajiwara");

    const directChars = mergeCharacterListsPreservingOwn(
      dubbedWithPtBr.characters,
      makeFullSubbedAnime("195604").characters,
    );
    assert.equal(directChars?.[0]?.voiceActors?.length, 2);
  });
});

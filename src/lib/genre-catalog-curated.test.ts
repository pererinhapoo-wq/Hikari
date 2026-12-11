import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ALL_CURATED_GENRE_ANIME_IDS,
  CURATED_GENRE_ANIME_MAP,
  DEFAULT_GENRE_LIST,
  getCuratedGenreEntries,
  normalizeCuratedGenreKey,
  resolveCuratedGenresCatalog,
} from "@/lib/genre-catalog-curated";

describe("Curated Genre Catalog", () => {
  it("defines 18 genres with 3 unique AniList IDs per genre (54 distinct anime total)", () => {
    const genreKeys = Object.keys(CURATED_GENRE_ANIME_MAP);
    assert.equal(genreKeys.length, 18);
    assert.equal(DEFAULT_GENRE_LIST.length, 18);
    assert.equal(ALL_CURATED_GENRE_ANIME_IDS.length, 54);
    assert.equal(new Set(ALL_CURATED_GENRE_ANIME_IDS).size, 54);

    // Must never contain Demon Slayer (101922) or Attack on Titan (16498)
    assert.equal(ALL_CURATED_GENRE_ANIME_IDS.includes(101922), false);
    assert.equal(ALL_CURATED_GENRE_ANIME_IDS.includes(16498), false);

    for (const genre of genreKeys) {
      const entries = getCuratedGenreEntries(genre);
      assert.equal(entries.length, 3, `Expected 3 entries for ${genre}`);
      for (const entry of entries) {
        assert.ok(entry.id > 0);
        assert.ok(entry.title.length > 0);
        assert.ok(entry.fallbackImage.startsWith("https://s4.anilist.co/"));
      }
    }
  });

  it("normalizes MahouShoujo alias and case variations", () => {
    assert.equal(normalizeCuratedGenreKey("MahouShoujo"), "Mahou Shoujo");
    assert.equal(normalizeCuratedGenreKey("sci-fi"), "Sci-Fi");
    assert.equal(normalizeCuratedGenreKey("slice of life"), "Slice of Life");
  });

  it("resolves all 18 genres via batched fetcher without repeating any anime or image", async () => {
    let batchCalls = 0;
    const items = await resolveCuratedGenresCatalog(
      DEFAULT_GENRE_LIST,
      async (ids) => {
        batchCalls += 1;
        return ids.map((id) => {
          const matchedGenre = Object.entries(CURATED_GENRE_ANIME_MAP).find(
            ([, entries]) => entries.some((entry) => entry.id === id),
          )?.[0];
          return {
            id,
            genres: matchedGenre ? [matchedGenre] : [],
            bannerImage: `https://s4.anilist.co/file/anilistcdn/media/anime/banner/${id}.jpg`,
            coverImage: {
              extraLarge: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx${id}.jpg`,
            },
          };
        });
      },
    );

    assert.equal(batchCalls, 2);
    assert.equal(items.length, 18);

    const allCoverUrls = items.flatMap((item) => item.covers);
    assert.equal(allCoverUrls.length, 54);
    assert.equal(new Set(allCoverUrls).size, 54);
  });

  it("falls back deterministically to curated verified AniList images when AniList fails", async () => {
    const items = await resolveCuratedGenresCatalog(
      DEFAULT_GENRE_LIST,
      async () => {
        throw new Error("AniList timeout");
      },
    );

    assert.equal(items.length, 18);
    const allCoverUrls = items.flatMap((item) => item.covers);
    assert.equal(allCoverUrls.length, 54);
    assert.equal(new Set(allCoverUrls).size, 54);
  });

  it("skips mismatched genre entries returned by upstream without duplicating another anime", async () => {
    const items = await resolveCuratedGenresCatalog(["Ecchi"], async () => [
      {
        id: 11617,
        genres: ["Action", "Comedy", "Ecchi"],
        bannerImage: "https://example.com/dxd.jpg",
      },
      {
        id: 3455,
        genres: ["Action", "Sci-Fi"], // Mismatched genre!
        bannerImage: "https://example.com/wrong.jpg",
      },
      {
        id: 20807,
        genres: ["Comedy", "Ecchi"],
        bannerImage: "https://example.com/prison.jpg",
      },
    ]);

    assert.equal(items.length, 1);
    assert.deepEqual(items[0]?.covers, [
      "https://example.com/dxd.jpg",
      "https://example.com/prison.jpg",
    ]);
  });
});

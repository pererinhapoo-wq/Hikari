import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { optimizeHeroImageUrl } from "@/lib/image-utils";

describe("imagens do banner automático", () => {
  it("usa large no mobile e original no desktop para imagens Kitsu", () => {
    const url = "https://media.kitsu.app/anime/poster_images/123/medium.jpg";
    assert.equal(
      optimizeHeroImageUrl(url, 480),
      "https://media.kitsu.app/anime/poster_images/123/large.jpg",
    );
    assert.equal(
      optimizeHeroImageUrl(url, 768),
      "https://media.kitsu.app/anime/poster_images/123/original.jpg",
    );
    assert.equal(
      optimizeHeroImageUrl(url, 1600),
      "https://media.kitsu.app/anime/poster_images/123/original.jpg",
    );
  });

  it("usa extraLarge para capas da AniList", () => {
    const url =
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx123.jpg";
    assert.equal(
      optimizeHeroImageUrl(url, 1600),
      "https://s4.anilist.co/file/anilistcdn/media/anime/cover/extraLarge/bx123.jpg",
    );
  });

  it("preserva banners horizontais da AniList sem convertê-los em capas", () => {
    const url = "https://s4.anilist.co/file/anilistcdn/media/anime/banner/123.jpg";
    assert.equal(optimizeHeroImageUrl(url, 1600), url);
  });
});

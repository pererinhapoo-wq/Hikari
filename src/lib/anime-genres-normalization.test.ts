import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { overlayList } from "./overlay.ts";
import { localToAnime, type LocalAnime, type SlimAnime } from "./types.ts";

describe("normalização de gêneros na pesquisa", () => {
  it("normaliza gêneros locais armazenados como JSON serializado", () => {
    const local = {
      id: "local-genre-test",
      genres: '["Fantasy","Romance"]',
    } as unknown as LocalAnime;

    assert.deepEqual(localToAnime(local).genres, ["Fantasy", "Romance"]);
  });

  it("normaliza gêneros remotos malformados antes de chegar aos filtros da pesquisa", () => {
    const remote = {
      id: "kitsu-genre-test",
      titles: { romaji: "Teste", english: "Test", native: "" },
      cover: "",
      banner: "",
      synopsis: "",
      score: null,
      genres: "Fantasy, Romance",
      format: "TV",
      status: "FINISHED",
      episodesCount: null,
      season: null,
      year: null,
      trailerId: null,
    } as unknown as SlimAnime;

    const [result] = overlayList([remote], []);

    assert.deepEqual(result?.genres, ["Fantasy", "Romance"]);
    assert.equal(typeof result?.genres?.some, "function");
  });

  it("converte categorias em objetos para nomes simples", () => {
    const local = {
      id: "local-genre-object-test",
      genres: [{ name: "Action" }, { title: "Adventure" }],
    } as unknown as LocalAnime;

    assert.deepEqual(localToAnime(local).genres, ["Action", "Adventure"]);
  });
});

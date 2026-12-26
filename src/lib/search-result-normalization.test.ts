import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeSearchResult } from "./search-result-normalization.ts";

describe("normalização do resultado da pesquisa", () => {
  it("transforma resultado ausente em uma lista vazia segura", () => {
    assert.deepEqual(normalizeSearchResult(undefined), {
      items: [],
      page: 1,
      hasNext: false,
    });
  });

  it("protege payloads de cache sem items ou com items inválido", () => {
    assert.deepEqual(normalizeSearchResult({ page: 3 }), {
      items: [],
      page: 3,
      hasNext: false,
    });
    assert.deepEqual(normalizeSearchResult({ items: undefined, page: 2 }), {
      items: [],
      page: 2,
      hasNext: false,
    });
  });

  it("remove entradas nulas e preserva animes válidos", () => {
    const anime = { id: "kitsu-1" };
    const result = normalizeSearchResult({
      items: [anime, null, undefined, { title: "sem id" }],
      page: 4,
      hasNext: true,
      source: "kitsu",
    });

    assert.deepEqual(result.items, [anime]);
    assert.equal(result.page, 4);
    assert.equal(result.hasNext, true);
    assert.equal(result.source, "kitsu");
  });

  it("usa a página solicitada quando o payload não informa uma página válida", () => {
    assert.equal(normalizeSearchResult({ items: [] }, 5).page, 5);
    assert.equal(normalizeSearchResult({ items: [], page: 0 }, 2).page, 2);
  });
});

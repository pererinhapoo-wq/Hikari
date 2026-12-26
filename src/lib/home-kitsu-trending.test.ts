import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { selectRecentKitsuTrending } from "@/lib/home-kitsu-trending";

describe("Kitsu Em Alta", () => {
  it("mantém animes antigos, recentes, futuros e sem ano informado", () => {
    const items = selectRecentKitsuTrending(
      [
        { id: "old", year: 2001 },
        { id: "recent", year: 2026 },
        { id: "future", year: 2027 },
        { id: "unknown", year: null },
      ],
      [{ id: "classic", year: 1990 }],
      2026,
    );

    assert.deepEqual(
      items.map((item) => item.id),
      ["old", "recent", "future", "unknown", "classic"],
    );
  });

  it("mantém a ordem do trending, completa com populares e remove duplicados", () => {
    const items = selectRecentKitsuTrending(
      [
        { id: "trending-1", year: 2026 },
        { id: "shared", year: 2005 },
      ],
      [
        { id: "shared", year: 2005 },
        { id: "popular-1", year: 2026 },
        { id: "old", year: 1998 },
      ],
      2026,
    );

    assert.deepEqual(
      items.map((item) => item.id),
      ["trending-1", "shared", "popular-1", "old"],
    );
  });

  it("respeita o limite solicitado", () => {
    const items = selectRecentKitsuTrending(
      Array.from({ length: 20 }, (_, i) => ({
        id: String(i),
        year: i % 2 === 0 ? 1990 : 2026,
      })),
      [],
      2026,
      18,
    );

    assert.equal(items.length, 18);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { selectRecentKitsuTrending } from "@/lib/home-kitsu-trending";

describe("Kitsu Em Alta recente", () => {
  it("excludes old and future releases", () => {
    const items = selectRecentKitsuTrending(
      [
        { id: "old", year: 2023 },
        { id: "recent", year: 2026 },
        { id: "future", year: 2027 },
        { id: "previous-year", year: 2025 },
        { id: "unknown", year: null },
      ],
      [],
      2026,
    );

    assert.deepEqual(items.map((item) => item.id), ["recent", "previous-year"]);
  });

  it("keeps trending order, fills from recent popularity, and removes duplicates", () => {
    const items = selectRecentKitsuTrending(
      [
        { id: "trending-1", year: 2026 },
        { id: "shared", year: 2025 },
      ],
      [
        { id: "shared", year: 2025 },
        { id: "popular-1", year: 2026 },
        { id: "old", year: 2024 },
      ],
      2026,
    );

    assert.deepEqual(
      items.map((item) => item.id),
      ["trending-1", "shared", "popular-1"],
    );
  });

  it("respects the requested maximum", () => {
    const items = selectRecentKitsuTrending(
      Array.from({ length: 20 }, (_, i) => ({
        id: String(i),
        year: 2026,
      })),
      [],
      2026,
      18,
    );

    assert.equal(items.length, 18);
  });
});

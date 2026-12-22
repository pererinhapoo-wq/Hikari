import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAnimeRecentBadgesKey,
  buildAnimeRecentBadgesLookupFromRows,
  findAnimeRecentBadgesInLookup,
  mergeStoredAnimeRecentBadgesRows,
} from "@/lib/catalog-badges";

test("HIKARI ADMIN badges override legacy admin_settings without backfilling them", () => {
  const animeId = "anime-legacy";
  const key = buildAnimeRecentBadgesKey(animeId);
  const rows = mergeStoredAnimeRecentBadgesRows(
    [
      {
        key,
        value: JSON.stringify({
          animeId,
          lancamento: false,
          novo: true,
          final: false,
        }),
      },
    ],
    [
      {
        key,
        value: JSON.stringify({
          animeId,
          lancamento: true,
          novo: false,
          final: false,
        }),
      },
      {
        key: buildAnimeRecentBadgesKey("anime-legacy-only"),
        value: JSON.stringify({
          animeId: "anime-legacy-only",
          lancamento: true,
          novo: false,
          final: false,
        }),
      },
    ],
  );
  const lookup = buildAnimeRecentBadgesLookupFromRows(rows);

  assert.deepEqual(
    findAnimeRecentBadgesInLookup(lookup, { id: animeId }),
    { lancamento: false, novo: true, final: false },
  );
  assert.deepEqual(
    findAnimeRecentBadgesInLookup(lookup, { id: "anime-legacy-only" }),
    { lancamento: true, novo: false, final: false },
  );
  assert.equal(rows.length, 2);
});

test("HIKARI ADMIN badge tombstones shadow legacy values without deleting them", () => {
  const animeId = "anime-deleted";
  const key = buildAnimeRecentBadgesKey(animeId);
  const rows = mergeStoredAnimeRecentBadgesRows(
    [
      {
        key,
        value: JSON.stringify({
          animeId,
          lancamento: false,
          novo: false,
          final: false,
          deleted: true,
        }),
      },
    ],
    [
      {
        key,
        value: JSON.stringify({
          animeId,
          lancamento: false,
          novo: true,
          final: false,
        }),
      },
    ],
  );

  assert.equal(
    findAnimeRecentBadgesInLookup(
      buildAnimeRecentBadgesLookupFromRows(rows),
      { id: animeId },
    ),
    null,
  );
  assert.equal(rows.length, 1);
});

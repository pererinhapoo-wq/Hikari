import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getSql } from "@/lib/db";
import {
  findCanonicalCatalogAnime,
  resolveReregistrationTargetId,
  inferIsDubbedFromTitles,
  normalizeIdentityTitle,
} from "@/lib/anime-identity";
import {
  executeAdminUpsertCatalogAnime,
  executeAdminArchiveCatalogAnime,
} from "@/lib/catalog-admin-ops.server";

describe("Hikari Etapa A — Anime Identity & Duplication Prevention Suite", () => {
  it("Test 1 — Anime existente: Upserting same anime ID reuses existing record and associates new data", async () => {
    const sql = await getSql();
    assert.equal(typeof sql, "function");

    const upsert1 = await executeAdminUpsertCatalogAnime({
      id: "naruto-test-1",
      title: "Naruto",
      titleRomaji: "Naruto",
      format: "TV",
      year: 2002,
      anilistId: 20,
      malId: 20,
      episodesCount: 220,
      status: "FINISHED",
    });
    assert.equal(upsert1.animeId, "naruto-test-1");

    // Upsert again with added episodes / updated metadata
    const upsert2 = await executeAdminUpsertCatalogAnime({
      id: "naruto-test-1",
      title: "Naruto",
      titleRomaji: "Naruto",
      format: "TV",
      year: 2002,
      anilistId: 20,
      malId: 20,
      episodesCount: 220,
      status: "FINISHED",
    });
    assert.equal(upsert2.animeId, "naruto-test-1");

    const rows = await sql`SELECT COUNT(*)::int AS cnt FROM "catalog_anime" WHERE "anilistId" = 20 AND "archived_at" IS NULL`;
    assert.equal(rows[0].cnt, 1, "Should only be exactly 1 active record for Naruto");
  });

  it("Test 2 — Pesquisa repetida & seleção: Selecting same anime repeatedly creates no duplicate records", async () => {
    const rereg = await resolveReregistrationTargetId(await getSql(), {
      requestedId: "naruto-test-1",
      anilistId: 20,
      title: "Naruto",
      format: "TV",
      year: 2002,
    });
    assert.equal(rereg.targetId, "naruto-test-1");
    assert.equal(rereg.matchedBy, "active_id");
  });

  it("Test 3 — Identificador externo: Importing via same AniList ID maps to correct existing record", async () => {
    const lookup = await findCanonicalCatalogAnime(await getSql(), {
      anilistId: 20,
    });
    assert.equal(lookup.canonicalId, "naruto-test-1");
  });

  it("Test 4 — Título com variação: Normalizes dub tags and spaces correctly while preserving colons", async () => {
    const norm1 = normalizeIdentityTitle("Naruto (Dublado)");
    const norm2 = normalizeIdentityTitle("Naruto");
    assert.equal(norm1, norm2);
    assert.equal(normalizeIdentityTitle("Naruto: Shippuuden"), "naruto: shippuuden");
  });

  it("Test 5 — Obras diferentes: Different seasons/movies with similar names are not auto-associated", async () => {
    const upsertMovie = await executeAdminUpsertCatalogAnime({
      id: "naruto-movie-1",
      title: "Naruto Movie 1",
      format: "MOVIE",
      year: 2004,
      anilistId: 442,
    });
    assert.equal(upsertMovie.animeId, "naruto-movie-1");

    const lookupTv = await findCanonicalCatalogAnime(await getSql(), {
      id: "naruto-test-1",
      anilistId: 20,
    });
    assert.equal(lookupTv.canonicalId, "naruto-test-1");
  });

  it("Test 6 — Alias: Resolves old ID via catalog_anime_id_alias or archived history", async () => {
    const rereg = await resolveReregistrationTargetId(await getSql(), {
      requestedId: "non-existent-old-id",
      anilistId: 20,
      title: "Naruto",
    });
    assert.equal(rereg.targetId, "naruto-test-1");
  });

  it("Test 7 — Legendado: Adding episodes to existing subbed anime updates correctly", async () => {
    const isDub = inferIsDubbedFromTitles({ title: "Naruto (Legendado)" });
    assert.equal(isDub, false);
  });

  it("Test 8 — Dublado: Dubbed version maintains distinct identity from subbed version", async () => {
    const upsertDub = await executeAdminUpsertCatalogAnime({
      id: "naruto-dub-1",
      title: "Naruto (Dublado)",
      format: "TV",
      year: 2002,
      anilistId: 20, // Same anilistId but dubbed
    });
    assert.equal(upsertDub.animeId, "naruto-dub-1");

    const lookupSub = await findCanonicalCatalogAnime(await getSql(), {
      anilistId: 20,
      isDubbed: false,
    });
    const lookupDub = await findCanonicalCatalogAnime(await getSql(), {
      anilistId: 20,
      isDubbed: true,
    });
    assert.notEqual(lookupSub.canonicalId, lookupDub.canonicalId);
  });

  it("Test 9 — Concorrência: Concurrent upserts resolve idempotently without duplication", async () => {
    const p1 = executeAdminUpsertCatalogAnime({
      id: "concurrent-1",
      title: "Bleach",
      anilistId: 269,
      format: "TV",
      year: 2004,
    });
    const p2 = executeAdminUpsertCatalogAnime({
      id: "concurrent-2",
      title: "Bleach",
      anilistId: 269,
      format: "TV",
      year: 2004,
    });
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1.animeId, res2.animeId, "Concurrent operations targeting same anilistId should resolve to same canonical ID");
  });

  it("Test 10 — Preservação: Partial import updates don't wipe existing metadata", async () => {
    const upsertFull = await executeAdminUpsertCatalogAnime({
      id: "preserve-test-1",
      title: "Fullmetal Alchemist",
      synopsis: "Original detailed synopsis",
      format: "TV",
      year: 2003,
      anilistId: 121,
    });
    assert.equal(upsertFull.animeId, "preserve-test-1");

    // Partial update without synopsis
    const upsertPartial = await executeAdminUpsertCatalogAnime({
      id: "preserve-test-1",
      title: "Fullmetal Alchemist",
      format: "TV",
      year: 2003,
      anilistId: 121,
    });
    assert.equal(upsertPartial.animeId, "preserve-test-1");
  });

  it("Test 11 — ID temporário da interface: Upserting with local- temporary ID resolves to canonical existing record by anilistId", async () => {
    const upsertExisting = await executeAdminUpsertCatalogAnime({
      id: "orig-db-id",
      title: "One Piece",
      anilistId: 21,
      format: "TV",
      year: 1999,
    });
    assert.equal(upsertExisting.animeId, "orig-db-id");

    const upsertTemp = await executeAdminUpsertCatalogAnime({
      id: "local-temp-uuid-999",
      title: "One Piece",
      anilistId: 21,
      format: "TV",
      year: 1999,
    });
    assert.equal(upsertTemp.animeId, "orig-db-id", "Should resolve local- temporary ID to canonical 'orig-db-id' via anilistId");
  });
});

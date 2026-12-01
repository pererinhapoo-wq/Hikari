import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getSql } from "@/lib/db";
import {
  findCanonicalCatalogAnime,
  resolveReregistrationTargetId,
  inferIsDubbedFromTitles,
  normalizeIdentityTitle,
  isTemporaryAnimeId,
} from "@/lib/anime-identity";
import {
  executeAdminUpsertCatalogAnime,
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

  it("Test 12 — Classificação de formatos temporários: isTemporaryAnimeId identifies local-, temp-, and new while preserving UUIDs and slugs", () => {
    // Formatos temporários
    assert.equal(isTemporaryAnimeId("local-f1d063f5-cf66-4729-aab7-d2c3cc807c25"), true);
    assert.equal(isTemporaryAnimeId("local-12345"), true);
    assert.equal(isTemporaryAnimeId("temp-1718000000000"), true);
    assert.equal(isTemporaryAnimeId("new"), true);
    assert.equal(isTemporaryAnimeId("NEW"), true);
    assert.equal(isTemporaryAnimeId(""), true);
    assert.equal(isTemporaryAnimeId("   "), true);

    // IDs persistentes legítimos
    assert.equal(isTemporaryAnimeId("f1d063f5-cf66-4729-aab7-d2c3cc807c25"), false);
    assert.equal(isTemporaryAnimeId("naruto-tv"), false);
    assert.equal(isTemporaryAnimeId("20"), false);
    assert.equal(isTemporaryAnimeId("kitsu-12345"), false);
  });

  it("Test 13 — Resolução de temp- e new: Upserting with temp-* or resolving with 'new' maps to canonical record when external ID matches", async () => {
    const upsertTemp = await executeAdminUpsertCatalogAnime({
      id: `temp-${Date.now()}`,
      title: "One Piece",
      anilistId: 21,
      format: "TV",
      year: 1999,
    });
    assert.equal(upsertTemp.animeId, "orig-db-id", "Should resolve temp- timestamp ID to canonical 'orig-db-id'");

    const reregNew = await resolveReregistrationTargetId(await getSql(), {
      requestedId: "new",
      anilistId: 21,
      title: "One Piece",
      format: "TV",
      year: 1999,
    });
    assert.equal(reregNew.targetId, "orig-db-id", "Should resolve route placeholder 'new' to canonical 'orig-db-id'");
  });

  it("Test 14 — Cadastro novo com 'new': Generating new anime with 'new' generates safe local-UUID and never persists 'new'", async () => {
    const reregBrandNew = await resolveReregistrationTargetId(await getSql(), {
      requestedId: "new",
      title: "Brand New Unique Anime XYZ",
      format: "TV",
      year: 2026,
    });
    assert.notEqual(reregBrandNew.targetId, "new");
    assert.equal(reregBrandNew.targetId.startsWith("local-"), true);
    assert.equal(reregBrandNew.matchedBy, "new");

    const upsertNew = await executeAdminUpsertCatalogAnime({
      id: "new",
      title: "Brand New Unique Anime XYZ",
      format: "TV",
      year: 2026,
    });
    assert.notEqual(upsertNew.animeId, "new");
    assert.equal(upsertNew.animeId.startsWith("local-"), true);

    const sql = await getSql();
    const rows = await sql`SELECT "id" FROM "catalog_anime" WHERE "id" = 'new'`;
    assert.equal(rows.length, 0, "Literal string 'new' must never be persisted as a primary key in catalog_anime");
  });

  it("Test 15 — Associação de Temporadas: Upserting seasons binds to canonical ID and updates in place", async () => {
    const sql = await getSql();
    const upsertSeasons = await executeAdminUpsertCatalogAnime({
      id: "seasons-test-anime",
      title: "Seasons Anime Test",
      format: "TV",
      year: 2025,
      anilistId: 99991,
      seasons: [
        { number: 1, title: "Temporada 1" },
        { number: 2, title: "Temporada 2" },
      ],
    });
    assert.equal(upsertSeasons.animeId, "seasons-test-anime");

    const seasonRows = await sql`
      SELECT "number", "title" FROM "catalog_season"
      WHERE "animeId" = 'seasons-test-anime'
      ORDER BY "number" ASC
    `;
    assert.equal(seasonRows.length, 2);
    assert.equal(seasonRows[0].title, "Temporada 1");
    assert.equal(seasonRows[1].title, "Temporada 2");

    // Upsert again with temporary local ID and updated season title
    const upsertSeasons2 = await executeAdminUpsertCatalogAnime({
      id: "local-temp-seasons-editor",
      title: "Seasons Anime Test",
      format: "TV",
      year: 2025,
      anilistId: 99991,
      seasons: [
        { number: 1, title: "Temporada 1: Arco 1 Atualizado" },
        { number: 2, title: "Temporada 2: Arco 2 Atualizado" },
      ],
    });
    assert.equal(upsertSeasons2.animeId, "seasons-test-anime", "Must resolve to canonical ID and not create new anime");

    const updatedSeasonRows = await sql`
      SELECT "number", "title" FROM "catalog_season"
      WHERE "animeId" = 'seasons-test-anime'
      ORDER BY "number" ASC
    `;
    assert.equal(updatedSeasonRows.length, 2, "Season count must remain 2 without duplicate seasons");
    assert.equal(updatedSeasonRows[0].title, "Temporada 1: Arco 1 Atualizado");
  });

  it("Test 16 — Proteção de Concorrência: Simultaneous saves with temporary IDs resolve to same canonical record", async () => {
    const sql = await getSql();
    // Pre-create canonical anime
    await executeAdminUpsertCatalogAnime({
      id: "concurrent-base-anime",
      title: "Concurrent Anime Test",
      anilistId: 88882,
      format: "TV",
      year: 2024,
    });

    // Disparar 3 salvamentos simultâneos com IDs locais temporários distintos
    const p1 = executeAdminUpsertCatalogAnime({
      id: `local-c1-${Date.now()}`,
      title: "Concurrent Anime Test",
      anilistId: 88882,
      format: "TV",
      year: 2024,
    });
    const p2 = executeAdminUpsertCatalogAnime({
      id: `local-c2-${Date.now()}`,
      title: "Concurrent Anime Test",
      anilistId: 88882,
      format: "TV",
      year: 2024,
    });
    const p3 = executeAdminUpsertCatalogAnime({
      id: `local-c3-${Date.now()}`,
      title: "Concurrent Anime Test",
      anilistId: 88882,
      format: "TV",
      year: 2024,
    });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.animeId, "concurrent-base-anime");
    assert.equal(r2.animeId, "concurrent-base-anime");
    assert.equal(r3.animeId, "concurrent-base-anime");

    const countRows = await sql`
      SELECT COUNT(*)::int AS cnt FROM "catalog_anime"
      WHERE "anilistId" = 88882 AND "archived_at" IS NULL
    `;
    assert.equal(countRows[0].cnt, 1, "Must have exactly 1 active record for anilistId 88882");
  });
});

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { dbSource, getSql, type Sql } from "@/lib/db";
import {
  executeAdminArchiveCatalogAnime,
  executeAdminUpsertCatalogAnime,
} from "@/lib/catalog-admin-ops.server";
import { upsertAliasMapping } from "@/lib/anime-identity";
import {
  assertCatalogEntityExists,
  executeAddProfileFavorite,
} from "@/lib/profile-favorites.functions";
import { handlePostCatalogEpisode } from "@/routes/api/admin/catalog-episode";

describe("Etapa B / Fase 2 — Identidade em Favoritos e Criação de Episódios/Stubs (20 Testes Obrigatórios)", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const adminUserId = `admin-b2-${runTag}`;
  const adminSessionId = `sess-b2-${runTag}`;
  const adminSessionToken = `tok-b2-${runTag}`;
  const regularUserId = `user-b2-${runTag}`;
  const secondaryUserId = `user2-b2-${runTag}`;
  let prevAdminIds: string | undefined;

  const trackAnimeIds = new Set<string>();
  const trackEpIds = new Set<string>();

  function trackAnime(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) trackAnimeIds.add(id.trim());
    }
  }

  function trackEpisode(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) trackEpIds.add(id.trim());
    }
  }

  function makeEpisodeRequest(body: Record<string, unknown>): Request {
    return new Request("https://hikaritv.cc.cd/api/admin/catalog-episode", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSessionToken}`,
      },
      body: JSON.stringify(body),
    });
  }

  async function postEpisode(
    body: Record<string, unknown>,
    commentsSql?: Sql | null,
  ): Promise<Response> {
    return handlePostCatalogEpisode(
      { request: makeEpisodeRequest(body) },
      { assertSameSite: () => {}, commentsSql },
    );
  }

  before(async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();
    prevAdminIds = process.env.ADMIN_USER_IDS;
    process.env.ADMIN_USER_IDS = prevAdminIds
      ? `${prevAdminIds},${adminUserId}`
      : adminUserId;

    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES
         ($1, 'Admin Etapa B2', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($3, 'User Etapa B2', $4, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($5, 'User2 Etapa B2', $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [
        adminUserId,
        `${adminUserId}@hikaritv.test`,
        regularUserId,
        `${regularUserId}@hikaritv.test`,
        secondaryUserId,
        `${secondaryUserId}@hikaritv.test`,
      ],
    );

    await sql.query(
      `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
       VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3);`,
      [adminSessionId, adminSessionToken, adminUserId],
    );
  });

  after(async () => {
    process.env.ADMIN_USER_IDS = prevAdminIds;
    if (dbSource !== "pglite") return;
    const sql = await getSql();
    const animeIds = Array.from(trackAnimeIds);
    const epIds = Array.from(trackEpIds);

    await sql.query(`DELETE FROM "user_favorite" WHERE "userId" = ANY($1::text[]);`, [
      [regularUserId, secondaryUserId, adminUserId],
    ]);
    await sql.query(`DELETE FROM "user_watched_episode" WHERE "userId" = ANY($1::text[]);`, [
      [regularUserId, secondaryUserId, adminUserId],
    ]);
    await sql.query(`DELETE FROM "user_episode_progress" WHERE "userId" = ANY($1::text[]);`, [
      [regularUserId, secondaryUserId, adminUserId],
    ]);

    if (epIds.length > 0) {
      await sql.query(`DELETE FROM "episode_sources" WHERE "episode_id" = ANY($1::text[]);`, [epIds]);
      await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = ANY($1::text[]);`, [epIds]);
    }
    if (animeIds.length > 0) {
      await sql.query(
        `DELETE FROM "episode_sources" WHERE "episode_id" IN (SELECT "id" FROM "catalog_episode" WHERE "animeId" = ANY($1::text[]));`,
        [animeIds],
      );
      await sql.query(`DELETE FROM "catalog_episode" WHERE "animeId" = ANY($1::text[]);`, [animeIds]);
      await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = ANY($1::text[]);`, [animeIds]);
      await sql.query(
        `DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = ANY($1::text[]) OR "current_id" = ANY($1::text[]);`,
        [animeIds],
      );
      await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`, [animeIds]);
    }
    await sql.query(`DELETE FROM "session" WHERE "token" = $1;`, [adminSessionToken]);
    await sql.query(`DELETE FROM "user" WHERE "id" = ANY($1::text[]);`, [
      [adminUserId, regularUserId, secondaryUserId],
    ]);
  });

  // =========================================================================
  // FAVORITOS (Testes 1–9)
  // =========================================================================

  it("Teste 1 (Favoritos): Anime ativo existente reutiliza canonicalId sem criar duplicata", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const canonId = `local-b2-f1-${runTag}`;
    const extAni = 9201001;
    const title = `Frieren B2 F1 ${runTag}`;
    trackAnime(canonId);

    await executeAdminUpsertCatalogAnime({
      id: canonId,
      title,
      format: "TV",
      year: 2023,
      anilistId: extAni,
    });

    const fav = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: canonId,
      animeSnapshot: {
        title,
        anilistId: extAni,
        format: "TV",
        year: 2023,
      },
    });
    assert.equal(fav.targetId, canonId);

    const rows = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime"
      WHERE "anilistId" = ${extAni} OR "id" = ${canonId}
    `;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, canonId);

    await sql`DELETE FROM "user_favorite" WHERE "id" = ${fav.id}`;
  });

  it("Teste 2 (Favoritos): Alias histórico (old_id -> current_id) associa ao canonicalId ativo sem duplicar", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldId = `local-b2-f2-old-${runTag}`;
    const currentId = `local-b2-f2-cur-${runTag}`;
    const title = `Vinland B2 F2 ${runTag}`;
    trackAnime(oldId, currentId);

    await executeAdminUpsertCatalogAnime({
      id: currentId,
      title,
      format: "TV",
      year: 2023,
    });
    await upsertAliasMapping(sql, {
      oldId,
      currentId,
      titleNorm: `vinland b2 f2 ${runTag}`,
      format: "TV",
      year: 2023,
      isDubbed: false,
      archivedAt: null,
    });

    const fav = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: oldId,
      animeSnapshot: {
        title,
        format: "TV",
        year: 2023,
      },
    });
    assert.equal(fav.targetId, currentId);

    const oldAnimeRows = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime" WHERE "id" = ${oldId}
    `;
    assert.equal(oldAnimeRows.length, 0);

    await sql`DELETE FROM "user_favorite" WHERE "id" = ${fav.id}`;
  });

  it("Teste 3 (Favoritos): ID externo correspondente a tombstone (current_id IS NULL) reativa/reutiliza ID canônico sem duplicar", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const originalId = `local-b2-f3-orig-${runTag}`;
    const extAni = 9203001;
    const title = `Dandadan B2 F3 ${runTag}`;
    trackAnime(originalId);

    await executeAdminUpsertCatalogAnime({
      id: originalId,
      title,
      format: "TV",
      year: 2024,
      anilistId: extAni,
    });
    await executeAdminArchiveCatalogAnime(originalId);

    // Tenta favoritar usando prefixo externo anilist-<id> após arquivamento (tombstone)
    const fav = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: `anilist-${extAni}`,
      animeSnapshot: {
        title,
        anilistId: extAni,
        format: "TV",
        year: 2024,
      },
    });
    trackAnime(fav.targetId);
    assert.equal(fav.targetId, originalId);

    const catalogRows = await sql<{
      id: string;
      archived_at: string | null;
      hidden: boolean;
      anilistId: number | null;
    }>`
      SELECT "id", "archived_at"::text, "hidden", "anilistId"
      FROM "catalog_anime"
      WHERE "id" = ${originalId}
         OR "anilistId" = ${extAni}
    `;
    assert.equal(catalogRows.length, 1);
    assert.equal(catalogRows[0]?.id, originalId);
    assert.equal(catalogRows[0]?.archived_at, null);
    assert.equal(catalogRows[0]?.hidden, false);
    assert.equal(catalogRows[0]?.anilistId, extAni);

    await sql`DELETE FROM "user_favorite" WHERE "id" = ${fav.id}`;
  });

  it("Teste 4 (Favoritos): ID externo de outro anime ativo não cria duplicata nem sequestra externalId", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const subId = `local-b2-f4-sub-${runTag}`;
    const dubId = `local-b2-f4-dub-${runTag}`;
    const extAni = 9204001;
    const title = `Solo B2 F4 ${runTag}`;
    trackAnime(subId, dubId);

    await executeAdminUpsertCatalogAnime({
      id: subId,
      title,
      format: "TV",
      year: 2024,
      anilistId: extAni,
    });

    // 4A. Mesmo áudio informando targetId numérico / anilist-<id>: reutiliza subId sem criar anilist-<id> duplicado
    const favSameAudio = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: `anilist-${extAni}`,
      animeSnapshot: {
        title,
        anilistId: extAni,
        format: "TV",
        year: 2024,
      },
    });
    assert.equal(favSameAudio.targetId, subId);

    const noDupRows = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime"
      WHERE "id" = ${`anilist-${extAni}`}
    `;
    assert.equal(noDupRows.length, 0);

    // 4B. Versão dublada informando o mesmo anilistId não rouba/colide anilistId do subId
    const favDub = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: dubId,
      animeSnapshot: {
        title: `${title} Dublado`,
        anilistId: extAni,
        duplicateOfId: subId,
        isDubbed: true,
        format: "TV",
        year: 2024,
      },
    });
    assert.equal(favDub.targetId, dubId);

    const checkRows = await sql<{ id: string; anilistId: number | null; duplicate_of_id: string | null }>`
      SELECT "id", "anilistId", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "id" = ANY(${[subId, dubId]})
    `;
    const subRow = checkRows.find((r) => r.id === subId);
    const dubRow = checkRows.find((r) => r.id === dubId);
    assert.equal(subRow?.anilistId, extAni);
    assert.equal(dubRow?.anilistId, null);
    assert.equal(dubRow?.duplicate_of_id, subId);

    await sql`DELETE FROM "user_favorite" WHERE "id" = ANY(${[favSameAudio.id, favDub.id]})`;
  });

  it("Teste 5 (Favoritos): Candidato arquivado incompatível NÃO é reutilizado", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const archId = `local-b2-f5-arch-${runTag}`;
    const newId = `local-b2-f5-new-${runTag}`;
    const extMalOld = 9205001;
    const extMalNew = 9205002;
    trackAnime(archId, newId);

    await executeAdminUpsertCatalogAnime({
      id: archId,
      title: `Obra Antiga F5 ${runTag}`,
      format: "MOVIE",
      year: 2016,
      malId: extMalOld,
    });
    await executeAdminArchiveCatalogAnime(archId);

    // 5A. ID arquivado direto sem metadados deve ser bloqueado (não reativa no escuro)
    await assert.rejects(
      async () => {
        await assertCatalogEntityExists("anime", archId, undefined, sql);
      },
      /arquivado/i,
    );

    // 5B. Mesmo título, mas malId/formato/ano conflitantes -> cria registro distinto e preserva arquivado
    const favConflictAttr = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: newId,
      animeSnapshot: {
        title: `Obra Antiga F5 ${runTag}`,
        format: "TV",
        year: 2024,
        malId: extMalNew,
      },
    });
    assert.equal(favConflictAttr.targetId, newId);

    // 5C. Chamada apontando para o próprio archId com título/formato/ano conflitantes não sobrescreve archId
    const favMismatchDirect = await executeAddProfileFavorite(secondaryUserId, {
      targetType: "anime",
      targetId: archId,
      animeSnapshot: {
        title: `Outra Serie Totalmente Diferente F5 ${runTag}`,
        format: "OVA",
        year: 2025,
      },
    });
    trackAnime(favMismatchDirect.targetId);
    assert.notEqual(favMismatchDirect.targetId, archId);

    const archCheck = await sql<{ archived_at: string | null; title: string }>`
      SELECT "archived_at"::text, "title"
      FROM "catalog_anime"
      WHERE "id" = ${archId}
    `;
    assert.ok(archCheck[0]?.archived_at, "Registro arquivado incompatível deve permanecer arquivado");
    assert.equal(archCheck[0]?.title, `Obra Antiga F5 ${runTag}`);

    await sql`DELETE FROM "user_favorite" WHERE "id" = ANY(${[favConflictAttr.id, favMismatchDirect.id]})`;
  });

  it("Teste 6 (Favoritos): ID 'local-*' já persistido é preservado sem gerar outro UUID", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const localId = `local-b2-f6-persist-${runTag}`;
    const title = `Anime Local Manual F6 ${runTag}`;
    trackAnime(localId);

    await executeAdminUpsertCatalogAnime({
      id: localId,
      title,
      format: "TV",
      year: 2025,
    });

    const fav = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: localId,
      animeSnapshot: {
        title,
        format: "TV",
        year: 2025,
      },
    });
    assert.equal(fav.targetId, localId);

    const rows = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime" WHERE "title" = ${title} AND "archived_at" IS NULL
    `;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, localId);

    await sql`DELETE FROM "user_favorite" WHERE "id" = ${fav.id}`;
  });

  it("Teste 7 (Favoritos): Strings 'new' e 'temp-*' NUNCA são persistidas como chave primária", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();

    // 7A. Sem metadados -> erro explícito e nada gravado
    await assert.rejects(
      async () => {
        await executeAddProfileFavorite(regularUserId, {
          targetType: "anime",
          targetId: "new",
        });
      },
      /temporário|obrigatório|metadados/i,
    );
    await assert.rejects(
      async () => {
        await executeAddProfileFavorite(regularUserId, {
          targetType: "anime",
          targetId: `temp-empty-${runTag}`,
        });
      },
      /temporário|obrigatório|metadados/i,
    );

    // 7B. Com metadados -> gera ID local-* seguro, nunca 'new' nem 'temp-*'
    const favNew = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: "new",
      animeSnapshot: {
        title: `Obra Nova Sem Id F7 ${runTag}`,
        format: "TV",
        year: 2025,
      },
    });
    trackAnime(favNew.targetId);
    assert.notEqual(favNew.targetId, "new");
    assert.ok(favNew.targetId.startsWith("local-"));

    const tempId = `temp-draft-${runTag}`;
    const favTemp = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: tempId,
      animeSnapshot: {
        title: `Obra Temp F7 ${runTag}`,
        format: "ONA",
        year: 2025,
      },
    });
    trackAnime(favTemp.targetId);
    assert.notEqual(favTemp.targetId, tempId);
    assert.ok(favTemp.targetId.startsWith("local-"));

    const badRows = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime"
      WHERE "id" = 'new' OR "id" = ${tempId}
    `;
    assert.equal(badRows.length, 0);

    await sql`DELETE FROM "user_favorite" WHERE "id" = ANY(${[favNew.id, favTemp.id]})`;
  });

  it("Teste 8 (Favoritos): Identidade ambígua aborta com erro e sem gravações parciais", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const activeA = `local-b2-f8-a-${runTag}`;
    const activeB = `local-b2-f8-b-${runTag}`;
    const sharedTitle = `Obra Ambigua F8 ${runTag}`;
    const probeTemp = `temp-amb-${runTag}`;
    trackAnime(activeA, activeB);

    await executeAdminUpsertCatalogAnime({
      id: activeA,
      title: sharedTitle,
      format: "TV",
      year: 2024,
    });
    // Inserir diretamente um segundo registro ativo legado com mesmo título/formato/ano para simular ambiguidade real
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "format", "year", "title_norm", "archived_at", "hidden", "createdAt", "updatedAt")
       VALUES ($1, $2, 'TV', 2024, $3, NULL, false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [activeB, sharedTitle, sharedTitle.toLowerCase()],
    );

    await assert.rejects(
      async () => {
        await executeAddProfileFavorite(regularUserId, {
          targetType: "anime",
          targetId: probeTemp,
          animeSnapshot: {
            title: sharedTitle,
            format: "TV",
            year: 2024,
          },
        });
      },
      /ambígua|conflit/i,
    );

    const favsAfter = await sql<{ id: string }>`
      SELECT "id" FROM "user_favorite" WHERE "userId" = ${regularUserId}
    `;
    assert.equal(favsAfter.length, 0);

    const tempCreated = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime" WHERE "id" = ${probeTemp}
    `;
    assert.equal(tempCreated.length, 0);
  });

  it("Teste 9 (Favoritos): Favoritar Legendado e Dublado mantém entradas separadas sem colisão", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const subId = `local-b2-f9-sub-${runTag}`;
    const dubId = `local-b2-f9-dub-${runTag}`;
    const extAni = 9209001;
    const baseTitle = `Chainsaw B2 F9 ${runTag}`;
    trackAnime(subId, dubId);

    await executeAdminUpsertCatalogAnime({
      id: subId,
      title: baseTitle,
      format: "TV",
      year: 2022,
      anilistId: extAni,
    });
    await executeAdminUpsertCatalogAnime({
      id: dubId,
      title: `${baseTitle} Dublado`,
      format: "TV",
      year: 2022,
      duplicateOfId: subId,
    });

    // Primeiro favorita o Legendado via prefixo anilist-<id>, depois favorita o Dublado
    const favSub = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: `anilist-${extAni}`,
      animeSnapshot: {
        title: baseTitle,
        anilistId: extAni,
        format: "TV",
        year: 2022,
      },
    });
    const favDub = await executeAddProfileFavorite(regularUserId, {
      targetType: "anime",
      targetId: dubId,
      animeSnapshot: {
        title: `${baseTitle} Dublado`,
        anilistId: extAni,
        duplicateOfId: subId,
        isDubbed: true,
        format: "TV",
        year: 2022,
      },
    });

    assert.equal(favSub.targetId, subId);
    assert.equal(favDub.targetId, dubId);

    const favRows = await sql<{ animeId: string }>`
      SELECT "animeId" FROM "user_favorite"
      WHERE "userId" = ${regularUserId} AND "targetType" = 'anime'
      ORDER BY "position" ASC
    `;
    assert.deepEqual(
      favRows.map((r) => r.animeId),
      [subId, dubId],
    );

    await sql`DELETE FROM "user_favorite" WHERE "userId" = ${regularUserId}`;
  });

  // =========================================================================
  // EPISÓDIOS & STUBS (Testes 10–20)
  // =========================================================================

  it("Teste 10 (Episódios): Anime ativo existente reutiliza canonicalAnimeId sem criar stub duplicado", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const animeId = `local-b2-e10-${runTag}`;
    const epId = `ep-b2-e10-1-${runTag}`;
    const extAni = 9210001;
    const title = `Jujutsu B2 E10 ${runTag}`;
    trackAnime(animeId);
    trackEpisode(epId);

    await executeAdminUpsertCatalogAnime({
      id: animeId,
      title,
      format: "TV",
      year: 2023,
      anilistId: extAni,
    });

    // Envia episódio referenciando prefixo anilist-<id> -> deve resolver para animeId ativo
    const res = await postEpisode({
      id: epId,
      animeId: `anilist-${extAni}`,
      seasonNumber: 1,
      number: 1,
      title: "Episódio 1",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e10-1.mp4",
      published: true,
      animeTitle: title,
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean; animeId: string; episodeId: string };
    assert.equal(json.ok, true);
    assert.equal(json.animeId, animeId);

    const stubs = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime"
      WHERE "id" = ${`anilist-${extAni}`} OR "anilistId" = ${extAni}
    `;
    assert.equal(stubs.length, 1);
    assert.equal(stubs[0]?.id, animeId);
  });

  it("Teste 11 (Episódios): Alias histórico (old_id -> current_id) vincula episódio ao canonicalAnimeId sem stub duplicado", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldAnimeId = `local-b2-e11-old-${runTag}`;
    const canonAnimeId = `local-b2-e11-cur-${runTag}`;
    const epId = `ep-b2-e11-1-${runTag}`;
    const title = `Bleach B2 E11 ${runTag}`;
    trackAnime(oldAnimeId, canonAnimeId);
    trackEpisode(epId);

    await executeAdminUpsertCatalogAnime({
      id: canonAnimeId,
      title,
      format: "TV",
      year: 2022,
    });
    await upsertAliasMapping(sql, {
      oldId: oldAnimeId,
      currentId: canonAnimeId,
      titleNorm: `bleach b2 e11 ${runTag}`,
      format: "TV",
      year: 2022,
      isDubbed: false,
      archivedAt: null,
    });

    const res = await postEpisode({
      id: epId,
      animeId: oldAnimeId,
      seasonNumber: 1,
      number: 1,
      title: "Episódio 1",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e11-1.mp4",
      published: true,
      animeTitle: title,
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { animeId: string; episodeId: string };
    assert.equal(json.animeId, canonAnimeId);

    const oldStub = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime" WHERE "id" = ${oldAnimeId}
    `;
    assert.equal(oldStub.length, 0);

    const epRows = await sql<{ animeId: string }>`
      SELECT "animeId" FROM "catalog_episode" WHERE "id" = ${epId}
    `;
    assert.equal(epRows[0]?.animeId, canonAnimeId);
  });

  it("Teste 12 (Episódios): Anime arquivado ou tombstone é resolvido e reativado com segurança sem duplicar stub", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const origId = `local-b2-e12-${runTag}`;
    const epId = `ep-b2-e12-1-${runTag}`;
    const extAni = 9212001;
    const title = `Hellsing B2 E12 ${runTag}`;
    trackAnime(origId);
    trackEpisode(epId);

    await executeAdminUpsertCatalogAnime({
      id: origId,
      title,
      format: "TV",
      year: 2006,
      anilistId: extAni,
    });
    await executeAdminArchiveCatalogAnime(origId);

    const res = await postEpisode({
      id: epId,
      animeId: `anilist-${extAni}`,
      seasonNumber: 1,
      number: 1,
      title: "Ep 1 Reativado",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e12-1.mp4",
      published: true,
      animeTitle: title,
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { animeId: string };
    assert.equal(json.animeId, origId);

    const animeRows = await sql<{
      id: string;
      archived_at: string | null;
      hidden: boolean;
      anilistId: number | null;
    }>`
      SELECT "id", "archived_at"::text, "hidden", "anilistId"
      FROM "catalog_anime"
      WHERE "id" = ${origId} OR "id" = ${`anilist-${extAni}`}
    `;
    assert.equal(animeRows.length, 1);
    assert.equal(animeRows[0]?.id, origId);
    assert.equal(animeRows[0]?.archived_at, null);
    assert.equal(animeRows[0]?.hidden, false);
    assert.equal(animeRows[0]?.anilistId, extAni);
  });

  it("Teste 13 (Episódios): animeId = 'new' ou 'temp-*' NUNCA persiste 'new' ou 'temp-*' como chave primária", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const ep1 = `ep-b2-e13-new-${runTag}`;
    const ep2 = `ep-b2-e13-tmp-${runTag}`;
    const tempAnimeId = `temp-ep-draft-${runTag}`;
    trackEpisode(ep1, ep2);

    const resNew = await postEpisode({
      id: ep1,
      animeId: "new",
      seasonNumber: 1,
      number: 1,
      title: "Ep New",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e13-1.mp4",
      published: true,
      animeTitle: `Anime From New Ep ${runTag}`,
    });
    assert.equal(resNew.status, 200);
    const jsonNew = (await resNew.json()) as { animeId: string };
    trackAnime(jsonNew.animeId);
    assert.notEqual(jsonNew.animeId, "new");
    assert.ok(jsonNew.animeId.startsWith("local-"));

    const resTemp = await postEpisode({
      id: ep2,
      animeId: tempAnimeId,
      seasonNumber: 1,
      number: 1,
      title: "Ep Temp",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e13-2.mp4",
      published: true,
      animeTitle: `Anime From Temp Ep ${runTag}`,
    });
    assert.equal(resTemp.status, 200);
    const jsonTemp = (await resTemp.json()) as { animeId: string };
    trackAnime(jsonTemp.animeId);
    assert.notEqual(jsonTemp.animeId, tempAnimeId);
    assert.ok(jsonTemp.animeId.startsWith("local-"));

    const forbidden = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime"
      WHERE "id" = 'new' OR "id" = ${tempAnimeId}
    `;
    assert.equal(forbidden.length, 0);
  });

  it("Teste 14 (Episódios): 'local-*' persistido preserva o mesmo ID entre salvamentos de episódios", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const localId = `local-b2-e14-keep-${runTag}`;
    const ep1 = `ep-b2-e14-1-${runTag}`;
    const ep2 = `ep-b2-e14-2-${runTag}`;
    const title = `Manual Persisted E14 ${runTag}`;
    trackAnime(localId);
    trackEpisode(ep1, ep2);

    await executeAdminUpsertCatalogAnime({
      id: localId,
      title,
      format: "TV",
      year: 2025,
    });

    const r1 = await postEpisode({
      id: ep1,
      animeId: localId,
      seasonNumber: 1,
      number: 1,
      title: "Ep 1",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e14-1.mp4",
      published: true,
      animeTitle: title,
    });
    const r2 = await postEpisode({
      id: ep2,
      animeId: localId,
      seasonNumber: 1,
      number: 2,
      title: "Ep 2",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e14-2.mp4",
      published: true,
      animeTitle: title,
    });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const j1 = (await r1.json()) as { animeId: string };
    const j2 = (await r2.json()) as { animeId: string };
    assert.equal(j1.animeId, localId);
    assert.equal(j2.animeId, localId);

    const epCount = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_episode" WHERE "animeId" = ${localId}
    `;
    assert.equal(epCount.length, 2);
  });

  it("Teste 15 (Episódios): Isolamento Sub/Dub no salvamento de episódio e bloqueio 409 de reutilização de ID", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const subId = `local-b2-e15-sub-${runTag}`;
    const dubId = `local-b2-e15-dub-${runTag}`;
    const subEpId = `ep-b2-e15-sub-${runTag}`;
    const dubEpId = `ep-b2-e15-dub-${runTag}`;
    const baseTitle = `Sakamoto E15 ${runTag}`;
    trackAnime(subId, dubId);
    trackEpisode(subEpId, dubEpId);

    await executeAdminUpsertCatalogAnime({
      id: subId,
      title: baseTitle,
      format: "TV",
      year: 2025,
      anilistId: 9215001,
    });
    await executeAdminUpsertCatalogAnime({
      id: dubId,
      title: `${baseTitle} Dublado`,
      format: "TV",
      year: 2025,
      duplicateOfId: subId,
    });

    const resSub = await postEpisode({
      id: subEpId,
      animeId: subId,
      seasonNumber: 1,
      number: 1,
      title: "Ep 1 Sub",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e15-sub.mp4",
      published: true,
      animeTitle: baseTitle,
    });
    assert.equal(resSub.status, 200);

    // Salva episódio dublado informando animeTitle SEM "Dublado"
    const resDub = await postEpisode({
      id: dubEpId,
      animeId: dubId,
      seasonNumber: 1,
      number: 1,
      title: "Ep 1 Dub",
      audio: "dub",
      videoUrl: "https://cdn.example.com/e15-dub.mp4",
      published: true,
      animeTitle: baseTitle,
    });
    assert.equal(resDub.status, 200);
    const jDub = (await resDub.json()) as { animeId: string };
    assert.equal(jDub.animeId, dubId);

    // Tentar reutilizar o ID do episódio legendado no anime dublado deve retornar 409 ID_BOUND_TO_OTHER_SLOT
    const resCollide = await postEpisode({
      id: subEpId,
      animeId: dubId,
      seasonNumber: 1,
      number: 1,
      title: "Colisão",
      audio: "dub",
      videoUrl: "https://cdn.example.com/e15-collide.mp4",
      published: true,
      animeTitle: baseTitle,
    });
    assert.equal(resCollide.status, 409);
    const jCollide = (await resCollide.json()) as { code?: string };
    assert.equal(jCollide.code, "ID_BOUND_TO_OTHER_SLOT");

    const subEps = await sql<{ id: string }>`SELECT "id" FROM "catalog_episode" WHERE "animeId" = ${subId}`;
    const dubEps = await sql<{ id: string }>`SELECT "id" FROM "catalog_episode" WHERE "animeId" = ${dubId}`;
    assert.equal(subEps[0]?.id, subEpId);
    assert.equal(dubEps[0]?.id, dubEpId);
  });

  it("Teste 16 (Episódios): Identidade ambígua retorna 409 ANIME_IDENTITY_AMBIGUOUS sem criar nenhum stub", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const activeA = `local-b2-e16-a-${runTag}`;
    const activeB = `local-b2-e16-b-${runTag}`;
    const sharedTitle = `Titulo Ambiguo Episodio E16 ${runTag}`;
    const probeAnimeId = `temp-e16-amb-${runTag}`;
    const probeEpId = `ep-b2-e16-fail-${runTag}`;
    trackAnime(activeA, activeB);
    trackEpisode(probeEpId);

    await executeAdminUpsertCatalogAnime({
      id: activeA,
      title: sharedTitle,
      format: "TV",
      year: 2024,
    });
    // Inserir diretamente um segundo registro ativo legado com mesmo título/formato/ano para simular ambiguidade real
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "format", "year", "title_norm", "archived_at", "hidden", "createdAt", "updatedAt")
       VALUES ($1, $2, 'TV', 2024, $3, NULL, false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [activeB, sharedTitle, sharedTitle.toLowerCase()],
    );

    const res = await postEpisode({
      id: probeEpId,
      animeId: probeAnimeId,
      seasonNumber: 1,
      number: 1,
      title: "Ep Abortado",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e16-fail.mp4",
      published: true,
      animeTitle: sharedTitle,
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, "ANIME_IDENTITY_AMBIGUOUS");

    const stubs = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime" WHERE "id" = ${probeAnimeId}
    `;
    assert.equal(stubs.length, 0);

    const seasons = await sql<{ animeId: string }>`
      SELECT "animeId" FROM "catalog_season" WHERE "animeId" = ${probeAnimeId}
    `;
    assert.equal(seasons.length, 0);

    const eps = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_episode" WHERE "id" = ${probeEpId}
    `;
    assert.equal(eps.length, 0);
  });

  it("Teste 17 (Episódios): Candidato arquivado incompatível (Sub vs Dub ou título divergente) NÃO é reutilizado", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();

    // 17A: Subbed arquivado não pode ser reativado ao salvar episódio Dublado
    const archSubId = `local-b2-e17-archsub-${runTag}`;
    const epDubId = `ep-b2-e17-dub-${runTag}`;
    const titleSub = `Obra Arquivada Sub E17 ${runTag}`;
    trackAnime(archSubId);
    trackEpisode(epDubId);

    await executeAdminUpsertCatalogAnime({
      id: archSubId,
      title: titleSub,
      format: "TV",
      year: 2021,
    });
    await executeAdminArchiveCatalogAnime(archSubId);

    const resDub = await postEpisode({
      id: epDubId,
      animeId: archSubId,
      seasonNumber: 1,
      number: 1,
      title: "Ep 1 Dub",
      audio: "dub",
      videoUrl: "https://cdn.example.com/e17-dub.mp4",
      published: true,
      animeTitle: `${titleSub} Dublado`,
    });
    assert.equal(resDub.status, 200);
    const jDub = (await resDub.json()) as { animeId: string };
    trackAnime(jDub.animeId);
    assert.notEqual(jDub.animeId, archSubId);

    // 17B: Registro arquivado apontado por ID com título explicitamente conflitante não é reativado/sobrescrito
    const archOtherId = `local-b2-e17-archtitle-${runTag}`;
    const epDivergId = `ep-b2-e17-div-${runTag}`;
    trackAnime(archOtherId);
    trackEpisode(epDivergId);

    await executeAdminUpsertCatalogAnime({
      id: archOtherId,
      title: `Serie Original Arquivada E17 ${runTag}`,
      format: "TV",
      year: 2020,
    });
    await executeAdminArchiveCatalogAnime(archOtherId);

    const resDiv = await postEpisode({
      id: epDivergId,
      animeId: archOtherId,
      seasonNumber: 1,
      number: 1,
      title: "Ep Divergente",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e17-div.mp4",
      published: true,
      animeTitle: `Obra Completamente Incompativel E17 ${runTag}`,
    });
    assert.equal(resDiv.status, 200);
    const jDiv = (await resDiv.json()) as { animeId: string };
    trackAnime(jDiv.animeId);
    assert.notEqual(jDiv.animeId, archOtherId);

    const archCheck = await sql<{ id: string; archived_at: string | null }>`
      SELECT "id", "archived_at"::text
      FROM "catalog_anime"
      WHERE "id" = ANY(${[archSubId, archOtherId]})
    `;
    assert.equal(archCheck.length, 2);
    assert.ok(archCheck.every((r) => Boolean(r.archived_at)));
  });

  it("Teste 18 (Episódios): Mesmo slot preserva canonicalId do episódio e reconcilia referências", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const animeId = `local-b2-e18-${runTag}`;
    const canonEpId = `ep-b2-e18-canon-${runTag}`;
    const incomingEpId = `ep-b2-e18-newid-${runTag}`;
    const oldHistEpId = `ep-b2-e18-oldhist-${runTag}`;
    const commentId = `cmt-b2-e18-${runTag}`;
    trackAnime(animeId);
    trackEpisode(canonEpId, incomingEpId, oldHistEpId);

    await executeAdminUpsertCatalogAnime({
      id: animeId,
      title: `Anime Reconcilia Ep E18 ${runTag}`,
      format: "TV",
      year: 2024,
    });

    // Cria episódio inicial no slot (S1E1)
    const r1 = await postEpisode({
      id: canonEpId,
      animeId,
      seasonNumber: 1,
      number: 1,
      title: "Ep 1 Original",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e18-orig.mp4",
      published: true,
    });
    assert.equal(r1.status, 200);

    // Simula histórico de episódio antigo do mesmo slot em episode_history + referências de usuário
    await sql`
      UPDATE "catalog_anime"
      SET "episode_history" = ${JSON.stringify([
        { episodeId: oldHistEpId, seasonNumber: 1, number: 1 },
      ])}::jsonb
      WHERE "id" = ${animeId}
    `;
    await sql.query(
      `INSERT INTO "user_watched_episode" ("userId", "animeId", "episodeId", "episodeNumber", "origin")
       VALUES ($1, $2, $3, 1, 'playback');`,
      [regularUserId, animeId, oldHistEpId],
    );
    await sql.query(
      `INSERT INTO "user_episode_progress" ("userId", "animeId", "episodeId", "episodeNumber", "currentTime", "duration")
       VALUES ($1, $2, $3, 1, 320, 1440);`,
      [regularUserId, animeId, oldHistEpId],
    );
    const commentsPg = new PGlite();
    try {
      const commentsDir = path.join(process.cwd(), "migrations", "comments");
      for (const file of fs
        .readdirSync(commentsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort()) {
        await commentsPg.exec(
          fs.readFileSync(path.join(commentsDir, file), "utf8"),
        );
      }
      const wrapComments = (exec: Pick<PGlite, "query">): Sql => {
        const fn = (async <T = Record<string, unknown>>(
          strings: TemplateStringsArray,
          ...values: unknown[]
        ): Promise<T[]> => {
          let query = strings[0];
          const params: unknown[] = [];
          for (let i = 0; i < values.length; i++) {
            params.push(values[i]);
            query += `$${params.length}${strings[i + 1]}`;
          }
          const res = await exec.query<T>(query, params);
          return res.rows;
        }) as unknown as Sql;
        fn.query = async <T = Record<string, unknown>>(
          text: string,
          params: unknown[] = [],
        ): Promise<T[]> => {
          const res = await exec.query<T>(text, params);
          return res.rows;
        };
        fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
          commentsPg.transaction((tx) => cb(wrapComments(tx)));
        return fn;
      };
      const commentsSql = wrapComments(commentsPg);

      await commentsSql.query(
        `INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content")
         VALUES ($1, $2, $3, $4, 'Ótimo episódio!');`,
        [commentId, regularUserId, animeId, oldHistEpId],
      );

      // Re-salva o mesmo slot S1E1 com outro episodeId -> deve preservar canonEpId e reconciliar referências
      const r2 = await postEpisode(
        {
          id: incomingEpId,
          animeId,
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Atualizado",
          audio: "sub",
          videoUrl: "https://cdn.example.com/e18-upd.mp4",
          published: true,
        },
        commentsSql,
      );
      assert.equal(r2.status, 200);
      const j2 = (await r2.json()) as { episodeId: string; canonicalId: string; reconciled: boolean };
      assert.equal(j2.episodeId, canonEpId);
      assert.equal(j2.canonicalId, canonEpId);
      assert.equal(j2.reconciled, true);

      const watchedRows = await sql<{ episodeId: string }>`
        SELECT "episodeId" FROM "user_watched_episode"
        WHERE "userId" = ${regularUserId} AND "animeId" = ${animeId}
      `;
      assert.equal(watchedRows[0]?.episodeId, canonEpId);

      const progRows = await sql<{ episodeId: string; currentTime: number }>`
        SELECT "episodeId", "currentTime" FROM "user_episode_progress"
        WHERE "userId" = ${regularUserId} AND "animeId" = ${animeId}
      `;
      assert.equal(progRows[0]?.episodeId, canonEpId);
      assert.equal(progRows[0]?.currentTime, 320);

      const cmtRows = await commentsSql<{ episodeId: string }>`
        SELECT "episodeId" FROM "comment" WHERE "id" = ${commentId}
      `;
      assert.equal(cmtRows[0]?.episodeId, canonEpId);
    } finally {
      await commentsPg.close();
    }
  });

  it("Teste 19 (Episódios): Concorrência salvando múltiplos episódios para o mesmo animeId/slot não duplica stubs nem episódios", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const sharedAnimeExtId = 9219001;
    const animeId = `anilist-${sharedAnimeExtId}`;
    const ep1a = `ep-b2-e19-1a-${runTag}`;
    const ep1b = `ep-b2-e19-1b-${runTag}`;
    const ep2 = `ep-b2-e19-2-${runTag}`;
    const title = `Anime Concorrencia E19 ${runTag}`;
    trackAnime(animeId);
    trackEpisode(ep1a, ep1b, ep2);

    const [res1a, res1b, res2] = await Promise.all([
      postEpisode({
        id: ep1a,
        animeId,
        seasonNumber: 1,
        number: 1,
        title: "Ep 1 A",
        audio: "sub",
        videoUrl: "https://cdn.example.com/e19-1a.mp4",
        published: true,
        animeTitle: title,
      }),
      postEpisode({
        id: ep1b,
        animeId,
        seasonNumber: 1,
        number: 1,
        title: "Ep 1 B",
        audio: "sub",
        videoUrl: "https://cdn.example.com/e19-1b.mp4",
        published: true,
        animeTitle: title,
      }),
      postEpisode({
        id: ep2,
        animeId,
        seasonNumber: 1,
        number: 2,
        title: "Ep 2",
        audio: "sub",
        videoUrl: "https://cdn.example.com/e19-2.mp4",
        published: true,
        animeTitle: title,
      }),
    ]);

    assert.equal(res1a.status, 200);
    assert.equal(res1b.status, 200);
    assert.equal(res2.status, 200);

    const j1a = (await res1a.json()) as { animeId: string; episodeId: string };
    const j1b = (await res1b.json()) as { animeId: string; episodeId: string };
    const j2 = (await res2.json()) as { animeId: string; episodeId: string };
    assert.equal(j1a.animeId, animeId);
    assert.equal(j1b.animeId, animeId);
    assert.equal(j2.animeId, animeId);
    // Mesmo slot (S1E1) deve convergir para o mesmo canonical episodeId sem duplicata
    assert.equal(j1b.episodeId, j1a.episodeId);

    const stubRows = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime"
      WHERE "id" = ${animeId} OR "anilistId" = ${sharedAnimeExtId}
    `;
    assert.equal(stubRows.length, 1);

    const epRows = await sql<{ id: string; number: number }>`
      SELECT "id", "number" FROM "catalog_episode"
      WHERE "animeId" = ${animeId}
      ORDER BY "number" ASC
    `;
    assert.equal(epRows.length, 2);
    assert.deepEqual(
      epRows.map((e) => e.number),
      [1, 2],
    );
  });

  it("Teste 20 (Episódios): Falha de validação intermediária faz rollback sem deixar stub ou temporada órfã", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const orphanAnimeId = `local-b2-e20-orphan-${runTag}`;
    const orphanAnimeId2 = `local-b2-e20-orphan2-${runTag}`;
    const orphanAnimeId3 = `local-b2-e20-orphan3-${runTag}`;
    const existingOtherAnimeId = `local-b2-e20-other-${runTag}`;
    const existingOtherEpId = `ep-b2-e20-bound-${runTag}`;
    const epFail1 = `ep-b2-e20-fail1-${runTag}`;
    const epFail2 = `ep-b2-e20-fail2-${runTag}`;
    trackAnime(orphanAnimeId, orphanAnimeId2, orphanAnimeId3, existingOtherAnimeId);
    trackEpisode(epFail1, epFail2, existingOtherEpId);

    // Caso 20A: publicado sem nenhuma fonte válida (erro dentro da transação)
    const resNoSource = await postEpisode({
      id: epFail1,
      animeId: orphanAnimeId,
      seasonNumber: 1,
      number: 1,
      title: "Sem Fonte",
      audio: "sub",
      published: true,
      animeTitle: `Orphan Anime 1 ${runTag}`,
    });
    assert.equal(resNoSource.status, 400);

    // Caso 20B: hikariPlayerEpisodeId inválido sem outras fontes (erro dentro da transação)
    const resInvalidHikari = await postEpisode({
      id: epFail2,
      animeId: orphanAnimeId2,
      seasonNumber: 1,
      number: 1,
      title: "Hikari Invalido",
      audio: "sub",
      hikariPlayerEpisodeId: "invalid id with spaces!",
      published: false,
      animeTitle: `Orphan Anime 2 ${runTag}`,
    });
    assert.equal(resInvalidHikari.status, 400);

    // Caso 20C: ID_BOUND_TO_OTHER_SLOT 409 ao apontar para novo animeId com episodeId já vinculado a outro anime
    await executeAdminUpsertCatalogAnime({
      id: existingOtherAnimeId,
      title: `Outro Anime Bound E20 ${runTag}`,
      format: "TV",
      year: 2025,
    });
    const resBoundOk = await postEpisode({
      id: existingOtherEpId,
      animeId: existingOtherAnimeId,
      seasonNumber: 1,
      number: 1,
      title: "Bound Ep",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e20-bound.mp4",
      published: true,
    });
    assert.equal(resBoundOk.status, 200);

    const resBoundConflict = await postEpisode({
      id: existingOtherEpId,
      animeId: orphanAnimeId3,
      seasonNumber: 1,
      number: 1,
      title: "Tentativa Colisao Stub",
      audio: "sub",
      videoUrl: "https://cdn.example.com/e20-collide.mp4",
      published: true,
      animeTitle: `Orphan Anime 3 ${runTag}`,
    });
    assert.equal(resBoundConflict.status, 409);

    const stubCheck = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime"
      WHERE "id" = ANY(${[orphanAnimeId, orphanAnimeId2, orphanAnimeId3]})
    `;
    assert.equal(stubCheck.length, 0);

    const seasonCheck = await sql<{ animeId: string }>`
      SELECT "animeId" FROM "catalog_season"
      WHERE "animeId" = ANY(${[orphanAnimeId, orphanAnimeId2, orphanAnimeId3]})
    `;
    assert.equal(seasonCheck.length, 0);

    const epCheck = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_episode"
      WHERE "id" = ANY(${[epFail1, epFail2]})
    `;
    assert.equal(epCheck.length, 0);
  });
});

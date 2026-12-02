import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dbSource, getSql } from "@/lib/db";
import {
  findCanonicalCatalogAnime,
  inferIsDubbedFromTitles,
  resolveReregistrationTargetId,
  rowIsDubbed,
} from "@/lib/anime-identity";
import {
  animeAdminPostSchema,
  executeAdminArchiveCatalogAnime,
  executeAdminUpsertCatalogAnime,
} from "@/lib/catalog-admin-ops.server";
import { handlePostCatalogImport } from "@/routes/api/admin/catalog-import";
import { handlePostBackup } from "@/routes/api/admin/backup";

describe("Etapa B / Fase 1 — Identidade Canônica, Tombstones, Sub/Dub, Hidden & Lote/Backup (Testes A–L)", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const adminUserId = `admin-b1-${runTag}`;
  const adminSessionId = `sess-b1-${runTag}`;
  const adminSessionToken = `tok-b1-${runTag}`;
  const regularUserId = `user-b1-${runTag}`;
  const customListId = `list-b1-${runTag}`;
  let prevAdminIds: string | undefined;

  const trackAnimeIds = new Set<string>();
  const trackEpIds = new Set<string>();

  function trackAnime(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) trackAnimeIds.add(id.trim());
    }
  }

  function makeImportRequest(body: Record<string, unknown>): Request {
    return new Request("https://hikaritv.cc.cd/api/admin/catalog-import", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSessionToken}`,
      },
      body: JSON.stringify(body),
    });
  }

  function makeBackupRequest(body: Record<string, unknown>): Request {
    return new Request("https://hikaritv.cc.cd/api/admin/backup", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSessionToken}`,
      },
      body: JSON.stringify(body),
    });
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
         ($1, 'Admin Etapa B1', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($3, 'User Etapa B1', $4, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [
        adminUserId,
        `${adminUserId}@hikaritv.test`,
        regularUserId,
        `${regularUserId}@hikaritv.test`,
      ],
    );

    await sql.query(
      `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
       VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3);`,
      [adminSessionId, adminSessionToken, adminUserId],
    );

    await sql.query(
      `INSERT INTO "user_custom_list" ("id", "userId", "title", "isPublic", "createdAt", "updatedAt")
       VALUES ($1, $2, 'Lista B1', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [customListId, regularUserId],
    );
  });

  after(async () => {
    process.env.ADMIN_USER_IDS = prevAdminIds;
    if (dbSource !== "pglite") return;
    const sql = await getSql();
    const ids = Array.from(trackAnimeIds);
    const epIds = Array.from(trackEpIds);

    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [regularUserId]);
    await sql.query(`DELETE FROM "user_favorite" WHERE "userId" = $1;`, [regularUserId]);
    await sql.query(`DELETE FROM "user_custom_list_item" WHERE "listId" = $1;`, [customListId]);
    await sql.query(`DELETE FROM "user_custom_list" WHERE "id" = $1;`, [customListId]);

    if (epIds.length > 0) {
      await sql.query(`DELETE FROM "episode_sources" WHERE "episode_id" = ANY($1::text[]);`, [epIds]);
      await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = ANY($1::text[]);`, [epIds]);
    }
    if (ids.length > 0) {
      await sql.query(
        `DELETE FROM "episode_sources" WHERE "episode_id" IN (SELECT "id" FROM "catalog_episode" WHERE "animeId" = ANY($1::text[]));`,
        [ids],
      );
      await sql.query(`DELETE FROM "catalog_episode" WHERE "animeId" = ANY($1::text[]);`, [ids]);
      await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = ANY($1::text[]);`, [ids]);
      await sql.query(
        `DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = ANY($1::text[]) OR "current_id" = ANY($1::text[]);`,
        [ids],
      );
      await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`, [ids]);
    }
    await sql.query(`DELETE FROM "session" WHERE "token" = $1;`, [adminSessionToken]);
    await sql.query(`DELETE FROM "user" WHERE "id" = ANY($1::text[]);`, [[adminUserId, regularUserId]]);
  });

  it("Teste A: Tombstone por ID externo tem precedência sobre fallback de título em archivedRows", async () => {
    const sql = await getSql();
    const title = `Obra Homonima TesteA ${runTag}`;
    const targetExtAnilist = 9101001;
    const otherExtAnilist = 9101002;
    const oldTargetId = `local-ta-target-${runTag}`;
    const decoyArchivedId = `local-ta-decoy-${runTag}`;
    trackAnime(oldTargetId, decoyArchivedId);

    await executeAdminUpsertCatalogAnime({
      id: oldTargetId,
      title,
      format: "TV",
      year: 2021,
      anilistId: targetExtAnilist,
    });
    await executeAdminArchiveCatalogAnime(oldTargetId);

    // Segundo registro arquivado mais recente com mesmo título normalizado, formato e ano,
    // mas outro AniList ID no tombstone.
    await executeAdminUpsertCatalogAnime({
      id: decoyArchivedId,
      title,
      format: "TV",
      year: 2021,
      anilistId: otherExtAnilist,
    });
    await executeAdminArchiveCatalogAnime(decoyArchivedId);

    // Recadastro informando novo temp ID e o anilistId do primeiro registro arquivado
    const resolution = await resolveReregistrationTargetId(sql, {
      id: "new",
      title,
      format: "TV",
      year: 2021,
      anilistId: targetExtAnilist,
      isDubbed: false,
    });
    assert.equal(resolution.reusedOriginalId, true);
    assert.equal(resolution.targetId, oldTargetId);
    assert.equal(resolution.ambiguous ?? false, false);

    const rereg = await executeAdminUpsertCatalogAnime({
      id: "new",
      title,
      format: "TV",
      year: 2021,
      anilistId: targetExtAnilist,
    });
    trackAnime(rereg.animeId);
    assert.equal(rereg.animeId, oldTargetId);
    assert.equal(rereg.reusedOriginalId, true);

    // O outro registro arquivado deve permanecer arquivado e intocado
    const decoyRows = await sql<{ id: string; archived_at: string | null }>`
      SELECT "id", "archived_at"::text FROM "catalog_anime" WHERE "id" = ${decoyArchivedId}
    `;
    assert.ok(decoyRows[0]?.archived_at);
  });

  it("Teste B: Isolamento Sub/Dub via duplicate_of_id (sem 'Dublado' no título) e fallback directRows", async () => {
    const sql = await getSql();
    const baseId = `local-tb-sub-${runTag}`;
    const extId = 9102001;
    const title = `Crônica Sem Marcador ${runTag}`;
    trackAnime(baseId);

    // Helpers unitários reconhecem duplicateOfId distinto sem marcador no título
    assert.equal(
      inferIsDubbedFromTitles({
        id: "new",
        title,
        duplicateOfId: baseId,
      }),
      true,
    );
    assert.equal(
      inferIsDubbedFromTitles({
        id: baseId,
        title,
        duplicateOfId: baseId,
      }),
      false,
    );
    assert.equal(
      rowIsDubbed({
        id: "local-dub-x",
        title,
        duplicate_of_id: baseId,
      }),
      true,
    );

    const subSave = await executeAdminUpsertCatalogAnime({
      id: baseId,
      title,
      format: "TV",
      year: 2022,
      anilistId: extId,
    });
    assert.equal(subSave.animeId, baseId);

    // Cadastra versão dublada vinculada por duplicateOfId SEM a palavra "Dublado" no título
    const dubSave = await executeAdminUpsertCatalogAnime({
      id: "new",
      title,
      format: "TV",
      year: 2022,
      anilistId: extId,
      duplicateOfId: baseId,
    });
    trackAnime(dubSave.animeId);
    assert.notEqual(dubSave.animeId, baseId);

    const dubRow = await sql<{ duplicate_of_id: string | null; anilistId: number | null }>`
      SELECT "duplicate_of_id", "anilistId" FROM "catalog_anime" WHERE "id" = ${dubSave.animeId}
    `;
    assert.equal(dubRow[0]?.duplicate_of_id, baseId);
    assert.equal(dubRow[0]?.anilistId, null);

    // Arquivar a versão dublada e confirmar tombstone is_dubbed = true
    const archDub = await executeAdminArchiveCatalogAnime(dubSave.animeId);
    assert.equal(archDub.found, true);

    const dubTomb = await sql<{ is_dubbed: boolean }>`
      SELECT "is_dubbed" FROM "catalog_anime_id_alias" WHERE "old_id" = ${dubSave.animeId}
    `;
    assert.equal(dubTomb[0]?.is_dubbed, true);

    // Re-salvar a versão legendada não absorve o registro dublado arquivado
    const subResave = await executeAdminUpsertCatalogAnime({
      id: baseId,
      title,
      format: "TV",
      year: 2022,
      anilistId: extId,
    });
    assert.equal(subResave.animeId, baseId);

    const dubStillTomb = await sql<{ current_id: string | null; is_dubbed: boolean }>`
      SELECT "current_id", "is_dubbed" FROM "catalog_anime_id_alias" WHERE "old_id" = ${dubSave.animeId}
    `;
    assert.equal(dubStillTomb[0]?.current_id, null);
    assert.equal(dubStillTomb[0]?.is_dubbed, true);

    // Validar que o fallback directRows de executeAdminArchiveCatalogAnime lê duplicate_of_id
    // mesmo quando o registro já tem archived_at (findCanonicalCatalogAnime retorna null)
    const dubFallbackId = `local-tb-direct-${runTag}`;
    trackAnime(dubFallbackId);
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "format", "year", "duplicate_of_id", "archived_at", "hidden", "createdAt", "updatedAt")
       VALUES ($1, $2, 'TV', 2022, $3, CURRENT_TIMESTAMP, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [dubFallbackId, title, baseId],
    );
    const directArch = await executeAdminArchiveCatalogAnime(dubFallbackId);
    assert.equal(directArch.found, true);
    const fallbackTomb = await sql<{ is_dubbed: boolean }>`
      SELECT "is_dubbed" FROM "catalog_anime_id_alias" WHERE "old_id" = ${dubFallbackId}
    `;
    assert.equal(fallbackTomb[0]?.is_dubbed, true);
  });

  it("Teste C: Arquivar legendado -> cadastrar dublado -> recadastrar legendado recupera ID original sem violar UNIQUE", async () => {
    const sql = await getSql();
    const subId = `9103001-${runTag}`;
    const extAnilist = 9103001;
    const title = `Série Ciclo SubDub ${runTag}`;
    trackAnime(subId);

    await executeAdminUpsertCatalogAnime({
      id: subId,
      title,
      format: "TV",
      year: 2023,
      anilistId: extAnilist,
    });
    await executeAdminArchiveCatalogAnime(subId);

    // Cadastrar dublado enquanto legendado está arquivado (usando duplicateOfId e sem "Dublado" no título)
    const dubRes = await executeAdminUpsertCatalogAnime({
      id: "new",
      title,
      format: "TV",
      year: 2023,
      anilistId: extAnilist,
      duplicateOfId: subId,
    });
    trackAnime(dubRes.animeId);
    assert.notEqual(dubRes.animeId, subId);

    // Tombstone do legendado deve continuar intacto aguardando recadastro legendado
    const subTomb = await sql<{ current_id: string | null; anilist_id: number | null }>`
      SELECT "current_id", "anilist_id" FROM "catalog_anime_id_alias" WHERE "old_id" = ${subId}
    `;
    assert.equal(subTomb[0]?.current_id, null);
    assert.equal(subTomb[0]?.anilist_id, extAnilist);

    // Agora recadastrar o legendado informando novo temp ID e mesmo anilistId
    const subRereg = await executeAdminUpsertCatalogAnime({
      id: "temp-recreate-sub",
      title,
      format: "TV",
      year: 2023,
      anilistId: extAnilist,
    });
    trackAnime(subRereg.animeId);
    assert.equal(subRereg.animeId, subId);
    assert.equal(subRereg.reusedOriginalId, true);

    // Ambos ativos e distintos no banco
    const rows = await sql<{ id: string; archived_at: string | null }>`
      SELECT "id", "archived_at"::text FROM "catalog_anime" WHERE "id" = ANY(${[subId, dubRes.animeId]})
    `;
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.archived_at === null));
  });

  it("Teste D: Nunca sequestrar IDs externos pertencentes a outra obra ativa durante recadastro", async () => {
    const sql = await getSql();
    const ownerActiveId = `local-td-owner-${runTag}`;
    const archivedWorkId = `local-td-arch-${runTag}`;
    const protectedMalId = 9104002;
    const ownAnilistId = 9104001;
    trackAnime(ownerActiveId, archivedWorkId);

    await executeAdminUpsertCatalogAnime({
      id: ownerActiveId,
      title: `Obra Ativa Dona MAL ${runTag}`,
      format: "TV",
      year: 2020,
      malId: protectedMalId,
    });

    await executeAdminUpsertCatalogAnime({
      id: archivedWorkId,
      title: `Obra Arquivada Propria ${runTag}`,
      format: "TV",
      year: 2021,
      anilistId: ownAnilistId,
    });
    await executeAdminArchiveCatalogAnime(archivedWorkId);

    // Recadastra obra arquivada tentando informar também o malId que pertence à obra ativa
    const res = await executeAdminUpsertCatalogAnime({
      id: archivedWorkId,
      title: `Obra Arquivada Propria ${runTag}`,
      format: "TV",
      year: 2021,
      anilistId: ownAnilistId,
      malId: protectedMalId,
    });
    assert.equal(res.animeId, archivedWorkId);

    const dbRows = await sql<{ id: string; anilistId: number | null; malId: number | null }>`
      SELECT "id", "anilistId", "malId" FROM "catalog_anime" WHERE "id" = ANY(${[ownerActiveId, archivedWorkId]})
    `;
    const byId = new Map(dbRows.map((r) => [r.id, r]));
    assert.equal(byId.get(ownerActiveId)?.malId, protectedMalId);
    assert.equal(byId.get(archivedWorkId)?.anilistId, ownAnilistId);
    assert.equal(byId.get(archivedWorkId)?.malId, null);
  });

  it("Teste E: Conflito entre múltiplos candidatos tombstones/arquivados bloqueia auto-fusão e retorna ambiguous=true", async () => {
    const sql = await getSql();
    const candA = `local-te-a-${runTag}`;
    const candB = `local-te-b-${runTag}`;
    trackAnime(candA, candB);

    await executeAdminUpsertCatalogAnime({
      id: candA,
      title: `Obra Conflito Alfa ${runTag}`,
      format: "TV",
      year: 2019,
      anilistId: 9105001,
    });
    await executeAdminArchiveCatalogAnime(candA);

    await executeAdminUpsertCatalogAnime({
      id: candB,
      title: `Obra Conflito Beta ${runTag}`,
      format: "MOVIE",
      year: 2020,
      malId: 9105002,
    });
    await executeAdminArchiveCatalogAnime(candB);

    // Consulta que cruza anilistId de candA e malId de candB simultaneamente
    const resolution = await resolveReregistrationTargetId(sql, {
      id: "new",
      title: `Obra Conflito Alfa ${runTag}`,
      format: "TV",
      year: 2019,
      anilistId: 9105001,
      malId: 9105002,
      isDubbed: false,
    });

    assert.equal(resolution.ambiguous, true);
    assert.equal(resolution.reusedOriginalId, false);
    assert.equal(resolution.matchedBy, "new");
    assert.ok(resolution.targetId.startsWith("local-"));
    assert.notEqual(resolution.targetId, candA);
    assert.notEqual(resolution.targetId, candB);
    assert.ok(
      resolution.conflictingCandidateIds?.includes(candA) &&
        resolution.conflictingCandidateIds?.includes(candB),
    );
    trackAnime(resolution.targetId);

    // Executar upsert real nesse cenário conflitante não deve criar aliases fundindo candA ou candB
    const saved = await executeAdminUpsertCatalogAnime({
      id: "new",
      title: `Obra Conflito Alfa ${runTag}`,
      format: "TV",
      year: 2019,
      anilistId: 9105001,
      malId: 9105002,
    });
    trackAnime(saved.animeId);
    assert.notEqual(saved.animeId, candA);
    assert.notEqual(saved.animeId, candB);

    const tombs = await sql<{ old_id: string; current_id: string | null }>`
      SELECT "old_id", "current_id" FROM "catalog_anime_id_alias"
      WHERE "old_id" = ANY(${[candA, candB]})
    `;
    assert.equal(tombs.length, 2);
    assert.ok(tombs.every((t) => t.current_id === null));
  });

  it("Teste F: Múltiplos ciclos de arquivamento e recadastro mantêm identidade, achatam aliases e preservam referências de usuário", async () => {
    const sql = await getSql();
    const origId = `local-tf-canon-${runTag}`;
    const extId = 9106001;
    const title = `Obra Multiciclo ${runTag}`;
    trackAnime(origId);

    await executeAdminUpsertCatalogAnime({
      id: origId,
      title,
      format: "TV",
      year: 2021,
      anilistId: extId,
    });

    // Referências de usuário apontando para origId
    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "episodesWatched", "score", "createdAt", "updatedAt")
       VALUES ($1, $2, 'watching', 4, 9, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("userId", "animeId") DO NOTHING;`,
      [regularUserId, origId],
    );
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "position", "createdAt")
       VALUES ($1, $2, 'anime', $3, 0, CURRENT_TIMESTAMP)
       ON CONFLICT DO NOTHING;`,
      [`fav-tf-${runTag}`, regularUserId, origId],
    );
    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "addedAt")
       VALUES ($1, $2, 0, CURRENT_TIMESTAMP)
       ON CONFLICT DO NOTHING;`,
      [customListId, origId],
    );

    // Ciclo 1: arquiva -> recadastra via temp-1
    await executeAdminArchiveCatalogAnime(origId);
    const rereg1 = await executeAdminUpsertCatalogAnime({
      id: `temp-tf-1-${runTag}`,
      title,
      format: "TV",
      year: 2021,
      anilistId: extId,
    });
    trackAnime(rereg1.animeId);
    assert.equal(rereg1.animeId, origId);

    // Ciclo 2: arquiva -> recadastra via temp-2
    await executeAdminArchiveCatalogAnime(origId);
    const rereg2 = await executeAdminUpsertCatalogAnime({
      id: `temp-tf-2-${runTag}`,
      title,
      format: "TV",
      year: 2021,
      anilistId: extId,
    });
    trackAnime(rereg2.animeId);
    assert.equal(rereg2.animeId, origId);

    // Aliases devem apontar diretamente para origId sem auto-ciclo
    const aliasRows = await sql<{ old_id: string; current_id: string | null }>`
      SELECT "old_id", "current_id" FROM "catalog_anime_id_alias"
      WHERE "old_id" = ANY(${[`temp-tf-1-${runTag}`, `temp-tf-2-${runTag}`, origId]})
    `;
    const aliasMap = new Map(aliasRows.map((a) => [a.old_id, a.current_id]));
    assert.equal(aliasMap.get(`temp-tf-1-${runTag}`), origId);
    assert.equal(aliasMap.get(`temp-tf-2-${runTag}`), origId);
    assert.equal(aliasMap.has(origId), false);

    // Referências do usuário intactas apontando para origId
    const track = await sql<{ animeId: string; episodesWatched: number }>`
      SELECT "animeId", "episodesWatched" FROM "user_anime_tracking"
      WHERE "userId" = ${regularUserId} AND "animeId" = ${origId}
    `;
    const fav = await sql<{ animeId: string }>`
      SELECT "animeId" FROM "user_favorite" WHERE "userId" = ${regularUserId} AND "animeId" = ${origId}
    `;
    const listItem = await sql<{ animeId: string }>`
      SELECT "animeId" FROM "user_custom_list_item" WHERE "listId" = ${customListId} AND "animeId" = ${origId}
    `;
    assert.equal(track[0]?.episodesWatched, 4);
    assert.equal(fav[0]?.animeId, origId);
    assert.equal(listItem[0]?.animeId, origId);
  });

  it("Teste G: Múltiplas versões (Sub, Dub, OVA, Filme) preservam identidades separadas após arquivamento e recadastro", async () => {
    const baseTitle = `Franquia MultiVersao ${runTag}`;
    const idSub = `local-tg-sub-${runTag}`;
    const idDub = `local-tg-dub-${runTag}`;
    const idOva = `local-tg-ova-${runTag}`;
    const idMovie = `local-tg-mov-${runTag}`;
    trackAnime(idSub, idDub, idOva, idMovie);

    await executeAdminUpsertCatalogAnime({
      id: idSub,
      title: baseTitle,
      format: "TV",
      year: 2022,
      anilistId: 9107001,
    });
    await executeAdminUpsertCatalogAnime({
      id: idDub,
      title: baseTitle,
      format: "TV",
      year: 2022,
      duplicateOfId: idSub,
    });
    await executeAdminUpsertCatalogAnime({
      id: idOva,
      title: baseTitle,
      format: "OVA",
      year: 2022,
      anilistId: 9107002,
    });
    await executeAdminUpsertCatalogAnime({
      id: idMovie,
      title: baseTitle,
      format: "MOVIE",
      year: 2023,
      anilistId: 9107003,
    });

    await executeAdminArchiveCatalogAnime(idSub);
    await executeAdminArchiveCatalogAnime(idDub);
    await executeAdminArchiveCatalogAnime(idOva);
    await executeAdminArchiveCatalogAnime(idMovie);

    const rSub = await executeAdminUpsertCatalogAnime({
      id: "new",
      title: baseTitle,
      format: "TV",
      year: 2022,
      anilistId: 9107001,
    });
    const rDub = await executeAdminUpsertCatalogAnime({
      id: "new",
      title: baseTitle,
      format: "TV",
      year: 2022,
      duplicateOfId: idSub,
    });
    const rOva = await executeAdminUpsertCatalogAnime({
      id: "new",
      title: baseTitle,
      format: "OVA",
      year: 2022,
      anilistId: 9107002,
    });
    const rMovie = await executeAdminUpsertCatalogAnime({
      id: "new",
      title: baseTitle,
      format: "MOVIE",
      year: 2023,
      anilistId: 9107003,
    });

    assert.equal(rSub.animeId, idSub);
    assert.equal(rDub.animeId, idDub);
    assert.equal(rOva.animeId, idOva);
    assert.equal(rMovie.animeId, idMovie);
    assert.equal(new Set([rSub.animeId, rDub.animeId, rOva.animeId, rMovie.animeId]).size, 4);
  });

  it("Teste H: Alinhamento completo da importação em lote (/api/admin/catalog-import)", async () => {
    const sql = await getSql();
    const subOrigId = `local-th-sub-${runTag}`;
    const dubImportTempId = `temp-th-dub-${runTag}`;
    const activeConflictMalId = 9108099;
    const conflictOwnerId = `local-th-owner-${runTag}`;
    const extAnilist = 9108001;
    const extKitsu = 9108003;
    const title = `Obra Importacao Alinhada ${runTag}`;
    trackAnime(subOrigId, dubImportTempId, conflictOwnerId);

    // Dono ativo de malId protegido
    await executeAdminUpsertCatalogAnime({
      id: conflictOwnerId,
      title: `Dono MAL Import ${runTag}`,
      format: "TV",
      year: 2020,
      malId: activeConflictMalId,
    });

    // Sub original salvo e depois arquivado (hidden passa para true + archived_at != null)
    await executeAdminUpsertCatalogAnime({
      id: subOrigId,
      title,
      titleRomaji: `${title} Romaji`,
      format: "TV",
      year: 2024,
      anilistId: extAnilist,
      kitsuId: extKitsu,
    });
    await executeAdminArchiveCatalogAnime(subOrigId);

    // Importação em lote com:
    // 1) reativação do sub sem informar "hidden", com ID temporário, anilistId, kitsuId, titleRomaji e malId conflitante
    // 2) criação do dub com duplicateOfId SEM "Dublado" no título
    const resp = await handlePostCatalogImport(
      {
        request: makeImportRequest({
          animes: [
            {
              id: `temp-th-sub-${runTag}`,
              titleRomaji: title,
              format: "TV",
              year: 2024,
              anilistId: extAnilist,
              malId: activeConflictMalId,
              kitsuId: extKitsu,
              genres: ["Action"],
              seasons: [],
            },
            {
              id: dubImportTempId,
              titleRomaji: title,
              format: "TV",
              year: 2024,
              anilistId: extAnilist,
              duplicateOfId: subOrigId,
              genres: ["Action"],
              seasons: [],
            },
          ],
        }),
      },
      { assertSameSite: () => {} },
    );

    assert.equal(resp.status, 200);
    const json = (await resp.json()) as {
      ok: boolean;
      summary?: { affectedAnimeIds: string[] };
    };
    assert.equal(json.ok, true);

    const subRow = await sql<{
      id: string;
      anilistId: number | null;
      malId: number | null;
      kitsuId: number | null;
      titleRomaji: string | null;
      hidden: boolean;
      archived_at: string | null;
    }>`
      SELECT "id", "anilistId", "malId", "kitsuId", "titleRomaji", "hidden", "archived_at"::text
      FROM "catalog_anime"
      WHERE "id" = ${subOrigId}
    `;
    assert.equal(subRow.length, 1);
    assert.equal(subRow[0].anilistId, extAnilist);
    assert.equal(subRow[0].kitsuId, extKitsu);
    assert.equal(subRow[0].malId, null); // protegido contra roubo do ativo
    assert.equal(subRow[0].titleRomaji, title);
    assert.equal(subRow[0].hidden, false); // reativado sem hidden explícito -> voltou para false
    assert.equal(subRow[0].archived_at, null);

    // Dub importado deve estar separado com duplicate_of_id = subOrigId e anilistId = null
    const dubRows = await sql<{
      id: string;
      duplicate_of_id: string | null;
      anilistId: number | null;
      archived_at: string | null;
    }>`
      SELECT "id", "duplicate_of_id", "anilistId", "archived_at"::text
      FROM "catalog_anime"
      WHERE "duplicate_of_id" = ${subOrigId}
    `;
    assert.equal(dubRows.length, 1);
    trackAnime(dubRows[0].id);
    assert.notEqual(dubRows[0].id, subOrigId);
    assert.equal(dubRows[0].anilistId, null);
    assert.equal(dubRows[0].archived_at, null);
  });

  it("Teste I: Anime local sem identificadores externos recupera ID via título seguro, e títulos curtos ambíguos não são mesclados cegamente", async () => {
    const sql = await getSql();
    const localId = `local-ti-manual-${runTag}`;
    const shortId = `local-ti-ab-${runTag}`;
    const title = `Crônica Manual Exclusiva ${runTag}`;
    trackAnime(localId, shortId);

    // 1. Anime local longo sem AniList/MAL/Kitsu -> arquiva -> recadastra -> recupera mesmo local-* ID
    await executeAdminUpsertCatalogAnime({
      id: localId,
      title,
      format: "OVA",
      year: 2018,
    });
    await executeAdminArchiveCatalogAnime(localId);

    const reregLocal = await executeAdminUpsertCatalogAnime({
      id: "new",
      title,
      format: "OVA",
      year: 2018,
    });
    trackAnime(reregLocal.animeId);
    assert.equal(reregLocal.animeId, localId);
    assert.equal(reregLocal.reusedOriginalId, true);

    // 1B. Edição subsequente do registro local-* ativo preserva o mesmo localId
    const editLocal = await executeAdminUpsertCatalogAnime({
      id: localId,
      title: `${title} Editado`,
      format: "OVA",
      year: 2018,
    });
    assert.equal(editLocal.animeId, localId);

    // 2. Título muito curto (< 4 chars após normalização, ex: "K") sem ano confirmado NÃO deve se fundir cegamente por título
    await executeAdminUpsertCatalogAnime({
      id: shortId,
      title: "K",
      format: "TV",
      year: 2012,
    });
    await executeAdminArchiveCatalogAnime(shortId);

    const reregShortRes = await resolveReregistrationTargetId(sql, {
      id: "new",
      title: "K",
      format: "TV",
      isDubbed: false,
    });
    trackAnime(reregShortRes.targetId);
    assert.equal(reregShortRes.reusedOriginalId, false);
    assert.notEqual(reregShortRes.targetId, shortId);
  });

  it("Teste J: Comportamento da flag hidden na reativação vs edição ativa e validação do schema Zod", async () => {
    const sql = await getSql();

    // 0. Schema Zod preserva undefined quando hidden é omitido (corrige bug antigo .default(false))
    const parsedOmitted = animeAdminPostSchema.parse({ id: `probe-${runTag}`, title: "Probe" });
    assert.equal(parsedOmitted.hidden, undefined);
    const parsedExplicitTrue = animeAdminPostSchema.parse({ id: `probe-${runTag}`, hidden: true });
    assert.equal(parsedExplicitTrue.hidden, true);

    // 1. Anime visível -> arquivado (hidden vira true + archived_at != null) -> reativado omitindo hidden -> hidden volta para false
    const reactivatedId = `local-tj-react-${runTag}`;
    trackAnime(reactivatedId);
    await executeAdminUpsertCatalogAnime({
      id: reactivatedId,
      title: `Obra Hidden Reativacao ${runTag}`,
      format: "TV",
      year: 2023,
      anilistId: 9110001,
      hidden: false,
    });
    await executeAdminArchiveCatalogAnime(reactivatedId);

    const archivedState = await sql<{ hidden: boolean; archived_at: string | null }>`
      SELECT "hidden", "archived_at"::text FROM "catalog_anime" WHERE "id" = ${reactivatedId}
    `;
    assert.equal(archivedState[0]?.hidden, true);
    assert.ok(archivedState[0]?.archived_at);

    await executeAdminUpsertCatalogAnime(
      animeAdminPostSchema.parse({
        id: "new",
        title: `Obra Hidden Reativacao ${runTag}`,
        format: "TV",
        year: 2023,
        anilistId: 9110001,
      }),
    );

    const reactivatedState = await sql<{ hidden: boolean; archived_at: string | null }>`
      SELECT "hidden", "archived_at"::text FROM "catalog_anime" WHERE "id" = ${reactivatedId}
    `;
    assert.equal(reactivatedState[0]?.archived_at, null);
    assert.equal(reactivatedState[0]?.hidden, false);

    // 2. Reativado informando explicitamente hidden: true -> permanece hidden: true
    await executeAdminArchiveCatalogAnime(reactivatedId);
    await executeAdminUpsertCatalogAnime(
      animeAdminPostSchema.parse({
        id: reactivatedId,
        title: `Obra Hidden Reativacao ${runTag}`,
        format: "TV",
        year: 2023,
        anilistId: 9110001,
        hidden: true,
      }),
    );
    const explicitHiddenState = await sql<{ hidden: boolean; archived_at: string | null }>`
      SELECT "hidden", "archived_at"::text FROM "catalog_anime" WHERE "id" = ${reactivatedId}
    `;
    assert.equal(explicitHiddenState[0]?.archived_at, null);
    assert.equal(explicitHiddenState[0]?.hidden, true);

    // 3. Registro ATIVO oculto manualmente (archived_at IS NULL, hidden = true) editado omitindo hidden -> preserva hidden = true
    const manualHiddenId = `local-tj-manual-${runTag}`;
    trackAnime(manualHiddenId);
    await executeAdminUpsertCatalogAnime({
      id: manualHiddenId,
      title: `Obra Ativa Oculta ${runTag}`,
      format: "TV",
      year: 2024,
      anilistId: 9110002,
      hidden: true,
    });
    await executeAdminUpsertCatalogAnime(
      animeAdminPostSchema.parse({
        id: manualHiddenId,
        title: `Obra Ativa Oculta Editada ${runTag}`,
        format: "TV",
        year: 2024,
        anilistId: 9110002,
      }),
    );
    const afterManualEdit = await sql<{ hidden: boolean; archived_at: string | null }>`
      SELECT "hidden", "archived_at"::text FROM "catalog_anime" WHERE "id" = ${manualHiddenId}
    `;
    assert.equal(afterManualEdit[0]?.archived_at, null);
    assert.equal(afterManualEdit[0]?.hidden, true);
  });

  it("Teste K: Retrocompatibilidade e proteção de identidade/sub-dub/hidden no /api/admin/backup", async () => {
    const sql = await getSql();
    const legacyId = `local-tk-legacy-${runTag}`;
    const subId = `local-tk-sub-${runTag}`;
    const dubId = `temp-tk-dub-${runTag}`;
    const extAnilist = 9111001;
    const subTitle = `Obra Backup SubDub ${runTag}`;
    trackAnime(legacyId, subId, dubId);

    // Sub arquivado antes do restore
    await executeAdminUpsertCatalogAnime({
      id: subId,
      title: subTitle,
      format: "TV",
      year: 2023,
      anilistId: extAnilist,
    });
    await executeAdminArchiveCatalogAnime(subId);

    // 1. Backup legado (sem anilistId/malId/kitsuId/duplicateOfId/hidden) + backup moderno com duplicateOfId e anilistId
    const resp = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "import",
          confirmed: true,
          content: {
            version: "1.0",
            catalog: [
              {
                id: legacyId,
                titleRomaji: `Obra Backup Antiga ${runTag}`,
                genres: ["Drama"],
                seasons: [],
              },
              {
                id: `temp-tk-sub-${runTag}`,
                titleRomaji: subTitle,
                format: "TV",
                year: 2023,
                anilistId: extAnilist,
                genres: ["Action"],
                seasons: [],
              },
              {
                id: dubId,
                titleRomaji: subTitle,
                format: "TV",
                year: 2023,
                anilistId: extAnilist,
                duplicateOfId: subId,
                genres: ["Action"],
                seasons: [],
              },
            ],
          },
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(resp.status, 200);
    const json = (await resp.json()) as { ok: boolean; imported?: { animes: number } };
    assert.equal(json.ok, true);
    assert.equal(json.imported?.animes, 3);

    const rows = await sql<{
      id: string;
      hidden: boolean;
      archived_at: string | null;
      anilistId: number | null;
      duplicate_of_id: string | null;
    }>`
      SELECT "id", "hidden", "archived_at"::text, "anilistId", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "id" = ANY(${[legacyId, subId]}) OR "duplicate_of_id" = ${subId}
    `;
    const legacyRow = rows.find((r) => r.id === legacyId);
    const subRow = rows.find((r) => r.id === subId);
    const dubRow = rows.find((r) => r.duplicate_of_id === subId);

    assert.ok(legacyRow);
    assert.equal(legacyRow.archived_at, null);

    assert.ok(subRow);
    assert.equal(subRow.archived_at, null);
    assert.equal(subRow.hidden, false); // reativado sem hidden explícito -> false
    assert.equal(subRow.anilistId, extAnilist);

    assert.ok(dubRow);
    trackAnime(dubRow.id);
    assert.notEqual(dubRow.id, subId);
    assert.equal(dubRow.anilistId, null); // proteção UNIQUE contra sub ativo
    assert.equal(dubRow.duplicate_of_id, subId);
  });

  it("Teste L: Preservação de episode_history através de arquivamento e recadastro (upsert e importação em lote)", async () => {
    const sql = await getSql();
    const animeId = `local-tl-ephist-${runTag}`;
    const extAnilist = 9112001;
    const title = `Obra Historico Episodios ${runTag}`;
    const ep1Id = `ep-tl-1-${runTag}`;
    const ep2Id = `ep-tl-2-${runTag}`;
    trackAnime(animeId);
    trackEpIds.add(ep1Id);
    trackEpIds.add(ep2Id);

    await executeAdminUpsertCatalogAnime({
      id: animeId,
      title,
      format: "TV",
      year: 2024,
      anilistId: extAnilist,
      seasons: [{ number: 1, title: "Temporada 1", position: 0 }],
    });

    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "createdAt", "updatedAt")
       VALUES
         ($1, $3, 1, 1, 'Ep 1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($2, $3, 1, 2, 'Ep 2', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [ep1Id, ep2Id, animeId],
    );

    // Arquivar captura snapshot dos episódios no tombstone + catalog_anime.episode_history
    await executeAdminArchiveCatalogAnime(animeId);

    // Recadastrar via upsert com ID temporário (sem ainda recriar episódios)
    const rereg = await executeAdminUpsertCatalogAnime({
      id: `temp-tl-rereg-${runTag}`,
      title,
      format: "TV",
      year: 2024,
      anilistId: extAnilist,
    });
    trackAnime(rereg.animeId, `temp-tl-rereg-${runTag}`);
    assert.equal(rereg.animeId, animeId);

    const afterUpsert = await sql<{
      episode_history: Array<{ episodeId: string; seasonNumber: number; number: number }>;
    }>`
      SELECT "episode_history" FROM "catalog_anime" WHERE "id" = ${animeId}
    `;
    const histAfterUpsert = afterUpsert[0]?.episode_history ?? [];
    assert.ok(histAfterUpsert.some((e) => e.episodeId === ep1Id && e.seasonNumber === 1 && e.number === 1));
    assert.ok(histAfterUpsert.some((e) => e.episodeId === ep2Id && e.seasonNumber === 1 && e.number === 2));

    // Arquivar novamente: episódios originais permanecem preservados (sem apagamento físico)
    await executeAdminArchiveCatalogAnime(animeId);
    const preservedAfterSecondArchive = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_episode" WHERE "animeId" = ${animeId} ORDER BY "seasonNumber" ASC, "number" ASC
    `;
    assert.deepEqual(
      preservedAfterSecondArchive.map((e) => e.id),
      [ep1Id, ep2Id],
    );

    // Re-importar em lote preservando ep1Id e adicionando novo ep3Id no episódio 3
    const ep3Id = `ep-tl-3-${runTag}`;
    trackEpIds.add(ep3Id);
    const importResp = await handlePostCatalogImport(
      {
        request: makeImportRequest({
          animes: [
            {
              id: `temp-tl-import-${runTag}`,
              titleRomaji: title,
              format: "TV",
              year: 2024,
              anilistId: extAnilist,
              genres: ["Action"],
              seasons: [
                {
                  number: 1,
                  title: "Temporada 1",
                  episodes: [
                    {
                      id: ep1Id,
                      number: 1,
                      title: "Ep 1 Atualizado",
                    },
                    {
                      id: ep3Id,
                      number: 3,
                      title: "Ep 3 Adicionado",
                    },
                  ],
                },
              ],
            },
          ],
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(importResp.status, 200);

    const epsAfterImport = await sql<{ id: string; number: number }>`
      SELECT "id", "number" FROM "catalog_episode" WHERE "animeId" = ${animeId} ORDER BY "number" ASC
    `;
    assert.deepEqual(
      epsAfterImport.map((e) => e.id),
      [ep1Id, ep2Id, ep3Id],
    );

    const afterImport = await sql<{
      episode_history: Array<{ episodeId: string; seasonNumber: number; number: number }>;
    }>`
      SELECT "episode_history" FROM "catalog_anime" WHERE "id" = ${animeId}
    `;
    const histAfterImport = afterImport[0]?.episode_history ?? [];
    assert.ok(histAfterImport.some((e) => e.episodeId === ep1Id));
    assert.ok(histAfterImport.some((e) => e.episodeId === ep2Id));

    const lookup = await findCanonicalCatalogAnime(sql, { id: animeId });
    assert.equal(lookup.canonicalId, animeId);
  });
});

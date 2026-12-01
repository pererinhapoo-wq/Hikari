import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dbSource, getSql, withTransaction, type Sql } from "@/lib/db";
import {
  reconcileAnimeIdentityReferences,
  resolveAnimeRelatedEntitiesFromDb,
  upsertAliasMapping,
} from "@/lib/anime-identity";
import {
  executeAdminArchiveCatalogAnime,
  executeAdminUpsertCatalogAnime,
} from "@/lib/catalog-admin-ops.server";
import { buildLocalAnimeFromDb } from "@/lib/catalog-server-overlay.server";
import {
  executeAddProfileFavorite,
  executeGetMyProfileFavorites,
  executeRemoveProfileFavorite,
} from "@/lib/profile-favorites.functions";

function createReadOnlyAuditSql(baseSql: Sql) {
  const writeQueries: string[] = [];
  const checkStatement = (text: string) => {
    const normalized = text.replace(/\s+/g, " ").trim().toUpperCase();
    if (
      /^(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|WITH\b.*\b(INSERT|UPDATE|DELETE))\b/.test(
        normalized,
      )
    ) {
      writeQueries.push(text.replace(/\s+/g, " ").trim());
    }
  };

  const proxy = new Proxy(baseSql as unknown as (...args: unknown[]) => unknown, {
    apply(target, thisArg, argArray) {
      const strings = argArray[0];
      if (Array.isArray(strings)) {
        checkStatement(strings.join("?"));
      }
      return Reflect.apply(target, thisArg, argArray);
    },
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "query" && typeof value === "function") {
        return (queryText: string, params?: unknown[]) => {
          checkStatement(String(queryText));
          return value.call(target, queryText, params);
        };
      }
      return value;
    },
  }) as unknown as Sql;

  return { sql: proxy, writeQueries };
}

describe("Etapa B / Fase 5 — Integridade de Entidades Relacionadas, Aliases, Sub/Dub e Favoritos (28 Testes)", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const userA = `user-a-b5-${runTag}`;
  const userB = `user-b-b5-${runTag}`;

  const createdAnimeIds = new Set<string>();
  const createdAliasIds = new Set<string>();
  const createdCharIds = new Set<string>();
  const createdStudioIds = new Set<string>();
  const createdCompanyIds = new Set<string>();
  const createdPersonIds = new Set<string>();

  function trackAnime(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) createdAnimeIds.add(id.trim());
    }
  }
  function trackAlias(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) createdAliasIds.add(id.trim());
    }
  }
  function trackChar(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) createdCharIds.add(id.trim());
    }
  }
  function trackStudio(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) createdStudioIds.add(id.trim());
    }
  }
  function trackCompany(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) createdCompanyIds.add(id.trim());
    }
  }
  function trackPerson(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) createdPersonIds.add(id.trim());
    }
  }

  async function seedAnime(
    sql: Sql,
    opts: {
      id: string;
      title: string;
      anilistId?: number | null;
      malId?: number | null;
      kitsuId?: number | null;
      format?: string | null;
      year?: number | null;
      duplicateOfId?: string | null;
      archivedAt?: string | null;
    },
  ) {
    trackAnime(opts.id);
    await sql`
      INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "malId", "kitsuId",
        "format", "year", "duplicate_of_id", "archived_at", "createdAt", "updatedAt"
      )
      VALUES (
        ${opts.id}, ${opts.title},
        ${opts.anilistId ?? null}, ${opts.malId ?? null}, ${opts.kitsuId ?? null},
        ${opts.format ?? "TV"}, ${opts.year ?? 2024},
        ${opts.duplicateOfId ?? null}, ${opts.archivedAt ?? null}::timestamptz,
        now(), now()
      )
      ON CONFLICT ("id") DO UPDATE SET
        "title" = EXCLUDED."title",
        "anilistId" = EXCLUDED."anilistId",
        "malId" = EXCLUDED."malId",
        "kitsuId" = EXCLUDED."kitsuId",
        "format" = EXCLUDED."format",
        "year" = EXCLUDED."year",
        "duplicate_of_id" = EXCLUDED."duplicate_of_id",
        "archived_at" = EXCLUDED."archived_at",
        "updatedAt" = now()
    `;
  }

  async function seedGlobalEntities(sql: Sql, suffix: string) {
    const charId = `char-${suffix}-${runTag}`;
    const char2Id = `char2-${suffix}-${runTag}`;
    const studioId = `studio-${suffix}-${runTag}`;
    const companyId = `company-${suffix}-${runTag}`;
    const personVaPtId = `person-vapt-${suffix}-${runTag}`;
    const personVaJpId = `person-vajp-${suffix}-${runTag}`;
    const personDirId = `person-dir-${suffix}-${runTag}`;

    trackChar(charId, char2Id);
    trackStudio(studioId);
    trackCompany(companyId);
    trackPerson(personVaPtId, personVaJpId, personDirId);

    await sql`
      INSERT INTO "catalog_character" ("id", "name", "nativeName", "imageUrl", "description")
      VALUES
        (${charId}, ${`Frieren ${suffix}`}, 'フリーレン', 'https://img/c1.jpg', 'Protagonista'),
        (${char2Id}, ${`Fern ${suffix}`}, 'フェルン', 'https://img/c2.jpg', 'Aprendiz')
      ON CONFLICT ("id") DO NOTHING
    `;
    await sql`
      INSERT INTO "catalog_studio" ("id", "name", "logoUrl", "establishedYear", "description")
      VALUES (${studioId}, ${`Madhouse ${suffix} ${runTag}`}, 'https://img/st.jpg', 1972, 'Estúdio')
      ON CONFLICT ("id") DO NOTHING
    `;
    await sql`
      INSERT INTO "catalog_company" ("id", "name", "logoUrl", "website")
      VALUES (${companyId}, ${`Toho ${suffix} ${runTag}`}, 'https://img/co.jpg', 'https://toho.example')
      ON CONFLICT ("id") DO NOTHING
    `;
    await sql`
      INSERT INTO "catalog_person" ("id", "name", "nativeName", "imageUrl", "biography")
      VALUES
        (${personVaPtId}, ${`Dubladora PT ${suffix}`}, null, 'https://img/vp.jpg', 'Dubladora oficial'),
        (${personVaJpId}, ${`Seiyuu JP ${suffix}`}, '種﨑敦美', 'https://img/vj.jpg', 'Japanese voice actor'),
        (${personDirId}, ${`Diretor ${suffix}`}, '斎藤圭一郎', 'https://img/dir.jpg', 'Diretor de animação')
      ON CONFLICT ("id") DO NOTHING
    `;

    return {
      charId,
      char2Id,
      studioId,
      companyId,
      personVaPtId,
      personVaJpId,
      personDirId,
    };
  }

  let baseSql: Sql;

  before(async () => {
    baseSql = await getSql();
    assert.equal(dbSource, "pglite", "Testes da Fase 5 devem rodar no pglite isolado");

    for (const [uid, nick] of [
      [userA, `uab5_${runTag}`],
      [userB, `ubb5_${runTag}`],
    ]) {
      await baseSql`
        INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
        VALUES (${uid}, ${nick}, ${`${uid}@test.local`}, true, now(), now())
        ON CONFLICT ("id") DO NOTHING
      `;
      await baseSql`
        INSERT INTO "profile" ("userId", "nick", "displayName", "accountType", "privacyFavorites")
        VALUES (${uid}, ${nick}, ${nick}, 'public', 'public')
        ON CONFLICT ("userId") DO NOTHING
      `;
    }
  });

  after(async () => {
    await baseSql`DELETE FROM "user_favorite" WHERE "userId" = ANY(${[userA, userB]})`;
    await baseSql`DELETE FROM "profile" WHERE "userId" = ANY(${[userA, userB]})`;
    await baseSql`DELETE FROM "user" WHERE "id" = ANY(${[userA, userB]})`;

    const allAnimes = Array.from(createdAnimeIds);
    const allAliases = Array.from(new Set([...createdAnimeIds, ...createdAliasIds]));
    if (allAliases.length > 0) {
      await baseSql`DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = ANY(${allAliases}) OR "current_id" = ANY(${allAliases})`;
    }
    if (allAnimes.length > 0) {
      await baseSql`DELETE FROM "catalog_anime" WHERE "id" = ANY(${allAnimes})`;
    }
    if (createdCharIds.size > 0) {
      await baseSql`DELETE FROM "catalog_character" WHERE "id" = ANY(${Array.from(createdCharIds)})`;
    }
    if (createdStudioIds.size > 0) {
      await baseSql`DELETE FROM "catalog_studio" WHERE "id" = ANY(${Array.from(createdStudioIds)})`;
    }
    if (createdCompanyIds.size > 0) {
      await baseSql`DELETE FROM "catalog_company" WHERE "id" = ANY(${Array.from(createdCompanyIds)})`;
    }
    if (createdPersonIds.size > 0) {
      await baseSql`DELETE FROM "catalog_person" WHERE "id" = ANY(${Array.from(createdPersonIds)})`;
    }
  });

  it("1. Confirma schema real, FKs ON DELETE CASCADE e ausência de coluna primaryOccupation em catalog_person", async () => {
    const colRows = await baseSql<{ column_name: string }>`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_name = 'catalog_person'
    `;
    const cols = colRows.map((c) => c.column_name);
    assert.ok(cols.includes("biography"));
    assert.equal(cols.includes("primaryOccupation"), false);

    const fkRows = await baseSql<{
      table_name: string;
      delete_rule: string;
    }>`
      SELECT tc.table_name, rc.delete_rule
      FROM information_schema.table_constraints tc
      JOIN information_schema.referential_constraints rc
        ON rc.constraint_name = tc.constraint_name
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_name IN (
          'anime_character', 'character_voice_actor',
          'anime_studio', 'anime_company', 'anime_staff', 'anime_alias'
        )
    `;
    assert.ok(fkRows.length >= 6);
    assert.ok(fkRows.every((f) => f.delete_rule === "CASCADE"));
  });

  it("2. Arquivamento lógico preserva 100% das entidades relacionadas no banco", async () => {
    const aid = `b5-t2-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t2");
    await seedAnime(baseSql, { id: aid, title: `Anime T2 ${runTag}`, anilistId: 950002 });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${aid}, ${ent.charId}, 'main')`;
    await baseSql`INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (${aid}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese')`;
    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${aid}, ${ent.studioId}, true)`;
    await baseSql`INSERT INTO "anime_company" ("animeId", "companyId", "role") VALUES (${aid}, ${ent.companyId}, 'producer')`;
    await baseSql`INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (${aid}, ${ent.personDirId}, 'Director')`;
    await baseSql`INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (${aid}, 'Frieren Alias T2', 'frieren alias t2')`;

    const archiveRes = await executeAdminArchiveCatalogAnime(aid);
    assert.equal(archiveRes.found, true);

    const adminResolved = await resolveAnimeRelatedEntitiesFromDb(baseSql, aid, {
      includeArchived: true,
    });
    assert.equal(adminResolved.found, true);
    assert.equal(adminResolved.archived, true);
    assert.equal(adminResolved.characters.length, 1);
    assert.equal(adminResolved.characters[0].voiceActors.length, 1);
    assert.equal(adminResolved.studios.length, 1);
    assert.equal(adminResolved.companies.length, 1);
    assert.equal(adminResolved.staff.length, 1);
    assert.equal(adminResolved.searchAliases.length, 1);
  });

  it("3. Recadastro com o mesmo ID reativa anime arquivado preservando todas as entidades relacionadas", async () => {
    const aid = `b5-t3-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t3");
    await seedAnime(baseSql, { id: aid, title: `Anime T3 ${runTag}`, anilistId: 950003 });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${aid}, ${ent.charId}, 'main')`;
    await baseSql`INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (${aid}, ${ent.charId}, ${ent.personVaJpId}, 'Japanese')`;
    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${aid}, ${ent.studioId}, true)`;
    await baseSql`INSERT INTO "anime_company" ("animeId", "companyId", "role") VALUES (${aid}, ${ent.companyId}, 'licensor')`;
    await baseSql`INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (${aid}, ${ent.personDirId}, 'Series Composition')`;

    await executeAdminArchiveCatalogAnime(aid);
    const reactivated = await executeAdminUpsertCatalogAnime({
      id: aid,
      title: `Anime T3 Reativado ${runTag}`,
      anilistId: 950003,
      format: "TV",
      year: 2024,
      seasons: [],
    });
    assert.equal(reactivated.animeId, aid);

    const resolved = await resolveAnimeRelatedEntitiesFromDb(baseSql, aid);
    assert.equal(resolved.found, true);
    assert.equal(resolved.archived, false);
    assert.equal(resolved.characters[0]?.characterId, ent.charId);
    assert.equal(resolved.characters[0]?.voiceActors[0]?.personId, ent.personVaJpId);
    assert.equal(resolved.studios[0]?.studioId, ent.studioId);
    assert.equal(resolved.companies[0]?.companyId, ent.companyId);
    assert.equal(resolved.staff[0]?.personId, ent.personDirId);
  });

  it("4. Reconciliação para novo ID canônico migra todas as 5 tabelas + anime_alias respeitando FK composta de dubladores", async () => {
    const oldId = `b5-t4-old-${runTag}`;
    const canonId = `b5-t4-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t4");
    await seedAnime(baseSql, { id: oldId, title: `Anime T4 Old ${runTag}`, archivedAt: new Date().toISOString() });
    await seedAnime(baseSql, { id: canonId, title: `Anime T4 New ${runTag}`, anilistId: 950004 });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${oldId}, ${ent.charId}, 'main')`;
    await baseSql`INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (${oldId}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese')`;
    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${oldId}, ${ent.studioId}, true)`;
    await baseSql`INSERT INTO "anime_company" ("animeId", "companyId", "role") VALUES (${oldId}, ${ent.companyId}, 'producer')`;
    await baseSql`INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (${oldId}, ${ent.personDirId}, 'Director')`;
    await baseSql`INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (${oldId}, 'T4 Search', 't4 search')`;

    trackAlias(oldId);
    await upsertAliasMapping(baseSql, { oldId, currentId: canonId, isDubbed: false });
    const res = await reconcileAnimeIdentityReferences(baseSql, {
      canonicalId: canonId,
      oldIds: [oldId],
    });

    assert.equal(res.migratedCharacters, 1);
    assert.equal(res.migratedVoiceActors, 1);
    assert.equal(res.migratedStudios, 1);
    assert.equal(res.migratedCompanies, 1);
    assert.equal(res.migratedStaff, 1);
    assert.equal(res.migratedSearchAliases, 1);

    const oldChars = await baseSql`SELECT 1 FROM "anime_character" WHERE "animeId" = ${oldId}`;
    assert.equal(oldChars.length, 0);
    const newVas = await baseSql`SELECT "personId", "language" FROM "character_voice_actor" WHERE "animeId" = ${canonId}`;
    assert.equal(newVas.length, 1);
    assert.equal(newVas[0].personId, ent.personVaPtId);
  });

  it("5. Merge de conflito em anime_character preserva maior destaque (main > supporting > background)", async () => {
    const oldId = `b5-t5-old-${runTag}`;
    const canonId = `b5-t5-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t5");
    await seedAnime(baseSql, { id: oldId, title: `T5 Old ${runTag}` });
    await seedAnime(baseSql, { id: canonId, title: `T5 New ${runTag}` });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${oldId}, ${ent.charId}, 'main'), (${canonId}, ${ent.charId}, 'background')`;
    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${oldId}, ${ent.char2Id}, 'background'), (${canonId}, ${ent.char2Id}, 'supporting')`;

    await reconcileAnimeIdentityReferences(baseSql, { canonicalId: canonId, oldIds: [oldId] });

    const rows = await baseSql<{ characterId: string; role: string }>`
      SELECT "characterId", "role" FROM "anime_character" WHERE "animeId" = ${canonId}
    `;
    const byId = new Map(rows.map((r) => [r.characterId, r.role]));
    assert.equal(byId.get(ent.charId), "main");
    assert.equal(byId.get(ent.char2Id), "supporting");
  });

  it("6. Merge de anime_studio preserva isMain = true se qualquer versão marcou como estúdio principal", async () => {
    const oldId = `b5-t6-old-${runTag}`;
    const canonId = `b5-t6-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t6");
    await seedAnime(baseSql, { id: oldId, title: `T6 Old ${runTag}` });
    await seedAnime(baseSql, { id: canonId, title: `T6 New ${runTag}` });

    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${oldId}, ${ent.studioId}, true), (${canonId}, ${ent.studioId}, false)`;

    await reconcileAnimeIdentityReferences(baseSql, { canonicalId: canonId, oldIds: [oldId] });

    const rows = await baseSql<{ isMain: boolean }>`
      SELECT "isMain" FROM "anime_studio" WHERE "animeId" = ${canonId} AND "studioId" = ${ent.studioId}
    `;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].isMain, true);
  });

  it("7. Preserva múltiplos papéis em anime_company e anime_staff e múltiplos idiomas em character_voice_actor", async () => {
    const oldId = `b5-t7-old-${runTag}`;
    const canonId = `b5-t7-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t7");
    await seedAnime(baseSql, { id: oldId, title: `T7 Old ${runTag}` });
    await seedAnime(baseSql, { id: canonId, title: `T7 New ${runTag}` });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${oldId}, ${ent.charId}, 'main')`;
    await baseSql`
      INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language")
      VALUES
        (${oldId}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese'),
        (${oldId}, ${ent.charId}, ${ent.personVaJpId}, 'Japanese')
    `;
    await baseSql`
      INSERT INTO "anime_company" ("animeId", "companyId", "role")
      VALUES
        (${oldId}, ${ent.companyId}, 'producer'),
        (${oldId}, ${ent.companyId}, 'licensor')
    `;
    await baseSql`
      INSERT INTO "anime_staff" ("animeId", "personId", "role")
      VALUES
        (${oldId}, ${ent.personDirId}, 'Director'),
        (${oldId}, ${ent.personDirId}, 'Storyboard')
    `;

    await reconcileAnimeIdentityReferences(baseSql, { canonicalId: canonId, oldIds: [oldId] });

    const resolved = await resolveAnimeRelatedEntitiesFromDb(baseSql, canonId);
    assert.equal(resolved.characters[0]?.voiceActors.length, 2);
    assert.equal(resolved.companies.length, 2);
    assert.equal(resolved.staff.length, 2);
  });

  it("8. Cadeia multi-hop de aliases (old1 -> old2 -> old3 -> canonId) resolve todas as entidades e créditos sem duplicações", async () => {
    const old1 = `b5-t8-o1-${runTag}`;
    const old2 = `b5-t8-o2-${runTag}`;
    const old3 = `b5-t8-o3-${runTag}`;
    const canonId = `b5-t8-canon-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t8");

    await seedAnime(baseSql, { id: old1, title: `T8 O1 ${runTag}`, archivedAt: new Date().toISOString() });
    await seedAnime(baseSql, { id: old2, title: `T8 O2 ${runTag}`, archivedAt: new Date().toISOString() });
    await seedAnime(baseSql, { id: canonId, title: `T8 Canon ${runTag}`, anilistId: 950008 });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${old1}, ${ent.charId}, 'main'), (${canonId}, ${ent.charId}, 'supporting')`;
    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${old2}, ${ent.studioId}, true)`;
    await baseSql`INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (${canonId}, ${ent.personDirId}, 'Director')`;

    trackAlias(old1, old2, old3);
    await upsertAliasMapping(baseSql, { oldId: old1, currentId: old2, isDubbed: false });
    await upsertAliasMapping(baseSql, { oldId: old2, currentId: old3, isDubbed: false });
    await upsertAliasMapping(baseSql, { oldId: old3, currentId: canonId, isDubbed: false });

    const resolved = await resolveAnimeRelatedEntitiesFromDb(baseSql, old1);
    assert.equal(resolved.found, true);
    assert.equal(resolved.canonicalId, canonId);
    assert.equal(resolved.characters.length, 1);
    assert.equal(resolved.characters[0].role, "main");
    assert.equal(resolved.studios.length, 1);
    assert.equal(resolved.staff.length, 1);
  });

  it("9. Proteção contra ciclo/cadeia órfã de aliases (oldA -> oldB -> NULL) não entra em loop infinito", async () => {
    const oldA = `b5-t9-a-${runTag}`;
    const oldB = `b5-t9-b-${runTag}`;
    trackAlias(oldA, oldB);

    await baseSql`
      INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "is_dubbed")
      VALUES (${oldA}, ${oldB}, false), (${oldB}, NULL, false)
      ON CONFLICT ("old_id") DO NOTHING
    `;
    const cycleAttempt = await upsertAliasMapping(baseSql, {
      oldId: oldB,
      currentId: oldA,
      isDubbed: false,
    });
    assert.equal(cycleAttempt.cycleRejected, true);

    const res = await resolveAnimeRelatedEntitiesFromDb(baseSql, oldA);
    assert.equal(res.found, false);
    assert.deepEqual(res.characters, []);
  });

  it("10. Isolamento estrito Sub vs Dub em reconcileAnimeIdentityReferences (nunca mescla créditos entre versões)", async () => {
    const subId = `b5-t10-sub-${runTag}`;
    const dubId = `b5-t10-dub-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t10");

    await seedAnime(baseSql, { id: subId, title: `Frieren ${runTag}` });
    await seedAnime(baseSql, { id: dubId, title: `Frieren (Dublado) ${runTag}`, duplicateOfId: subId });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${dubId}, ${ent.charId}, 'main')`;
    await baseSql`INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (${dubId}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese')`;

    const res = await reconcileAnimeIdentityReferences(baseSql, {
      canonicalId: subId,
      oldIds: [dubId],
    });

    assert.equal(res.migratedCharacters, 0);
    assert.equal(res.migratedVoiceActors, 0);

    const dubChars = await baseSql`SELECT 1 FROM "anime_character" WHERE "animeId" = ${dubId}`;
    const subChars = await baseSql`SELECT 1 FROM "anime_character" WHERE "animeId" = ${subId}`;
    assert.equal(dubChars.length, 1);
    assert.equal(subChars.length, 0);
  });

  it("11. Fluxo E2E completo: criação -> arquivamento -> recadastro -> reutilização canônica e consulta por alias", async () => {
    const oldId = `b5-t11-old-${runTag}`;
    const newId = `b5-t11-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t11");
    trackAnime(oldId, newId);
    trackAlias(oldId, newId);

    await executeAdminUpsertCatalogAnime({
      id: oldId,
      title: `Obra E2E ${runTag}`,
      anilistId: 950011,
      format: "TV",
      year: 2023,
      seasons: [],
    });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${oldId}, ${ent.charId}, 'main')`;
    await baseSql`INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (${oldId}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese')`;
    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${oldId}, ${ent.studioId}, true)`;
    await baseSql`INSERT INTO "anime_company" ("animeId", "companyId", "role") VALUES (${oldId}, ${ent.companyId}, 'producer')`;
    await baseSql`INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (${oldId}, ${ent.personDirId}, 'Director')`;

    await executeAdminArchiveCatalogAnime(oldId);

    const rereg = await executeAdminUpsertCatalogAnime({
      id: newId,
      title: `Obra E2E ${runTag}`,
      anilistId: 950011,
      format: "TV",
      year: 2023,
      seasons: [],
    });
    assert.equal(rereg.reusedOriginalId, true);
    assert.equal(rereg.animeId, oldId);

    const byNewAlias = await resolveAnimeRelatedEntitiesFromDb(baseSql, newId);
    assert.equal(byNewAlias.found, true);
    assert.equal(byNewAlias.canonicalId, oldId);
    assert.equal(byNewAlias.characters.length, 1);
    assert.equal(byNewAlias.characters[0].voiceActors[0]?.personId, ent.personVaPtId);
    assert.equal(byNewAlias.studios[0]?.studioId, ent.studioId);
    assert.equal(byNewAlias.companies[0]?.companyId, ent.companyId);
    assert.equal(byNewAlias.staff[0]?.personId, ent.personDirId);
  });

  it("12. Visibilidade pública vs administrativa (includeArchived: false oculta entidades de anime arquivado)", async () => {
    const aid = `b5-t12-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t12");
    await seedAnime(baseSql, {
      id: aid,
      title: `Anime T12 Arquivado ${runTag}`,
      archivedAt: new Date().toISOString(),
    });
    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${aid}, ${ent.charId}, 'main')`;

    const pubRes = await resolveAnimeRelatedEntitiesFromDb(baseSql, aid, {
      includeArchived: false,
    });
    assert.equal(pubRes.found, false);
    assert.equal(pubRes.archived, true);
    assert.equal(pubRes.characters.length, 0);

    const adminRes = await resolveAnimeRelatedEntitiesFromDb(baseSql, aid, {
      includeArchived: true,
    });
    assert.equal(adminRes.found, true);
    assert.equal(adminRes.archived, true);
    assert.equal(adminRes.characters.length, 1);
  });

  it("13. buildLocalAnimeFromDb popula studios, producers, licensors, characters e staff via alias canônico sem escrita", async () => {
    const oldId = `b5-t13-old-${runTag}`;
    const canonId = `b5-t13-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t13");

    await seedAnime(baseSql, { id: canonId, title: `Anime Overlay T13 ${runTag}`, anilistId: 950013 });
    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${canonId}, ${ent.charId}, 'main')`;
    await baseSql`INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (${canonId}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese')`;
    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${canonId}, ${ent.studioId}, true)`;
    await baseSql`INSERT INTO "anime_company" ("animeId", "companyId", "role") VALUES (${canonId}, ${ent.companyId}, 'producer'), (${canonId}, ${ent.companyId}, 'licensor')`;
    await baseSql`INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (${canonId}, ${ent.personDirId}, 'Director')`;

    trackAlias(oldId);
    await upsertAliasMapping(baseSql, { oldId, currentId: canonId, isDubbed: false });

    const localAnime = await buildLocalAnimeFromDb(oldId);
    assert.ok(localAnime);
    assert.equal(localAnime.id, canonId);
    assert.ok(localAnime.studios.some((s) => s.includes("Madhouse t13")));
    assert.ok(localAnime.producers?.some((p) => p.includes("Toho t13")));
    assert.ok(localAnime.licensors?.some((l) => l.includes("Toho t13")));
    assert.equal(localAnime.characters?.length, 1);
    assert.equal(localAnime.characters?.[0]?.role, "MAIN");
    assert.equal(localAnime.characters?.[0]?.voiceActors.length, 1);
    assert.equal(localAnime.staff?.length, 1);
  });

  it("14. Idempotência: múltiplas execuções de reconcileAnimeIdentityReferences produzem estado idêntico e zero erros", async () => {
    const oldId = `b5-t14-old-${runTag}`;
    const canonId = `b5-t14-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t14");
    await seedAnime(baseSql, { id: oldId, title: `T14 Old ${runTag}` });
    await seedAnime(baseSql, { id: canonId, title: `T14 New ${runTag}` });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${oldId}, ${ent.charId}, 'main')`;
    await baseSql`INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (${oldId}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese')`;

    const r1 = await reconcileAnimeIdentityReferences(baseSql, { canonicalId: canonId, oldIds: [oldId] });
    const r2 = await reconcileAnimeIdentityReferences(baseSql, { canonicalId: canonId, oldIds: [oldId] });
    assert.equal(r1.migratedCharacters, 1);
    assert.equal(r2.migratedCharacters, 0);
    assert.equal(r2.migratedVoiceActors, 0);

    const rows = await baseSql`SELECT * FROM "character_voice_actor" WHERE "animeId" = ${canonId}`;
    assert.equal(rows.length, 1);
  });

  it("15. Concorrência: execuções paralelas de reconciliação e leitura não causam deadlock nem erro de FK/unique", async () => {
    const oldId = `b5-t15-old-${runTag}`;
    const canonId = `b5-t15-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t15");
    await seedAnime(baseSql, { id: oldId, title: `T15 Old ${runTag}` });
    await seedAnime(baseSql, { id: canonId, title: `T15 New ${runTag}` });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${oldId}, ${ent.charId}, 'main')`;
    await baseSql`INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (${oldId}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese')`;
    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${oldId}, ${ent.studioId}, true)`;

    await Promise.all([
      reconcileAnimeIdentityReferences(baseSql, { canonicalId: canonId, oldIds: [oldId] }),
      reconcileAnimeIdentityReferences(baseSql, { canonicalId: canonId, oldIds: [oldId] }),
      resolveAnimeRelatedEntitiesFromDb(baseSql, canonId),
    ]);

    const finalResolved = await resolveAnimeRelatedEntitiesFromDb(baseSql, canonId);
    assert.equal(finalResolved.characters.length, 1);
    assert.equal(finalResolved.studios.length, 1);
  });

  it("16. Rollback transacional atômico desfaz migração parcial das entidades relacionadas em caso de falha", async () => {
    const oldId = `b5-t16-old-${runTag}`;
    const canonId = `b5-t16-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t16");
    await seedAnime(baseSql, { id: oldId, title: `T16 Old ${runTag}` });
    await seedAnime(baseSql, { id: canonId, title: `T16 New ${runTag}` });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${oldId}, ${ent.charId}, 'main')`;

    await assert.rejects(async () => {
      await withTransaction(async (tx) => {
        await reconcileAnimeIdentityReferences(tx, { canonicalId: canonId, oldIds: [oldId] });
        throw new Error("FORCE_ROLLBACK_T16");
      });
    }, /FORCE_ROLLBACK_T16/);

    const oldRows = await baseSql`SELECT 1 FROM "anime_character" WHERE "animeId" = ${oldId}`;
    const newRows = await baseSql`SELECT 1 FROM "anime_character" WHERE "animeId" = ${canonId}`;
    assert.equal(oldRows.length, 1);
    assert.equal(newRows.length, 0);
  });

  it("17. Deduplicação em leitura pré-migração: se alias e canônico ainda tiverem registros simultâneos, resolução read-only consolida sem duplicar", async () => {
    const oldId = `b5-t17-old-${runTag}`;
    const canonId = `b5-t17-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t17");
    await seedAnime(baseSql, { id: oldId, title: `T17 Old ${runTag}`, archivedAt: new Date().toISOString() });
    await seedAnime(baseSql, { id: canonId, title: `T17 New ${runTag}`, anilistId: 950017 });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${oldId}, ${ent.charId}, 'main'), (${canonId}, ${ent.charId}, 'supporting')`;
    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${oldId}, ${ent.studioId}, true), (${canonId}, ${ent.studioId}, false)`;
    await baseSql`INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (${oldId}, ${ent.personDirId}, 'Director'), (${canonId}, ${ent.personDirId}, 'Director')`;

    trackAlias(oldId);
    await upsertAliasMapping(baseSql, { oldId, currentId: canonId, isDubbed: false });

    const { sql, writeQueries } = createReadOnlyAuditSql(baseSql);
    const resolved = await resolveAnimeRelatedEntitiesFromDb(sql, canonId);
    assert.equal(writeQueries.length, 0);
    assert.equal(resolved.characters.length, 1);
    assert.equal(resolved.characters[0].role, "main");
    assert.equal(resolved.studios.length, 1);
    assert.equal(resolved.studios[0].isMain, true);
    assert.equal(resolved.staff.length, 1);
  });

  it("18. Identidade inexistente ou ambígua retorna found=false com listas vazias sem mesclar", async () => {
    const missing = await resolveAnimeRelatedEntitiesFromDb(baseSql, `inexistente-${runTag}`);
    assert.equal(missing.found, false);
    assert.equal(missing.canonicalId, null);
    assert.deepEqual(missing.characters, []);
    assert.deepEqual(missing.studios, []);

    const empty = await resolveAnimeRelatedEntitiesFromDb(baseSql, "   ");
    assert.equal(empty.found, false);
  });

  it("19. executeAddProfileFavorite com targetType='person' (Staff e Dublador) funciona sem erro SQL de coluna primaryOccupation inexistente", async () => {
    const ent = await seedGlobalEntities(baseSql, "t19");
    const aid = `b5-t19-${runTag}`;
    await seedAnime(baseSql, { id: aid, title: `T19 ${runTag}` });
    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${aid}, ${ent.charId}, 'main')`;
    await baseSql`INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (${aid}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese')`;

    const favVa = await executeAddProfileFavorite(userA, {
      targetType: "person",
      targetId: ent.personVaPtId,
      personSnapshot: {
        name: `Dubladora PT t19`,
        primaryOccupation: "Dublador",
      },
    });
    assert.equal(favVa.targetId, ent.personVaPtId);

    const favStaff = await executeAddProfileFavorite(userA, {
      targetType: "person",
      targetId: ent.personDirId,
      personSnapshot: {
        name: `Diretor t19`,
        primaryOccupation: "Director",
      },
    });
    assert.equal(favStaff.targetId, ent.personDirId);
  });

  it("20. Favoritos de personagem prioriza papel em anime ativo e destaque main > background deterministicamente", async () => {
    const ent = await seedGlobalEntities(baseSql, "t20");
    const archAid = `b5-t20-arch-${runTag}`;
    const actAid = `b5-t20-act-${runTag}`;
    await seedAnime(baseSql, { id: archAid, title: `T20 Arch ${runTag}`, archivedAt: new Date().toISOString() });
    await seedAnime(baseSql, { id: actAid, title: `T20 Act ${runTag}` });

    await baseSql`
      INSERT INTO "anime_character" ("animeId", "characterId", "role")
      VALUES (${archAid}, ${ent.charId}, 'background'), (${actAid}, ${ent.charId}, 'main')
    `;

    await executeAddProfileFavorite(userA, {
      targetType: "character",
      targetId: ent.charId,
    });

    const favs = await executeGetMyProfileFavorites(baseSql, userA, { targetType: "character" });
    const item = favs.grouped.character.find((c) => c.targetId === ent.charId);
    assert.ok(item);
    assert.equal(item.subtitle, "Protagonista");
  });

  it("21. Favoritos de pessoa prioriza anime ativo e idioma PT-BR sobre registros arquivados", async () => {
    const ent = await seedGlobalEntities(baseSql, "t21");
    const archAid = `b5-t21-arch-${runTag}`;
    const actAid = `b5-t21-act-${runTag}`;
    await seedAnime(baseSql, { id: archAid, title: `T21 Arch ${runTag}`, archivedAt: new Date().toISOString() });
    await seedAnime(baseSql, { id: actAid, title: `T21 Act ${runTag}` });

    await baseSql`
      INSERT INTO "anime_character" ("animeId", "characterId", "role")
      VALUES (${archAid}, ${ent.charId}, 'main'), (${actAid}, ${ent.charId}, 'main')
    `;
    await baseSql`
      INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language")
      VALUES
        (${archAid}, ${ent.charId}, ${ent.personVaPtId}, 'English'),
        (${actAid}, ${ent.charId}, ${ent.personVaPtId}, 'Japanese'),
        (${actAid}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese')
    `;

    await executeAddProfileFavorite(userB, {
      targetType: "person",
      targetId: ent.personVaPtId,
    });

    const favs = await executeGetMyProfileFavorites(baseSql, userB, { targetType: "person" });
    const item = favs.grouped.person.find((p) => p.targetId === ent.personVaPtId);
    assert.ok(item);
    assert.equal(item.subtitle, "Dublador(a) (Portuguese)");
  });

  it("22. Favorito de estúdio e produtora (studio/company) persiste corretamente após arquivamento e recadastro do anime", async () => {
    const oldId = `b5-t22-old-${runTag}`;
    const newId = `b5-t22-new-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t22");
    trackAnime(oldId, newId);
    trackAlias(oldId);

    await executeAdminUpsertCatalogAnime({
      id: oldId,
      title: `Obra T22 ${runTag}`,
      anilistId: 950022,
      format: "TV",
      year: 2024,
      seasons: [],
    });
    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${oldId}, ${ent.studioId}, true)`;
    await baseSql`INSERT INTO "anime_company" ("animeId", "companyId", "role") VALUES (${oldId}, ${ent.companyId}, 'producer')`;

    await executeAddProfileFavorite(userB, { targetType: "studio", targetId: ent.studioId });
    await executeAddProfileFavorite(userB, { targetType: "company", targetId: ent.companyId });

    await executeAdminArchiveCatalogAnime(oldId);
    await executeAdminUpsertCatalogAnime({
      id: newId,
      title: `Obra T22 ${runTag}`,
      anilistId: 950022,
      format: "TV",
      year: 2024,
      seasons: [],
    });

    const favs = await executeGetMyProfileFavorites(baseSql, userB);
    assert.ok(favs.grouped.studio.some((s) => s.targetId === ent.studioId));
    assert.ok(favs.grouped.company.some((c) => c.targetId === ent.companyId));
  });

  it("23. Remoção simétrica de favoritos não-anime por nome case-insensitive e limpeza", async () => {
    const ent = await seedGlobalEntities(baseSql, "t23");
    await executeAddProfileFavorite(userB, {
      targetType: "character",
      targetId: ent.char2Id,
    });

    const removed = await executeRemoveProfileFavorite(baseSql, userB, {
      targetType: "character",
      targetId: `  fErN t23  `,
    });
    assert.equal(removed.success, true);
    assert.equal(removed.targetType, "character");
  });

  it("24. Limite independente de 10 pessoas vs 10 dubladores em favoritos sem erro SQL", async () => {
    const uid = `user-lim-${runTag}`;
    const localPersons: string[] = [];
    await baseSql`
      INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
      VALUES (${uid}, ${uid}, ${`${uid}@test.local`}, true, now(), now())
    `;
    await baseSql`
      INSERT INTO "profile" ("userId", "nick", "displayName")
      VALUES (${uid}, ${`lim_${runTag}`}, 'Limit User')
    `;

    try {
      for (let i = 0; i < 10; i += 1) {
        const vaId = `lim-va-${i}-${runTag}`;
        const stId = `lim-st-${i}-${runTag}`;
        localPersons.push(vaId, stId);
        await baseSql`
          INSERT INTO "catalog_person" ("id", "name", "biography")
          VALUES
            (${vaId}, ${`VA Lim ${i} ${runTag}`}, 'Dublador oficial'),
            (${stId}, ${`Staff Lim ${i} ${runTag}`}, 'Diretor de animação')
        `;
        await executeAddProfileFavorite(uid, { targetType: "person", targetId: vaId });
        await executeAddProfileFavorite(uid, { targetType: "person", targetId: stId });
      }

      const extraVa = `lim-va-extra-${runTag}`;
      localPersons.push(extraVa);
      await baseSql`
        INSERT INTO "catalog_person" ("id", "name", "biography")
        VALUES (${extraVa}, ${`VA Extra ${runTag}`}, 'Dublador')
      `;
      await assert.rejects(
        async () =>
          executeAddProfileFavorite(uid, {
            targetType: "person",
            targetId: extraVa,
            personSnapshot: { name: "VA Extra", primaryOccupation: "Dublador" },
          }),
        /limite de 10 dubladores favoritos/i,
      );
    } finally {
      await baseSql`DELETE FROM "user_favorite" WHERE "userId" = ${uid}`;
      await baseSql`DELETE FROM "profile" WHERE "userId" = ${uid}`;
      await baseSql`DELETE FROM "user" WHERE "id" = ${uid}`;
      if (localPersons.length > 0) {
        await baseSql`DELETE FROM "catalog_person" WHERE "id" = ANY(${localPersons})`;
      }
    }
  });

  it("25. Consultas públicas e de resolução read-only nunca executam INSERT/UPDATE/DELETE", async () => {
    const aid = `b5-t25-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t25");
    await seedAnime(baseSql, { id: aid, title: `T25 ${runTag}` });
    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${aid}, ${ent.charId}, 'main')`;

    const { sql, writeQueries } = createReadOnlyAuditSql(baseSql);
    await resolveAnimeRelatedEntitiesFromDb(sql, aid);
    await executeGetMyProfileFavorites(sql, userA);
    assert.equal(writeQueries.length, 0);
  });

  it("26. Separação entre versões Dub e Sub mantém staff e empresas independentes mesmo após recadastro do Sub", async () => {
    const subOld = `b5-t26-sub-old-${runTag}`;
    const subNew = `b5-t26-sub-new-${runTag}`;
    const dubId = `b5-t26-dub-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t26");

    await seedAnime(baseSql, { id: subOld, title: `Sora ${runTag}`, archivedAt: new Date().toISOString() });
    await seedAnime(baseSql, { id: subNew, title: `Sora ${runTag}`, anilistId: 950026 });
    await seedAnime(baseSql, { id: dubId, title: `Sora (Dublado) ${runTag}`, duplicateOfId: subNew });

    await baseSql`INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (${subOld}, ${ent.personDirId}, 'Original Director')`;
    await baseSql`INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (${dubId}, ${ent.personVaPtId}, 'Dubbing Director')`;

    trackAlias(subOld);
    await upsertAliasMapping(baseSql, { oldId: subOld, currentId: subNew, isDubbed: false });
    await reconcileAnimeIdentityReferences(baseSql, { canonicalId: subNew, oldIds: [subOld] });

    const subResolved = await resolveAnimeRelatedEntitiesFromDb(baseSql, subNew, { isDubbed: false });
    const dubResolved = await resolveAnimeRelatedEntitiesFromDb(baseSql, dubId, { isDubbed: true });

    assert.equal(subResolved.staff.length, 1);
    assert.equal(subResolved.staff[0].role, "Original Director");
    assert.equal(dubResolved.staff.length, 1);
    assert.equal(dubResolved.staff[0].role, "Dubbing Director");
  });

  it("27. Reconciliação quando canonicalId ainda não existe em catalog_anime não falha com FK 23503", async () => {
    const oldId = `b5-t27-old-${runTag}`;
    const ghostCanon = `b5-t27-ghost-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t27");
    await seedAnime(baseSql, { id: oldId, title: `T27 ${runTag}` });
    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${oldId}, ${ent.charId}, 'main')`;

    const res = await reconcileAnimeIdentityReferences(baseSql, {
      canonicalId: ghostCanon,
      oldIds: [oldId],
    });
    assert.equal(res.migratedCharacters, 0);
    const intact = await baseSql`SELECT 1 FROM "anime_character" WHERE "animeId" = ${oldId}`;
    assert.equal(intact.length, 1);
  });

  it("28. Exclusão real (hard delete) continua acionando ON DELETE CASCADE apenas nas tabelas filhas sem remover entidades globais", async () => {
    const aid = `b5-t28-del-${runTag}`;
    const ent = await seedGlobalEntities(baseSql, "t28");
    await seedAnime(baseSql, { id: aid, title: `T28 Hard Delete ${runTag}` });

    await baseSql`INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES (${aid}, ${ent.charId}, 'main')`;
    await baseSql`INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language") VALUES (${aid}, ${ent.charId}, ${ent.personVaPtId}, 'Portuguese')`;
    await baseSql`INSERT INTO "anime_studio" ("animeId", "studioId", "isMain") VALUES (${aid}, ${ent.studioId}, true)`;
    await baseSql`INSERT INTO "anime_company" ("animeId", "companyId", "role") VALUES (${aid}, ${ent.companyId}, 'producer')`;
    await baseSql`INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES (${aid}, ${ent.personDirId}, 'Director')`;

    await baseSql`DELETE FROM "catalog_anime" WHERE "id" = ${aid}`;

    const childCount = await baseSql<{ total: number }>`
      SELECT (
        (SELECT count(*) FROM "anime_character" WHERE "animeId" = ${aid}) +
        (SELECT count(*) FROM "character_voice_actor" WHERE "animeId" = ${aid}) +
        (SELECT count(*) FROM "anime_studio" WHERE "animeId" = ${aid}) +
        (SELECT count(*) FROM "anime_company" WHERE "animeId" = ${aid}) +
        (SELECT count(*) FROM "anime_staff" WHERE "animeId" = ${aid})
      )::int AS total
    `;
    assert.equal(childCount[0].total, 0);

    const globalsCount = await baseSql<{ total: number }>`
      SELECT (
        (SELECT count(*) FROM "catalog_character" WHERE "id" = ${ent.charId}) +
        (SELECT count(*) FROM "catalog_studio" WHERE "id" = ${ent.studioId}) +
        (SELECT count(*) FROM "catalog_company" WHERE "id" = ${ent.companyId}) +
        (SELECT count(*) FROM "catalog_person" WHERE "id" = ${ent.personDirId})
      )::int AS total
    `;
    assert.equal(globalsCount[0].total, 4);
  });
});

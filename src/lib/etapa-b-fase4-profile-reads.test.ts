import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { dbSource, getSql, type Sql } from "@/lib/db";
import { upsertAliasMapping, wouldCreateAliasCycle } from "@/lib/anime-identity";
import {
  executeCreateProfileList,
  executeGetMyProfileLists,
  executeGetProfileListDetails,
  executeGetPublicProfileLists,
  executeRemoveAnimeFromProfileList,
  executeReorderProfileListItems,
} from "@/lib/profile-lists.functions";
import {
  executeGetMyProfileFavorites,
  executeGetPublicProfileFavorites,
  executeRemoveProfileFavorite,
} from "@/lib/profile-favorites.functions";
import {
  executeGetAnimeTrackingByStatus,
  executeGetMyAnimeTracking,
  executeGetMyAnimeTrackingPaginated,
  executeGetMyTrackingStatsSummary,
  executeGetPublicAnimeTracking,
  executeGetPublicAnimeTrackingPaginated,
  executeGetPublicTrackingStatsSummary,
} from "@/lib/profile-tracking.functions";

function createReadOnlyAuditSql(baseSql: Sql) {
  const writeQueries: string[] = [];
  const checkStatement = (text: string) => {
    const normalized = text.replace(/\s+/g, " ").trim().toUpperCase();
    if (/^(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|WITH\b.*\b(INSERT|UPDATE|DELETE))\b/.test(normalized)) {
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

function wrapPGliteAsSql(pg: PGlite): Sql {
  const wrapExec = (exec: Pick<PGlite, "query">): Sql => {
    const fn = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      let query = strings[0];
      const params: unknown[] = [];
      for (let i = 0; i < values.length; i += 1) {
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
      pg.transaction((tx) => cb(wrapExec(tx)));
    return fn;
  };
  return wrapExec(pg);
}

describe("Etapa B / Fase 4 — Leituras, Aliases, Favoritos, Listas e Tracking (30 Testes Obrigatórios)", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const userA = `user-a-b4-${runTag}`;
  const userB = `user-b-b4-${runTag}`;
  const userPrivate = `user-priv-b4-${runTag}`;
  let profilePg: PGlite | null = null;
  let profileSql: Sql;

  const createdAnimeIds = new Set<string>();
  const createdListIds = new Set<string>();
  const createdCharIds = new Set<string>();
  const createdStudioIds = new Set<string>();
  const createdPersonIds = new Set<string>();
  const createdCompanyIds = new Set<string>();

  function trackAnime(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) createdAnimeIds.add(id.trim());
    }
  }

  async function seedCatalogAnime(
    sql: Sql,
    opts: {
      id: string;
      title: string;
      cover?: string | null;
      banner?: string | null;
      synopsis?: string | null;
      format?: string | null;
      year?: number | null;
      episodesCount?: number | null;
      status?: string | null;
      anilistId?: number | null;
      malId?: number | null;
      kitsuId?: number | null;
      hidden?: boolean;
      archivedAt?: string | null;
      duplicateOfId?: string | null;
    },
  ) {
    trackAnime(opts.id);
    await sql.query(
      `INSERT INTO "catalog_anime" (
         "id", "title", "cover", "banner", "synopsis", "format", "year",
         "episodesCount", "status", "anilistId", "malId", "kitsuId",
         "hidden", "archived_at", "duplicate_of_id", "createdAt", "updatedAt"
       )
       VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11, $12,
         $13, $14::timestamptz, $15, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
       )
       ON CONFLICT ("id") DO UPDATE SET
         "title" = EXCLUDED."title",
         "cover" = EXCLUDED."cover",
         "banner" = EXCLUDED."banner",
         "synopsis" = EXCLUDED."synopsis",
         "format" = EXCLUDED."format",
         "year" = EXCLUDED."year",
         "episodesCount" = EXCLUDED."episodesCount",
         "status" = EXCLUDED."status",
         "anilistId" = EXCLUDED."anilistId",
         "malId" = EXCLUDED."malId",
         "kitsuId" = EXCLUDED."kitsuId",
         "hidden" = EXCLUDED."hidden",
         "archived_at" = EXCLUDED."archived_at",
         "duplicate_of_id" = EXCLUDED."duplicate_of_id",
         "updatedAt" = CURRENT_TIMESTAMP;`,
      [
        opts.id,
        opts.title,
        opts.cover ?? null,
        opts.banner ?? null,
        opts.synopsis ?? null,
        opts.format ?? "TV",
        opts.year ?? 2023,
        opts.episodesCount ?? 12,
        opts.status ?? "FINISHED",
        opts.anilistId ?? null,
        opts.malId ?? null,
        opts.kitsuId ?? null,
        opts.hidden ?? false,
        opts.archivedAt ?? null,
        opts.duplicateOfId ?? null,
      ],
    );
  }

  before(async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();

    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES
         ($1, 'Alice B4', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($3, 'Bob B4', $4, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($5, 'Private B4', $6, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [
        userA,
        `${userA}@hikaritv.test`,
        userB,
        `${userB}@hikaritv.test`,
        userPrivate,
        `${userPrivate}@hikaritv.test`,
      ],
    );

    profilePg = new PGlite();
    await profilePg.exec(
      fs.readFileSync(
        path.join(process.cwd(), "migrations", "profile", "0001_profile_base.sql"),
        "utf8",
      ),
    );
    profileSql = wrapPGliteAsSql(profilePg);

    const profileSeedQuery = `INSERT INTO "profile" (
         "userId", "nick", "displayName", "accountType", "allowFollowers",
         "privacyLists", "privacyFavorites", "privacyHistory", "privacyComments", "privacyFollowers"
       )
       VALUES
         ($1, $2, 'Alice B4', 'public', true, 'public', 'public', 'public', 'public', 'public'),
         ($3, $4, 'Bob B4', 'public', true, 'public', 'public', 'public', 'public', 'public'),
         ($5, $6, 'Private B4', 'private', false, 'private', 'private', 'private', 'private', 'private')
       ON CONFLICT ("userId") DO NOTHING;`;
    const profileSeedParams = [
      userA,
      `alice_b4_${runTag}`,
      userB,
      `bob_b4_${runTag}`,
      userPrivate,
      `priv_b4_${runTag}`,
    ];
    await sql.query(profileSeedQuery, profileSeedParams);
    await profileSql.query(profileSeedQuery, profileSeedParams);
  });

  after(async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();
    const userIds = [userA, userB, userPrivate];

    await sql.query(`DELETE FROM "user_block" WHERE "blockerId" = ANY($1::text[]) OR "blockedId" = ANY($1::text[]);`, [userIds]);
    await sql.query(`DELETE FROM "user_custom_list_item" WHERE "listId" IN (SELECT "id" FROM "user_custom_list" WHERE "userId" = ANY($1::text[]));`, [userIds]);
    await sql.query(`DELETE FROM "user_custom_list" WHERE "userId" = ANY($1::text[]);`, [userIds]);
    if (createdListIds.size > 0) {
      await sql.query(`DELETE FROM "user_custom_list_item" WHERE "listId" = ANY($1::text[]);`, [Array.from(createdListIds)]);
      await sql.query(`DELETE FROM "user_custom_list" WHERE "id" = ANY($1::text[]);`, [Array.from(createdListIds)]);
    }
    await sql.query(`DELETE FROM "user_favorite" WHERE "userId" = ANY($1::text[]);`, [userIds]);
    await sql.query(`DELETE FROM "user_watched_episode" WHERE "userId" = ANY($1::text[]);`, [userIds]);
    await sql.query(`DELETE FROM "user_episode_progress" WHERE "userId" = ANY($1::text[]);`, [userIds]);
    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = ANY($1::text[]);`, [userIds]);

    if (createdCharIds.size > 0) {
      await sql.query(`DELETE FROM "catalog_character" WHERE "id" = ANY($1::text[]);`, [Array.from(createdCharIds)]);
    }
    if (createdStudioIds.size > 0) {
      await sql.query(`DELETE FROM "catalog_studio" WHERE "id" = ANY($1::text[]);`, [Array.from(createdStudioIds)]);
    }
    if (createdPersonIds.size > 0) {
      await sql.query(`DELETE FROM "catalog_person" WHERE "id" = ANY($1::text[]);`, [Array.from(createdPersonIds)]);
    }
    if (createdCompanyIds.size > 0) {
      await sql.query(`DELETE FROM "catalog_company" WHERE "id" = ANY($1::text[]);`, [Array.from(createdCompanyIds)]);
    }
    if (createdAnimeIds.size > 0) {
      const aIds = Array.from(createdAnimeIds);
      await sql.query(
        `DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = ANY($1::text[]) OR "current_id" = ANY($1::text[]);`,
        [aIds],
      );
      await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`, [aIds]);
    }
    await sql.query(`DELETE FROM "profile" WHERE "userId" = ANY($1::text[]);`, [userIds]);
    await sql.query(`DELETE FROM "user" WHERE "id" = ANY($1::text[]);`, [userIds]);
    if (profilePg) {
      await profilePg.close();
      profilePg = null;
    }
  });

  // =========================================================================
  // LISTAS PERSONALIZADAS (Testes 1–10)
  // =========================================================================

  it("Teste 1 (Listas): Item com animeId antigo resolve para ID canônico e metadados atuais do catálogo", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldId = `b4-l1-old-${runTag}`;
    const canonId = `b4-l1-canon-${runTag}`;
    trackAnime(oldId, canonId);

    await seedCatalogAnime(sql, {
      id: canonId,
      title: "Frieren Atualizado",
      cover: "https://cdn.test/frieren-new.jpg",
      format: "TV",
      year: 2024,
      episodesCount: 28,
      anilistId: 940001,
    });
    await upsertAliasMapping(sql, {
      oldId,
      currentId: canonId,
      anilistId: 940001,
      titleNorm: "frieren antigo",
      format: "TV",
      year: 2024,
      isDubbed: false,
    });

    const list = await executeCreateProfileList(sql, userA, {
      title: `Lista T1 ${runTag}`,
      isPublic: true,
    });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES ($1, $2, 0, $3::jsonb);`,
      [
        list.id,
        oldId,
        JSON.stringify({
          title: "Frieren Snapshot Velho",
          cover: "https://cdn.test/frieren-old.jpg",
          anilistId: 940001,
        }),
      ],
    );

    const details = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.equal(details.items.length, 1);
    assert.equal(details.list.itemCount, 1);
    assert.equal(details.items[0].animeId, canonId);
    assert.equal(details.items[0].title, "Frieren Atualizado");
    assert.equal(details.items[0].cover, "https://cdn.test/frieren-new.jpg");
    assert.equal(details.items[0].episodesCount, 28);
  });

  it("Teste 2 (Listas): Cadeia de aliases multi-hop (4 saltos) resolve integralmente sem limite de 1 salto", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const h1 = `b4-l2-h1-${runTag}`;
    const h2 = `b4-l2-h2-${runTag}`;
    const h3 = `b4-l2-h3-${runTag}`;
    const h4 = `b4-l2-h4-${runTag}`;
    const canonId = `b4-l2-canon-${runTag}`;
    trackAnime(h1, h2, h3, h4, canonId);

    await seedCatalogAnime(sql, {
      id: canonId,
      title: "Dandadan Final",
      cover: "https://cdn.test/dandadan-final.jpg",
      anilistId: 940002,
    });
    await upsertAliasMapping(sql, { oldId: h4, currentId: canonId, anilistId: 940002, isDubbed: false });
    await upsertAliasMapping(sql, { oldId: h3, currentId: h4, anilistId: 940002, isDubbed: false });
    await upsertAliasMapping(sql, { oldId: h2, currentId: h3, anilistId: 940002, isDubbed: false });
    await upsertAliasMapping(sql, { oldId: h1, currentId: h2, anilistId: 940002, isDubbed: false });

    const list = await executeCreateProfileList(sql, userA, {
      title: `Lista T2 ${runTag}`,
      isPublic: true,
    });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES ($1, $2, 0, $3::jsonb);`,
      [list.id, h1, JSON.stringify({ title: "Dandadan Old", cover: "https://cdn.test/old.jpg" })],
    );

    const details = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.equal(details.items.length, 1);
    assert.equal(details.items[0].animeId, canonId);
    assert.equal(details.items[0].title, "Dandadan Final");
    assert.equal(details.items[0].cover, "https://cdn.test/dandadan-final.jpg");
  });

  it("Teste 3 (Listas): Deduplicação na leitura quando múltiplos IDs convergentes existem na lista", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldA = `b4-l3-olda-${runTag}`;
    const oldB = `b4-l3-oldb-${runTag}`;
    const canonId = `b4-l3-canon-${runTag}`;
    trackAnime(oldA, oldB, canonId);

    await seedCatalogAnime(sql, {
      id: canonId,
      title: "Solo Leveling Canon",
      cover: "https://cdn.test/sl-canon.jpg",
      anilistId: 940003,
    });
    await upsertAliasMapping(sql, { oldId: oldA, currentId: canonId, anilistId: 940003, isDubbed: false });
    await upsertAliasMapping(sql, { oldId: oldB, currentId: canonId, anilistId: 940003, isDubbed: false });

    const list = await executeCreateProfileList(sql, userA, {
      title: `Lista T3 ${runTag}`,
      isPublic: true,
    });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES
         ($1, $2, 0, $5::jsonb),
         ($1, $3, 1, $6::jsonb),
         ($1, $4, 2, $7::jsonb);`,
      [
        list.id,
        oldA,
        oldB,
        canonId,
        JSON.stringify({ title: "SL A" }),
        JSON.stringify({ title: "SL B" }),
        JSON.stringify({ title: "SL Canon" }),
      ],
    );

    const details = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.equal(details.items.length, 1);
    assert.equal(details.list.itemCount, 1);
    assert.equal(details.items[0].animeId, canonId);
    assert.equal(details.items[0].title, "Solo Leveling Canon");
  });

  it("Teste 4 (Listas): Isolamento estrito entre Legendado (Sub) e Dublado (Dub) com mesmo anilistId", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const subId = `b4-l4-sub-${runTag}`;
    const dubId = `b4-l4-dub-${runTag}`;
    const sharedAnilist = 940004;

    await seedCatalogAnime(sql, {
      id: subId,
      title: "Jujutsu Kaisen",
      cover: "https://cdn.test/jjk-sub.jpg",
      anilistId: sharedAnilist,
    });
    await seedCatalogAnime(sql, {
      id: dubId,
      title: "Jujutsu Kaisen (Dublado)",
      cover: "https://cdn.test/jjk-dub.jpg",
      duplicateOfId: subId,
    });

    const list = await executeCreateProfileList(sql, userA, {
      title: `Lista T4 ${runTag}`,
      isPublic: true,
    });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES
         ($1, $2, 0, $4::jsonb),
         ($1, $3, 1, $5::jsonb);`,
      [
        list.id,
        subId,
        dubId,
        JSON.stringify({ title: "Jujutsu Kaisen", anilistId: sharedAnilist }),
        JSON.stringify({ title: "Jujutsu Kaisen (Dublado)", anilistId: sharedAnilist }),
      ],
    );

    const details = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.equal(details.items.length, 2);
    assert.equal(details.list.itemCount, 2);
    assert.deepEqual(
      details.items.map((i) => i.animeId),
      [subId, dubId],
    );
  });

  it("Teste 5 (Listas): Item cujo anime foi arquivado preserva item na leitura priorizando snapshot", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const archId = `b4-l5-arch-${runTag}`;

    await seedCatalogAnime(sql, {
      id: archId,
      title: "Título Arquivado Que Não Deve Sobrescrever Snapshot",
      cover: "https://cdn.test/archived-cover.jpg",
      archivedAt: new Date().toISOString(),
      anilistId: 940005,
    });

    const list = await executeCreateProfileList(sql, userA, {
      title: `Lista T5 ${runTag}`,
      isPublic: true,
    });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES ($1, $2, 0, $3::jsonb);`,
      [
        list.id,
        archId,
        JSON.stringify({
          title: "Snapshot Preservado",
          cover: "https://cdn.test/snap-cover.jpg",
          format: "MOVIE",
          year: 2021,
          episodesCount: 1,
        }),
      ],
    );

    const details = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.equal(details.items.length, 1);
    assert.equal(details.items[0].animeId, archId);
    assert.equal(details.items[0].title, "Snapshot Preservado");
    assert.equal(details.items[0].cover, "https://cdn.test/snap-cover.jpg");
    assert.equal(details.items[0].format, "MOVIE");
    assert.equal(details.items[0].year, 2021);
  });

  it("Teste 6 (Listas): Anime recadastrado sem alias direto resolve via external IDs do snapshot", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const legacyId = `b4-l6-legacy-${runTag}`;
    const newId = `b4-l6-new-${runTag}`;
    trackAnime(legacyId, newId);

    await seedCatalogAnime(sql, {
      id: newId,
      title: "Chainsaw Man Recadastrado",
      cover: "https://cdn.test/csm-new.jpg",
      malId: 4451194,
    });

    const list = await executeCreateProfileList(sql, userA, {
      title: `Lista T6 ${runTag}`,
      isPublic: true,
    });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES ($1, $2, 0, $3::jsonb);`,
      [
        list.id,
        legacyId,
        JSON.stringify({
          title: "Chainsaw Man Old",
          cover: "https://cdn.test/csm-old.jpg",
          malId: 4451194,
        }),
      ],
    );

    const details = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.equal(details.items.length, 1);
    assert.equal(details.items[0].animeId, newId);
    assert.equal(details.items[0].title, "Chainsaw Man Recadastrado");
    assert.equal(details.items[0].cover, "https://cdn.test/csm-new.jpg");
  });

  it("Teste 7 (Listas): getMyProfileLists e getPublicProfileLists calculam itemCount deduplicado e sampleCovers sem duplicatas", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldId = `b4-l7-old-${runTag}`;
    const canon1 = `b4-l7-c1-${runTag}`;
    const canon2 = `b4-l7-c2-${runTag}`;
    trackAnime(oldId, canon1, canon2);

    await seedCatalogAnime(sql, {
      id: canon1,
      title: "Anime Sumário 1",
      cover: "https://cdn.test/sum1-new.jpg",
      anilistId: 9400071,
    });
    await seedCatalogAnime(sql, {
      id: canon2,
      title: "Anime Sumário 2",
      cover: "https://cdn.test/sum2.jpg",
      anilistId: 9400072,
    });
    await upsertAliasMapping(sql, { oldId, currentId: canon1, anilistId: 9400071, isDubbed: false });

    const list = await executeCreateProfileList(sql, userA, {
      title: `Lista T7 ${runTag}`,
      isPublic: true,
    });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES
         ($1, $2, 0, $5::jsonb),
         ($1, $3, 1, $6::jsonb),
         ($1, $4, 2, $7::jsonb);`,
      [
        list.id,
        oldId,
        canon1,
        canon2,
        JSON.stringify({ title: "Old 1", cover: "https://cdn.test/sum1-old.jpg" }),
        JSON.stringify({ title: "Canon 1" }),
        JSON.stringify({ title: "Canon 2" }),
      ],
    );

    const myLists = await executeGetMyProfileLists(sql, userA);
    const pubLists = await executeGetPublicProfileLists(sql, userA, userB, { profileSql });

    const myTarget = myLists.find((l) => l.id === list.id);
    const pubTarget = pubLists.find((l) => l.id === list.id);

    assert.ok(myTarget);
    assert.ok(pubTarget);
    assert.equal(myTarget.itemCount, 2);
    assert.equal(pubTarget.itemCount, 2);
    assert.ok(Array.isArray(myTarget.sampleCovers));
    assert.ok(Array.isArray(pubTarget.sampleCovers));
    assert.deepEqual(myTarget.sampleCovers, [
      "https://cdn.test/sum1-new.jpg",
      "https://cdn.test/sum2.jpg",
    ]);
    assert.deepEqual(pubTarget.sampleCovers, [
      "https://cdn.test/sum1-new.jpg",
      "https://cdn.test/sum2.jpg",
    ]);
  });

  it("Teste 8 (Listas): Anime oculto (hidden=true) e item órfão sem catálogo permanecem legíveis sem quebra", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const hiddenId = `b4-l8-hidden-${runTag}`;
    const orphanId = `b4-l8-orphan-${runTag}`;

    await seedCatalogAnime(sql, {
      id: hiddenId,
      title: "Anime Oculto Ativo",
      cover: "https://cdn.test/hidden.jpg",
      hidden: true,
    });

    const list = await executeCreateProfileList(sql, userA, {
      title: `Lista T8 ${runTag}`,
      isPublic: true,
    });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES
         ($1, $2, 0, $4::jsonb),
         ($1, $3, 1, NULL);`,
      [list.id, hiddenId, orphanId, JSON.stringify({ title: "Snap Oculto" })],
    );

    const details = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.equal(details.items.length, 2);
    assert.equal(details.items[0].animeId, hiddenId);
    assert.equal(details.items[0].title, "Anime Oculto Ativo");
    assert.equal(details.items[1].animeId, orphanId);
    assert.equal(details.items[1].title, "Sem título");
  });

  it("Teste 9 (Listas): Preserva ordenação por position após deduplicação de aliases", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldA = `b4-l9-olda-${runTag}`;
    const canonA = `b4-l9-canona-${runTag}`;
    const canonB = `b4-l9-canonb-${runTag}`;
    trackAnime(oldA, canonA, canonB);

    await seedCatalogAnime(sql, { id: canonA, title: "Anime Alpha", anilistId: 9400091 });
    await seedCatalogAnime(sql, { id: canonB, title: "Anime Beta", anilistId: 9400092 });
    await upsertAliasMapping(sql, { oldId: oldA, currentId: canonA, anilistId: 9400091, isDubbed: false });

    const list = await executeCreateProfileList(sql, userA, {
      title: `Lista T9 ${runTag}`,
      isPublic: true,
    });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES
         ($1, $2, 0, NULL),
         ($1, $3, 1, NULL),
         ($1, $4, 2, NULL);`,
      [list.id, oldA, canonB, canonA],
    );

    const details = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.equal(details.items.length, 2);
    assert.deepEqual(
      details.items.map((i) => i.animeId),
      [canonA, canonB],
    );
  });

  it("Teste 10 (Listas): Reordenação e remoção usando animeId canônico funcionam mesmo quando tabela guarda alias antigo", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const old1 = `b4-l10-old1-${runTag}`;
    const canon1 = `b4-l10-canon1-${runTag}`;
    const canon2 = `b4-l10-canon2-${runTag}`;
    trackAnime(old1, canon1, canon2);

    await seedCatalogAnime(sql, { id: canon1, title: "Item Um", anilistId: 9400101 });
    await seedCatalogAnime(sql, { id: canon2, title: "Item Dois", anilistId: 9400102 });
    await upsertAliasMapping(sql, { oldId: old1, currentId: canon1, anilistId: 9400101, isDubbed: false });

    const list = await executeCreateProfileList(sql, userA, {
      title: `Lista T10 ${runTag}`,
      isPublic: true,
    });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES ($1, $2, 0, NULL), ($1, $3, 1, NULL);`,
      [list.id, old1, canon2],
    );

    const detailsBefore = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.deepEqual(
      detailsBefore.items.map((i) => i.animeId),
      [canon1, canon2],
    );

    const reorderRes = await executeReorderProfileListItems(sql, userA, {
      listId: list.id,
      orderedAnimeIds: [canon2, canon1],
    });
    assert.equal(reorderRes.success, true);

    const detailsAfterReorder = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.deepEqual(
      detailsAfterReorder.items.map((i) => i.animeId),
      [canon2, canon1],
    );

    const removeRes = await executeRemoveAnimeFromProfileList(sql, userA, {
      listId: list.id,
      animeId: canon1,
    });
    assert.equal(removeRes.success, true);

    const detailsAfterRemove = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    assert.equal(detailsAfterRemove.items.length, 1);
    assert.equal(detailsAfterRemove.items[0].animeId, canon2);
  });

  // =========================================================================
  // FAVORITOS (Testes 11–18)
  // =========================================================================

  it("Teste 11 (Favoritos): Favorito com ID antigo multi-hop resolve para canônico, sinopse e subtítulo atuais", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const f1 = `b4-f11-1-${runTag}`;
    const f2 = `b4-f11-2-${runTag}`;
    const canonId = `b4-f11-canon-${runTag}`;
    trackAnime(f1, f2, canonId);

    await seedCatalogAnime(sql, {
      id: canonId,
      title: "Vinland Saga Atual",
      cover: "https://cdn.test/vinland-new.jpg",
      synopsis: "Sinopse atualizada do catálogo",
      format: "TV",
      year: 2023,
      anilistId: 940011,
    });
    await upsertAliasMapping(sql, { oldId: f2, currentId: canonId, anilistId: 940011, isDubbed: false });
    await upsertAliasMapping(sql, { oldId: f1, currentId: f2, anilistId: 940011, isDubbed: false });

    const favId = `fav-11-${runTag}`;
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "animeSnapshot", "position")
       VALUES ($1, $2, 'anime', $3, $4::jsonb, 0);`,
      [
        favId,
        userA,
        f1,
        JSON.stringify({
          title: "Vinland Velho",
          cover: "https://cdn.test/vinland-old.jpg",
          synopsis: "Sinopse antiga",
        }),
      ],
    );

    const myFavs = await executeGetMyProfileFavorites(sql, userA, { targetType: "anime" });
    const found = myFavs.grouped.anime.find((x) => x.targetId === canonId);
    assert.ok(found);
    assert.equal(found.title, "Vinland Saga Atual");
    assert.equal(found.image, "https://cdn.test/vinland-new.jpg");
    assert.equal(found.description, "Sinopse atualizada do catálogo");
    assert.equal(found.subtitle, "TV • 2023");

    const pubFavs = await executeGetPublicProfileFavorites(sql, userA, userB, {
      targetType: "anime",
      profileSql,
    });
    const pubFound = pubFavs.grouped.anime.find((x) => x.targetId === canonId);
    assert.ok(pubFound);
    assert.equal(pubFound.title, "Vinland Saga Atual");

    await sql.query(`DELETE FROM "user_favorite" WHERE "id" = $1;`, [favId]);
  });

  it("Teste 12 (Favoritos): JOIN de userScore funciona entre favorito antigo e tracking no ID novo (e vice-versa)", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldId = `b4-f12-old-${runTag}`;
    const canonId = `b4-f12-canon-${runTag}`;
    trackAnime(oldId, canonId);

    await seedCatalogAnime(sql, {
      id: canonId,
      title: "Steins Gate Canon",
      anilistId: 940012,
    });
    await upsertAliasMapping(sql, { oldId, currentId: canonId, anilistId: 940012, isDubbed: false });

    const favId = `fav-12-${runTag}`;
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "position")
       VALUES ($1, $2, 'anime', $3, 0);`,
      [favId, userA, oldId],
    );
    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "score", "episodesWatched")
       VALUES ($1, $2, 'completed', 9.5, 24)
       ON CONFLICT ("userId", "animeId") DO UPDATE SET "score" = 9.5;`,
      [userA, canonId],
    );

    const favs = await executeGetMyProfileFavorites(sql, userA, { targetType: "anime" });
    const item = favs.grouped.anime.find((x) => x.targetId === canonId);
    assert.ok(item);
    assert.equal(item.userScore, 9.5);

    await sql.query(`DELETE FROM "user_favorite" WHERE "id" = $1;`, [favId]);
    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1 AND "animeId" = $2;`, [userA, canonId]);
  });

  it("Teste 13 (Favoritos): Favoritos duplicados para o mesmo anime convergem em 1 item preservando posição", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldId = `b4-f13-old-${runTag}`;
    const canonId = `b4-f13-canon-${runTag}`;
    const otherId = `b4-f13-other-${runTag}`;
    trackAnime(oldId, canonId, otherId);

    await seedCatalogAnime(sql, { id: canonId, title: "Mob Psycho Canon", anilistId: 9400131 });
    await seedCatalogAnime(sql, { id: otherId, title: "Outro Favorito", anilistId: 9400132 });
    await upsertAliasMapping(sql, { oldId, currentId: canonId, anilistId: 9400131, isDubbed: false });

    const fav1 = `fav-13-1-${runTag}`;
    const fav2 = `fav-13-2-${runTag}`;
    const fav3 = `fav-13-3-${runTag}`;
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "position")
       VALUES
         ($1, $4, 'anime', $5, 0),
         ($2, $4, 'anime', $6, 1),
         ($3, $4, 'anime', $7, 2);`,
      [fav1, fav2, fav3, userA, oldId, otherId, canonId],
    );

    const res = await executeGetMyProfileFavorites(sql, userA, { targetType: "anime" });
    assert.equal(res.grouped.anime.length, 2);
    assert.deepEqual(
      res.grouped.anime.map((f) => f.targetId),
      [canonId, otherId],
    );

    await sql.query(`DELETE FROM "user_favorite" WHERE "id" = ANY($1::text[]);`, [[fav1, fav2, fav3]]);
  });

  it("Teste 14 (Favoritos): Sub e Dub com mesmo anilistId permanecem distintos e mantêm userScore isolado", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const subId = `b4-f14-sub-${runTag}`;
    const dubId = `b4-f14-dub-${runTag}`;
    const sharedAnilist = 940014;

    await seedCatalogAnime(sql, {
      id: subId,
      title: "Spy x Family",
      anilistId: sharedAnilist,
    });
    await seedCatalogAnime(sql, {
      id: dubId,
      title: "Spy x Family (Dublado)",
      duplicateOfId: subId,
    });

    const favSub = `fav-14-sub-${runTag}`;
    const favDub = `fav-14-dub-${runTag}`;
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "position")
       VALUES
         ($1, $3, 'anime', $4, 0),
         ($2, $3, 'anime', $5, 1);`,
      [favSub, favDub, userA, subId, dubId],
    );
    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "score", "episodesWatched")
       VALUES
         ($1, $2, 'watching', 9.0, 10),
         ($1, $3, 'watching', 7.5, 5);`,
      [userA, subId, dubId],
    );

    const res = await executeGetMyProfileFavorites(sql, userA, { targetType: "anime" });
    assert.equal(res.grouped.anime.length, 2);
    const subFav = res.grouped.anime.find((x) => x.targetId === subId);
    const dubFav = res.grouped.anime.find((x) => x.targetId === dubId);
    assert.ok(subFav);
    assert.ok(dubFav);
    assert.equal(subFav.userScore, 9);
    assert.equal(dubFav.userScore, 7.5);

    await sql.query(`DELETE FROM "user_favorite" WHERE "id" = ANY($1::text[]);`, [[favSub, favDub]]);
    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1 AND "animeId" = ANY($2::text[]);`, [userA, [subId, dubId]]);
  });

  it("Teste 15 (Favoritos): Anime arquivado permanece nos favoritos usando snapshot sem criar nem reativar catálogo", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const archId = `b4-f15-arch-${runTag}`;

    await seedCatalogAnime(sql, {
      id: archId,
      title: "Título Arquivado",
      archivedAt: new Date().toISOString(),
    });

    const favId = `fav-15-${runTag}`;
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "animeSnapshot", "position")
       VALUES ($1, $2, 'anime', $3, $4::jsonb, 0);`,
      [
        favId,
        userA,
        archId,
        JSON.stringify({
          title: "Favorito Histórico Snap",
          cover: "https://cdn.test/fav-snap.jpg",
          format: "OVA",
          year: 2019,
        }),
      ],
    );

    const res = await executeGetMyProfileFavorites(sql, userA, { targetType: "anime" });
    assert.equal(res.grouped.anime.length, 1);
    assert.equal(res.grouped.anime[0].title, "Favorito Histórico Snap");
    assert.equal(res.grouped.anime[0].image, "https://cdn.test/fav-snap.jpg");
    assert.equal(res.grouped.anime[0].subtitle, "OVA • 2019");

    const catAfter = await sql.query<{ archived_at: string | null }>(
      `SELECT "archived_at" FROM "catalog_anime" WHERE "id" = $1`,
      [archId],
    );
    assert.ok(catAfter[0]?.archived_at, "Leitura não deve reativar anime arquivado");

    await sql.query(`DELETE FROM "user_favorite" WHERE "id" = $1;`, [favId]);
  });

  it("Teste 16 (Favoritos): Filtro por targetId aceita tanto ID antigo quanto canônico", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldId = `b4-f16-old-${runTag}`;
    const canonId = `b4-f16-canon-${runTag}`;
    trackAnime(oldId, canonId);

    await seedCatalogAnime(sql, { id: canonId, title: "Hunter Canon", anilistId: 940016 });
    await upsertAliasMapping(sql, { oldId, currentId: canonId, anilistId: 940016, isDubbed: false });

    const favId = `fav-16-${runTag}`;
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "position")
       VALUES ($1, $2, 'anime', $3, 0);`,
      [favId, userA, oldId],
    );

    const byCanon = await executeGetMyProfileFavorites(sql, userA, {
      targetType: "anime",
      targetId: canonId,
    });
    const byOld = await executeGetMyProfileFavorites(sql, userA, {
      targetType: "anime",
      targetId: oldId,
    });

    assert.equal(byCanon.grouped.anime.length, 1);
    assert.equal(byCanon.grouped.anime[0].targetId, canonId);
    assert.equal(byOld.grouped.anime.length, 1);
    assert.equal(byOld.grouped.anime[0].targetId, canonId);

    await sql.query(`DELETE FROM "user_favorite" WHERE "id" = $1;`, [favId]);
  });

  it("Teste 17 (Favoritos): Exclusão usando targetId canônico remove favorito antigo sem afetar versão Dub", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldSub = `b4-f17-oldsub-${runTag}`;
    const canonSub = `b4-f17-canonsub-${runTag}`;
    const canonDub = `b4-f17-canondub-${runTag}`;
    const sharedAnilist = 940017;
    trackAnime(oldSub, canonSub, canonDub);

    await seedCatalogAnime(sql, { id: canonSub, title: "Bleach Sub", anilistId: sharedAnilist });
    await seedCatalogAnime(sql, {
      id: canonDub,
      title: "Bleach (Dublado)",
      duplicateOfId: canonSub,
    });
    await upsertAliasMapping(sql, { oldId: oldSub, currentId: canonSub, anilistId: sharedAnilist, isDubbed: false });

    const favSub = `fav-17-sub-${runTag}`;
    const favDub = `fav-17-dub-${runTag}`;
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "position")
       VALUES
         ($1, $3, 'anime', $4, 0),
         ($2, $3, 'anime', $5, 1);`,
      [favSub, favDub, userA, oldSub, canonDub],
    );

    const removed = await executeRemoveProfileFavorite(sql, userA, {
      targetType: "anime",
      targetId: canonSub,
    });
    assert.equal(removed.success, true);

    const remaining = await executeGetMyProfileFavorites(sql, userA, { targetType: "anime" });
    assert.equal(remaining.grouped.anime.length, 1);
    assert.equal(remaining.grouped.anime[0].targetId, canonDub);

    await sql.query(`DELETE FROM "user_favorite" WHERE "id" = $1;`, [favDub]);
  });

  it("Teste 18 (Favoritos): Categorias não-anime (character, studio, company, person) preservadas intactas", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const charId = `b4-char-${runTag}`;
    const studioId = `b4-studio-${runTag}`;
    const personId = `b4-person-${runTag}`;
    const companyId = `b4-company-${runTag}`;
    createdCharIds.add(charId);
    createdStudioIds.add(studioId);
    createdPersonIds.add(personId);
    createdCompanyIds.add(companyId);

    await sql.query(`INSERT INTO "catalog_character" ("id", "name") VALUES ($1, 'Killua B4') ON CONFLICT DO NOTHING;`, [charId]);
    await sql.query(`INSERT INTO "catalog_studio" ("id", "name", "establishedYear") VALUES ($1, $2, 2011) ON CONFLICT DO NOTHING;`, [studioId, `MAPPA B4 ${runTag}`]);
    await sql.query(`INSERT INTO "catalog_person" ("id", "name", "biography") VALUES ($1, 'Sawano B4', 'Compositor') ON CONFLICT DO NOTHING;`, [personId]);
    await sql.query(`INSERT INTO "catalog_company" ("id", "name", "website") VALUES ($1, 'Aniplex B4', 'https://aniplex.test') ON CONFLICT DO NOTHING;`, [companyId]);

    const fIds = [`fc-${runTag}`, `fs-${runTag}`, `fp-${runTag}`, `fco-${runTag}`];
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "characterId", "studioId", "personId", "companyId", "position")
       VALUES
         ($1, $5, 'character', $6, NULL, NULL, NULL, 0),
         ($2, $5, 'studio', NULL, $7, NULL, NULL, 0),
         ($3, $5, 'person', NULL, NULL, $8, NULL, 0),
         ($4, $5, 'company', NULL, NULL, NULL, $9, 0);`,
      [fIds[0], fIds[1], fIds[2], fIds[3], userA, charId, studioId, personId, companyId],
    );

    const res = await executeGetMyProfileFavorites(sql, userA);
    assert.equal(res.grouped.character.length, 1);
    assert.equal(res.grouped.studio.length, 1);
    assert.equal(res.grouped.person.length, 1);
    assert.equal(res.grouped.company.length, 1);
    assert.equal(res.grouped.character[0].title, "Killua B4");
    assert.equal(res.grouped.studio[0].subtitle, "Fundado em 2011");

    await sql.query(`DELETE FROM "user_favorite" WHERE "id" = ANY($1::text[]);`, [fIds]);
  });

  // =========================================================================
  // TRACKING, STATS E PAGINAÇÃO (Testes 19–26)
  // =========================================================================

  it("Teste 19 (Tracking): Tracking com cadeia multi-hop resolve ID canônico e metadados atuais sem mutar banco", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const t1 = `b4-t19-1-${runTag}`;
    const t2 = `b4-t19-2-${runTag}`;
    const canonId = `b4-t19-canon-${runTag}`;
    trackAnime(t1, t2, canonId);

    await seedCatalogAnime(sql, {
      id: canonId,
      title: "Haikyuu Canônico",
      cover: "https://cdn.test/haikyuu-new.jpg",
      episodesCount: 25,
      anilistId: 940019,
    });
    await upsertAliasMapping(sql, { oldId: t2, currentId: canonId, anilistId: 940019, isDubbed: false });
    await upsertAliasMapping(sql, { oldId: t1, currentId: t2, anilistId: 940019, isDubbed: false });

    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "score", "episodesWatched", "animeSnapshot")
       VALUES ($1, $2, 'watching', 8.5, 14, $3::jsonb);`,
      [userA, t1, JSON.stringify({ title: "Haikyuu Antigo", cover: "https://cdn.test/haikyuu-old.jpg" })],
    );

    const list = await executeGetMyAnimeTracking(sql, userA);
    assert.equal(list.length, 1);
    assert.equal(list[0].animeId, canonId);
    assert.equal(list[0].title, "Haikyuu Canônico");
    assert.equal(list[0].cover, "https://cdn.test/haikyuu-new.jpg");

    const dbRows = await sql.query<{ animeId: string }>(
      `SELECT "animeId" FROM "user_anime_tracking" WHERE "userId" = $1`,
      [userA],
    );
    assert.equal(dbRows[0].animeId, t1, "Leitura não deve mutar animeId salvo no banco");

    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userA]);
  });

  it("Teste 20 (Tracking): Duplicatas históricas no banco consolidam em memória corretamente (episódios/status/nota)", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldId = `b4-t20-old-${runTag}`;
    const canonId = `b4-t20-canon-${runTag}`;
    trackAnime(oldId, canonId);

    await seedCatalogAnime(sql, {
      id: canonId,
      title: "Attack on Titan Final",
      anilistId: 940020,
    });
    await upsertAliasMapping(sql, { oldId, currentId: canonId, anilistId: 940020, isDubbed: false });

    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "score", "episodesWatched", "updatedAt")
       VALUES
         ($1, $2, 'watching', 9.0, 20, CURRENT_TIMESTAMP - INTERVAL '2 hours'),
         ($1, $3, 'completed', NULL, 12, CURRENT_TIMESTAMP - INTERVAL '1 hour');`,
      [userA, oldId, canonId],
    );

    const myItems = await executeGetMyAnimeTracking(sql, userA);
    const pubItems = await executeGetPublicAnimeTracking(sql, userA, userB, { profileSql });

    assert.equal(myItems.length, 1);
    assert.equal(pubItems.length, 1);
    assert.equal(myItems[0].animeId, canonId);
    assert.equal(myItems[0].episodesWatched, 20);
    assert.equal(myItems[0].status, "completed");
    assert.equal(myItems[0].score, 9);

    const rawCount = await sql.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM "user_anime_tracking" WHERE "userId" = $1`,
      [userA],
    );
    assert.equal(rawCount[0].c, 2, "Leitura não deve apagar linhas no banco");

    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userA]);
  });

  it("Teste 21 (Tracking): Paginação pós-deduplicação (limit=2) não sofre offset/total incorreto", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const old1 = `b4-t21-old1-${runTag}`;
    const canon1 = `b4-t21-c1-${runTag}`;
    const canon2 = `b4-t21-c2-${runTag}`;
    const canon3 = `b4-t21-c3-${runTag}`;
    trackAnime(old1, canon1, canon2, canon3);

    await seedCatalogAnime(sql, { id: canon1, title: "Pag 1", anilistId: 9400211 });
    await seedCatalogAnime(sql, { id: canon2, title: "Pag 2", anilistId: 9400212 });
    await seedCatalogAnime(sql, { id: canon3, title: "Pag 3", anilistId: 9400213 });
    await upsertAliasMapping(sql, { oldId: old1, currentId: canon1, anilistId: 9400211, isDubbed: false });

    // Inserimos 4 linhas que representam apenas 3 animes distintos (duplicata do canon1)
    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "episodesWatched", "updatedAt")
       VALUES
         ($1, $2, 'watching', 5, CURRENT_TIMESTAMP - INTERVAL '1 minute'),
         ($1, $3, 'watching', 6, CURRENT_TIMESTAMP - INTERVAL '2 minutes'),
         ($1, $4, 'completed', 12, CURRENT_TIMESTAMP - INTERVAL '3 minutes'),
         ($1, $5, 'planning', 0, CURRENT_TIMESTAMP - INTERVAL '4 minutes');`,
      [userA, old1, canon1, canon2, canon3],
    );

    const p1 = await executeGetMyAnimeTrackingPaginated(sql, userA, { page: 1, limit: 2 });
    const p2 = await executeGetMyAnimeTrackingPaginated(sql, userA, { page: 2, limit: 2 });
    const pubP1 = await executeGetPublicAnimeTrackingPaginated(sql, userA, userB, { page: 1, limit: 2, profileSql });

    assert.equal(p1.total, 3);
    assert.equal(p1.totalPages, 2);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.items.length, 2);
    assert.deepEqual(p1.counts, {
      all: 3,
      watching: 1,
      completed: 1,
      on_hold: 0,
      dropped: 0,
      planning: 1,
    });

    assert.equal(p2.total, 3);
    assert.equal(p2.hasMore, false);
    assert.equal(p2.items.length, 1);
    assert.equal(p2.items[0].animeId, canon3);
    assert.equal(pubP1.total, 3);

    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userA]);
  });

  it("Teste 22 (Tracking): Filtro por status aplica-se após consolidação de status prioritário", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldId = `b4-t22-old-${runTag}`;
    const canonId = `b4-t22-canon-${runTag}`;
    trackAnime(oldId, canonId);

    await seedCatalogAnime(sql, { id: canonId, title: "Status Consolidado", anilistId: 940022 });
    await upsertAliasMapping(sql, { oldId, currentId: canonId, anilistId: 940022, isDubbed: false });

    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "episodesWatched")
       VALUES
         ($1, $2, 'planning', 0),
         ($1, $3, 'completed', 12);`,
      [userA, oldId, canonId],
    );

    const planningList = await executeGetAnimeTrackingByStatus(sql, userA, "planning");
    const completedList = await executeGetAnimeTrackingByStatus(sql, userA, "completed");
    const planningPage = await executeGetMyAnimeTrackingPaginated(sql, userA, { status: "planning", page: 1, limit: 24 });

    assert.equal(planningList.length, 0);
    assert.equal(planningPage.total, 0);
    assert.equal(completedList.length, 1);
    assert.equal(completedList[0].animeId, canonId);

    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userA]);
  });

  it("Teste 23 (Tracking): StatsSummary não sofre dupla contagem e coincide exatamente com paginação/listagem", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldId = `b4-t23-old-${runTag}`;
    const canon1 = `b4-t23-c1-${runTag}`;
    const canon2 = `b4-t23-c2-${runTag}`;
    trackAnime(oldId, canon1, canon2);

    await seedCatalogAnime(sql, { id: canon1, title: "Stats 1", anilistId: 9400231 });
    await seedCatalogAnime(sql, { id: canon2, title: "Stats 2", anilistId: 9400232 });
    await upsertAliasMapping(sql, { oldId, currentId: canon1, anilistId: 9400231, isDubbed: false });

    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "score", "episodesWatched")
       VALUES
         ($1, $2, 'watching', 8.0, 10),
         ($1, $3, 'completed', 9.0, 12),
         ($1, $4, 'watching', 7.0, 5);`,
      [userA, oldId, canon1, canon2],
    );

    const myStats = await executeGetMyTrackingStatsSummary(sql, userA);
    const pubStats = await executeGetPublicTrackingStatsSummary(sql, userA, userB, { profileSql });
    const paged = await executeGetMyAnimeTrackingPaginated(sql, userA, { page: 1, limit: 24 });

    assert.equal(myStats.totalEntries, 2);
    assert.equal(myStats.episodesWatched, 17); // max(10,12)=12 + 5 = 17 (não 10+12+5=27)
    assert.equal(myStats.scoredCount, 2);
    assert.equal(myStats.meanScore, "8.0"); // (9.0 + 7.0)/2 = 8.0
    assert.deepEqual(myStats.counts, paged.counts);
    assert.deepEqual(pubStats, myStats);

    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userA]);
  });

  it("Teste 24 (Tracking): Filtro animeId/animeIds e minimal=true resolvem aliases mantendo isolamento Sub/Dub", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const oldSub = `b4-t24-oldsub-${runTag}`;
    const canonSub = `b4-t24-canonsub-${runTag}`;
    const canonDub = `b4-t24-canondub-${runTag}`;
    const sharedAnilist = 940024;
    trackAnime(oldSub, canonSub, canonDub);

    await seedCatalogAnime(sql, { id: canonSub, title: "Naruto", anilistId: sharedAnilist });
    await seedCatalogAnime(sql, {
      id: canonDub,
      title: "Naruto (Dublado)",
      duplicateOfId: canonSub,
    });
    await upsertAliasMapping(sql, { oldId: oldSub, currentId: canonSub, anilistId: sharedAnilist, isDubbed: false });

    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "episodesWatched")
       VALUES
         ($1, $2, 'watching', 50),
         ($1, $3, 'watching', 52),
         ($1, $4, 'planning', 0);`,
      [userA, oldSub, canonSub, canonDub],
    );

    const byCanonMinimal = await executeGetMyAnimeTracking(sql, userA, {
      animeId: canonSub,
      minimal: true,
    });
    const byOldPublic = await executeGetPublicAnimeTracking(sql, userA, userB, {
      animeId: oldSub,
      profileSql,
    });

    assert.equal(byCanonMinimal.length, 1);
    assert.equal(byCanonMinimal[0].animeId, canonSub);
    assert.equal(byCanonMinimal[0].episodesWatched, 52);
    assert.equal(byCanonMinimal[0].title, "");

    assert.equal(byOldPublic.length, 1);
    assert.equal(byOldPublic[0].animeId, canonSub);

    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userA]);
  });

  it("Teste 25 (Tracking): Anime arquivado é preservado com prioridade do snapshot na leitura de tracking", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const archId = `b4-t25-arch-${runTag}`;

    await seedCatalogAnime(sql, {
      id: archId,
      title: "Título Arquivado",
      cover: "https://cdn.test/arch.jpg",
      archivedAt: new Date().toISOString(),
    });

    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "episodesWatched", "animeSnapshot")
       VALUES ($1, $2, 'on_hold', 7, $3::jsonb);`,
      [
        userA,
        archId,
        JSON.stringify({
          title: "Snapshot Tracking Arquivado",
          cover: "https://cdn.test/snap-track.jpg",
          episodesCount: 24,
        }),
      ],
    );

    const items = await executeGetMyAnimeTracking(sql, userA);
    assert.equal(items.length, 1);
    assert.equal(items[0].title, "Snapshot Tracking Arquivado");
    assert.equal(items[0].cover, "https://cdn.test/snap-track.jpg");
    assert.equal(items[0].episodesCount, 24);

    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userA]);
  });

  it("Teste 26 (Tracking): Separação estrita Sub vs Dub preservada em listagem, paginação e estatísticas", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const subId = `b4-t26-sub-${runTag}`;
    const dubId = `b4-t26-dub-${runTag}`;
    const sharedAnilist = 940026;

    await seedCatalogAnime(sql, { id: subId, title: "One Piece", anilistId: sharedAnilist });
    await seedCatalogAnime(sql, {
      id: dubId,
      title: "One Piece (Dublado)",
      duplicateOfId: subId,
    });

    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "score", "episodesWatched")
       VALUES
         ($1, $2, 'watching', 10.0, 100),
         ($1, $3, 'watching', 8.0, 20);`,
      [userA, subId, dubId],
    );

    const all = await executeGetMyAnimeTracking(sql, userA);
    const paged = await executeGetMyAnimeTrackingPaginated(sql, userA);
    const stats = await executeGetMyTrackingStatsSummary(sql, userA);

    assert.equal(all.length, 2);
    assert.equal(paged.total, 2);
    assert.equal(stats.totalEntries, 2);
    assert.equal(stats.episodesWatched, 120);
    assert.equal(stats.meanScore, "9.0");

    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userA]);
  });

  // =========================================================================
  // INTEGRIDADE GERAL (Testes 27–30)
  // =========================================================================

  it("Teste 27 (Integridade): Proteção contra ciclo em aliases (escrita rejeitada e leitura com ciclo sem loop infinito)", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const cyc1 = `b4-i27-c1-${runTag}`;
    const cyc2 = `b4-i27-c2-${runTag}`;
    trackAnime(cyc1, cyc2);

    await upsertAliasMapping(sql, { oldId: cyc1, currentId: cyc2, titleNorm: "ciclo a", isDubbed: false });
    const wouldCycle = await wouldCreateAliasCycle(sql, cyc2, cyc1);
    assert.equal(wouldCycle, true, "wouldCreateAliasCycle deve detectar ciclo direto");

    // Força ciclo no banco desabilitando temporariamente o trigger anti-ciclo para testar segurança da leitura
    await sql.query(`ALTER TABLE "catalog_anime_id_alias" DISABLE TRIGGER "trg_prevent_catalog_anime_alias_cycle";`);
    try {
      await sql.query(
        `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "title_norm", "is_dubbed")
         VALUES ($1, $2, 'ciclo', false)
         ON CONFLICT ("old_id") DO UPDATE SET "current_id" = EXCLUDED."current_id";`,
        [cyc2, cyc1],
      );
    } finally {
      await sql.query(`ALTER TABLE "catalog_anime_id_alias" ENABLE TRIGGER "trg_prevent_catalog_anime_alias_cycle";`);
    }

    const list = await executeCreateProfileList(sql, userA, { title: `Lista Ciclo ${runTag}`, isPublic: true });
    createdListIds.add(list.id);
    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES ($1, $2, 0, $3::jsonb);`,
      [list.id, cyc1, JSON.stringify({ title: "Fallback Ciclo Lista" })],
    );
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "animeSnapshot", "position")
       VALUES ($1, $2, 'anime', $3, $4::jsonb, 0);`,
      [`fav-27-${runTag}`, userA, cyc1, JSON.stringify({ title: "Fallback Ciclo Fav" })],
    );
    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "episodesWatched", "animeSnapshot")
       VALUES ($1, $2, 'watching', 3, $3::jsonb);`,
      [userA, cyc1, JSON.stringify({ title: "Fallback Ciclo Track" })],
    );

    const listDetails = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    const favs = await executeGetMyProfileFavorites(sql, userA, { targetType: "anime" });
    const tracking = await executeGetMyAnimeTracking(sql, userA);

    assert.equal(listDetails.items.length, 1);
    assert.equal(listDetails.items[0].title, "Fallback Ciclo Lista");
    assert.equal(favs.grouped.anime.length, 1);
    assert.equal(favs.grouped.anime[0].title, "Fallback Ciclo Fav");
    assert.equal(tracking.length, 1);
    assert.equal(tracking[0].title, "Fallback Ciclo Track");

    await sql.query(`DELETE FROM "user_favorite" WHERE "id" = $1;`, [`fav-27-${runTag}`]);
    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userA]);
  });

  it("Teste 28 (Integridade): Candidatos ambíguos no catálogo não são mesclados automaticamente", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const ambCat1 = `b4-i28-cat1-${runTag}`;
    const ambCat2 = `b4-i28-cat2-${runTag}`;
    const orphanA = `b4-i28-orpha-${runTag}`;
    const sharedTitle = `Título Ambíguo Único ${runTag}`;
    trackAnime(ambCat1, ambCat2, orphanA);

    await seedCatalogAnime(sql, { id: ambCat1, title: sharedTitle, format: "TV", year: 2020 });
    await seedCatalogAnime(sql, { id: ambCat2, title: sharedTitle, format: "TV", year: 2020 });

    const list = await executeCreateProfileList(sql, userA, { title: `Lista Ambígua ${runTag}`, isPublic: true });
    createdListIds.add(list.id);

    await sql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position", "animeSnapshot")
       VALUES
         ($1, $2, 0, $5::jsonb),
         ($1, $3, 1, $5::jsonb),
         ($1, $4, 2, $5::jsonb);`,
      [
        list.id,
        ambCat1,
        ambCat2,
        orphanA,
        JSON.stringify({ title: sharedTitle, format: "TV", year: 2020 }),
      ],
    );

    const details = await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    // ambCat1 e ambCat2 são ativos distintos; orphanA não deve escolher arbitrariamente entre eles
    assert.equal(details.items.length, 3);
    assert.deepEqual(
      details.items.map((i) => i.animeId),
      [ambCat1, ambCat2, orphanA],
    );
  });

  it("Teste 29 (Integridade): Zero mutações de banco durante todas as funções de leitura", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const baseSql = await getSql();
    const { sql, writeQueries } = createReadOnlyAuditSql(baseSql);

    const oldId = `b4-i29-old-${runTag}`;
    const canonId = `b4-i29-canon-${runTag}`;
    trackAnime(oldId, canonId);

    await seedCatalogAnime(baseSql, { id: canonId, title: "Read Only Audit", anilistId: 940029 });
    await upsertAliasMapping(baseSql, { oldId, currentId: canonId, anilistId: 940029, isDubbed: false });

    const list = await executeCreateProfileList(baseSql, userA, { title: `Lista RO ${runTag}`, isPublic: true });
    createdListIds.add(list.id);

    await baseSql.query(
      `INSERT INTO "user_custom_list_item" ("listId", "animeId", "position") VALUES ($1, $2, 0), ($1, $3, 1);`,
      [list.id, oldId, canonId],
    );
    await baseSql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "position") VALUES ($1, $2, 'anime', $3, 0);`,
      [`fav-29-${runTag}`, userA, oldId],
    );
    await baseSql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "episodesWatched", "score")
       VALUES ($1, $2, 'watching', 4, 8.0), ($1, $3, 'completed', 12, 9.0);`,
      [userA, oldId, canonId],
    );

    await executeGetMyProfileLists(sql, userA);
    await executeGetPublicProfileLists(sql, userA, userB, { profileSql });
    await executeGetProfileListDetails(sql, list.id, userA, { profileSql });
    await executeGetMyProfileFavorites(sql, userA);
    await executeGetPublicProfileFavorites(sql, userA, userB, { profileSql });
    await executeGetMyAnimeTracking(sql, userA, { animeId: oldId });
    await executeGetPublicAnimeTracking(sql, userA, userB, { animeId: oldId, profileSql });
    await executeGetMyAnimeTrackingPaginated(sql, userA, { page: 1, limit: 10 });
    await executeGetPublicAnimeTrackingPaginated(sql, userA, userB, { page: 1, limit: 10, profileSql });
    await executeGetAnimeTrackingByStatus(sql, userA, "completed");
    await executeGetMyTrackingStatsSummary(sql, userA);
    await executeGetPublicTrackingStatsSummary(sql, userA, userB, { profileSql });

    assert.equal(
      writeQueries.length,
      0,
      `Leituras executaram mutações inesperadas: ${writeQueries.join(" | ")}`,
    );

    await baseSql.query(`DELETE FROM "user_favorite" WHERE "id" = $1;`, [`fav-29-${runTag}`]);
    await baseSql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = $1;`, [userA]);
  });

  it("Teste 30 (Integridade): Isolamento estrito por userId e respeito à privacidade/bloqueio", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();
    const animeA = `b4-i30-a-${runTag}`;
    const animeB = `b4-i30-b-${runTag}`;

    await seedCatalogAnime(sql, { id: animeA, title: "Anime User A" });
    await seedCatalogAnime(sql, { id: animeB, title: "Anime User B" });

    const privList = await executeCreateProfileList(sql, userPrivate, {
      title: `Privada ${runTag}`,
      isPublic: false,
    });
    createdListIds.add(privList.id);

    await sql.query(
      `INSERT INTO "user_anime_tracking" ("userId", "animeId", "status", "episodesWatched")
       VALUES ($1, $3, 'watching', 5), ($2, $4, 'completed', 24);`,
      [userA, userB, animeA, animeB],
    );
    await sql.query(
      `INSERT INTO "user_favorite" ("id", "userId", "targetType", "animeId", "position")
       VALUES ($1, $3, 'anime', $4, 0), ($2, $5, 'anime', $6, 0);`,
      [`fav-30a-${runTag}`, `fav-30b-${runTag}`, userA, animeA, userB, animeB],
    );

    const trackA = await executeGetMyAnimeTracking(sql, userA);
    const trackB = await executeGetMyAnimeTracking(sql, userB);
    const favA = await executeGetMyProfileFavorites(sql, userA);
    const favB = await executeGetMyProfileFavorites(sql, userB);

    assert.deepEqual(trackA.map((i) => i.animeId), [animeA]);
    assert.deepEqual(trackB.map((i) => i.animeId), [animeB]);
    assert.deepEqual(favA.grouped.anime.map((f) => f.targetId), [animeA]);
    assert.deepEqual(favB.grouped.anime.map((f) => f.targetId), [animeB]);

    await assert.rejects(() => executeGetPublicProfileLists(sql, userPrivate, userA, { profileSql }));
    await assert.rejects(() => executeGetProfileListDetails(sql, privList.id, userA, { profileSql }));
    await assert.rejects(() => executeGetPublicProfileFavorites(sql, userPrivate, userA, { profileSql }));
    await assert.rejects(() => executeGetPublicAnimeTracking(sql, userPrivate, userA, { profileSql }));
    await assert.rejects(() => executeGetPublicTrackingStatsSummary(sql, userPrivate, userA, { profileSql }));

    await sql.query(`DELETE FROM "user_favorite" WHERE "id" = ANY($1::text[]);`, [[`fav-30a-${runTag}`, `fav-30b-${runTag}`]]);
    await sql.query(`DELETE FROM "user_anime_tracking" WHERE "userId" = ANY($1::text[]);`, [[userA, userB]]);
  });
});

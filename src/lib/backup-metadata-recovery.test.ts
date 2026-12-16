import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dbSource, getSql, withTransaction } from "@/lib/db";
import { resolveAnimeRelatedEntitiesFromDb } from "@/lib/anime-identity";
import { handlePostBackup } from "@/routes/api/admin/backup";

describe("Restauração Seletiva de Metadados (/api/admin/backup)", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const adminUserId = `admin-meta-${runTag}`;
  const adminSessionId = `sess-meta-${runTag}`;
  const adminSessionToken = `tok-meta-${runTag}`;
  let prevAdminIds: string | undefined;

  const trackAnimeIds = new Set<string>();
  const trackAliasIds = new Set<string>();
  const trackCharIds = new Set<string>();
  const trackPersonIds = new Set<string>();
  const trackStudioNames = new Set<string>();
  const trackCompanyNames = new Set<string>();

  function trackAnime(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) trackAnimeIds.add(id.trim());
    }
  }

  function makeRequest(body: Record<string, unknown>): Request {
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
       VALUES ($1, 'Admin Metadata Recovery Test', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [adminUserId, `${adminUserId}@hikaritv.test`],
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
    const aliasIds = Array.from(new Set([...trackAnimeIds, ...trackAliasIds]));

    if (aliasIds.length > 0) {
      await sql.query(
        `DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = ANY($1::text[]) OR "current_id" = ANY($1::text[]);`,
        [aliasIds],
      );
    }
    if (animeIds.length > 0) {
      await sql.query(
        `DELETE FROM "episode_sources" WHERE "episode_id" IN (SELECT "id" FROM "catalog_episode" WHERE "animeId" = ANY($1::text[]));`,
        [animeIds],
      );
      await sql.query(`DELETE FROM "catalog_episode" WHERE "animeId" = ANY($1::text[]);`, [animeIds]);
      await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = ANY($1::text[]);`, [animeIds]);
      await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`, [animeIds]);
    }
    if (trackCharIds.size > 0) {
      await sql.query(`DELETE FROM "catalog_character" WHERE "id" = ANY($1::text[]);`, [Array.from(trackCharIds)]);
    }
    if (trackPersonIds.size > 0) {
      await sql.query(`DELETE FROM "catalog_person" WHERE "id" = ANY($1::text[]);`, [Array.from(trackPersonIds)]);
    }
    if (trackStudioNames.size > 0) {
      await sql.query(`DELETE FROM "catalog_studio" WHERE "name" = ANY($1::text[]);`, [Array.from(trackStudioNames)]);
    }
    if (trackCompanyNames.size > 0) {
      await sql.query(`DELETE FROM "catalog_company" WHERE "name" = ANY($1::text[]);`, [Array.from(trackCompanyNames)]);
    }
    await sql.query(`DELETE FROM "session" WHERE "token" = $1;`, [adminSessionToken]);
    await sql.query(`DELETE FROM "user" WHERE "id" = $1;`, [adminUserId]);
  });

  it("1. Recupera gêneros, tags, personagens, elenco/dubladores, direção, equipe técnica e status sem apagar episódios nem sobrescrever dados personalizados", async () => {
    const sql = await getSql();
    const animeId = `rec-full-${runTag}`;
    const epId = `ep-rec-full-${runTag}`;
    const char1Id = `char-961001-${runTag}`;
    const vaJpId = `person-962001-${runTag}`;
    const dirId = `person-962002-${runTag}`;
    const studioName = `Studio Recovery ${runTag}`;
    const producerName = `Producer Recovery ${runTag}`;

    trackAnime(animeId);
    trackCharIds.add(char1Id);
    trackPersonIds.add(vaJpId);
    trackPersonIds.add(dirId);
    trackStudioNames.add(studioName);
    trackCompanyNames.add(producerName);

    // Seed anime sem gêneros, com status RELEASING e sem elenco/personagens/staff, mas com dados personalizados e episódio
    await sql.query(
      `INSERT INTO "catalog_anime" (
         "id", "title", "anilistId", "malId",
         "titleRomaji", "titleEnglish", "cover", "banner", "synopsis",
         "score", "genres", "format", "status", "episodesCount", "season", "year",
         "manual_fields", "createdAt", "updatedAt"
       )
       VALUES (
         $1, $2, 960101, 960101,
         $3, $4, $5, $6, $7,
         95, '{}'::text[], NULL, 'RELEASING', NULL, NULL, NULL,
         ARRAY['cover', 'banner', 'synopsis', 'title']::text[],
         CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
       );`,
      [
        animeId,
        `Título Personalizado ${runTag}`,
        `Romaji Custom ${runTag}`,
        `English Custom ${runTag}`,
        "https://custom.hikari/cover-custom.webp",
        "https://custom.hikari/banner-custom.webp",
        "Sinopse editorial personalizada que deve permanecer intacta.",
      ],
    );

    await sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ($1, 1, 'Temporada 1 Custom', 0);`,
      [animeId],
    );
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published")
       VALUES ($1, $2, 1, 1, 'Episódio Custom 1', 'https://cdn.hikari/ep1.mp4', true);`,
      [epId, animeId],
    );

    const backupPayload = {
      version: "2.0",
      type: "full_backup",
      exportedAt: "2026-10-01T00:00:00.000Z",
      catalog: [
        {
          id: animeId,
          anilistId: 960101,
          malId: 960101,
          titleRomaji: "Romaji Antigo Sobrescrito",
          titleEnglish: "English Antigo",
          cover: "https://old-backup/cover.jpg",
          banner: "https://old-backup/banner.jpg",
          synopsis: "Sinopse antiga do backup que NÃO pode substituir a personalizada.",
          score: 70,
          genres: ["Action", "Adventure", "Fantasy"],
          tags: ["Isekai", "Magic"],
          synonyms: [`Alias Recovery ${runTag}`],
          format: "TV",
          status: "FINISHED",
          episodesCount: 24,
          season: "FALL",
          year: 2024,
          trailerId: "yt-trailer-960",
          countryOfOrigin: "JP",
          studios: [{ name: studioName, isMain: true }],
          producers: [producerName],
          characters: [
            {
              id: char1Id,
              role: "MAIN",
              name: { full: `Heroína Principal ${runTag}`, native: "ヒロイン" },
              image: "https://img/char1.jpg",
              description: "Personagem principal",
              voiceActors: [
                {
                  id: vaJpId,
                  name: { full: `Dubladora Oficial ${runTag}`, native: "声優" },
                  image: "https://img/va1.jpg",
                  language: "Japanese",
                },
              ],
            },
          ],
          staff: [
            {
              id: dirId,
              name: `Diretor Geral ${runTag}`,
              role: "Director",
              image: "https://img/dir.jpg",
            },
          ],
          seasons: [],
        },
      ],
    };

    // 1A. Dry-run não pode gravar nada no banco
    const previewRes = await handlePostBackup(
      {
        request: makeRequest({
          action: "recover_metadata_preview",
          content: backupPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(previewRes.status, 200);
    const previewJson = (await previewRes.json()) as {
      valid: boolean;
      dryRun: boolean;
      counts: {
        toRecoverCount: number;
        unmatchedCount: number;
        ambiguousCount: number;
        fieldsSummary: {
          genres: number;
          tags: number;
          status: number;
          characters: number;
          voiceActors: number;
          staff: number;
          studios: number;
          companies: number;
          aliases: number;
        };
      };
      details: {
        recoverableAnimes: Array<{
          id: string;
          fieldsToRestore: string[];
          statusTransition: { from: string | null; to: string } | null;
        }>;
      };
    };

    assert.equal(previewJson.valid, true);
    assert.equal(previewJson.dryRun, true);
    assert.equal(previewJson.counts.toRecoverCount, 1);
    assert.equal(previewJson.counts.unmatchedCount, 0);
    assert.equal(previewJson.counts.ambiguousCount, 0);
    assert.equal(previewJson.counts.fieldsSummary.genres, 1);
    assert.equal(previewJson.counts.fieldsSummary.tags, 1);
    assert.equal(previewJson.counts.fieldsSummary.status, 1);
    assert.equal(previewJson.counts.fieldsSummary.characters, 1);
    assert.equal(previewJson.counts.fieldsSummary.voiceActors, 1);
    assert.equal(previewJson.counts.fieldsSummary.staff, 1);
    assert.equal(previewJson.counts.fieldsSummary.studios, 1);
    assert.equal(previewJson.counts.fieldsSummary.companies, 1);
    assert.equal(previewJson.counts.fieldsSummary.aliases, 1);
    assert.deepEqual(previewJson.details.recoverableAnimes[0]?.statusTransition, {
      from: "RELEASING",
      to: "FINISHED",
    });

    // Confirmar que dry-run não alterou o banco
    const beforeRows = await sql<{ genres: string[]; status: string | null }>`
      SELECT "genres", "status" FROM "catalog_anime" WHERE "id" = ${animeId}
    `;
    assert.deepEqual(beforeRows[0]?.genres, []);
    assert.equal(beforeRows[0]?.status, "RELEASING");

    // 1B. Execução sem confirmed: true deve falhar com 400
    const unconfirmedRes = await handlePostBackup(
      {
        request: makeRequest({
          action: "recover_metadata",
          confirmed: false,
          content: backupPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(unconfirmedRes.status, 400);

    // 1C. Execução confirmada deve restaurar metadados e preservar dados customizados + episódios
    const execRes = await handlePostBackup(
      {
        request: makeRequest({
          action: "recover_metadata",
          confirmed: true,
          content: backupPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(execRes.status, 200);
    const execJson = (await execRes.json()) as {
      ok: boolean;
      recovered: {
        animesRecovered: number;
        fieldsRestored: {
          genres: number;
          characters: number;
          voiceActors: number;
          staff: number;
          status: number;
        };
      };
    };
    assert.equal(execJson.ok, true);
    assert.equal(execJson.recovered.animesRecovered, 1);
    assert.equal(execJson.recovered.fieldsRestored.genres, 1);
    assert.equal(execJson.recovered.fieldsRestored.characters, 1);
    assert.equal(execJson.recovered.fieldsRestored.voiceActors, 1);
    assert.equal(execJson.recovered.fieldsRestored.staff, 1);
    assert.equal(execJson.recovered.fieldsRestored.status, 1);

    const afterRow = (
      await sql<{
        title: string;
        titleRomaji: string | null;
        titleEnglish: string | null;
        cover: string | null;
        banner: string | null;
        synopsis: string | null;
        score: number | null;
        genres: string[];
        format: string | null;
        status: string | null;
        episodesCount: number | null;
        season: string | null;
        year: number | null;
        trailerId: string | null;
        country_of_origin: string | null;
        search_blob: string | null;
      }>`
        SELECT "title", "titleRomaji", "titleEnglish", "cover", "banner", "synopsis",
               "score", "genres", "format", "status", "episodesCount", "season", "year",
               "trailerId", "country_of_origin", "search_blob"
        FROM "catalog_anime"
        WHERE "id" = ${animeId}
      `
    )[0];

    // Metadados restaurados
    assert.deepEqual(afterRow.genres, ["Action", "Adventure", "Fantasy"]);
    assert.equal(afterRow.status, "FINISHED");
    assert.equal(afterRow.format, "TV");
    assert.equal(afterRow.episodesCount, 24);
    assert.equal(afterRow.season, "FALL");
    assert.equal(afterRow.year, 2024);
    assert.equal(afterRow.trailerId, "yt-trailer-960");
    assert.equal(afterRow.country_of_origin, "JP");
    assert.ok((afterRow.search_blob || "").includes("isekai"));
    assert.ok((afterRow.search_blob || "").includes("magic"));

    // Campos personalizados preservados
    assert.equal(afterRow.title, `Título Personalizado ${runTag}`);
    assert.equal(afterRow.titleRomaji, `Romaji Custom ${runTag}`);
    assert.equal(afterRow.titleEnglish, `English Custom ${runTag}`);
    assert.equal(afterRow.cover, "https://custom.hikari/cover-custom.webp");
    assert.equal(afterRow.banner, "https://custom.hikari/banner-custom.webp");
    assert.equal(afterRow.synopsis, "Sinopse editorial personalizada que deve permanecer intacta.");
    assert.equal(afterRow.score, 95);

    // Entidades relacionadas visíveis via resolver oficial
    const related = await resolveAnimeRelatedEntitiesFromDb(sql, animeId);
    assert.equal(related.characters.length, 1);
    assert.equal(related.characters[0]?.name, `Heroína Principal ${runTag}`);
    assert.equal(related.characters[0]?.role, "main");
    assert.equal(related.characters[0]?.voiceActors.length, 1);
    assert.equal(related.characters[0]?.voiceActors[0]?.name, `Dubladora Oficial ${runTag}`);
    assert.equal(related.staff.length, 1);
    assert.equal(related.staff[0]?.name, `Diretor Geral ${runTag}`);
    assert.equal(related.staff[0]?.role, "Director");
    assert.equal(related.studios.length, 1);
    assert.equal(related.studios[0]?.name, studioName);
    assert.equal(related.companies.length, 1);
    assert.equal(related.companies[0]?.name, producerName);
    assert.equal(related.searchAliases.length, 1);

    // Episódio e temporada preservados
    const epRows = await sql<{ id: string; title: string }>`
      SELECT "id", "title" FROM "catalog_episode" WHERE "animeId" = ${animeId}
    `;
    assert.equal(epRows.length, 1);
    assert.equal(epRows[0]?.title, "Episódio Custom 1");
  });

  it("2. Preserva dados já preenchidos (gêneros, personagens, equipe e status manual) e completa apenas lacunas (ex.: dublador ausente)", async () => {
    const sql = await getSql();
    const animeId = `rec-preserve-${runTag}`;
    const existingCharId = `char-existing-${runTag}`;
    const existingPersonId = `person-existing-${runTag}`;
    const addedVaId = `person-added-va-${runTag}`;

    trackAnime(animeId);
    trackCharIds.add(existingCharId);
    trackPersonIds.add(existingPersonId);
    trackPersonIds.add(addedVaId);

    await sql.query(
      `INSERT INTO "catalog_anime" (
         "id", "title", "anilistId", "genres", "status", "format", "manual_fields"
       )
       VALUES ($1, $2, 960202, ARRAY['Sci-Fi']::text[], 'RELEASING', 'OVA', ARRAY['status']::text[]);`,
      [animeId, `Anime Preenchido ${runTag}`],
    );
    await sql.query(
      `INSERT INTO "catalog_character" ("id", "name") VALUES ($1, $2);`,
      [existingCharId, `Personagem Existente ${runTag}`],
    );
    await sql.query(
      `INSERT INTO "anime_character" ("animeId", "characterId", "role") VALUES ($1, $2, 'main');`,
      [animeId, existingCharId],
    );
    await sql.query(
      `INSERT INTO "catalog_person" ("id", "name") VALUES ($1, $2);`,
      [existingPersonId, `Diretor Existente ${runTag}`],
    );
    await sql.query(
      `INSERT INTO "anime_staff" ("animeId", "personId", "role") VALUES ($1, $2, 'Director');`,
      [animeId, existingPersonId],
    );

    const backupPayload = [
      {
        id: 960202,
        title: { romaji: `Anime Preenchido ${runTag}` },
        genres: ["Action", "Drama"],
        format: "TV",
        status: "FINISHED",
        characters: [
          {
            id: 999888, // ID diferente, mesmo nome -> deve reutilizar o personagem existente!
            role: "SUPPORTING",
            name: { full: `Personagem Existente ${runTag}` },
            voiceActors: [
              {
                id: addedVaId,
                name: { full: `Dublador Complementar ${runTag}` },
                language: "Portuguese",
              },
            ],
          },
        ],
        staff: [
          {
            id: existingPersonId,
            name: `Diretor Existente ${runTag}`,
            role: "Director",
          },
        ],
      },
    ];

    const res = await handlePostBackup(
      {
        request: makeRequest({
          action: "recover_metadata",
          confirmed: true,
          content: backupPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(res.status, 200);

    const row = (
      await sql<{ genres: string[]; status: string | null; format: string | null }>`
        SELECT "genres", "status", "format" FROM "catalog_anime" WHERE "id" = ${animeId}
      `
    )[0];
    // Gêneros, formato e status manual preservados intactos
    assert.deepEqual(row.genres, ["Sci-Fi"]);
    assert.equal(row.format, "OVA");
    assert.equal(row.status, "RELEASING");

    const related = await resolveAnimeRelatedEntitiesFromDb(sql, animeId);
    // Personagem existente NÃO foi duplicado e manteve papel 'main', mas ganhou o dublador ausente!
    assert.equal(related.characters.length, 1);
    assert.equal(related.characters[0]?.characterId, existingCharId);
    assert.equal(related.characters[0]?.role, "main");
    assert.equal(related.characters[0]?.voiceActors.length, 1);
    assert.equal(related.characters[0]?.voiceActors[0]?.name, `Dublador Complementar ${runTag}`);
    assert.equal(related.staff.length, 1);
  });

  it("3. Identifica animes por MAL ID, Kitsu ID e alias histórico (catalog_anime_id_alias)", async () => {
    const sql = await getSql();
    const malAnimeId = `canon-mal-${runTag}`;
    const kitsuAnimeId = `canon-kitsu-${runTag}`;
    const aliasAnimeId = `canon-alias-${runTag}`;
    const oldAliasId = `old-id-alias-${runTag}`;

    trackAnime(malAnimeId, kitsuAnimeId, aliasAnimeId);
    trackAliasIds.add(oldAliasId);

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "malId", "genres", "status")
       VALUES ($1, $2, 960301, '{}'::text[], NULL);`,
      [malAnimeId, `Anime MAL ${runTag}`],
    );
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "genres", "status")
       VALUES ($1, $2, 960302, '{}'::text[], NULL);`,
      [kitsuAnimeId, `Anime Kitsu ${runTag}`],
    );
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "genres", "status")
       VALUES ($1, $2, '{}'::text[], NULL);`,
      [aliasAnimeId, `Anime Alias ${runTag}`],
    );
    await sql.query(
      `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "is_dubbed")
       VALUES ($1, $2, false);`,
      [oldAliasId, aliasAnimeId],
    );

    const backupPayload = {
      catalog: [
        {
          id: "unrelated-mal-backup-id",
          malId: 960301,
          titleRomaji: `Anime MAL ${runTag}`,
          genres: ["Comedy"],
          status: "FINISHED",
        },
        {
          id: "unrelated-kitsu-backup-id",
          kitsuId: 960302,
          titleRomaji: `Anime Kitsu ${runTag}`,
          genres: ["Mystery"],
          status: "FINISHED",
        },
        {
          id: oldAliasId,
          titleRomaji: `Anime Alias ${runTag}`,
          genres: ["Thriller"],
          status: "FINISHED",
        },
      ],
    };

    const res = await handlePostBackup(
      {
        request: makeRequest({
          action: "recover_metadata",
          confirmed: true,
          content: backupPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      recovered: { animesRecovered: number; unmatched: number };
    };
    assert.equal(json.recovered.animesRecovered, 3);
    assert.equal(json.recovered.unmatched, 0);

    const rows = await sql<{ id: string; genres: string[] }>`
      SELECT "id", "genres" FROM "catalog_anime"
      WHERE "id" = ANY(${[malAnimeId, kitsuAnimeId, aliasAnimeId]})
    `;
    const byId = new Map(rows.map((r) => [r.id, r.genres]));
    assert.deepEqual(byId.get(malAnimeId), ["Comedy"]);
    assert.deepEqual(byId.get(kitsuAnimeId), ["Mystery"]);
    assert.deepEqual(byId.get(aliasAnimeId), ["Thriller"]);
  });

  it("4. Ignora registros sem correspondência (sem criar duplicatas/novos) e ignora correspondências ambíguas ou conflitantes", async () => {
    const sql = await getSql();
    const ambigA = `ambig-a-${runTag}`;
    const ambigB = `ambig-b-${runTag}`;
    const conflictId = `conflict-ext-${runTag}`;
    const unmatchedId = `never-created-${runTag}`;
    const sharedTitle = `Título Ambíguo Recovery ${runTag}`;

    trackAnime(ambigA, ambigB, conflictId, unmatchedId);

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "titleRomaji", "format", "year", "genres")
       VALUES
         ($1, $3, $3, 'TV', 2023, '{}'::text[]),
         ($2, $3, $3, 'TV', 2023, '{}'::text[]);`,
      [ambigA, ambigB, sharedTitle],
    );

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "malId", "genres")
       VALUES ($1, $2, 960401, 960499, '{}'::text[]);`,
      [conflictId, `Anime Conflito ${runTag}`],
    );

    const backupPayload = {
      catalog: [
        {
          id: `missing-${runTag}`,
          anilistId: 960999,
          titleRomaji: "Anime Inexistente no Catálogo",
          genres: ["Action"],
        },
        {
          id: `unmatched-ambig-${runTag}`,
          titleRomaji: sharedTitle,
          format: "TV",
          year: 2023,
          genres: ["Drama"],
        },
        {
          id: conflictId,
          anilistId: 960401,
          malId: 960888, // conflito com malId 960499 no banco!
          genres: ["Horror"],
        },
      ],
    };

    const previewRes = await handlePostBackup(
      {
        request: makeRequest({
          action: "recover_metadata_preview",
          content: backupPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(previewRes.status, 200);
    const previewJson = (await previewRes.json()) as {
      counts: { toRecoverCount: number; unmatchedCount: number; ambiguousCount: number };
    };
    assert.equal(previewJson.counts.toRecoverCount, 0);
    assert.equal(previewJson.counts.unmatchedCount, 1);
    assert.equal(previewJson.counts.ambiguousCount, 2);

    const execRes = await handlePostBackup(
      {
        request: makeRequest({
          action: "recover_metadata",
          confirmed: true,
          content: backupPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(execRes.status, 200);

    // Garantir que nenhum anime foi criado nem alterado
    const unmatchedCheck = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime" WHERE "anilistId" = 960999 OR "id" = ${unmatchedId}
    `;
    assert.equal(unmatchedCheck.length, 0);

    const unchangedRows = await sql<{ id: string; genres: string[] }>`
      SELECT "id", "genres" FROM "catalog_anime"
      WHERE "id" = ANY(${[ambigA, ambigB, conflictId]})
    `;
    for (const r of unchangedRows) {
      assert.deepEqual(r.genres, []);
    }
  });

  it("5. Faz rollback completo da transação em caso de falha durante a recuperação (sem estado parcialmente inconsistente)", async () => {
    const sql = await getSql();
    const rollbackAnimeId = `rec-rollback-${runTag}`;
    trackAnime(rollbackAnimeId);

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "genres", "status")
       VALUES ($1, $2, 960501, '{}'::text[], 'RELEASING');`,
      [rollbackAnimeId, `Anime Rollback ${runTag}`],
    );

    const backupPayload = {
      catalog: [
        {
          id: rollbackAnimeId,
          anilistId: 960501,
          genres: ["Action"],
          status: "FINISHED",
        },
      ],
    };

    const failingTransaction: typeof withTransaction = async (fn) => {
      return withTransaction(async (tx) => {
        await fn(tx);
        throw new Error("Falha simulada após gravar metadados");
      });
    };

    const failRes = await handlePostBackup(
      {
        request: makeRequest({
          action: "recover_metadata",
          confirmed: true,
          content: backupPayload,
        }),
      },
      {
        assertSameSite: () => {},
        withTransactionOverride: failingTransaction,
      },
    );
    assert.equal(failRes.status, 500);

    const afterRollback = (
      await sql<{ genres: string[]; status: string | null }>`
        SELECT "genres", "status" FROM "catalog_anime" WHERE "id" = ${rollbackAnimeId}
      `
    )[0];
    assert.deepEqual(afterRollback.genres, []);
    assert.equal(afterRollback.status, "RELEASING");
  });
});

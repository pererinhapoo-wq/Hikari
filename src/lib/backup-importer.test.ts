import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { dbSource, getSql } from "@/lib/db";
import { handlePostBackup } from "@/routes/api/admin/backup";

describe("Importador de Backup (/api/admin/backup) — Formatos Array/Objeto, Validação Individual, Dry-Run & Preservação", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const adminUserId = `admin-bkp-${runTag}`;
  const adminSessionId = `sess-bkp-${runTag}`;
  const adminSessionToken = `tok-bkp-${runTag}`;
  let prevAdminIds: string | undefined;

  const trackAnimeIds = new Set<string>();
  const trackEpIds = new Set<string>();

  function trackAnime(...ids: Array<string | null | undefined>) {
    for (const id of ids) {
      if (id && id.trim()) trackAnimeIds.add(id.trim());
    }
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
       VALUES ($1, 'Admin Backup Test', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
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
    const ids = Array.from(trackAnimeIds);
    const epIds = Array.from(trackEpIds);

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
    await sql.query(`DELETE FROM "user" WHERE "id" = $1;`, [adminUserId]);
  });

  it("1. Suporta JSON com raiz em array (Hikari AniList) no dry-run sem gravar no banco e importa após confirmação", async () => {
    const sql = await getSql();
    const hikariArrId = `950101`;
    const rawAniListNumId = 950102;
    trackAnime(hikariArrId, String(rawAniListNumId));

    const arrayPayload = [
      {
        id: hikariArrId,
        titleRomaji: `Array Hikari Anime ${runTag}`,
        titleEnglish: `Array Hikari English ${runTag}`,
        cover: "https://s4.anilist.co/file/hikari-arr.jpg",
        banner: "https://s4.anilist.co/file/hikari-arr-banner.jpg",
        synopsis: "Sinopse array Hikari",
        score: 84,
        genres: ["Action", "Fantasy"],
        format: "TV",
        status: "RELEASING",
        episodesCount: 12,
        year: 2026,
        anilistId: 950101,
        malId: 950101,
        seasons: [],
      },
      {
        id: rawAniListNumId,
        idMal: 950202,
        title: {
          romaji: `AniList Raw Romaji ${runTag}`,
          english: `AniList Raw English ${runTag}`,
          native: "テスト",
        },
        coverImage: {
          extraLarge: "https://s4.anilist.co/file/raw-xl.jpg",
          large: "https://s4.anilist.co/file/raw-l.jpg",
        },
        bannerImage: "https://s4.anilist.co/file/raw-banner.jpg",
        description: "Descrição vinda do AniList",
        averageScore: 91,
        genres: ["Drama"],
        format: "TV",
        status: "NOT_YET_RELEASED",
        episodes: 24,
        season: "FALL",
        startDate: { year: 2026 },
        countryOfOrigin: "JP",
      },
    ];

    // Dry-run deve validar sem gravar nada no banco
    const previewRes = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "preview",
          content: arrayPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(previewRes.status, 200);
    const previewJson = (await previewRes.json()) as {
      valid: boolean;
      format: string;
      counts: {
        validCount: number;
        invalidCount: number;
        animes: number;
        newAnimesCount: number;
        existingAnimesCount: number;
      };
    };
    assert.equal(previewJson.valid, true);
    assert.equal(previewJson.format, "array");
    assert.equal(previewJson.counts.validCount, 2);
    assert.equal(previewJson.counts.invalidCount, 0);
    assert.equal(previewJson.counts.newAnimesCount, 2);
    assert.equal(previewJson.counts.existingAnimesCount, 0);

    const beforeConfirm = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime" WHERE "id" = ANY(${[hikariArrId, String(rawAniListNumId)]})
    `;
    assert.equal(beforeConfirm.length, 0, "Dry-run não pode gravar no banco");

    // Import sem confirmação deve falhar com 400
    const unconfirmedRes = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "import",
          confirmed: false,
          content: arrayPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(unconfirmedRes.status, 400);

    // Import com confirmação explícita
    const importRes = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "import",
          confirmed: true,
          content: arrayPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(importRes.status, 200);
    const importJson = (await importRes.json()) as {
      ok: boolean;
      imported: { animes: number; createdAnimes: number };
    };
    assert.equal(importJson.ok, true);
    assert.equal(importJson.imported.animes, 2);
    assert.equal(importJson.imported.createdAnimes, 2);

    const inserted = await sql<{
      id: string;
      title: string;
      anilistId: number | null;
      malId: number | null;
      status: string | null;
      score: number | null;
      cover: string | null;
      country_of_origin: string | null;
    }>`
      SELECT "id", "title", "anilistId", "malId", "status", "score", "cover", "country_of_origin"
      FROM "catalog_anime"
      WHERE "id" = ANY(${[hikariArrId, String(rawAniListNumId)]})
    `;
    assert.equal(inserted.length, 2);
    const rawRow = inserted.find((r) => r.id === String(rawAniListNumId));
    assert.ok(rawRow);
    assert.equal(rawRow.anilistId, rawAniListNumId);
    assert.equal(rawRow.malId, 950202);
    assert.equal(rawRow.status, "NOT_YET_RELEASED");
    assert.equal(rawRow.score, 91);
    assert.equal(rawRow.cover, "https://s4.anilist.co/file/raw-xl.jpg");
    assert.equal(rawRow.country_of_origin, "JP");
  });

  it("2. Mantém compatibilidade com backup completo antigo em objeto (catalog + settings) no dry-run e importação", async () => {
    const sql = await getSql();
    const legacyObjId = `local-bkp-obj-${runTag}`;
    trackAnime(legacyObjId);

    const legacyObjectBackup = {
      version: "1.0",
      exportedAt: "2026-10-01T00:00:00.000Z",
      catalog: [
        {
          id: legacyObjId,
          titleRomaji: `Legacy Object Anime ${runTag}`,
          genres: ["Mystery"],
          status: "FINISHED",
          seasons: [],
        },
      ],
    };

    const previewRes = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "preview",
          content: legacyObjectBackup,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(previewRes.status, 200);
    const previewJson = (await previewRes.json()) as {
      valid: boolean;
      format: string;
      counts: { validCount: number; invalidCount: number; newAnimesCount: number };
    };
    assert.equal(previewJson.valid, true);
    assert.equal(previewJson.format, "catalog_object");
    assert.equal(previewJson.counts.validCount, 1);
    assert.equal(previewJson.counts.invalidCount, 0);
    assert.equal(previewJson.counts.newAnimesCount, 1);

    const importRes = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "import",
          confirmed: true,
          content: legacyObjectBackup,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(importRes.status, 200);

    const rows = await sql<{ id: string; status: string | null }>`
      SELECT "id", "status" FROM "catalog_anime" WHERE "id" = ${legacyObjId}
    `;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "FINISHED");
  });

  it("3. Valida registros individualmente no dry-run (válidos, inválidos, novos, existentes) e ignora inválidos com segurança", async () => {
    const sql = await getSql();
    const existingId = `local-bkp-val-ex-${runTag}`;
    const validNewId = `950302`;
    trackAnime(existingId, validNewId);

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "status", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, 'RELEASING', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [existingId, `Existing For Mixed Validation ${runTag}`, 950301],
    );

    const mixedArray = [
      // Existente válido (com mudança de status)
      {
        id: "950301",
        anilistId: 950301,
        titleRomaji: `Existing For Mixed Validation ${runTag}`,
        status: "FINISHED",
      },
      // Novo válido
      {
        id: validNewId,
        anilistId: 950302,
        titleRomaji: `New Valid In Mixed ${runTag}`,
        status: "RELEASING",
      },
      // Inválido 1: sem id
      {
        titleRomaji: "Sem Identificador",
        status: "FINISHED",
      },
      // Inválido 2: score fora do intervalo permitido (0..100)
      {
        id: "950399",
        titleRomaji: "Nota Inválida",
        score: 999,
      },
      // Inválido 3: item nulo
      null,
    ];

    const previewRes = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "preview",
          content: mixedArray,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(previewRes.status, 200);
    const previewJson = (await previewRes.json()) as {
      valid: boolean;
      counts: {
        totalRecords: number;
        validCount: number;
        invalidCount: number;
        newAnimesCount: number;
        existingAnimesCount: number;
        statusChangesCount: number;
      };
      details: {
        invalidRecords: Array<{ index: number; id: string; title: string; reason: string }>;
        statusChanges: Array<{ id: string; oldStatus: string | null; newStatus: string | null }>;
      };
    };

    assert.equal(previewJson.valid, true);
    assert.equal(previewJson.counts.totalRecords, 5);
    assert.equal(previewJson.counts.validCount, 2);
    assert.equal(previewJson.counts.invalidCount, 3);
    assert.equal(previewJson.counts.existingAnimesCount, 1);
    assert.equal(previewJson.counts.newAnimesCount, 1);
    assert.equal(previewJson.counts.statusChangesCount, 1);
    assert.equal(previewJson.details.invalidRecords.length, 3);
    assert.equal(previewJson.details.invalidRecords[0]?.index, 2);
    assert.equal(previewJson.details.invalidRecords[1]?.index, 3);
    assert.equal(previewJson.details.invalidRecords[2]?.index, 4);

    // Arquivo apenas com registros inválidos mostra validCount = 0 no dry-run e bloqueia importação
    const allInvalidPreview = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "preview",
          content: [{ titleRomaji: "Sem ID" }],
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(allInvalidPreview.status, 200);
    const allInvalidPreviewJson = (await allInvalidPreview.json()) as {
      counts: { validCount: number; invalidCount: number };
    };
    assert.equal(allInvalidPreviewJson.counts.validCount, 0);
    assert.equal(allInvalidPreviewJson.counts.invalidCount, 1);

    const allInvalidImport = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "import",
          confirmed: true,
          content: [{ titleRomaji: "Sem ID" }],
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(allInvalidImport.status, 400);

    // Arquivo objeto sem chaves reconhecidas deve ser rejeitado
    const badRootObj = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "preview",
          content: { foo: "bar" },
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(badRootObj.status, 400);
  });

  it("4. Preserva capas, banners, sinopses, títulos manuais, notas, gêneros, temporadas e episódios ao atualizar status (RELEASING -> FINISHED) sem duplicar", async () => {
    const sql = await getSql();
    const overgearedId = `local-overgeared-${runTag}`;
    const epId = `ep-overgeared-1-${runTag}`;
    const anilistId = 950401;
    trackAnime(overgearedId, String(anilistId));
    trackEpIds.add(epId);

    await sql.query(
      `INSERT INTO "catalog_anime" (
         "id", "title", "anilistId", "titleRomaji", "titleEnglish",
         "cover", "banner", "synopsis", "score", "genres",
         "format", "status", "episodesCount", "year",
         "createdAt", "updatedAt"
       )
       VALUES (
         $1, 'Overgeared (Título Manual)', $2, 'Overgeared Manual Romaji', 'Overgeared Manual English',
         'https://cdn.hikari.custom/overgeared-cover.webp',
         'https://cdn.hikari.custom/overgeared-banner.webp',
         'Sinopse personalizada pela equipe editorial.',
         99, ARRAY['Ação Personalizada', 'Aventura']::text[],
         'TV', 'RELEASING', 24, 2025,
         CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
       );`,
      [overgearedId, anilistId],
    );
    await sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
       VALUES ($1, 1, 'Temporada Customizada', 0, CURRENT_TIMESTAMP);`,
      [overgearedId],
    );
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "hikari_player_episode_id", "published", "createdAt", "updatedAt")
       VALUES ($1, $2, 1, 1, 'Ep 1 Manual', 'hp_custom_ep1', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [epId, overgearedId],
    );

    const anilistArrayExport = [
      {
        id: anilistId,
        idMal: 950402,
        title: {
          romaji: "Overgeared AniList Sobrescrito",
          english: "Overgeared AniList English",
        },
        coverImage: {
          extraLarge: "https://s4.anilist.co/file/other-cover.jpg",
        },
        bannerImage: "https://s4.anilist.co/file/other-banner.jpg",
        description: "Sinopse genérica do AniList que NÃO pode sobrescrever.",
        averageScore: 70,
        genres: ["Action"],
        status: "FINISHED",
        episodes: 12,
        seasons: [
          {
            number: 1,
            title: "Temporada do JSON",
            episodes: [
              {
                id: "ep-json-override",
                number: 1,
                title: "Ep sobreescrito",
              },
            ],
          },
        ],
      },
    ];

    const importRes = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "import",
          confirmed: true,
          content: anilistArrayExport,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(importRes.status, 200);
    const importJson = (await importRes.json()) as {
      ok: boolean;
      imported: { updatedAnimes: number; createdAnimes: number };
    };
    assert.equal(importJson.ok, true);
    assert.equal(importJson.imported.updatedAnimes, 1);
    assert.equal(importJson.imported.createdAnimes, 0);

    // Sem duplicatas pelo AniList ID
    const allMatching = await sql<{
      id: string;
      title: string;
      titleRomaji: string | null;
      titleEnglish: string | null;
      cover: string | null;
      banner: string | null;
      synopsis: string | null;
      score: number | null;
      genres: string[] | null;
      status: string | null;
      malId: number | null;
    }>`
      SELECT "id", "title", "titleRomaji", "titleEnglish", "cover", "banner", "synopsis", "score", "genres", "status", "malId"
      FROM "catalog_anime"
      WHERE "anilistId" = ${anilistId} AND "archived_at" IS NULL
    `;
    assert.equal(allMatching.length, 1);
    const preserved = allMatching[0]!;
    assert.equal(preserved.id, overgearedId);
    assert.equal(preserved.status, "FINISHED");
    assert.equal(preserved.malId, 950402); // preenchido pois estava nulo
    assert.equal(preserved.title, "Overgeared (Título Manual)");
    assert.equal(preserved.titleRomaji, "Overgeared Manual Romaji");
    assert.equal(preserved.titleEnglish, "Overgeared Manual English");
    assert.equal(preserved.cover, "https://cdn.hikari.custom/overgeared-cover.webp");
    assert.equal(preserved.banner, "https://cdn.hikari.custom/overgeared-banner.webp");
    assert.equal(preserved.synopsis, "Sinopse personalizada pela equipe editorial.");
    assert.equal(preserved.score, 99);
    assert.deepEqual(preserved.genres, ["Ação Personalizada", "Aventura"]);

    // Temporadas e episódios permanecem intactos
    const seasons = await sql<{ title: string | null }>`
      SELECT "title" FROM "catalog_season" WHERE "animeId" = ${overgearedId}
    `;
    assert.equal(seasons.length, 1);
    assert.equal(seasons[0]?.title, "Temporada Customizada");

    const episodes = await sql<{ id: string; title: string | null; hikari_player_episode_id: string | null }>`
      SELECT "id", "title", "hikari_player_episode_id" FROM "catalog_episode" WHERE "animeId" = ${overgearedId}
    `;
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0]?.id, epId);
    assert.equal(episodes[0]?.title, "Ep 1 Manual");
    assert.equal(episodes[0]?.hikari_player_episode_id, "hp_custom_ep1");
  });

  it("5. Correspondência ambígua é ignorada sem alterar registros, e falha transacional faz rollback completo", async () => {
    const sql = await getSql();
    const amb1 = `local-amb-1-${runTag}`;
    const amb2 = `local-amb-2-${runTag}`;
    const sharedTitle = `Titulo Ambiguo Backup ${runTag}`;
    trackAnime(amb1, amb2);

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "titleRomaji", "format", "year", "status", "createdAt", "updatedAt")
       VALUES
         ($1, $3, $3, 'TV', 2024, 'RELEASING', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($2, $3, $3, 'TV', 2024, 'RELEASING', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [amb1, amb2, sharedTitle],
    );

    const ambPayload = [
      {
        id: `temp-amb-${runTag}`,
        titleRomaji: sharedTitle,
        format: "TV",
        year: 2024,
        status: "FINISHED",
      },
    ];

    const ambPreview = await handlePostBackup(
      {
        request: makeBackupRequest({ action: "preview", content: ambPayload }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(ambPreview.status, 200);
    const ambPreviewJson = (await ambPreview.json()) as {
      counts: { ambiguousCount: number };
    };
    assert.equal(ambPreviewJson.counts.ambiguousCount, 1);

    const ambImport = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "import",
          confirmed: true,
          content: ambPayload,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(ambImport.status, 200);
    const ambImportJson = (await ambImport.json()) as {
      imported: { animes: number; skippedAmbiguous: number };
    };
    assert.equal(ambImportJson.imported.animes, 0);
    assert.equal(ambImportJson.imported.skippedAmbiguous, 1);

    const afterAmb = await sql<{ id: string; status: string | null }>`
      SELECT "id", "status" FROM "catalog_anime" WHERE "id" = ANY(${[amb1, amb2]})
    `;
    assert.equal(afterAmb.length, 2);
    assert.ok(afterAmb.every((r) => r.status === "RELEASING"));

    // Teste de atomicidade transacional (rollback completo em falha)
    const txFirstId = `local-tx-first-${runTag}`;
    const txSecondId = `local-tx-second-${runTag}`;
    const epSlotDup1 = `ep-tx-dup1-${runTag}`;
    const epSlotDup2 = `ep-tx-dup2-${runTag}`;
    trackAnime(txFirstId, txSecondId);
    trackEpIds.add(epSlotDup1);
    trackEpIds.add(epSlotDup2);

    const failingBatch = [
      {
        id: txFirstId,
        titleRomaji: `Primeiro Lote Rollback ${runTag}`,
        status: "FINISHED",
      },
      {
        id: txSecondId,
        titleRomaji: `Segundo Lote Falha ${runTag}`,
        status: "FINISHED",
        seasons: [
          {
            number: 1,
            episodes: [
              { id: epSlotDup1, number: 1, title: "Ep 1" },
              // Mesmo slot (animeId, seasonNumber=1, number=1) com ID distinto viola UNIQUE
              { id: epSlotDup2, number: 1, title: "Ep 1 Duplicado" },
            ],
          },
        ],
      },
    ];

    const failRes = await handlePostBackup(
      {
        request: makeBackupRequest({
          action: "import",
          confirmed: true,
          content: failingBatch,
        }),
      },
      { assertSameSite: () => {} },
    );
    assert.equal(failRes.status, 500);

    const afterFail = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime" WHERE "id" = ANY(${[txFirstId, txSecondId]})
    `;
    assert.equal(afterFail.length, 0, "Falha na segunda obra deve reverter toda a transação");
  });
});

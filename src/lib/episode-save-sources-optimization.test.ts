import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ANITUBE22_PROVIDER } from "./anitube22";
import { invalidateCatalogEpisodesCacheAsync } from "./catalog-episodes.server";
import { dbSource, getSql } from "./db";
import {
  listEpisodeSources,
  syncCatalogEpisodeSlotsToSources,
  upsertEpisodeSource,
} from "./sources";
import { handlePostCatalogEpisode } from "@/routes/api/admin/catalog-episode";
import { handlePostCatalogImport } from "@/routes/api/admin/catalog-import";
import { handlePostBackup } from "@/routes/api/admin/backup";

function makeAnitubeUrl(idNum: number, lang: "sub" | "dub" = "sub"): string {
  const bucket = lang === "dub" ? "ziphonec" : "zful";
  return `https://www.anitube22.vip/playerricas.php?name=apphd/${idNum}.mp4&img=https://www.hinatasoul.com/media/videos/tmb/${idNum}/default.jpg&time=1770000000&url=https://r2.example.com/${bucket}/${idNum}.mp4`;
}

async function trackEpisodeSourcesQueries<T>(run: () => Promise<T>): Promise<{
  result: T;
  counts: {
    total: number;
    select: number;
    insert: number;
    update: number;
    delete: number;
    queries: string[];
  };
}> {
  const sql = await getSql();
  const originalQuery = sql.query.bind(sql);
  const queries: string[] = [];
  let select = 0;
  let insert = 0;
  let update = 0;
  let del = 0;

  sql.query = (async <R = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<R[]> => {
    if (/\bepisode_sources\b/i.test(text)) {
      const normalized = text.trim();
      queries.push(normalized);
      if (/^SELECT\b/i.test(normalized)) select += 1;
      else if (/^INSERT\b/i.test(normalized)) insert += 1;
      else if (/^UPDATE\b/i.test(normalized)) update += 1;
      else if (/^DELETE\b/i.test(normalized)) del += 1;
    }
    return originalQuery<R>(text, params);
  }) as typeof sql.query;

  try {
    const result = await run();
    return {
      result,
      counts: {
        total: queries.length,
        select,
        insert,
        update,
        delete: del,
        queries,
      },
    };
  } finally {
    sql.query = originalQuery;
  }
}

describe("T8.2 — Otimização segura do salvamento de episódios e redução de consultas ao Neon", () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const animeId = `local-opt-save-${suffix}`;
  const dubAnimeId = `local-opt-dub-${suffix}`;
  const importAnimeHikariId = `local-opt-imp-hikari-${suffix}`;
  const importAnimeLegacyId = `local-opt-imp-legacy-${suffix}`;
  const backupAnimeHikariId = `local-opt-bkp-hikari-${suffix}`;
  const backupAnimeLegacyId = `local-opt-bkp-legacy-${suffix}`;

  const adminUserId = `admin-opt-${suffix}`;
  const adminSessionId = `sess-opt-${suffix}`;
  const adminSessionToken = `token-opt-${suffix}`;
  let prevAdminIds: string | undefined;

  const createdEpisodeIds: string[] = [];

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

  async function postEpisode(body: Record<string, unknown>) {
    return handlePostCatalogEpisode(
      { request: makeEpisodeRequest(body) },
      { assertSameSite: () => {} },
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
       VALUES ($1, 'Admin T8.2', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [adminUserId, `${adminUserId}@hikaritv.test`],
    );
    await sql.query(
      `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
       VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3);`,
      [adminSessionId, adminSessionToken, adminUserId],
    );

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt")
       VALUES
         ($1, 'Anime Otimizacao Sub', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($2, 'Anime Otimizacao (Dublado)', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [animeId, dubAnimeId],
    );
    await sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
       VALUES
         ($1, 1, 'Temporada 1', 0, CURRENT_TIMESTAMP),
         ($2, 1, 'Temporada 1', 0, CURRENT_TIMESTAMP)
       ON CONFLICT ("animeId", "number") DO NOTHING;`,
      [animeId, dubAnimeId],
    );
  });

  after(async () => {
    process.env.ADMIN_USER_IDS = prevAdminIds;
    if (dbSource !== "pglite") return;
    const sql = await getSql();
    const allAnimeIds = [
      animeId,
      dubAnimeId,
      importAnimeHikariId,
      importAnimeLegacyId,
      backupAnimeHikariId,
      backupAnimeLegacyId,
    ];
    await sql.query(
      `DELETE FROM "episode_sources" WHERE "episode_id" = ANY($1::text[])
       OR "episode_id" IN (SELECT "id" FROM "catalog_episode" WHERE "animeId" = ANY($2::text[]));`,
      [createdEpisodeIds, allAnimeIds],
    );
    await sql.query(
      `DELETE FROM "catalog_episode" WHERE "animeId" = ANY($1::text[]);`,
      [allAnimeIds],
    );
    await sql.query(
      `DELETE FROM "catalog_season" WHERE "animeId" = ANY($1::text[]);`,
      [allAnimeIds],
    );
    await sql.query(
      `DELETE FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`,
      [allAnimeIds],
    );
    await sql.query(`DELETE FROM "session" WHERE "token" = $1;`, [adminSessionToken]);
    await sql.query(`DELETE FROM "user" WHERE "id" = $1;`, [adminUserId]);
    await invalidateCatalogEpisodesCacheAsync(...allAnimeIds);
  });

  it("1. Episódio usando somente hikariPlayerEpisodeId (novo e atualização com replaceSources=true) faz 0 consultas em episode_sources", async (t) => {
    if (dbSource !== "pglite") {
      t.skip("Teste SQL executa apenas contra PGLite isolado");
      return;
    }

    const epId = `ep-hikari-only-${suffix}`;
    createdEpisodeIds.push(epId);

    // 1A. Criação nova com Hikari Player ID e 5 slots vazios
    const createTracked = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: epId,
        animeId,
        seasonNumber: 1,
        number: 1,
        title: "Episódio 1 Hikari Only",
        hikariPlayerEpisodeId: "hp_ep_001",
        videoUrl: null,
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        replaceSources: true,
        published: true,
      }),
    );

    assert.equal(createTracked.result.status, 200);
    assert.equal(
      createTracked.counts.total,
      0,
      `Esperado 0 queries em episode_sources na criação Hikari-only, obteve: ${createTracked.counts.queries.join(" | ")}`,
    );

    const createJson = await createTracked.result.json();
    assert.equal(createJson.hikariPlayerEpisodeId, "hp_ep_001");

    // 1B. Atualização com replaceSources=true (como o editor persistEpisode envia)
    const updateTracked = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: epId,
        animeId,
        seasonNumber: 1,
        number: 1,
        title: "Episódio 1 Hikari Atualizado",
        hikariPlayerEpisodeId: "hp_ep_001_v2",
        videoUrl: "",
        videoUrl2: "",
        videoUrl3: "",
        videoUrl4: "",
        videoUrl5: "",
        replaceSources: true,
        published: true,
      }),
    );

    assert.equal(updateTracked.result.status, 200);
    assert.equal(updateTracked.counts.total, 0);
    const updateJson = await updateTracked.result.json();
    assert.equal(updateJson.hikariPlayerEpisodeId, "hp_ep_001_v2");

    // 1C. Chamada direta de syncCatalogEpisodeSlotsToSources sem URLs válidas e replaceAnitube22=false faz 0 queries
    const directSyncTracked = await trackEpisodeSourcesQueries(() =>
      syncCatalogEpisodeSlotsToSources(
        epId,
        [
          { url: null, priority: 0 },
          { url: "", priority: 1 },
        ],
        { replaceAnitube22: false, skipProbe: true },
      ),
    );
    assert.deepEqual(directSyncTracked.result, []);
    assert.equal(directSyncTracked.counts.total, 0);
  });

  it("2. Salvamento sem hikariPlayerEpisodeId e sem fontes antigas (rascunho ou URL direta .m3u8) faz 0 consultas em episode_sources", async (t) => {
    if (dbSource !== "pglite") {
      t.skip("Teste SQL executa apenas contra PGLite isolado");
      return;
    }

    const draftEpId = `ep-draft-nosrc-${suffix}`;
    const directEpId = `ep-direct-hls-${suffix}`;
    createdEpisodeIds.push(draftEpId, directEpId);

    // 2A. Rascunho sem fontes (replaceSources: false e depois true)
    const draftCreate = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: draftEpId,
        animeId,
        seasonNumber: 1,
        number: 2,
        title: "Episódio 2 Rascunho",
        replaceSources: false,
        published: false,
      }),
    );
    assert.equal(draftCreate.result.status, 200);
    assert.equal(draftCreate.counts.total, 0);

    const draftUpdate = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: draftEpId,
        animeId,
        seasonNumber: 1,
        number: 2,
        title: "Episódio 2 Rascunho Editado",
        replaceSources: true,
        published: false,
      }),
    );
    assert.equal(draftUpdate.result.status, 200);
    assert.equal(draftUpdate.counts.total, 0);

    // 2B. URL direta não-anitube22 (.m3u8)
    const directSave = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: directEpId,
        animeId,
        seasonNumber: 1,
        number: 3,
        title: "Episódio 3 HLS Direto",
        videoUrl: "https://cdn.example.com/streams/ep3/master.m3u8",
        replaceSources: true,
        published: true,
      }),
    );
    assert.equal(directSave.result.status, 200);
    assert.equal(directSave.counts.total, 0);
  });

  it("3. Salvamento com URL anitube22 válida preserva sincronização em episode_sources", async (t) => {
    if (dbSource !== "pglite") {
      t.skip("Teste SQL executa apenas contra PGLite isolado");
      return;
    }

    const epId = `ep-anitube-valid-${suffix}`;
    createdEpisodeIds.push(epId);
    const anitubeUrl = makeAnitubeUrl(810001);

    const tracked = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: epId,
        animeId,
        seasonNumber: 1,
        number: 4,
        title: "Episódio 4 Anitube",
        videoUrl3: anitubeUrl,
        replaceSources: true,
        published: true,
      }),
    );

    assert.equal(tracked.result.status, 200);
    assert.ok(tracked.counts.select >= 1, "Deve consultar episode_sources ao sincronizar URL anitube22");
    assert.equal(tracked.counts.insert, 1);

    const sources = await listEpisodeSources(epId, { includeBroken: true });
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.provider, ANITUBE22_PROVIDER);
    assert.equal(sources[0]?.externalId, "810001");
    assert.equal(sources[0]?.priority, 2);
  });

  it("4. Substituição de fontes antigas (replaceSources=true) atualiza a fonte nova e remove a obsoleta", async (t) => {
    if (dbSource !== "pglite") {
      t.skip("Teste SQL executa apenas contra PGLite isolado");
      return;
    }

    const epId = `ep-anitube-replace-${suffix}`;
    createdEpisodeIds.push(epId);

    const firstRes = await postEpisode({
      id: epId,
      animeId,
      seasonNumber: 1,
      number: 5,
      title: "Episódio 5",
      videoUrl: makeAnitubeUrl(820001),
      replaceSources: true,
      published: true,
    });
    assert.equal(firstRes.status, 200);

    const replaceTracked = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: epId,
        animeId,
        seasonNumber: 1,
        number: 5,
        title: "Episódio 5",
        videoUrl: makeAnitubeUrl(820002),
        replaceSources: true,
        published: true,
      }),
    );

    assert.equal(replaceTracked.result.status, 200);
    assert.equal(replaceTracked.counts.insert, 1);
    assert.equal(replaceTracked.counts.delete, 1);

    const sources = await listEpisodeSources(epId, { includeBroken: true });
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.externalId, "820002");
  });

  it("5. Limpeza dos 5 slots com replaceSources=true remove registros antigos de episode_sources (sub, dub de slot e chamada direta)", async (t) => {
    if (dbSource !== "pglite") {
      t.skip("Teste SQL executa apenas contra PGLite isolado");
      return;
    }

    // 5A. Episódio Sub com anitube22 limpa os 5 slots ao migrar para Hikari Player
    const subEpId = `ep-clear-sub-${suffix}`;
    createdEpisodeIds.push(subEpId);

    const seedSub = await postEpisode({
      id: subEpId,
      animeId,
      seasonNumber: 1,
      number: 6,
      title: "Episódio 6",
      videoUrl: makeAnitubeUrl(830001, "sub"),
      replaceSources: true,
      published: true,
    });
    assert.equal(seedSub.status, 200);
    assert.equal((await listEpisodeSources(subEpId, { includeBroken: true })).length, 1);

    const clearSubTracked = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: subEpId,
        animeId,
        seasonNumber: 1,
        number: 6,
        title: "Episódio 6",
        hikariPlayerEpisodeId: "hp_migrated_6",
        videoUrl: null,
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        replaceSources: true,
        published: true,
      }),
    );
    assert.equal(clearSubTracked.result.status, 200);
    assert.equal(clearSubTracked.counts.select, 1);
    assert.equal(clearSubTracked.counts.delete, 1);
    assert.equal((await listEpisodeSources(subEpId, { includeBroken: true })).length, 0);

    // Salvamento subsequente no mesmo episódio (agora somente Hikari Player) faz 0 consultas em episode_sources
    const afterMigrationTracked = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: subEpId,
        animeId,
        seasonNumber: 1,
        number: 6,
        title: "Episódio 6 Revisado",
        hikariPlayerEpisodeId: "hp_migrated_6",
        videoUrl: null,
        replaceSources: true,
        published: true,
      }),
    );
    assert.equal(afterMigrationTracked.result.status, 200);
    assert.equal(afterMigrationTracked.counts.total, 0);

    // 5B. Episódio Dub com anitube22 no slot limpa apenas a URL removida do slot (e preserva eventual fonte manual extra se houver)
    const dubEpId = `ep-clear-dub-${suffix}`;
    createdEpisodeIds.push(dubEpId);

    const seedDub = await postEpisode({
      id: dubEpId,
      animeId: dubAnimeId,
      seasonNumber: 1,
      number: 1,
      title: "Episódio 1 Dublado",
      audio: "dub",
      videoUrl: makeAnitubeUrl(830002, "dub"),
      replaceSources: true,
      published: true,
    });
    assert.equal(seedDub.status, 200);
    assert.equal((await listEpisodeSources(dubEpId, { includeBroken: true })).length, 1);

    const clearDubTracked = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: dubEpId,
        animeId: dubAnimeId,
        seasonNumber: 1,
        number: 1,
        title: "Episódio 1 Dublado",
        audio: "dub",
        hikariPlayerEpisodeId: "hp_dub_1",
        videoUrl: "",
        replaceSources: true,
        published: true,
      }),
    );
    assert.equal(clearDubTracked.result.status, 200);
    assert.equal(clearDubTracked.counts.delete, 1);
    assert.equal((await listEpisodeSources(dubEpId, { includeBroken: true })).length, 0);

    // 5C. Chamada direta de syncCatalogEpisodeSlotsToSources com slots vazios e replaceAnitube22=true
    await upsertEpisodeSource(
      {
        episodeId: subEpId,
        provider: ANITUBE22_PROVIDER,
        fullUrl: makeAnitubeUrl(830099, "sub"),
        lang: "sub",
        priority: 0,
      },
      { skipProbe: true },
    );
    assert.equal((await listEpisodeSources(subEpId, { includeBroken: true })).length, 1);

    const directClearTracked = await trackEpisodeSourcesQueries(() =>
      syncCatalogEpisodeSlotsToSources(
        subEpId,
        [
          { url: null, priority: 0 },
          { url: null, priority: 1 },
        ],
        { replaceAnitube22: true, skipProbe: true },
      ),
    );
    assert.equal(directClearTracked.counts.select, 1);
    assert.equal(directClearTracked.counts.delete, 1);
    assert.equal((await listEpisodeSources(subEpId, { includeBroken: true })).length, 0);

    // Segunda chamada direta sem fontes no banco faz no máximo 1 SELECT e 0 DELETEs
    const secondDirectClear = await trackEpisodeSourcesQueries(() =>
      syncCatalogEpisodeSlotsToSources(
        subEpId,
        [{ url: null, priority: 0 }],
        { replaceAnitube22: true, skipProbe: true },
      ),
    );
    assert.equal(secondDirectClear.counts.select, 1);
    assert.equal(secondDirectClear.counts.delete, 0);
  });

  it("6. Salvamento parcial sem campos de fonte (replaceSources=false) preserva fontes existentes e faz 0 consultas em episode_sources", async (t) => {
    if (dbSource !== "pglite") {
      t.skip("Teste SQL executa apenas contra PGLite isolado");
      return;
    }

    const epId = `ep-partial-${suffix}`;
    createdEpisodeIds.push(epId);
    const originalUrl = makeAnitubeUrl(840001);

    const seedRes = await postEpisode({
      id: epId,
      animeId,
      seasonNumber: 1,
      number: 7,
      title: "Episódio 7 Original",
      videoUrl: originalUrl,
      replaceSources: true,
      published: true,
    });
    assert.equal(seedRes.status, 200);

    const partialTracked = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: epId,
        animeId,
        seasonNumber: 1,
        number: 7,
        title: "Episódio 7 Título Parcial",
        hikariPlayerEpisodeId: "hp_ep_7_partial",
        replaceSources: false,
        published: true,
      }),
    );

    assert.equal(partialTracked.result.status, 200);
    assert.equal(partialTracked.counts.total, 0);

    const sql = await getSql();
    const epRows = await sql.query<{
      title: string;
      videoUrl: string | null;
      hikari_player_episode_id: string | null;
    }>(
      `SELECT "title", "videoUrl", "hikari_player_episode_id" FROM "catalog_episode" WHERE "id" = $1;`,
      [epId],
    );
    assert.equal(epRows[0]?.title, "Episódio 7 Título Parcial");
    assert.ok(epRows[0]?.videoUrl?.includes("/zful/840001.mp4"));
    assert.equal(epRows[0]?.hikari_player_episode_id, "hp_ep_7_partial");

    const preservedSources = await listEpisodeSources(epId, { includeBroken: true });
    assert.equal(preservedSources.length, 1);
    assert.equal(preservedSources[0]?.externalId, "840001");

    // Salvamento parcial enviando apenas videoUrl2 (replaceSources=false) preserva slot 1 e adiciona slot 2
    const partialAddTracked = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: epId,
        animeId,
        seasonNumber: 1,
        number: 7,
        title: "Episódio 7 Título Parcial",
        videoUrl2: makeAnitubeUrl(840002),
        replaceSources: false,
        published: true,
      }),
    );
    assert.equal(partialAddTracked.result.status, 200);
    assert.equal(partialAddTracked.counts.insert, 1);
    assert.equal(partialAddTracked.counts.delete, 0);
    const afterPartialAddSources = await listEpisodeSources(epId, { includeBroken: true });
    assert.equal(afterPartialAddSources.length, 2);
  });

  it("7. Importação em lote (catalog-import) faz 0 queries em episode_sources com Hikari Player e preserva sync com fontes antigas válidas", async (t) => {
    if (dbSource !== "pglite") {
      t.skip("Teste SQL executa apenas contra PGLite isolado");
      return;
    }

    const hikariEpId = `ep-imp-hikari-${suffix}`;
    const legacyEpId = `ep-imp-legacy-${suffix}`;
    createdEpisodeIds.push(hikariEpId, legacyEpId);

    // 7A. Importação apenas com hikariPlayerEpisodeId
    const impHikariTracked = await trackEpisodeSourcesQueries(() =>
      handlePostCatalogImport(
        {
          request: new Request("https://hikaritv.cc.cd/api/admin/catalog-import", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${adminSessionToken}`,
            },
            body: JSON.stringify({
              animes: [
                {
                  id: importAnimeHikariId,
                  titleRomaji: `Import Hikari ${suffix}`,
                  seasons: [
                    {
                      number: 1,
                      episodes: [
                        {
                          id: hikariEpId,
                          number: 1,
                          title: "Ep 1 Hikari",
                          hikariPlayerEpisodeId: "hp_imp_1",
                          published: true,
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
          }),
        },
        { assertSameSite: () => {} },
      ),
    );
    assert.equal(impHikariTracked.result.status, 200);
    assert.equal(impHikariTracked.counts.total, 0);

    // 7B. Importação com URL anitube22 válida
    const impLegacyTracked = await trackEpisodeSourcesQueries(() =>
      handlePostCatalogImport(
        {
          request: new Request("https://hikaritv.cc.cd/api/admin/catalog-import", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${adminSessionToken}`,
            },
            body: JSON.stringify({
              animes: [
                {
                  id: importAnimeLegacyId,
                  titleRomaji: `Import Legacy ${suffix}`,
                  seasons: [
                    {
                      number: 1,
                      episodes: [
                        {
                          id: legacyEpId,
                          number: 1,
                          title: "Ep 1 Legacy",
                          videoUrl: makeAnitubeUrl(850001),
                          published: true,
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
          }),
        },
        { assertSameSite: () => {} },
      ),
    );
    assert.equal(impLegacyTracked.result.status, 200);
    assert.equal(impLegacyTracked.counts.insert, 1);
    const importedSources = await listEpisodeSources(legacyEpId, { includeBroken: true });
    assert.equal(importedSources.length, 1);
    assert.equal(importedSources[0]?.externalId, "850001");
  });

  it("8. Restauração de backup (backup) faz 0 queries em episode_sources com Hikari Player e preserva sync com fontes antigas válidas", async (t) => {
    if (dbSource !== "pglite") {
      t.skip("Teste SQL executa apenas contra PGLite isolado");
      return;
    }

    const hikariEpId = `ep-bkp-hikari-${suffix}`;
    const legacyEpId = `ep-bkp-legacy-${suffix}`;
    createdEpisodeIds.push(hikariEpId, legacyEpId);

    // 8A. Backup somente com hikariPlayerEpisodeId
    const bkpHikariTracked = await trackEpisodeSourcesQueries(() =>
      handlePostBackup(
        {
          request: new Request("https://hikaritv.cc.cd/api/admin/backup", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${adminSessionToken}`,
            },
            body: JSON.stringify({
              action: "import",
              confirmed: true,
              content: {
                animes: [
                  {
                    id: backupAnimeHikariId,
                    titleRomaji: `Backup Hikari ${suffix}`,
                    seasons: [
                      {
                        number: 1,
                        episodes: [
                          {
                            id: hikariEpId,
                            number: 1,
                            title: "Ep 1 Backup Hikari",
                            hikariPlayerEpisodeId: "hp_bkp_1",
                            published: true,
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            }),
          }),
        },
        { assertSameSite: () => {} },
      ),
    );
    assert.equal(bkpHikariTracked.result.status, 200);
    assert.equal(bkpHikariTracked.counts.total, 0);

    // 8B. Backup com URL anitube22 válida
    const bkpLegacyTracked = await trackEpisodeSourcesQueries(() =>
      handlePostBackup(
        {
          request: new Request("https://hikaritv.cc.cd/api/admin/backup", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${adminSessionToken}`,
            },
            body: JSON.stringify({
              action: "import",
              confirmed: true,
              content: {
                animes: [
                  {
                    id: backupAnimeLegacyId,
                    titleRomaji: `Backup Legacy ${suffix}`,
                    seasons: [
                      {
                        number: 1,
                        episodes: [
                          {
                            id: legacyEpId,
                            number: 1,
                            title: "Ep 1 Backup Legacy",
                            videoUrl: makeAnitubeUrl(860001),
                            published: true,
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            }),
          }),
        },
        { assertSameSite: () => {} },
      ),
    );
    assert.equal(bkpLegacyTracked.result.status, 200);
    assert.equal(bkpLegacyTracked.counts.insert, 1);
    const restoredSources = await listEpisodeSources(legacyEpId, { includeBroken: true });
    assert.equal(restoredSources.length, 1);
    assert.equal(restoredSources[0]?.externalId, "860001");
  });

  it("9. Persistência, atualização e remoção de hikari_player_episode_id permanecem intactas", async (t) => {
    if (dbSource !== "pglite") {
      t.skip("Teste SQL executa apenas contra PGLite isolado");
      return;
    }

    const epId = `ep-hikari-crud-${suffix}`;
    createdEpisodeIds.push(epId);
    const sql = await getSql();

    const r1 = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: epId,
        animeId,
        seasonNumber: 1,
        number: 8,
        title: "Ep 8",
        hikariPlayerEpisodeId: "hp_crud_1",
        replaceSources: true,
        published: true,
      }),
    );
    assert.equal(r1.result.status, 200);
    assert.equal(r1.counts.total, 0);

    const r2 = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: epId,
        animeId,
        seasonNumber: 1,
        number: 8,
        title: "Ep 8",
        hikariPlayerEpisodeId: "hp_crud_2",
        replaceSources: true,
        published: true,
      }),
    );
    assert.equal(r2.result.status, 200);
    assert.equal(r2.counts.total, 0);

    const r3 = await trackEpisodeSourcesQueries(() =>
      postEpisode({
        id: epId,
        animeId,
        seasonNumber: 1,
        number: 8,
        title: "Ep 8",
        hikariPlayerEpisodeId: null,
        replaceSources: true,
        published: false,
      }),
    );
    assert.equal(r3.result.status, 200);
    assert.equal(r3.counts.total, 0);

    const rows = await sql.query<{
      hikari_player_episode_id: string | null;
      published: boolean;
    }>(
      `SELECT "hikari_player_episode_id", "published" FROM "catalog_episode" WHERE "id" = $1;`,
      [epId],
    );
    assert.equal(rows[0]?.hikari_player_episode_id, null);
    assert.equal(rows[0]?.published, false);
  });

  it("10. Busca automática de thumbnail por ID do Hikari Player permanece intacta e com 0 queries em episode_sources", async (t) => {
    if (dbSource !== "pglite") {
      t.skip("Teste SQL executa apenas contra PGLite isolado");
      return;
    }

    const epId = `ep-hikari-thumb-${suffix}`;
    createdEpisodeIds.push(epId);
    const prevBase = process.env.HIKARI_PLAYER_BASE_URL;
    const prevToken = process.env.HIKARI_PLAYER_API_TOKEN;
    const prevFetch = globalThis.fetch;

    process.env.HIKARI_PLAYER_BASE_URL = "https://hikari-player-2.vercel.app";
    process.env.HIKARI_PLAYER_API_TOKEN = "test-token-t82";
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          id: "hp_thumb_9",
          poster_url: "https://cdn.example.com/posters/hp_thumb_9.webp",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const tracked = await trackEpisodeSourcesQueries(() =>
        postEpisode({
          id: epId,
          animeId,
          seasonNumber: 1,
          number: 9,
          title: "Ep 9 Thumb",
          hikariPlayerEpisodeId: "hp_thumb_9",
          thumbnail: "",
          replaceSources: true,
          published: true,
        }),
      );
      assert.equal(tracked.result.status, 200);
      assert.equal(tracked.counts.total, 0);
      assert.equal(fetchCalls, 1);
      const json = await tracked.result.json();
      assert.equal(json.thumbnail, "https://cdn.example.com/posters/hp_thumb_9.webp");
    } finally {
      globalThis.fetch = prevFetch;
      if (prevBase === undefined) delete process.env.HIKARI_PLAYER_BASE_URL;
      else process.env.HIKARI_PLAYER_BASE_URL = prevBase;
      if (prevToken === undefined) delete process.env.HIKARI_PLAYER_API_TOKEN;
      else process.env.HIKARI_PLAYER_API_TOKEN = prevToken;
    }
  });
});

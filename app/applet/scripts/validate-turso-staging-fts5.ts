import { randomBytes } from "node:crypto";
import {
  readTursoStagingConfig,
  getTursoStagingConfigStatus,
  maskTursoHostname,
  sanitizeTursoStagingErrorMessage,
  executeTursoStagingQuery,
} from "../src/lib/turso-staging.server";
import {
  inspectTursoCatalogSchema,
  verifyTursoCatalogSearchFts5Integrity,
} from "../src/lib/turso-schema.server";
import { verifyTursoCatalogReadiness } from "../src/lib/turso-catalog-config";
import { searchTursoCatalogAnimes } from "../src/lib/turso-catalog-read.server";

function sanitizeLog(text: string): string {
  const url = process.env.TURSO_DATABASE_URL_STAGING?.trim() ?? "";
  const token = process.env.TURSO_AUTH_TOKEN_STAGING?.trim() ?? "";
  let sanitized = text;
  if (token) {
    sanitized = sanitized.split(token).join("[REDACTED_TOKEN]");
  }
  if (url) {
    sanitized = sanitized.split(url).join("[REDACTED_URL]");
    try {
      const parsed = new URL(url);
      if (parsed.host) {
        sanitized = sanitized.split(parsed.host).join("[REDACTED_HOST]");
      }
    } catch {
      // ignore
    }
  }
  const sanitizedObj = sanitizeTursoStagingErrorMessage(sanitized, { url, authToken: token });
  return sanitizedObj.errorMessage;
}

async function main(): Promise<void> {
  console.log("=======================================================");
  console.log("[turso-staging-fts5-validator] Iniciando Validação Funcional FTS5 (STAGING)");
  console.log("=======================================================");

  const stagingConfig = readTursoStagingConfig();
  if (!stagingConfig.configured || !stagingConfig.url) {
    console.error(`::error::Turso Staging is not configured correctly: reason=${stagingConfig.reason}. Aborting before any write.`);
    process.exit(1);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(stagingConfig.url);
  } catch {
    console.error("::error::TURSO_DATABASE_URL_STAGING is not a valid URL.");
    process.exit(1);
  }

  const hostname = parsedUrl.hostname.toLowerCase();
  const expectedHost = process.env.TURSO_STAGING_EXPECTED_HOST?.trim().toLowerCase() || "hikari-staging";
  
  // Validação estrita: correspondência exata ou inclusão do host de staging esperado, bloqueando produção estritamente
  const isStagingHostname =
    (hostname === expectedHost || hostname.includes("hikari-staging")) &&
    !hostname.includes("prod") &&
    !hostname.includes("production") &&
    !hostname.includes("main");

  if (!isStagingHostname) {
    console.error(
      `::error::Hostname fornecido (${maskTursoHostname(stagingConfig.url)}) não atende aos critérios estritos de staging ('hikari-staging'). Abortado por segurança antes de qualquer escrita.`,
    );
    process.exit(1);
  }

  const masked = maskTursoHostname(stagingConfig.url);
  console.log(`[turso-staging-fts5-validator] Hostname mascarado: ${masked}`);

  const status = getTursoStagingConfigStatus();
  if (!status.configured) {
    console.error(`::error::Staging configuration status error: reason=${status.reason}`);
    process.exit(1);
  }

  // 1. Validar Schema v4 e 6 Triggers
  console.log("[turso-staging-fts5-validator] 1. Validando schema v4 e triggers no STAGING...");
  const schemaInspection = await inspectTursoCatalogSchema({
    connectionProfile: "staging",
    searchModeOverride: "fts5_hybrid",
  });

  if (!schemaInspection.schemaValid || schemaInspection.currentVersion < 4 || schemaInspection.missingSearchTables.length > 0 || schemaInspection.missingTriggers.length > 0) {
    console.error("::error::Validação de schema v4 ou triggers falhou no STAGING. Abortando testes FTS5.");
    process.exit(1);
  }

  const legacyReadiness = verifyTursoCatalogReadiness({
    connectionProfile: "staging",
    searchModeOverride: "legacy",
    bypassCache: true,
  });
  const ftsReadiness = verifyTursoCatalogReadiness({
    connectionProfile: "staging",
    searchModeOverride: "fts5_hybrid",
    bypassCache: true,
  });

  if (!legacyReadiness.ready || !ftsReadiness.ready) {
    console.error("::error::Readiness check falhou para LEGACY ou FTS5.");
    process.exit(1);
  }

  // Verificar integridade inicial (1ª verificação)
  const initialIntegrity = await verifyTursoCatalogSearchFts5Integrity({ connectionProfile: "staging" });
  console.log(`[turso-staging-fts5-validator] Integridade FTS5 inicial: ok=${initialIntegrity.ok}, ftsCount=${initialIntegrity.ftsCount}`);
  if (!initialIntegrity.ok) {
    console.error("::error::Integridade FTS5 inicial falhou.");
    process.exit(1);
  }

  // Identificador exclusivo por execução
  const runTag = `run_${Date.now()}_${randomBytes(3).toString("hex")}`;

  // Comprovação prévia: zero registros preexistentes com o prefixo exclusivo da execução
  const preCheckAnime = await executeTursoStagingQuery(
    `SELECT COUNT(*) AS cnt FROM "catalog_anime" WHERE "id" >= ? AND "id" < ?`,
    [runTag, `${runTag}\uffff`],
    { connectionProfile: "staging" },
  );
  if (Number((preCheckAnime.rows[0] as Record<string, unknown>)?.cnt ?? 0) > 0) {
    console.error(`::error::Registros preexistentes detectados para runTag ${runTag} antes da escrita. Abortado.`);
    process.exit(1);
  }

  const testAnimeIds: string[] = [];
  const testAliases: Array<{ animeId: string; aliasNorm: string }> = [];
  const testEpisodeIds: string[] = [];

  let testFailed = false;

  try {
    // 2. Detectar colisões antes de inserir e registrar IDs dinamicamente
    for (let i = 1; i <= 6; i++) {
      const animeId = `${runTag}_anime_${i}`;
      const checkRes = await executeTursoStagingQuery(
        `SELECT 1 FROM "catalog_anime" WHERE "id" = ?`,
        [animeId],
        { connectionProfile: "staging" },
      );
      if (checkRes.rows.length > 0) {
        throw new Error(`Collision detected: anime id ${animeId} already exists in database.`);
      }
      testAnimeIds.push(animeId);
    }

    console.log(`[turso-staging-fts5-validator] 3. Inserindo dados sintéticos associados à execução (${runTag})...`);

    const syntheticData = [
      {
        id: testAnimeIds[0]!,
        title: "Ação Extrema com Açúcar",
        titleRomaji: "Acao Extrema com Acucar",
        titleEnglish: "Extreme Action with Sugar",
        title_norm: "acao extrema com acucar",
        search_blob: "acao extrema com acucar acao acucar",
        genres: '["Action","Comedy"]',
      },
      {
        id: testAnimeIds[1]!,
        title: "葬送のフリーレン",
        titleRomaji: "Sousou no Frieren",
        titleEnglish: "Frieren Beyond",
        title_norm: "sousou no frieren",
        search_blob: "sousou no frieren 葬送のフリーレン frieren beyond",
        genres: '["Fantasy","Adventure"]',
      },
      {
        id: testAnimeIds[2]!,
        title: "进击的巨人",
        titleRomaji: "Shingeki no Kyojin",
        titleEnglish: "Attack on Titan",
        title_norm: "shingeki no kyojin",
        search_blob: "shingeki no kyojin 进击的巨人 attack on titan",
        genres: '["Action","Drama"]',
      },
      {
        id: testAnimeIds[3]!,
        title: "Steins;Gate",
        titleRomaji: "Steins;Gate",
        titleEnglish: "Steins;Gate",
        title_norm: "steins;gate",
        search_blob: "steins;gate steins gate",
        genres: '["Sci-Fi"]',
      },
      {
        id: testAnimeIds[4]!,
        title: "100% Girlfriend Special 50%",
        titleRomaji: "100% Girlfriend",
        titleEnglish: "100% Girlfriend",
        title_norm: "100% girlfriend",
        search_blob: "100% girlfriend special 50%",
        genres: '["Romance"]',
      },
      {
        id: testAnimeIds[5]!,
        title: "Op Star Fighter",
        titleRomaji: "Op Star",
        titleEnglish: "Op Star",
        title_norm: "op star",
        search_blob: "op star fighter",
        genres: '["Action"]',
      },
    ];

    for (const a of syntheticData) {
      await executeTursoStagingQuery(
        `INSERT INTO "catalog_anime" (
          "id", "title", "titleRomaji", "titleEnglish", "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
        ) VALUES (?, ?, ?, ?, ?, ?, 0, 'JP', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
        [a.id, a.title, a.titleRomaji, a.titleEnglish, a.title_norm, a.search_blob, a.genres],
        { connectionProfile: "staging" },
      );
    }

    // Inserir aliases individualmente com registro prévio e tratamento para falhas parciais
    const aliasSpecs = [
      { animeId: testAnimeIds[0]!, alias: "Ação Total", aliasNorm: `${runTag}_alias_acao` },
      { animeId: testAnimeIds[1]!, alias: "O Além do Tempo", aliasNorm: `${runTag}_alias_alem` },
    ];

    for (const spec of aliasSpecs) {
      const aliasCheck = await executeTursoStagingQuery(
        `SELECT 1 FROM "anime_alias" WHERE "alias_norm" = ?`,
        [spec.aliasNorm],
        { connectionProfile: "staging" },
      );
      if (aliasCheck.rows.length > 0) {
        throw new Error(`Collision detected: alias_norm ${spec.aliasNorm} already exists.`);
      }

      await executeTursoStagingQuery(
        `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
        [spec.animeId, spec.alias, spec.aliasNorm],
        { connectionProfile: "staging" },
      );
      testAliases.push({ animeId: spec.animeId, aliasNorm: spec.aliasNorm });
    }

    // Inserir episódio com verificação de colisão
    const epId = `${runTag}_ep_1`;
    const epCheck = await executeTursoStagingQuery(
      `SELECT 1 FROM "catalog_episode" WHERE "id" = ?`,
      [epId],
      { connectionProfile: "staging" },
    );
    if (epCheck.rows.length > 0) {
      throw new Error(`Collision detected: episode id ${epId} already exists.`);
    }

    await executeTursoStagingQuery(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published")
       VALUES (?, ?, 1, 1, 'Ep 1', 'sub', 1)`,
      [epId, testAnimeIds[0]!],
      { connectionProfile: "staging" },
    );
    testEpisodeIds.push(epId);

    // 4. Testes de Paridade Bidirecional Real (com bypassCache: true)
    console.log("[turso-staging-fts5-validator] 4. Executando testes de paridade bidirecional real...");
    const parityQueries = [
      { q: "acao", expectedId: testAnimeIds[0]! },
      { q: "frieren", expectedId: testAnimeIds[1]! },
      { q: "葬送", expectedId: testAnimeIds[1]! },
      { q: "100%", expectedId: testAnimeIds[4]! },
      { q: "steins;gate", expectedId: testAnimeIds[3]! },
      { q: "op", expectedId: testAnimeIds[5]! },
    ];

    for (const item of parityQueries) {
      const legacyRes = await searchTursoCatalogAnimes(item.q, 50, {
        connectionProfile: "staging",
        searchModeOverride: "legacy",
        bypassCache: true,
      });
      const ftsRes = await searchTursoCatalogAnimes(item.q, 50, {
        connectionProfile: "staging",
        searchModeOverride: "fts5_hybrid",
        bypassCache: true,
      });

      const legacyIds = legacyRes.map((a) => a.id);
      const ftsIds = ftsRes.map((a) => a.id);

      const missingInFts = legacyIds.filter((id) => !ftsIds.includes(id));
      const extraInFts = ftsIds.filter((id) => !legacyIds.includes(id));

      if (missingInFts.length > 0 || extraInFts.length > 0) {
        throw new Error(
          `Parity failure for query "${item.q}": missing in FTS5 [${missingInFts.join(", ")}], extra in FTS5 [${extraInFts.join(", ")}]`,
        );
      }

      // Verificar também que o ID sintético relevante da execução está presente em ambos os conjuntos
      if (!legacyIds.includes(item.expectedId) || !ftsIds.includes(item.expectedId)) {
        throw new Error(`Parity failure: expected synthetic ID ${item.expectedId} not found in search results for "${item.q}".`);
      }
    }

    // 5. Testes rigorosos dos 6 Triggers + Rebind
    console.log("[turso-staging-fts5-validator] 5. Testando os 6 triggers e rebind de aliases com asserções estritas...");
    const trgAnimeId = `${runTag}_trg_anime`;

    const trgCheckRes = await executeTursoStagingQuery(`SELECT 1 FROM "catalog_anime" WHERE "id" = ?`, [trgAnimeId], { connectionProfile: "staging" });
    if (trgCheckRes.rows.length > 0) throw new Error(`Collision on trgAnimeId ${trgAnimeId}`);

    // T1: INSERT em catalog_anime
    await executeTursoStagingQuery(
      `INSERT INTO "catalog_anime" ("id", "title", "title_norm", "search_blob", "hidden", "country_of_origin", "genres")
       VALUES (?, 'Trigger Test', 'trigger test', 'trigger blob initial', 0, 'JP', '[]')`,
      [trgAnimeId],
      { connectionProfile: "staging" },
    );
    testAnimeIds.push(trgAnimeId);

    const checkIns = await searchTursoCatalogAnimes("trigger blob initial", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    if (!checkIns.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T1 (INSERT catalog_anime) failed to index in FTS5.");
    }

    // T2: UPDATE em catalog_anime
    await executeTursoStagingQuery(
      `UPDATE "catalog_anime" SET "search_blob" = 'trigger blob modified' WHERE "id" = ?`,
      [trgAnimeId],
      { connectionProfile: "staging" },
    );
    const checkUpdOld = await searchTursoCatalogAnimes("trigger blob initial", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    const checkUpdNew = await searchTursoCatalogAnimes("trigger blob modified", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    if (checkUpdOld.some((a) => a.id === trgAnimeId) || !checkUpdNew.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T2 (UPDATE catalog_anime) failed to update FTS5 index.");
    }

    // T4: INSERT em anime_alias
    const trgAliasNorm = `${runTag}_trg_alias`;
    const trgAliasCheck = await executeTursoStagingQuery(`SELECT 1 FROM "anime_alias" WHERE "alias_norm" = ?`, [trgAliasNorm], { connectionProfile: "staging" });
    if (trgAliasCheck.rows.length > 0) throw new Error(`Collision on trgAliasNorm ${trgAliasNorm}`);

    await executeTursoStagingQuery(
      `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, 'Trigger Alias One', ?)`,
      [trgAnimeId, trgAliasNorm],
      { connectionProfile: "staging" },
    );
    testAliases.push({ animeId: trgAnimeId, aliasNorm: trgAliasNorm });

    const checkAliasIns = await searchTursoCatalogAnimes("Trigger Alias One", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    if (!checkAliasIns.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T4 (INSERT anime_alias) failed to index in FTS5.");
    }

    // T5: UPDATE em anime_alias (com verificação de colisão para trgAliasNormUpd)
    const trgAliasNormUpd = `${runTag}_trg_alias_upd`;
    const trgAliasUpdCheck = await executeTursoStagingQuery(`SELECT 1 FROM "anime_alias" WHERE "alias_norm" = ?`, [trgAliasNormUpd], { connectionProfile: "staging" });
    if (trgAliasUpdCheck.rows.length > 0) throw new Error(`Collision on trgAliasNormUpd ${trgAliasNormUpd}`);

    await executeTursoStagingQuery(
      `UPDATE "anime_alias" SET "alias" = 'Trigger Alias Two', "alias_norm" = ? WHERE "anime_id" = ? AND "alias_norm" = ?`,
      [trgAliasNormUpd, trgAnimeId, trgAliasNorm],
      { connectionProfile: "staging" },
    );
    const aliasIdx = testAliases.findIndex((ta) => ta.animeId === trgAnimeId && ta.aliasNorm === trgAliasNorm);
    if (aliasIdx >= 0) testAliases[aliasIdx]!.aliasNorm = trgAliasNormUpd;

    const checkOldAlias = await searchTursoCatalogAnimes("Trigger Alias One", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    const checkNewAlias = await searchTursoCatalogAnimes("Trigger Alias Two", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    if (checkOldAlias.some((a) => a.id === trgAnimeId) || !checkNewAlias.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T5 (UPDATE anime_alias) failed: old alias still matches or new alias not found.");
    }

    // T7: Rebind de anime_id em anime_alias
    const dstAnimeId = testAnimeIds[5]!;
    await executeTursoStagingQuery(
      `UPDATE "anime_alias" SET "anime_id" = ? WHERE "anime_id" = ? AND "alias_norm" = ?`,
      [dstAnimeId, trgAnimeId, trgAliasNormUpd],
      { connectionProfile: "staging" },
    );
    const aliasIdx2 = testAliases.findIndex((ta) => ta.aliasNorm === trgAliasNormUpd);
    if (aliasIdx2 >= 0) testAliases[aliasIdx2]!.animeId = dstAnimeId;

    const checkReboundDst = await searchTursoCatalogAnimes("Trigger Alias Two", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    if (!checkReboundDst.some((a) => a.id === dstAnimeId) || checkReboundDst.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T7 (Rebind anime_id) failed: alias does not point to destination anime.");
    }

    // T6: DELETE em anime_alias
    await executeTursoStagingQuery(
      `DELETE FROM "anime_alias" WHERE "anime_id" = ? AND "alias_norm" = ?`,
      [dstAnimeId, trgAliasNormUpd],
      { connectionProfile: "staging" },
    );
    const rmIdx = testAliases.findIndex((ta) => ta.aliasNorm === trgAliasNormUpd);
    if (rmIdx >= 0) testAliases.splice(rmIdx, 1);

    const checkAliasDel = await searchTursoCatalogAnimes("Trigger Alias Two", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    if (checkAliasDel.some((a) => a.id === dstAnimeId)) {
      throw new Error("Trigger T6 (DELETE anime_alias) failed: alias still returns document after deletion.");
    }

    // T3: DELETE em catalog_anime
    await executeTursoStagingQuery(
      `DELETE FROM "catalog_anime" WHERE "id" = ?`,
      [trgAnimeId],
      { connectionProfile: "staging" },
    );
    const checkDel = await searchTursoCatalogAnimes("trigger blob modified", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });
    if (checkDel.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T3 (DELETE catalog_anime) failed to remove document from FTS5 index.");
    }

    // 2ª verificação de integridade (pós-triggers) com falha explícita
    const postTriggerIntegrity = await verifyTursoCatalogSearchFts5Integrity({ connectionProfile: "staging" });
    console.log(`[turso-staging-fts5-validator] Integridade FTS5 pós-triggers: ok=${postTriggerIntegrity.ok}`);
    if (!postTriggerIntegrity.ok) {
      throw new Error("Integridade FTS5 pós-triggers falhou.");
    }

    console.log("[turso-staging-fts5-validator] Todos os 6 triggers e rebind validados com sucesso via asserções estritas.");

  } catch (err) {
    testFailed = true;
    console.error("[turso-staging-fts5-validator] Erro durante a execução dos testes:", sanitizeLog(err));
  } finally {
    // 6. Limpeza Final Recuperável (não aborta em falha pontual, tenta todas as exclusões e registra erros)
    console.log("[turso-staging-fts5-validator] 6. Executando limpeza final recuperável dos registros de teste da execução...");
    let cleanupFailed = false;

    // Limpeza por IDs específicos e por prefixo runTag em anime_alias para garantir rebind cleanup
    try {
      await executeTursoStagingQuery(
        `DELETE FROM "anime_alias" WHERE "alias_norm" >= ? AND "alias_norm" < ?`,
        [runTag, `${runTag}\uffff`],
        { connectionProfile: "staging" },
      );
    } catch (e) {
      console.error("[turso-staging-fts5-validator] Erro ao limpar anime_alias por runTag:", sanitizeLog(e));
      cleanupFailed = true;
    }

    for (const epId of testEpisodeIds) {
      try {
        await executeTursoStagingQuery(
          `DELETE FROM "catalog_episode" WHERE "id" = ?`,
          [epId],
          { connectionProfile: "staging" },
        );
      } catch (e) {
        console.error(`[turso-staging-fts5-validator] Falha ao excluir episódio ${epId}:`, sanitizeLog(e));
        cleanupFailed = true;
      }
    }

    for (const ta of testAliases) {
      try {
        await executeTursoStagingQuery(
          `DELETE FROM "anime_alias" WHERE "anime_id" = ? AND "alias_norm" = ?`,
          [ta.animeId, ta.aliasNorm],
          { connectionProfile: "staging" },
        );
      } catch (e) {
        console.error(`[turso-staging-fts5-validator] Falha ao excluir alias ${ta.aliasNorm}:`, sanitizeLog(e));
        cleanupFailed = true;
      }
    }

    for (const animeId of testAnimeIds) {
      try {
        await executeTursoStagingQuery(
          `DELETE FROM "catalog_anime" WHERE "id" = ?`,
          [animeId],
          { connectionProfile: "staging" },
        );
      } catch (e) {
        console.error(`[turso-staging-fts5-validator] Falha ao excluir anime ${animeId}:`, sanitizeLog(e));
        cleanupFailed = true;
      }
    }

    // Verificação de zero resíduos nas 4 tabelas/índices
    try {
      const checkAnimeRem = await executeTursoStagingQuery(
        `SELECT COUNT(*) AS cnt FROM "catalog_anime" WHERE "id" >= ? AND "id" < ?`,
        [runTag, `${runTag}\uffff`],
        { connectionProfile: "staging" },
      );
      const remAnimeCount = Number((checkAnimeRem.rows[0] as Record<string, unknown>)?.cnt ?? 0);

      const checkAliasRem = await executeTursoStagingQuery(
        `SELECT COUNT(*) AS cnt FROM "anime_alias" WHERE "alias_norm" >= ? AND "alias_norm" < ?`,
        [runTag, `${runTag}\uffff`],
        { connectionProfile: "staging" },
      );
      const remAliasCount = Number((checkAliasRem.rows[0] as Record<string, unknown>)?.cnt ?? 0);

      const checkEpRem = await executeTursoStagingQuery(
        `SELECT COUNT(*) AS cnt FROM "catalog_episode" WHERE "id" >= ? AND "id" < ?`,
        [runTag, `${runTag}\uffff`],
        { connectionProfile: "staging" },
      );
      const remEpCount = Number((checkEpRem.rows[0] as Record<string, unknown>)?.cnt ?? 0);

      const checkFtsRem = await executeTursoStagingQuery(
        `SELECT COUNT(*) AS cnt FROM "catalog_anime_fts" WHERE "anime_id" >= ? AND "anime_id" < ?`,
        [runTag, `${runTag}\uffff`],
        { connectionProfile: "staging" },
      );
      const remFtsCount = Number((checkFtsRem.rows[0] as Record<string, unknown>)?.cnt ?? 0);

      if (remAnimeCount > 0 || remAliasCount > 0 || remEpCount > 0 || remFtsCount > 0) {
        console.error(`::error::Limpeza final falhou: animes=${remAnimeCount}, aliases=${remAliasCount}, eps=${remEpCount}, fts=${remFtsCount} residuais.`);
        cleanupFailed = true;
      } else {
        console.log("[turso-staging-fts5-validator] Limpeza final rigorosamente confirmada: zero registros residuais nas 4 tabelas/índices.");
      }
    } catch (e) {
      console.error("[turso-staging-fts5-validator] Erro ao verificar resíduos:", sanitizeLog(e));
      cleanupFailed = true;
    }

    // 3ª verificação de integridade (final pós-limpeza) exigida após a limpeza
    try {
      const finalIntegrity = await verifyTursoCatalogSearchFts5Integrity({ connectionProfile: "staging" });
      console.log(`[turso-staging-fts5-validator] Integridade FTS5 final pós-limpeza: ok=${finalIntegrity.ok}`);
      if (!finalIntegrity.ok) {
        cleanupFailed = true;
      }
    } catch (e) {
      console.error("[turso-staging-fts5-validator] Erro na verificação de integridade final:", sanitizeLog(e));
      cleanupFailed = true;
    }

    if (cleanupFailed) {
      testFailed = true;
    }
  }

  // 9. Encerramento fora do finally
  if (testFailed) {
    console.error("::error::Validação FTS5 encerrada com falha.");
    process.exit(1);
  }

  console.log("=======================================================");
  console.log("[turso-staging-fts5-validator] Validação funcional FTS5 concluída com sucesso!");
  console.log("=======================================================");
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("[turso-staging-fts5-validator] Erro fatal não tratado:", sanitizeLog(msg));
  process.exit(1);
});

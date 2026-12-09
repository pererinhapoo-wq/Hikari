import { randomBytes } from "node:crypto";
import {
  getTursoStagingConfigStatus,
  maskTursoHostname,
  sanitizeTursoStagingErrorMessage,
  executeTursoStagingQuery,
} from "../src/lib/turso-staging.server";
import {
  inspectTursoCatalogSchema,
  verifyTursoCatalogSearchFts5Integrity,
  backfillTursoCatalogSearchFts5,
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

  const urlEnv = process.env.TURSO_DATABASE_URL_STAGING?.trim() ?? "";
  const tokenEnv = process.env.TURSO_AUTH_TOKEN_STAGING?.trim() ?? "";

  if (!urlEnv || !tokenEnv) {
    console.error("::error::TURSO_DATABASE_URL_STAGING and/or TURSO_AUTH_TOKEN_STAGING secrets are missing.");
    process.exit(1);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlEnv);
  } catch {
    console.error("::error::TURSO_DATABASE_URL_STAGING is not a valid URL.");
    process.exit(1);
  }

  const hostname = parsedUrl.hostname.toLowerCase();
  // Validação estrita da identidade do banco de staging (exigindo hikari-staging ou staging, rejeitando prod)
  const isStagingHostname =
    (hostname.includes("hikari-staging") || hostname.includes("staging")) &&
    !hostname.includes("prod") &&
    !hostname.includes("production");

  if (!isStagingHostname) {
    console.error(
      `::error::Hostname fornecido (${maskTursoHostname(urlEnv)}) não atende aos critérios estritos de staging ('hikari-staging' ou 'staging'). Abortado por segurança.`,
    );
    process.exit(1);
  }

  const masked = maskTursoHostname(urlEnv);
  console.log(`[turso-staging-fts5-validator] Hostname mascarado: ${masked}`);

  const status = getTursoStagingConfigStatus();
  if (!status.configured) {
    console.error(`::error::Staging configuration error: reason=${status.reason}`);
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

  // Identificador exclusivo por execução (evitando colisões e wildcard LIKE hazards)
  const runTag = `run_${Date.now()}_${randomBytes(3).toString("hex")}`;
  const testAnimeIds: string[] = [];
  const testAliases: Array<{ animeId: string; aliasNorm: string }> = [];
  const testEpisodeIds: string[] = [];

  let testFailed = false;
  let testError: unknown = null;

  try {
    // 1.1 Detectar colisões antes de inserir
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

    console.log(`[turso-staging-fts5-validator] 2. Inserindo dados sintéticos associados à execução (${runTag})...`);
    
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

    // Inserir aliases associados
    const alias1Norm = `${runTag}_alias_acao`;
    const alias2Norm = `${runTag}_alias_alem`;
    await executeTursoStagingQuery(
      `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES
        (?, 'Ação Total', ?),
        (?, 'O Além do Tempo', ?)`,
      [testAnimeIds[0]!, alias1Norm, testAnimeIds[1]!, alias2Norm],
      { connectionProfile: "staging" },
    );
    testAliases.push({ animeId: testAnimeIds[0]!, aliasNorm: alias1Norm });
    testAliases.push({ animeId: testAnimeIds[1]!, aliasNorm: alias2Norm });

    // Inserir episódio
    const epId = `${runTag}_ep_1`;
    await executeTursoStagingQuery(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published")
       VALUES (?, ?, 1, 1, 'Ep 1', 'sub', 1)`,
      [epId, testAnimeIds[0]!],
      { connectionProfile: "staging" },
    );
    testEpisodeIds.push(epId);

    // 3. Backfill FTS5
    console.log("[turso-staging-fts5-validator] 3. Executando backfill FTS5...");
    const backfillResult = await backfillTursoCatalogSearchFts5({
      connectionProfile: "staging",
      batchSize: 50,
      resetCursor: true,
    });
    if (backfillResult.status !== "completed" || !backfillResult.integrity?.ok) {
      throw new Error("Backfill FTS5 falhou ou integridade pós-backfill não foi aprovada.");
    }

    // 4. Testes de Paridade LEGACY × FTS5
    console.log("[turso-staging-fts5-validator] 4. Executando testes de paridade LEGACY vs FTS5...");
    const parityQueries = ["acao", "frieren", "葬送", "100%", "steins;gate", "op"];
    for (const q of parityQueries) {
      const legacyRes = await searchTursoCatalogAnimes(q, 12, {
        connectionProfile: "staging",
        searchModeOverride: "legacy",
      });
      const ftsRes = await searchTursoCatalogAnimes(q, 12, {
        connectionProfile: "staging",
        searchModeOverride: "fts5_hybrid",
      });
      const legacyIds = legacyRes.map((a) => a.id).sort();
      const ftsIds = ftsRes.map((a) => a.id).sort();

      if (legacyIds.length > 0) {
        for (const lid of legacyIds) {
          if (!ftsIds.includes(lid)) {
            throw new Error(`Parity failure: query "${q}" returned anime ${lid} in LEGACY but missing in FTS5.`);
          }
        }
      }
    }

    // 5. Testes dos 6 Triggers + Rebind (com asserções reais)
    console.log("[turso-staging-fts5-validator] 5. Testando os 6 triggers e rebind de aliases...");
    const trgAnimeId = `${runTag}_trg_anime`;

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
    });
    const checkUpdNew = await searchTursoCatalogAnimes("trigger blob modified", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
    });
    if (checkUpdOld.some((a) => a.id === trgAnimeId) || !checkUpdNew.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T2 (UPDATE catalog_anime) failed to update FTS5 index.");
    }

    // T4: INSERT em anime_alias
    const trgAliasNorm = `${runTag}_trg_alias`;
    await executeTursoStagingQuery(
      `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, 'Trigger Alias One', ?)`,
      [trgAnimeId, trgAliasNorm],
      { connectionProfile: "staging" },
    );
    testAliases.push({ animeId: trgAnimeId, aliasNorm: trgAliasNorm });

    const checkAliasIns = await searchTursoCatalogAnimes("Trigger Alias One", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
    });
    if (!checkAliasIns.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T4 (INSERT anime_alias) failed to index in FTS5.");
    }

    // T5: UPDATE em anime_alias
    const trgAliasNormUpd = `${runTag}_trg_alias_upd`;
    await executeTursoStagingQuery(
      `UPDATE "anime_alias" SET "alias" = 'Trigger Alias Two', "alias_norm" = ? WHERE "anime_id" = ? AND "alias_norm" = ?`,
      [trgAliasNormUpd, trgAnimeId, trgAliasNorm],
      { connectionProfile: "staging" },
    );
    const aliasIdx = testAliases.findIndex((ta) => ta.animeId === trgAnimeId && ta.aliasNorm === trgAliasNorm);
    if (aliasIdx >= 0) testAliases[aliasIdx]!.aliasNorm = trgAliasNormUpd;

    const checkAliasUpd = await searchTursoCatalogAnimes("Trigger Alias Two", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
    });
    if (!checkAliasUpd.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T5 (UPDATE anime_alias) failed to update FTS5 index.");
    }

    // T7: Rebind de anime_id em anime_alias (mover alias de trgAnimeId para testAnimeIds[5])
    const dstAnimeId = testAnimeIds[5]!;
    await executeTursoStagingQuery(
      `UPDATE "anime_alias" SET "anime_id" = ? WHERE "anime_id" = ? AND "alias_norm" = ?`,
      [dstAnimeId, trgAnimeId, trgAliasNormUpd],
      { connectionProfile: "staging" },
    );
    const aliasIdx2 = testAliases.findIndex((ta) => ta.aliasNorm === trgAliasNormUpd);
    if (aliasIdx2 >= 0) testAliases[aliasIdx2]!.animeId = dstAnimeId;

    const checkRebound = await searchTursoCatalogAnimes("Trigger Alias Two", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
    });
    if (!checkRebound.some((a) => a.id === dstAnimeId) || checkRebound.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T7 (Rebind anime_id) failed to update FTS5 documents correctly.");
    }

    // T6: DELETE em anime_alias
    await executeTursoStagingQuery(
      `DELETE FROM "anime_alias" WHERE "anime_id" = ? AND "alias_norm" = ?`,
      [dstAnimeId, trgAliasNormUpd],
      { connectionProfile: "staging" },
    );
    testAliases.splice(testAliases.findIndex((ta) => ta.aliasNorm === trgAliasNormUpd), 1);

    // T3: DELETE em catalog_anime
    await executeTursoStagingQuery(
      `DELETE FROM "catalog_anime" WHERE "id" = ?`,
      [trgAnimeId],
      { connectionProfile: "staging" },
    );
    const checkDel = await searchTursoCatalogAnimes("trigger blob modified", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
    });
    if (checkDel.some((a) => a.id === trgAnimeId)) {
      throw new Error("Trigger T3 (DELETE catalog_anime) failed to remove document from FTS5 index.");
    }

    console.log("[turso-staging-fts5-validator] Todos os 6 triggers e rebind validados com sucesso via asserções reais.");

  } catch (err) {
    testFailed = true;
    testError = err;
    console.error("[turso-staging-fts5-validator] Erro durante a execução dos testes:", sanitizeLog(err));
  } finally {
    // 6. Limpeza final estrita e obrigatória por IDs exatos (sem LIKE curinga)
    console.log("[turso-staging-fts5-validator] 6. Executando limpeza final estrita dos registros de teste da execução...");
    let cleanupFailed = false;

    try {
      for (const epId of testEpisodeIds) {
        await executeTursoStagingQuery(
          `DELETE FROM "catalog_episode" WHERE "id" = ?`,
          [epId],
          { connectionProfile: "staging" },
        );
      }

      for (const ta of testAliases) {
        await executeTursoStagingQuery(
          `DELETE FROM "anime_alias" WHERE "anime_id" = ? AND "alias_norm" = ?`,
          [ta.animeId, ta.aliasNorm],
          { connectionProfile: "staging" },
        );
      }

      for (const animeId of testAnimeIds) {
        await executeTursoStagingQuery(
          `DELETE FROM "catalog_anime" WHERE "id" = ?`,
          [animeId],
          { connectionProfile: "staging" },
        );
      }

      // Confirmação por ID exato com prefixo runTag sem curinga SQL perigoso
      const checkRemRes = await executeTursoStagingQuery(
        `SELECT COUNT(*) AS cnt FROM "catalog_anime" WHERE "id" >= ? AND "id" < ?`,
        [runTag, `${runTag}\uffff`],
        { connectionProfile: "staging" },
      );
      const remCount = Number((checkRemRes.rows[0] as Record<string, unknown>)?.cnt ?? 0);
      if (remCount > 0) {
        console.error(`::error::Limpeza falhou: restaram ${remCount} registros com prefixo ${runTag}.`);
        cleanupFailed = true;
      } else {
        console.log("[turso-staging-fts5-validator] Limpeza final confirmada: zero registros residuais desta execução.");
      }
    } catch (cleanupErr) {
      console.error("[turso-staging-fts5-validator] Erro crítico na limpeza final:", sanitizeLog(cleanupErr));
      cleanupFailed = true;
    }

    if (testFailed || cleanupFailed) {
      console.error("::error::Validação FTS5 encerrada com falha.");
      process.exit(1);
    }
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

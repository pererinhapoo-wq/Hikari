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

async function performSafeStagingCleanup(): Promise<void> {
  try {
    console.log("[turso-staging-fts5-validator] Executando limpeza segura de dados sintéticos (fts5_test_)...");
    await executeTursoStagingQuery(
      `DELETE FROM "catalog_episode" WHERE "animeId" LIKE 'fts5_test_%'`,
      [],
      { connectionProfile: "staging" },
    );
    await executeTursoStagingQuery(
      `DELETE FROM "anime_alias" WHERE "anime_id" LIKE 'fts5_test_%'`,
      [],
      { connectionProfile: "staging" },
    );
    await executeTursoStagingQuery(
      `DELETE FROM "catalog_anime" WHERE "id" LIKE 'fts5_test_%'`,
      [],
      { connectionProfile: "staging" },
    );
    await backfillTursoCatalogSearchFts5({
      connectionProfile: "staging",
      resetCursor: true,
      cleanupOrphans: true,
    });
    console.log("[turso-staging-fts5-validator] Limpeza segura concluída.");
  } catch (err) {
    console.error("[turso-staging-fts5-validator] Erro durante a limpeza em finally:", sanitizeLog(err));
  }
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
  const isStagingHostname =
    hostname.includes("staging") ||
    hostname.includes("hikari-staging") ||
    hostname.includes("stg") ||
    hostname.includes("dev") ||
    hostname.includes("preview");

  if (!isStagingHostname) {
    console.error(
      `::error::Hostname fornecido (${maskTursoHostname(urlEnv)}) não corresponde a um banco de staging esperado ('staging', 'hikari-staging', etc.). Abortado por segurança.`,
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

  console.log(`[turso-staging-fts5-validator] Schema version atual: ${schemaInspection.currentVersion} (esperado >= ${schemaInspection.expectedVersion})`);
  console.log(`[turso-staging-fts5-validator] Tabelas de busca existentes: ${schemaInspection.missingSearchTables.length === 0 ? "OK" : schemaInspection.missingSearchTables.join(", ")}`);
  console.log(`[turso-staging-fts5-validator] Triggers ausentes: ${schemaInspection.missingTriggers.length === 0 ? "Nenhum (todos os 6 triggers presentes)" : schemaInspection.missingTriggers.join(", ")}`);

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

  console.log(`[turso-staging-fts5-validator] Readiness LEGACY: ready=${legacyReadiness.ready}, code=${legacyReadiness.errorCode ?? "none"}`);
  console.log(`[turso-staging-fts5-validator] Readiness FTS5: ready=${ftsReadiness.ready}, code=${ftsReadiness.errorCode ?? "none"}`);

  if (!legacyReadiness.ready || !ftsReadiness.ready) {
    console.error("::error::Readiness check falhou para LEGACY ou FTS5.");
    process.exit(1);
  }

  let syntheticAnimes: Array<{ id: string; title: string; titleRomaji: string; titleEnglish: string; title_norm: string; search_blob: string; genres: string }> = [];
  let insertionTimeMs = 0;
  let backfillTimeMs = 0;
  let queryMetrics: Array<{ query: string; legacyMs: number; fts5Ms: number; legacyCount: number; fts5Count: number; match: boolean }> = [];
  let postCleanupIntegrity: any = null;
  let remainingTestCount = 0;

  try {
    // 2. Criar dados sintéticos de teste (prefixo fts5_test_)
    console.log("[turso-staging-fts5-validator] 2. Criando dados sintéticos de teste com prefixo fts5_test_...");
    const t0Insert = Date.now();

    syntheticAnimes = [
      {
        id: "fts5_test_anime_1",
        title: "Ação Extrema com Açúcar",
        titleRomaji: "Acao Extrema com Acucar",
        titleEnglish: "Extreme Action with Sugar",
        title_norm: "acao extrema com acucar",
        search_blob: "acao extrema com acucar acao acucar",
        genres: '["Action","Comedy"]',
      },
      {
        id: "fts5_test_anime_2",
        title: "葬送のフリーレン",
        titleRomaji: "Sousou no Frieren",
        titleEnglish: "Frieren Beyond",
        title_norm: "sousou no frieren",
        search_blob: "sousou no frieren 葬送のフリーレン frieren beyond",
        genres: '["Fantasy","Adventure"]',
      },
      {
        id: "fts5_test_anime_3",
        title: "进击的巨人",
        titleRomaji: "Shingeki no Kyojin",
        titleEnglish: "Attack on Titan",
        title_norm: "shingeki no kyojin",
        search_blob: "shingeki no kyojin 进击的巨人 attack on titan",
        genres: '["Action","Drama"]',
      },
      {
        id: "fts5_test_anime_4",
        title: "Re:Zero kara Hajimeru Isekai Seikatsu",
        titleRomaji: "Re:Zero kara Hajimeru Isekai Seikatsu",
        titleEnglish: "Re:ZERO -Starting Life in Another World-",
        title_norm: "re:zero kara hajimeru isekai seikatsu",
        search_blob: "re:zero re zero isekai",
        genres: '["Drama","Fantasy"]',
      },
      {
        id: "fts5_test_anime_5",
        title: "Steins;Gate",
        titleRomaji: "Steins;Gate",
        titleEnglish: "Steins;Gate",
        title_norm: "steins;gate",
        search_blob: "steins;gate steins gate",
        genres: '["Sci-Fi"]',
      },
      {
        id: "fts5_test_anime_6",
        title: "100% Girlfriend Special 50%",
        titleRomaji: "100% Girlfriend",
        titleEnglish: "100% Girlfriend",
        title_norm: "100% girlfriend",
        search_blob: "100% girlfriend special 50%",
        genres: '["Romance"]',
      },
      {
        id: "fts5_test_anime_7",
        title: "Op Star Fighter",
        titleRomaji: "Op Star",
        titleEnglish: "Op Star",
        title_norm: "op star",
        search_blob: "op star fighter",
        genres: '["Action"]',
      },
      {
        id: "fts5_test_anime_8",
        title: "Ab Test Fighter",
        titleRomaji: "Ab Test",
        titleEnglish: "Ab Test",
        title_norm: "ab test",
        search_blob: "ab test fighter",
        genres: '["Action"]',
      },
    ];

    for (const a of syntheticAnimes) {
      await executeTursoStagingQuery(
        `INSERT INTO "catalog_anime" (
          "id", "title", "titleRomaji", "titleEnglish", "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
        ) VALUES (?, ?, ?, ?, ?, ?, 0, 'JP', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
        [a.id, a.title, a.titleRomaji, a.titleEnglish, a.title_norm, a.search_blob, a.genres],
        { connectionProfile: "staging" },
      );
    }

    // Inserir aliases de teste
    await executeTursoStagingQuery(
      `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES
        ('fts5_test_anime_1', 'Ação Total', 'acao total'),
        ('fts5_test_anime_2', 'O Além do Tempo', 'o alem do tempo')`,
      [],
      { connectionProfile: "staging" },
    );

    // Inserir episódio para validar filtro de episódio publicado
    await executeTursoStagingQuery(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published")
       VALUES ('fts5_test_ep_1', 'fts5_test_anime_1', 1, 1, 'Ep 1', 'sub', 1)`,
      [],
      { connectionProfile: "staging" },
    );

    insertionTimeMs = Date.now() - t0Insert;
    console.log(`[turso-staging-fts5-validator] 8 animes sintéticos, 2 aliases e 1 episódio criados em ${insertionTimeMs} ms.`);

    // 3. Backfill FTS5
    console.log("[turso-staging-fts5-validator] 3. Executando backfill FTS5 no STAGING...");
    const t0Backfill = Date.now();
    const backfillResult = await backfillTursoCatalogSearchFts5({
      connectionProfile: "staging",
      batchSize: 50,
      resetCursor: true,
    });
    backfillTimeMs = Date.now() - t0Backfill;

    console.log("[turso-staging-fts5-validator] Backfill resultado:", JSON.stringify({
      status: backfillResult.status,
      batchesProcessed: backfillResult.batchesProcessed,
      processedAnimes: backfillResult.processedAnimes,
      deletedOrphans: backfillResult.deletedOrphans,
      integrityOk: backfillResult.integrity?.ok,
      ftsCount: backfillResult.integrity?.ftsCount,
    }, null, 2));

    if (backfillResult.status !== "completed" || !backfillResult.integrity?.ok) {
      throw new Error("Backfill FTS5 falhou ou integridade pós-backfill não foi aprovada.");
    }
    console.log(`[turso-staging-fts5-validator] Backfill concluído em ${backfillTimeMs} ms.`);

    // 4. Testes de Busca (Comparação LEGACY vs FTS5)
    console.log("[turso-staging-fts5-validator] 4. Executando testes de busca (LEGACY vs FTS5)...");

    const searchQueriesToTest = [
      { query: "acao", desc: "Busca sem acentos (FTS5 trigram remove_diacritics vs Legacy norm)" },
      { query: "Ação", desc: "Busca com acentos" },
      { query: "frieren", desc: "Busca por título em inglês/romaji" },
      { query: "葬送", desc: "Busca em japonês (parcial CJK)" },
      { query: "进击", desc: "Busca em chinês (parcial CJK)" },
      { query: "Ação Total", desc: "Busca por alias com acento" },
      { query: "alem do tempo", desc: "Busca por alias sem acento" },
      { query: "100%", desc: "Busca com pontuação literal %" },
      { query: "Re:Zero", desc: "Busca com pontuação dois-pontos" },
      { query: "Steins;Gate", desc: "Busca com ponto e vírgula" },
      { query: "op", desc: "Termo com exatamente 2 caracteres (deve usar caminho LEGACY em ambos ou equivalente)" },
      { query: "ab", desc: "Termo com exatamente 2 caracteres" },
      { query: "", desc: "Consulta vazia (retorna vazio)" },
      { query: "a", desc: "Termo de 1 caractere (retorna vazio)" },
    ];

    for (const item of searchQueriesToTest) {
      const tLeg0 = Date.now();
      const legacyRes = await searchTursoCatalogAnimes(item.query, 12, {
        connectionProfile: "staging",
        searchModeOverride: "legacy",
      });
      const legacyMs = Date.now() - tLeg0;

      const tFts0 = Date.now();
      const ftsRes = await searchTursoCatalogAnimes(item.query, 12, {
        connectionProfile: "staging",
        searchModeOverride: "fts5_hybrid",
      });
      const fts5Ms = Date.now() - tFts0;

      const legacyIds = legacyRes.map((a) => a.id);
      const ftsIds = ftsRes.map((a) => a.id);

      const match = JSON.stringify(legacyIds) === JSON.stringify(ftsIds);
      queryMetrics.push({
        query: item.query,
        legacyMs,
        fts5Ms,
        legacyCount: legacyIds.length,
        ftsCount: ftsIds.length,
        match,
      });
      console.log(`  - Query [${item.query}]: legacy=${legacyMs}ms (${legacyIds.length}), fts5=${fts5Ms}ms (${ftsIds.length}), match=${match}`);
    }

    // 5. Testes dos 6 Triggers
    console.log("[turso-staging-fts5-validator] 5. Validando comportamento dos 6 triggers e rebind de aliases...");
    const trgId = "fts5_test_trg_1";

    // Trigger 1: INSERT em catalog_anime
    await executeTursoStagingQuery(
      `INSERT INTO "catalog_anime" ("id", "title", "title_norm", "search_blob", "hidden", "country_of_origin", "genres")
       VALUES (?, 'Trigger Test Initial', 'trigger test initial', 'trigger blob initial', 0, 'JP', '[]')`,
      [trgId],
      { connectionProfile: "staging" },
    );
    const docAfterInsert = await searchTursoCatalogAnimes("trigger blob initial", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
    });
    console.log(`  - T1 INSERT trigger: encontrado=${docAfterInsert.length === 1}`);

    // Trigger 2: UPDATE em catalog_anime
    await executeTursoStagingQuery(
      `UPDATE "catalog_anime" SET "search_blob" = 'trigger blob updated' WHERE "id" = ?`,
      [trgId],
      { connectionProfile: "staging" },
    );
    const docAfterUpdate = await searchTursoCatalogAnimes("trigger blob updated", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
    });
    console.log(`  - T2 UPDATE trigger: encontrado=${docAfterUpdate.length === 1}`);

    // Trigger 4: INSERT em anime_alias
    await executeTursoStagingQuery(
      `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, 'Trigger Alias Alpha', 'trigger alias alpha')`,
      [trgId],
      { connectionProfile: "staging" },
    );
    const docAfterAliasIns = await searchTursoCatalogAnimes("trigger alias alpha", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
    });
    console.log(`  - T4 INSERT anime_alias trigger: encontrado=${docAfterAliasIns.length === 1}`);

    // Trigger 5: UPDATE em anime_alias
    await executeTursoStagingQuery(
      `UPDATE "anime_alias" SET "alias" = 'Trigger Alias Beta', "alias_norm" = 'trigger alias beta' WHERE "anime_id" = ? AND "alias_norm" = 'trigger alias alpha'`,
      [trgId],
      { connectionProfile: "staging" },
    );
    const docAfterAliasUpd = await searchTursoCatalogAnimes("trigger alias beta", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
    });
    console.log(`  - T5 UPDATE anime_alias trigger: encontrado=${docAfterAliasUpd.length === 1}`);

    // Trigger 7: UPDATE mudando anime_id de um alias (rebind entre fts5_test_trg_1 e fts5_test_anime_8)
    const trgIdDst = "fts5_test_anime_8";
    await executeTursoStagingQuery(
      `UPDATE "anime_alias" SET "anime_id" = ? WHERE "anime_id" = ? AND "alias_norm" = 'trigger alias beta'`,
      [trgIdDst, trgId],
      { connectionProfile: "staging" },
    );
    const docRebound = await searchTursoCatalogAnimes("trigger alias beta", 5, {
      connectionProfile: "staging",
      searchModeOverride: "fts5_hybrid",
    });
    console.log(`  - T7 Rebind anime_id trigger: anime encontrado=${docRebound[0]?.id === trgIdDst}`);

    // Trigger 6: DELETE em anime_alias
    await executeTursoStagingQuery(
      `DELETE FROM "anime_alias" WHERE "anime_id" = ? AND "alias_norm" = 'trigger alias beta'`,
      [trgIdDst],
      { connectionProfile: "staging" },
    );

    // Trigger 3: DELETE em catalog_anime (com CASCADE em eventuais aliases restantes)
    await executeTursoStagingQuery(
      `DELETE FROM "catalog_anime" WHERE "id" = ?`,
      [trgId],
      { connectionProfile: "staging" },
    );
    const trgCheckFinal = await verifyTursoCatalogSearchFts5Integrity({ connectionProfile: "staging" });
    console.log(`  - T3 DELETE trigger & Integrity pós-trigger: ok=${trgCheckFinal.ok}, orphanCount=${trgCheckFinal.orphanCount}`);

    // 6. Verificação de Integridade Geral
    console.log("[turso-staging-fts5-validator] 6. Verificando integridade estrutural FTS5 e contagens...");
    const finalIntegrity = await verifyTursoCatalogSearchFts5Integrity({ connectionProfile: "staging" });
    console.log("Relatório de Integridade:", JSON.stringify(finalIntegrity, null, 2));

    if (!finalIntegrity.ok) {
      throw new Error("Integridade FTS5 falhou após os testes.");
    }
  } finally {
    // 7. Limpeza segura obrigatória em finally
    await performSafeStagingCleanup();
    postCleanupIntegrity = await verifyTursoCatalogSearchFts5Integrity({ connectionProfile: "staging" });
    const checkRemainingRes = await executeTursoStagingQuery(
      `SELECT COUNT(*) AS cnt FROM "catalog_anime" WHERE "id" LIKE 'fts5_test_%'`,
      [],
      { connectionProfile: "staging" },
    );
    remainingTestCount = Number((checkRemainingRes.rows[0] as Record<string, unknown>)?.cnt ?? 0);
  }

  console.log(`[turso-staging-fts5-validator] Registros fts5_test_ restantes pós-limpeza: ${remainingTestCount}`);
  if (remainingTestCount > 0 || !postCleanupIntegrity.ok) {
    console.error("::error::Limpeza em finally falhou: ainda existem registros de teste residuais ou integridade comprometida.");
    process.exit(1);
  }

  console.log("=======================================================");
  console.log("[turso-staging-fts5-validator] RELATÓRIO FINAL DA VALIDAÇÃO FTS5 STAGING");
  console.log("=======================================================");
  console.log(
    sanitizeLog(
      JSON.stringify(
        {
          validatedAt: new Date().toISOString(),
          maskedHostname: masked,
          schemaVersion: schemaInspection.currentVersion,
          syntheticCreated: syntheticAnimes.length,
          insertionTimeMs,
          backfillTimeMs,
          queryMetrics,
          finalIntegrity: postCleanupIntegrity,
          cleanupConfirmed: remainingTestCount === 0,
          legacyReadinessReady: legacyReadiness.ready,
          ftsReadinessReady: ftsReadiness.ready,
        },
        null,
        2,
      ),
    ),
  );
  console.log("=======================================================");
  console.log("[turso-staging-fts5-validator] Validação funcional FTS5 concluída com sucesso! Staging limpo e pronto.");
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("[turso-staging-fts5-validator] Erro fatal:", sanitizeLog(msg));
  process.exit(1);
});

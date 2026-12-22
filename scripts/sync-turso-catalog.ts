import {
  getTursoCatalogConfigStatus,
  pingTursoCatalog,
} from "../src/lib/turso-catalog";
import {
  getConfiguredCatalogReadSource,
  isTursoCatalogSyncEnabled,
} from "../src/lib/turso-catalog-config";
import { compareNeonAndTursoCatalogIntegrity } from "../src/lib/turso-integrity.server";
import { inspectTursoCatalogSchema } from "../src/lib/turso-schema.server";
import {
  TURSO_SYNC_ENTITY_ORDER,
  getTursoCatalogDiagnostics,
  getTursoConservativeInitialSyncOptions,
  sanitizeSyncError,
  syncCatalogNeonToTurso,
  validateUpstashCoordination,
  type TursoSyncEntity,
} from "../src/lib/turso-sync.server";

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function readIntFlag(args: readonly string[], prefix: string): number | undefined {
  const match = args.find((a) => a.startsWith(prefix));
  if (!match) return undefined;
  const parsed = Number(match.slice(prefix.length));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

function assertSafeEnvForHikariAdminAndTurso(): {
  hasHikariAdminDatabaseUrl: boolean;
  readSource: string;
} {
  const adminEnabled =
    typeof process !== "undefined" &&
    process.env.HIKARI_ADMIN_DB_ENABLED?.trim().toLowerCase() === "true";
  const hasHikariAdminDatabaseUrl = Boolean(
    typeof process !== "undefined" &&
      process.env.HIKARI_ADMIN_DATABASE_URL?.trim(),
  );
  if (!adminEnabled) {
    throw new Error(
      "HIKARI_ADMIN_DB_ENABLED precisa estar explicitamente habilitado para sincronizar o catálogo.",
    );
  }
  if (!hasHikariAdminDatabaseUrl) {
    throw new Error(
      "HIKARI_ADMIN_DATABASE_URL ausente. Não há fallback para DATABASE_URL.",
    );
  }

  const tursoStatus = getTursoCatalogConfigStatus();
  if (!tursoStatus.configured) {
    throw new Error(
      `Credenciais dedicadas do Turso Catalog ausentes ou inválidas (${tursoStatus.reason}). Defina TURSO_CATALOG_DATABASE_URL e TURSO_CATALOG_AUTH_TOKEN.`,
    );
  }

  const readSource = getConfiguredCatalogReadSource();
  return { hasHikariAdminDatabaseUrl, readSource };
}

async function runPreflightInspection() {
  const envCheck = assertSafeEnvForHikariAdminAndTurso();

  const ping = await pingTursoCatalog();
  if (!ping.ok) {
    throw new Error(
      `Falha ao conectar no Turso Catalog (${ping.status}): ${ping.errorMessage ?? "sem detalhes"}`,
    );
  }

  const schema = await inspectTursoCatalogSchema();
  const upstash = await validateUpstashCoordination();
  const integrity = await compareNeonAndTursoCatalogIntegrity({
    allowNeonRead: true,
    batchSize: 200,
    sampleLimit: 50,
  });

  const blockers: string[] = [];
  const warnings: string[] = [...integrity.warnings];

  if (!schema.schemaValid) {
    blockers.push(
      `Schema Turso Catalog inválido (versão=${schema.currentVersion}/${schema.expectedVersion}, tabelas ausentes=${schema.missingTables.length}, índices ausentes=${schema.missingIndexes.length}).`,
    );
  }

  if (integrity.orphans.totalNeonOrphans > 0) {
    blockers.push(
      `Detectados ${integrity.orphans.totalNeonOrphans} registro(s) órfão(s) no Neon CORE (necessário corrigir/auditar antes de sincronizar devido às chaves estrangeiras).`,
    );
  }

  for (const entity of TURSO_SYNC_ENTITY_ORDER) {
    const rep = integrity.entities[entity];
    if (rep.neonDuplicateKeys.length > 0) {
      blockers.push(
        `[${entity}] ${rep.neonDuplicateKeys.length} chave(s) primária(s) duplicada(s) no Neon CORE.`,
      );
    }
    if (rep.tursoDuplicateKeys.length > 0) {
      blockers.push(
        `[${entity}] ${rep.tursoDuplicateKeys.length} chave(s) primária(s) duplicada(s) no Turso Catalog.`,
      );
    }
  }

  if (integrity.externalIds.neonDuplicates.anilistId.length > 0) {
    blockers.push(
      `Duplicidade de anilistId no Neon CORE (${integrity.externalIds.neonDuplicates.anilistId.length} amostra(s)) colidiria com índice UNIQUE no Turso.`,
    );
  }
  if (integrity.externalIds.neonDuplicates.malId.length > 0) {
    blockers.push(
      `Duplicidade de malId no Neon CORE (${integrity.externalIds.neonDuplicates.malId.length} amostra(s)) colidiria com índice UNIQUE no Turso.`,
    );
  }
  if (integrity.externalIds.neonDuplicates.kitsuId.length > 0) {
    blockers.push(
      `Duplicidade de kitsuId no Neon CORE (${integrity.externalIds.neonDuplicates.kitsuId.length} amostra(s)) colidiria com índice UNIQUE no Turso.`,
    );
  }

  const entitySummary = Object.fromEntries(
    TURSO_SYNC_ENTITY_ORDER.map((entity) => {
      const rep = integrity.entities[entity];
      return [
        entity,
        {
          neonTotalCount: rep.neonTotalCount,
          neonSyncEligibleCount: rep.neonSyncEligibleCount,
          tursoCurrentCount: rep.tursoCount,
          predictedToInsert: rep.missingCount,
          predictedExtraInTurso: rep.extraCount,
          predictedMismatched: rep.mismatchedRowCount,
          omittedUnpublishedOrIneligible:
            rep.neonTotalCount - rep.neonSyncEligibleCount,
        },
      ];
    }),
  );

  return {
    envCheck,
    ping,
    schema: {
      schemaValid: schema.schemaValid,
      currentVersion: schema.currentVersion,
      expectedVersion: schema.expectedVersion,
      existingTablesCount: schema.existingTables.length,
      existingIndexesCount: schema.existingIndexes.length,
      missingTables: schema.missingTables,
      missingIndexes: schema.missingIndexes,
    },
    upstashCoordination: {
      configured: upstash.configured,
      ok: upstash.ok,
      limitations: upstash.limitations,
    },
    visibility: integrity.visibility,
    externalIdsNeon: {
      counts: integrity.externalIds.neonCounts,
      duplicates: integrity.externalIds.neonDuplicates,
    },
    orphansNeon: {
      total: integrity.orphans.totalNeonOrphans,
      details: integrity.orphans.neon,
    },
    entitySummary,
    blockers,
    warnings,
    integrity,
  };
}

async function runDryRun(): Promise<void> {
  const preflight = await runPreflightInspection();
  const readyForExecution =
    preflight.blockers.length === 0 && preflight.upstashCoordination.ok;

  if (!preflight.upstashCoordination.ok) {
    preflight.warnings.push(
      "Upstash Redis (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN) indisponível ou não configurado neste ambiente; obrigatório para o lock distribuído na execução real.",
    );
  }

  console.log(
    "[turso-sync:dry-run]",
    JSON.stringify(
      {
        mode: "dry-run",
        sourceOrigin: "HIKARI_ADMIN_DATABASE_URL",
        destinationTarget: "TURSO_CATALOG_DATABASE_URL + TURSO_CATALOG_AUTH_TOKEN",
        readSource: preflight.envCheck.readSource,
        syncFlagEnabled: isTursoCatalogSyncEnabled(),
        schema: preflight.schema,
        upstashCoordination: preflight.upstashCoordination,
        entities: preflight.entitySummary,
        visibility: preflight.visibility,
        externalIdsNeon: preflight.externalIdsNeon,
        orphansNeon: preflight.orphansNeon,
        blockers: preflight.blockers,
        warnings: preflight.warnings,
        readyForExecution,
      },
      null,
      2,
    ),
  );

  if (preflight.blockers.length > 0) {
    process.exitCode = 1;
  }
}

async function runExecute(args: readonly string[], confirmed: boolean): Promise<void> {
  if (!confirmed) {
    console.error(
      "[turso-sync:execute] Modo de execução exige --confirm explícito. Execute --dry-run primeiro para inspecionar as quantidades.",
    );
    process.exitCode = 1;
    return;
  }

  if (!isTursoCatalogSyncEnabled()) {
    console.error(
      "[turso-sync:execute] TURSO_CATALOG_SYNC_ENABLED=true é obrigatório durante a execução controlada.",
    );
    process.exitCode = 1;
    return;
  }

  const preflight = await runPreflightInspection();

  if (preflight.blockers.length > 0) {
    console.error(
      "[turso-sync:execute] Divergências/bloqueios detectados no pré-voo; sincronização abortada antes de gravar no Turso:",
      JSON.stringify({
        blockers: preflight.blockers,
        orphansNeon: preflight.orphansNeon,
        externalIdsNeon: preflight.externalIdsNeon,
      }),
    );
    process.exitCode = 1;
    return;
  }

  if (!preflight.upstashCoordination.ok) {
    console.error(
      "[turso-sync:execute] Coordenação distribuída no Upstash Redis indisponível:",
      JSON.stringify(preflight.upstashCoordination),
    );
    process.exitCode = 1;
    return;
  }

  const batchSize = readIntFlag(args, "--batch-size=") ?? 50;
  const maxBatchesPerPass = readIntFlag(args, "--max-batches=") ?? 100;
  const maxDurationMsPerPass = readIntFlag(args, "--max-duration-ms=") ?? 45_000;
  const reconcileMaxBatchesPerEntity =
    readIntFlag(args, "--reconcile-max-batches=") ?? 25;
  const maxPasses = readIntFlag(args, "--max-passes=") ?? 200;
  const resetCursor = hasFlag(args, "--reset-cursor");

  const totals = {
    passes: 0,
    batchesProcessed: 0,
    reconcileBatchesProcessed: 0,
    inserted: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    failed: 0,
    transientRetries: 0,
    lockRenewals: 0,
  };

  let hasMorePending = true;

  for (let pass = 1; pass <= maxPasses; pass++) {
    const opts = getTursoConservativeInitialSyncOptions({
      batchSize,
      maxBatches: maxBatchesPerPass,
      maxDurationMs: maxDurationMsPerPass,
      reconcileMaxBatchesPerEntity,
      resetCursor: pass === 1 ? resetCursor : false,
      reconcileUpdates: true,
      reconcileDeletes: true,
    });

    const result = await syncCatalogNeonToTurso(opts);
    totals.passes += 1;
    totals.batchesProcessed += result.batchesProcessed;
    totals.reconcileBatchesProcessed += result.reconcileBatchesProcessed ?? 0;
    totals.inserted += result.inserted;
    totals.updated += result.updated;
    totals.deleted += result.deleted;
    totals.skipped += result.skipped;
    totals.failed += result.failed;
    totals.transientRetries += result.transientRetries ?? 0;
    totals.lockRenewals += result.lockRenewals;

    const passSummary = {
      pass,
      ok: result.ok,
      blocked: result.blocked,
      reason: result.reason,
      hasMorePending: result.hasMorePending,
      nextResumeEntity: result.nextResumeEntity,
      batchesProcessed: result.batchesProcessed,
      inserted: result.inserted,
      updated: result.updated,
      deleted: result.deleted,
      skipped: result.skipped,
      failed: result.failed,
      errors: result.errors,
    };

    console.log("[turso-sync:pass]", JSON.stringify(passSummary));

    if (result.blocked || !result.ok || result.failed > 0) {
      console.error(
        "[turso-sync:execute] Passagem interrompida por erro ou bloqueio.",
      );
      process.exitCode = 1;
      return;
    }

    hasMorePending = Boolean(result.hasMorePending);
    if (!hasMorePending) {
      break;
    }

    const pauseMs = result.pauseRecommendedMs ?? 1500;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }

  if (hasMorePending) {
    console.error(
      `[turso-sync:execute] Limite de ${maxPasses} passagens atingido com pendências restantes.`,
    );
    process.exitCode = 1;
    return;
  }

  const diagnostics = await getTursoCatalogDiagnostics();
  const postIntegrity = await compareNeonAndTursoCatalogIntegrity({
    allowNeonRead: true,
    batchSize: 200,
    sampleLimit: 50,
  });

  const entityComparison = Object.fromEntries(
    TURSO_SYNC_ENTITY_ORDER.map((entity: TursoSyncEntity) => {
      const rep = postIntegrity.entities[entity];
      return [
        entity,
        {
          ok: rep.ok,
          neonTotalCount: rep.neonTotalCount,
          neonSyncEligibleCount: rep.neonSyncEligibleCount,
          tursoCount: rep.tursoCount,
          countMatch: rep.countMatch,
          hashMatch: rep.hashMatch,
          missingCount: rep.missingCount,
          extraCount: rep.extraCount,
          mismatchedRowCount: rep.mismatchedRowCount,
          errors: rep.errors,
          warnings: rep.warnings,
        },
      ];
    }),
  );

  console.log(
    "[turso-sync:final-report]",
    JSON.stringify(
      {
        mode: "execute",
        readSourceAfterSync: getConfiguredCatalogReadSource(),
        totals,
        tursoCounts: diagnostics.tursoCounts,
        syncStates: diagnostics.syncStates,
        integrity: {
          ok: postIntegrity.ok,
          entities: entityComparison,
          orphans: {
            totalNeonOrphans: postIntegrity.orphans.totalNeonOrphans,
            totalTursoOrphans: postIntegrity.orphans.totalTursoOrphans,
          },
          visibility: postIntegrity.visibility,
          externalIds: postIntegrity.externalIds,
          criticalIssues: postIntegrity.criticalIssues,
          warnings: postIntegrity.warnings,
        },
      },
      null,
      2,
    ),
  );

  if (!postIntegrity.ok) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const executeMode = hasFlag(args, "--execute");
  const confirmed = hasFlag(args, "--confirm");

  if (executeMode) {
    await runExecute(args, confirmed);
    return;
  }

  await runDryRun();
}

main().catch((err) => {
  console.error("[turso-sync] erro inesperado:", sanitizeSyncError(err));
  process.exit(1);
});

import {
  getTursoCatalogPrimaryConfigStatus,
  getTursoEpisodesConfigStatus,
  getTursoPublicReadConfigStatus,
  pingTursoCatalogPrimary,
  pingTursoEpisodes,
  pingTursoPublicRead,
} from "../src/lib/turso-catalog";
import {
  getConfiguredCatalogReadSource,
  isTursoCatalogSyncEnabled,
  verifyTursoCatalogPrimaryReadiness,
  verifyTursoEpisodesReadiness,
  verifyTursoPublicReadReadiness,
} from "../src/lib/turso-catalog-config";
import { runTursoSplitInitialLoad } from "../src/lib/turso-split-initial-load.server";
import {
  TURSO_SYNC_ENTITY_ORDER,
  getTursoCatalogDiagnostics,
  sanitizeSyncError,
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

function assertSafeEnvForHikariAdminAndSplitTurso(): {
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

  const catalogStatus = getTursoCatalogPrimaryConfigStatus();
  if (!catalogStatus.configured) {
    throw new Error(
      `Credenciais de hikari-catalog ausentes ou inválidas (${catalogStatus.reason}). Defina TURSO_CATALOG_PRIMARY_DATABASE_URL e TURSO_CATALOG_PRIMARY_AUTH_TOKEN.`,
    );
  }

  const episodesStatus = getTursoEpisodesConfigStatus();
  if (!episodesStatus.configured) {
    throw new Error(
      `Credenciais de hikari-episodes ausentes ou inválidas (${episodesStatus.reason}). Defina TURSO_EPISODES_DATABASE_URL e TURSO_EPISODES_AUTH_TOKEN.`,
    );
  }

  const publicReadStatus = getTursoPublicReadConfigStatus();
  if (!publicReadStatus.configured) {
    throw new Error(
      `Credenciais de hikari-public-read ausentes ou inválidas (${publicReadStatus.reason}). Defina TURSO_PUBLIC_READ_DATABASE_URL e TURSO_PUBLIC_READ_AUTH_TOKEN.`,
    );
  }

  const readSource = getConfiguredCatalogReadSource();
  return { hasHikariAdminDatabaseUrl, readSource };
}

async function runPreflightInspection() {
  const envCheck = assertSafeEnvForHikariAdminAndSplitTurso();

  const [pingCatalog, pingEpisodes, pingPublicRead] = await Promise.all([
    pingTursoCatalogPrimary(),
    pingTursoEpisodes(),
    pingTursoPublicRead(),
  ]);

  if (!pingCatalog.ok) {
    throw new Error(
      `Falha ao conectar no Turso hikari-catalog (${pingCatalog.status}): ${pingCatalog.errorMessage ?? "sem detalhes"}`,
    );
  }
  if (!pingEpisodes.ok) {
    throw new Error(
      `Falha ao conectar no Turso hikari-episodes (${pingEpisodes.status}): ${pingEpisodes.errorMessage ?? "sem detalhes"}`,
    );
  }
  if (!pingPublicRead.ok) {
    throw new Error(
      `Falha ao conectar no Turso hikari-public-read (${pingPublicRead.status}): ${pingPublicRead.errorMessage ?? "sem detalhes"}`,
    );
  }

  const [catReadiness, epReadiness, pubReadiness, schemaLoad, upstash] =
    await Promise.all([
      verifyTursoCatalogPrimaryReadiness({ bypassCache: true }),
      verifyTursoEpisodesReadiness({ bypassCache: true }),
      verifyTursoPublicReadReadiness({ bypassCache: true }),
      runTursoSplitInitialLoad({ mode: "dry_run" }),
      validateUpstashCoordination(),
    ]);

  const blockers: string[] = [...schemaLoad.validation.blockers];
  const warnings: string[] = [...schemaLoad.validation.warnings];

  if (!catReadiness.ready) {
    blockers.push(
      `Schema hikari-catalog inválido (missingTables=${catReadiness.missingTables.length}, missingIndexes=${catReadiness.missingIndexes.length}).`,
    );
  }
  if (!epReadiness.ready) {
    blockers.push(
      `Schema hikari-episodes inválido (missingTables=${epReadiness.missingTables.length}, missingIndexes=${epReadiness.missingIndexes.length}).`,
    );
  }
  if (!pubReadiness.ready) {
    blockers.push(
      `Schema hikari-public-read inválido (missingTables=${pubReadiness.missingTables.length}, missingIndexes=${pubReadiness.missingIndexes.length}).`,
    );
  }
  if (!schemaLoad.ok && blockers.length === 0) {
    blockers.push(
      `Validação de carga inicial split detectou falhas estruturais.`,
    );
  }

  const totalOrphans = Object.values(schemaLoad.validation.orphans).reduce(
    (a, b) => a + b,
    0,
  );

  const entitySummary = Object.fromEntries(
    TURSO_SYNC_ENTITY_ORDER.map((entity) => {
      const rep = schemaLoad.entities[entity];
      return [
        entity,
        {
          neonTotalCount: rep?.sourceTotalCount ?? 0,
          neonSyncEligibleCount: rep?.sourceEligibleCount ?? 0,
          tursoCount: rep?.countBefore ?? 0,
          predictedToInsert: rep?.toInsertCount ?? 0,
          predictedExtraInTurso: rep?.extraInTargetCount ?? 0,
          predictedDivergent: rep?.divergentCount ?? 0,
        },
      ];
    }),
  );

  return {
    envCheck,
    pings: {
      catalog: pingCatalog,
      episodes: pingEpisodes,
      publicRead: pingPublicRead,
    },
    readiness: {
      catalog: { ready: catReadiness.ready, version: catReadiness.schemaVersion },
      episodes: { ready: epReadiness.ready, version: epReadiness.schemaVersion },
      publicRead: { ready: pubReadiness.ready, version: pubReadiness.schemaVersion },
    },
    initialLoadDryRun: {
      ok: schemaLoad.ok,
      validation: schemaLoad.validation,
      entities: schemaLoad.entities,
      publicRead: schemaLoad.publicRead,
    },
    upstashCoordination: {
      configured: upstash.configured,
      ok: upstash.ok,
      limitations: upstash.limitations,
    },
    orphansSplit: {
      total: totalOrphans,
      details: schemaLoad.validation.orphans,
    },
    entitySummary,
    blockers,
    warnings,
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
    "[turso-split-sync:dry-run]",
    JSON.stringify(
      {
        mode: "dry-run",
        sourceOrigin: "HIKARI_ADMIN_DATABASE_URL",
        destinations: {
          catalog: "TURSO_CATALOG_PRIMARY_DATABASE_URL",
          episodes: "TURSO_EPISODES_DATABASE_URL",
          publicRead: "TURSO_PUBLIC_READ_DATABASE_URL",
        },
        readSource: preflight.envCheck.readSource,
        syncFlagEnabled: isTursoCatalogSyncEnabled(),
        readiness: preflight.readiness,
        initialLoadDryRun: preflight.initialLoadDryRun,
        upstashCoordination: preflight.upstashCoordination,
        entities: preflight.entitySummary,
        orphansSplit: preflight.orphansSplit,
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
      "[turso-split-sync:execute] Modo de execução exige --confirm explícito. Execute --dry-run primeiro para inspecionar as quantidades.",
    );
    process.exitCode = 1;
    return;
  }

  if (!isTursoCatalogSyncEnabled()) {
    console.error(
      "[turso-split-sync:execute] TURSO_CATALOG_SYNC_ENABLED=true é obrigatório durante a execução controlada.",
    );
    process.exitCode = 1;
    return;
  }

  const preflight = await runPreflightInspection();

  if (preflight.blockers.length > 0) {
    console.error(
      "[turso-split-sync:execute] Bloqueios detectados no pré-voo; sincronização abortada:",
      JSON.stringify({
        blockers: preflight.blockers,
        orphansSplit: preflight.orphansSplit,
      }),
    );
    process.exitCode = 1;
    return;
  }

  if (!preflight.upstashCoordination.ok) {
    console.error(
      "[turso-split-sync:execute] Coordenação distribuída no Upstash Redis indisponível:",
      JSON.stringify(preflight.upstashCoordination),
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    "[turso-split-sync:execute] Iniciando carga inicial idempotente e atualização de projeções públicas (hikari-catalog + hikari-episodes + hikari-public-read)...",
  );

  const initialLoadResult = await runTursoSplitInitialLoad({
    mode: "execute",
    includeUnpublishedEpisodes: false,
    includePublicRead: true,
    reconcilePublicRead: true,
    updateDivergent: true,
  });

  if (!initialLoadResult.ok) {
    console.error(
      "[turso-split-sync:execute] Falha na carga inicial dos três bancos Turso split:",
      JSON.stringify(initialLoadResult.errors),
    );
    process.exitCode = 1;
    return;
  }

  const diagnostics = await getTursoCatalogDiagnostics();

  const entityComparison = Object.fromEntries(
    TURSO_SYNC_ENTITY_ORDER.map((entity: TursoSyncEntity) => {
      const rep = initialLoadResult.entities[entity];
      const countMatch = (rep?.countAfter ?? 0) >= (rep?.sourceEligibleCount ?? 0);
      return [
        entity,
        {
          ok: rep ? rep.divergentCount === 0 && rep.extraInTargetCount === 0 : false,
          neonTotalCount: rep?.sourceTotalCount ?? 0,
          neonSyncEligibleCount: rep?.sourceEligibleCount ?? 0,
          tursoCount: rep?.countAfter ?? 0,
          countMatch,
          insertedCount: rep?.insertedCount ?? 0,
          updatedCount: rep?.updatedCount ?? 0,
          unchangedCount: rep?.unchangedCount ?? 0,
          divergentCount: rep?.divergentCount ?? 0,
          extraInTargetCount: rep?.extraInTargetCount ?? 0,
        },
      ];
    }),
  );

  const totalSplitOrphans = Object.values(
    initialLoadResult.validation.orphans,
  ).reduce((a, b) => a + b, 0);

  console.log(
    "[turso-split-sync:final-report]",
    JSON.stringify(
      {
        mode: "execute",
        readSourceAfterSync: getConfiguredCatalogReadSource(),
        initialLoad: initialLoadResult,
        tursoCounts: diagnostics.tursoCounts,
        integrity: {
          ok: initialLoadResult.ok,
          entities: entityComparison,
          orphans: {
            totalSplitOrphans,
            details: initialLoadResult.validation.orphans,
          },
          publicRead: initialLoadResult.publicRead,
          criticalIssues: initialLoadResult.errors,
          warnings: initialLoadResult.validation.warnings,
        },
      },
      null,
      2,
    ),
  );

  if (!initialLoadResult.ok) {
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
  console.error("[turso-split-sync] erro inesperado:", sanitizeSyncError(err));
  process.exit(1);
});

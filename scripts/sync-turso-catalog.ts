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
import { compareNeonAndTursoCatalogIntegrity } from "../src/lib/turso-integrity.server";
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

  const [catReadiness, epReadiness, pubReadiness, schemaLoad, upstash, integrity] =
    await Promise.all([
      verifyTursoCatalogPrimaryReadiness({ bypassCache: true }),
      verifyTursoEpisodesReadiness({ bypassCache: true }),
      verifyTursoPublicReadReadiness({ bypassCache: true }),
      runTursoSplitInitialLoad({ mode: "dry_run" }),
      validateUpstashCoordination(),
      compareNeonAndTursoCatalogIntegrity({
        allowNeonRead: true,
        batchSize: 200,
        sampleLimit: 50,
      }),
    ]);

  const blockers: string[] = [];
  const warnings: string[] = [...integrity.warnings];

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
  if (!schemaLoad.ok) {
    blockers.push(
      `Validação de carga inicial split detectou bloqueios: ${schemaLoad.validation.blockers.join(" | ")}`,
    );
  }

  if (integrity.orphans.totalNeonOrphans > 0) {
    blockers.push(
      `Detectados ${integrity.orphans.totalNeonOrphans} registro(s) órfão(s) no Neon CORE.`,
    );
  }

  for (const entity of TURSO_SYNC_ENTITY_ORDER) {
    const rep = integrity.entities[entity];
    if (rep && rep.neonDuplicateKeys.length > 0) {
      blockers.push(
        `[${entity}] ${rep.neonDuplicateKeys.length} chave(s) primária(s) duplicada(s) no Neon CORE.`,
      );
    }
  }

  const entitySummary = Object.fromEntries(
    TURSO_SYNC_ENTITY_ORDER.map((entity) => {
      const rep = integrity.entities[entity];
      return [
        entity,
        {
          neonTotalCount: rep?.neonTotalCount ?? 0,
          neonSyncEligibleCount: rep?.neonSyncEligibleCount ?? 0,
          tursoCount: rep?.tursoCount ?? 0,
          predictedToInsert: rep?.missingCount ?? 0,
          predictedExtraInTurso: rep?.extraCount ?? 0,
          predictedMismatched: rep?.mismatchedRowCount ?? 0,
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
    visibility: integrity.visibility,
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
        visibility: preflight.visibility,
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
        orphansNeon: preflight.orphansNeon,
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
          ok: rep?.ok ?? false,
          neonTotalCount: rep?.neonTotalCount ?? 0,
          neonSyncEligibleCount: rep?.neonSyncEligibleCount ?? 0,
          tursoCount: rep?.tursoCount ?? 0,
          countMatch: rep?.countMatch ?? false,
          hashMatch: rep?.hashMatch ?? false,
          missingCount: rep?.missingCount ?? 0,
          extraCount: rep?.extraCount ?? 0,
          mismatchedRowCount: rep?.mismatchedRowCount ?? 0,
        },
      ];
    }),
  );

  console.log(
    "[turso-split-sync:final-report]",
    JSON.stringify(
      {
        mode: "execute",
        readSourceAfterSync: getConfiguredCatalogReadSource(),
        initialLoad: initialLoadResult,
        tursoCounts: diagnostics.tursoCounts,
        integrity: {
          ok: postIntegrity.ok,
          entities: entityComparison,
          orphans: {
            totalNeonOrphans: postIntegrity.orphans.totalNeonOrphans,
            totalTursoOrphans: postIntegrity.orphans.totalTursoOrphans,
          },
          visibility: postIntegrity.visibility,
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
  console.error("[turso-split-sync] erro inesperado:", sanitizeSyncError(err));
  process.exit(1);
});

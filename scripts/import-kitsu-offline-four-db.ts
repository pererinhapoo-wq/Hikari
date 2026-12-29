import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import {
  DEFAULT_BATCH_CONFIG,
  DEFAULT_BUDGET_LIMITS,
  assertRealExecutionAuthorized,
  buildOfflineDryRunPlan,
  estimateOfflineStagingBatchCounts,
  createCheckpoint,
  prepareOfflineFourDbImport,
  saveCheckpointAtomic,
  writeOfflineStagingManifest,
  loadAndValidateCheckpoint,
  type FourDbLogicalName,
  type OfflineImportMode,
  type OfflinePreparationReport,
  type OfflineStagingManifest,
} from "../src/lib/kitsu-import/offline-four-db";
import { executeOfflineFourDbRemoteImport } from "../src/lib/kitsu-import/offline-four-db-remote-import";
import { verifyOfflineStagingArtifact } from "../src/lib/kitsu-import/offline-staging-recovery";

interface CliArgs {
  mode: OfflineImportMode;
  catalogPath: string | null;
  entitiesPath: string | null;
  episodesPath: string | null;
  workDir: string | null;
  reportPath: string | null;
  planPath: string | null;
  checkpointPath: string | null;
  stagingManifestPath: string | null;
  keepStagingDbs: boolean;
  allowCustomCounts: boolean;
  batchSize: number;
  maxStatementsPerBatch: number;
  maxParamsPerBatch: number;
  maxPayloadBytesPerBatch: number;
  maxEstimatedOps: number;
  maxRowsRead: number;
  maxRowsWritten: number;
  maxBatches: number;
  maxRetries: number;
  existingCountsPath: string | null;
  payloadEstimatesPath: string | null;
  confirm: boolean;
  confirmFourDbs: string | undefined;
  authorization: string | undefined;
  backupManifestPath: string | null;
  unlockAuditLock: boolean;
}

function parseNumberArg(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Argumento numérico inválido para ${name}: ${value}`);
  }
  return n;
}

function parseArgs(argv: string[]): CliArgs {
  const map = new Map<string, string>();
  const flags = new Set<string>();
  for (const raw of argv) {
    if (!raw.startsWith("--")) continue;
    const eq = raw.indexOf("=");
    if (eq >= 0) {
      map.set(raw.slice(2, eq), raw.slice(eq + 1));
    } else {
      flags.add(raw.slice(2));
    }
  }

  const modeRaw = (map.get("mode") ?? "prepare").toUpperCase().replace(/-/g, "_");
  if (modeRaw !== "PREPARE" && modeRaw !== "DRY_RUN" && modeRaw !== "EXECUTE") {
    throw new Error(`Modo inválido: ${modeRaw}. Use --mode=prepare, --mode=dry-run ou --mode=execute.`);
  }

  return {
    mode: modeRaw,
    catalogPath: map.get("catalog") ?? null,
    entitiesPath: map.get("entities") ?? null,
    episodesPath: map.get("episodes") ?? null,
    workDir: map.get("work-dir") ?? null,
    reportPath: map.get("report") ?? null,
    planPath: map.get("plan") ?? null,
    checkpointPath: map.get("checkpoint") ?? null,
    stagingManifestPath: map.get("staging-manifest") ?? null,
    keepStagingDbs: flags.has("keep-staging"),
    allowCustomCounts: flags.has("allow-custom-counts"),
    batchSize: parseNumberArg(map.get("batch-size"), "--batch-size", DEFAULT_BATCH_CONFIG.batchSize),
    maxStatementsPerBatch: parseNumberArg(
      map.get("max-statements-per-batch"),
      "--max-statements-per-batch",
      DEFAULT_BATCH_CONFIG.maxStatementsPerBatch,
    ),
    maxParamsPerBatch: parseNumberArg(
      map.get("max-params-per-batch"),
      "--max-params-per-batch",
      DEFAULT_BATCH_CONFIG.maxParamsPerBatch,
    ),
    maxPayloadBytesPerBatch: parseNumberArg(
      map.get("max-payload-bytes-per-batch"),
      "--max-payload-bytes-per-batch",
      DEFAULT_BATCH_CONFIG.maxPayloadBytesPerBatch,
    ),
    maxEstimatedOps: parseNumberArg(
      map.get("max-estimated-ops"),
      "--max-estimated-ops",
      DEFAULT_BUDGET_LIMITS.maxEstimatedOps,
    ),
    maxRowsRead: parseNumberArg(map.get("max-rows-read"), "--max-rows-read", DEFAULT_BUDGET_LIMITS.maxRowsRead),
    maxRowsWritten: parseNumberArg(
      map.get("max-rows-written"),
      "--max-rows-written",
      DEFAULT_BUDGET_LIMITS.maxRowsWritten,
    ),
    maxBatches: parseNumberArg(map.get("max-batches"), "--max-batches", DEFAULT_BUDGET_LIMITS.maxBatches),
    maxRetries: parseNumberArg(map.get("max-retries"), "--max-retries", DEFAULT_BUDGET_LIMITS.maxRetries),
    existingCountsPath: map.get("existing-counts") ?? null,
    payloadEstimatesPath: map.get("payload-estimates") ?? null,
    confirm: flags.has("confirm"),
    confirmFourDbs: map.get("confirm-four-dbs"),
    authorization: map.get("authorization"),
    backupManifestPath: map.get("backup-manifest") ?? null,
    unlockAuditLock: flags.has("i-have-explicit-authorization"),
  };
}

function writeJsonFile(filePath: string, data: unknown): void {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function readOptionalJson<T>(filePath: string | null): T | null {
  if (!filePath) return null;
  return JSON.parse(readFileSync(resolve(filePath), "utf8")) as T;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  // Mode 3 is strictly blocked before touching anything or reading any DB config.
  if (args.mode === "EXECUTE") {
    const plan = readOptionalJson<ReturnType<typeof buildOfflineDryRunPlan>>(args.planPath);
    const backupManifest = readOptionalJson<{
      verifiedAt?: string;
      dbs?: Record<string, { sha256?: string; verified?: boolean }>;
    }>(args.backupManifestPath);

    if (!args.workDir || !args.reportPath || !args.checkpointPath || !args.stagingManifestPath || !args.planPath || !args.backupManifestPath) {
      throw new Error("EXECUTE exige --work-dir, --report, --checkpoint, --staging-manifest, --plan e --backup-manifest.");
    }
    const preparation = readOptionalJson<OfflinePreparationReport>(args.reportPath);
    if (!preparation) throw new Error("Relatório da preparação offline ausente.");
    const artifactRoot = resolve(args.workDir);
    const manifestPath = resolve(args.stagingManifestPath);
    const manifestRelativePath = relative(artifactRoot, manifestPath);
    if (!manifestRelativePath || manifestRelativePath.startsWith("..") || resolve(artifactRoot, manifestRelativePath) !== manifestPath) {
      throw new Error("Manifesto de staging precisa estar dentro do diretório do artifact.");
    }
    const recovery = await verifyOfflineStagingArtifact(artifactRoot, manifestRelativePath);
    if (recovery.sourceFingerprintSha256 !== preparation.sourceFingerprintSha256) {
      throw new Error("Relatório de preparação não corresponde ao staging validado.");
    }
    const manifest = readOptionalJson<OfflineStagingManifest>(args.stagingManifestPath);
    if (!manifest) throw new Error("Manifesto de staging ausente.");
    if (JSON.stringify(manifest.counts) !== JSON.stringify(preparation.counts) ||
        manifest.fts5.integrityCheck !== preparation.staging.fts5.integrityCheck ||
        manifest.fts5.indexedRows !== preparation.staging.fts5.indexedRows ||
        manifest.fts5.expectedRows !== preparation.staging.fts5.expectedRows ||
        manifest.fts5.triggersExactMatch !== preparation.staging.fts5.triggersExactMatch) {
      throw new Error("Relatório de preparação e manifesto de staging possuem contagens/FTS5 divergentes.");
    }
    const manifestCheckpointPath = resolve(dirname(manifestPath), manifest.checkpoint.file);
    if (resolve(args.checkpointPath) !== manifestCheckpointPath) {
      throw new Error("Checkpoint informado não é o mesmo arquivo verificado pelo manifesto.");
    }
    const checkpoint = loadAndValidateCheckpoint(args.checkpointPath, recovery.sourceFingerprintSha256);
    if (!checkpoint) throw new Error("Checkpoint não corresponde ao fingerprint do staging validado.");
    const stagingDirectory = resolve(dirname(manifestPath), manifest.stagingDirectory);
    const databasePaths = {} as Record<FourDbLogicalName, string>;
    for (const db of ["hikari-catalog-principal", "hikari-entities", "hikari-episodes", "hikari-public-read"] as const) {
      databasePaths[db] = resolve(stagingDirectory, manifest.databases[db].file);
    }
    preparation.staging = {
      ...preparation.staging,
      workDir: stagingDirectory,
      keptOnDisk: true,
      catalogDbPath: databasePaths["hikari-catalog-principal"],
      entitiesDbPath: databasePaths["hikari-entities"],
      episodesDbPath: databasePaths["hikari-episodes"],
      publicReadDbPath: databasePaths["hikari-public-read"],
    };

    assertRealExecutionAuthorized({
      mode: "EXECUTE",
      confirm: args.confirm,
      confirmFourDbs: args.confirmFourDbs,
      explicitAuthorization: args.authorization,
      backupManifest,
      approvedLimits: {
        maxEstimatedOps: args.maxEstimatedOps,
        maxRowsRead: args.maxRowsRead,
        maxRowsWritten: args.maxRowsWritten,
        maxBatches: args.maxBatches,
        maxRetries: args.maxRetries,
      },
      plan,
      env: process.env,
      targetUrls: {
        "hikari-catalog-principal": process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL,
        "hikari-entities": process.env.TURSO_ENTITIES_DATABASE_URL,
        "hikari-episodes": process.env.TURSO_EPISODES_DATABASE_URL,
        "hikari-public-read": process.env.TURSO_PUBLIC_READ_DATABASE_URL,
      },
      unlockAuditLock: args.unlockAuditLock,
    });

    const result = await executeOfflineFourDbRemoteImport({
      preparation,
      checkpoint,
      checkpointPath: args.checkpointPath,
      batchConfig: {
        batchSize: args.batchSize,
        maxStatementsPerBatch: args.maxStatementsPerBatch,
        maxParamsPerBatch: args.maxParamsPerBatch,
        maxPayloadBytesPerBatch: args.maxPayloadBytesPerBatch,
      },
      budgetLimits: {
        maxEstimatedOps: args.maxEstimatedOps,
        maxRowsRead: args.maxRowsRead,
        maxRowsWritten: args.maxRowsWritten,
        maxBatches: args.maxBatches,
        maxRetries: args.maxRetries,
      },
      targets: {
        "hikari-catalog-principal": {
          url: process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL ?? "",
          authToken: process.env.TURSO_CATALOG_PRIMARY_AUTH_TOKEN ?? "",
        },
        "hikari-entities": {
          url: process.env.TURSO_ENTITIES_DATABASE_URL ?? "",
          authToken: process.env.TURSO_ENTITIES_AUTH_TOKEN ?? "",
        },
        "hikari-episodes": {
          url: process.env.TURSO_EPISODES_DATABASE_URL ?? "",
          authToken: process.env.TURSO_EPISODES_AUTH_TOKEN ?? "",
        },
        "hikari-public-read": {
          url: process.env.TURSO_PUBLIC_READ_DATABASE_URL ?? "",
          authToken: process.env.TURSO_PUBLIC_READ_AUTH_TOKEN ?? "",
        },
      },
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\\n`);
    return;
  }

  if (!args.catalogPath || !args.entitiesPath || !args.episodesPath) {
    throw new Error(
      "Uso: --mode=prepare|dry-run --catalog=<zip|dir> --entities=<zip|dir> --episodes=<zip|dir> [--report=<path>] [--plan=<path>]",
    );
  }

  if (args.checkpointPath || args.stagingManifestPath) {
    if (!args.checkpointPath || !args.stagingManifestPath || !args.workDir || !args.keepStagingDbs) {
      throw new Error("--checkpoint e --staging-manifest exigem --work-dir e --keep-staging juntos.");
    }
  }

  // Mode 1: strictly offline preparation (zero Turso secrets/connections, zero external HTTP).
  const prep = await prepareOfflineFourDbImport({
    catalogPath: args.catalogPath,
    entitiesPath: args.entitiesPath,
    episodesPath: args.episodesPath,
    workDir: args.workDir ?? undefined,
    keepStagingDbs: args.keepStagingDbs,
    strictExpectedCounts: !args.allowCustomCounts,
  });

  if (args.reportPath) {
    writeJsonFile(args.reportPath, prep);
  }

  if (args.checkpointPath && args.stagingManifestPath) {
    if (!prep.ok) {
      throw new Error("Checkpoint/staging não publicados porque a preparação offline não passou na validação.");
    }
    const workflowRunId = process.env.GITHUB_RUN_ID
      ? `github-actions-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`
      : undefined;
    const checkpoint = createCheckpoint(prep.sourceFingerprintSha256, workflowRunId);
    saveCheckpointAtomic(args.checkpointPath, checkpoint);
    const stagingManifest = await writeOfflineStagingManifest(
      prep,
      args.stagingManifestPath,
      args.checkpointPath,
    );
    process.stdout.write(`${JSON.stringify({
      persistedCheckpoint: resolve(args.checkpointPath),
      checkpointRunId: stagingManifest.checkpoint.runId,
      stagingManifest: resolve(args.stagingManifestPath),
      stagedDatabases: Object.keys(stagingManifest.databases),
    }, null, 2)}\n`);
  }

  if (args.mode === "PREPARE") {
    process.stdout.write(`${JSON.stringify({
      mode: prep.mode,
      ok: prep.ok,
      zeroTursoAccessConfirmed: prep.zeroTursoAccessConfirmed,
      zeroExternalRequestsConfirmed: prep.zeroExternalRequestsConfirmed,
      kitsuEpisodesRawAuditImported: prep.kitsuEpisodesRawAuditImported,
      sourceFingerprintSha256: prep.sourceFingerprintSha256,
      counts: prep.counts,
      expectedCountsCheck: prep.expectedCountsCheck,
      fts5: prep.staging.fts5,
      sqliteIntegrityChecks: prep.staging.sqliteIntegrityChecks,
      studioNameMerges: prep.deduplication.studioNameMerges.length,
      companyNameMerges: prep.deduplication.companyNameMerges.length,
      integrityErrors: prep.integrityErrors,
      reportPath: args.reportPath ? resolve(args.reportPath) : null,
    }, null, 2)}\n`);
    if (!prep.ok) process.exitCode = 1;
    return;
  }

  // Mode 2: Planning dry-run (zero Turso connections, zero remote SQL, zero backup).
  const assumedExistingRowsPerTable = readOptionalJson<Record<string, number>>(args.existingCountsPath) ?? undefined;
  const payloadEstimates = readOptionalJson<{ maxSerializedRowBytesByTable?: Record<string, number> }>(args.payloadEstimatesPath);
  const batchConfig = {
    batchSize: args.batchSize,
    maxStatementsPerBatch: args.maxStatementsPerBatch,
    maxParamsPerBatch: args.maxParamsPerBatch,
    maxPayloadBytesPerBatch: args.maxPayloadBytesPerBatch,
  };
  const exactBatchEstimate = await estimateOfflineStagingBatchCounts(prep, batchConfig);
  const plan = buildOfflineDryRunPlan(prep, {
    batchConfig,
    budgetLimits: {
      maxEstimatedOps: args.maxEstimatedOps,
      maxRowsRead: args.maxRowsRead,
      maxRowsWritten: args.maxRowsWritten,
      maxBatches: args.maxBatches,
      maxRetries: args.maxRetries,
    },
    assumedExistingRowsPerTable,
    maxSerializedRowBytesByTable: payloadEstimates?.maxSerializedRowBytesByTable,
    exactInsertBatchCountsByTable: exactBatchEstimate.insertBatchesByTable,
  });

  if (args.planPath) {
    writeJsonFile(args.planPath, plan);
  }

  process.stdout.write(`${JSON.stringify({
    mode: plan.mode,
    ok: plan.ok,
    disclaimer: plan.disclaimer,
    zeroTursoAccessConfirmed: plan.zeroTursoAccessConfirmed,
    zeroExternalRequestsConfirmed: plan.zeroExternalRequestsConfirmed,
    executionApprovalEligible: plan.executionApprovalEligible,
    missingExistingRowCountTables: plan.missingExistingRowCountTables,
    missingPayloadEstimateTables: plan.missingPayloadEstimateTables,
    oversizedPayloadEstimateTables: plan.oversizedPayloadEstimateTables,
    sourceFingerprintSha256: plan.sourceFingerprintSha256,
    totals: plan.totals,
    batchEstimate: plan.batchEstimate,
    missingExactBatchEstimateTables: plan.missingExactBatchEstimateTables,
    budgetLimits: plan.budgetLimits,
    budgetExceeded: plan.budgetExceeded,
    fts5Plan: plan.fts5Plan,
    backupAudit: plan.backupAudit,
    risksAndBlockers: plan.risksAndBlockers,
    reportPath: args.reportPath ? resolve(args.reportPath) : null,
    planPath: args.planPath ? resolve(args.planPath) : null,
  }, null, 2)}\n`);

  if (!plan.ok) process.exitCode = 1;
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});

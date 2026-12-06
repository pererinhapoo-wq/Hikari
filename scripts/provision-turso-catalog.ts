import {
  getTursoCatalogConfigStatus,
  pingTursoCatalog,
} from "../src/lib/turso-catalog";
import { getConfiguredCatalogReadSource, isTursoCatalogSyncEnabled } from "../src/lib/turso-catalog-config";
import {
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
} from "../src/lib/turso-schema.server";
import {
  getTursoCatalogDiagnostics,
  getTursoConservativeInitialSyncOptions,
  syncCatalogNeonToTurso,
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

async function runCheck(): Promise<void> {
  const status = getTursoCatalogConfigStatus();
  const readSource = getConfiguredCatalogReadSource();
  const syncEnabled = isTursoCatalogSyncEnabled();

  console.log(
    "[turso-catalog:check] config:",
    JSON.stringify({
      ...status,
      readSource,
      syncEnabled,
    }),
  );

  const ping = await pingTursoCatalog();
  console.log("[turso-catalog:check] ping:", JSON.stringify(ping));

  if (!ping.ok) {
    process.exitCode = 1;
    return;
  }

  const inspection = await inspectTursoCatalogSchema();
  console.log(
    "[turso-catalog:check] schema:",
    JSON.stringify({
      schemaValid: inspection.schemaValid,
      currentVersion: inspection.currentVersion,
      expectedVersion: inspection.expectedVersion,
      missingTables: inspection.missingTables,
      missingIndexesCount: inspection.missingIndexes.length,
      pendingMigrations: inspection.pendingMigrations,
      counts: inspection.counts,
    }),
  );
}

async function runApplySchema(confirmed: boolean): Promise<void> {
  const status = getTursoCatalogConfigStatus();
  if (!status.configured) {
    console.error(
      `[turso-catalog:apply-schema] Credenciais ausentes ou inválidas (${status.reason}). Defina TURSO_CATALOG_DATABASE_URL e TURSO_CATALOG_AUTH_TOKEN.`,
    );
    process.exitCode = 1;
    return;
  }

  const before = await inspectTursoCatalogSchema();
  console.log(
    "[turso-catalog:apply-schema] estado atual:",
    JSON.stringify({
      schemaValid: before.schemaValid,
      currentVersion: before.currentVersion,
      expectedVersion: before.expectedVersion,
      missingTables: before.missingTables,
      missingIndexesCount: before.missingIndexes.length,
      pendingMigrations: before.pendingMigrations,
    }),
  );

  if (!confirmed) {
    console.log(
      "[turso-catalog:apply-schema] DRY-RUN (nenhuma alteração aplicada). Passe --apply-schema --confirm para executar ensureTursoCatalogSchema().",
    );
    return;
  }

  const applied = await ensureTursoCatalogSchema();
  const after = await inspectTursoCatalogSchema();
  console.log(
    "[turso-catalog:apply-schema] concluído:",
    JSON.stringify({
      appliedVersions: applied.appliedVersions,
      currentVersion: applied.currentVersion,
      alreadyUpToDate: applied.alreadyUpToDate,
      schemaValid: after.schemaValid,
      missingTables: after.missingTables,
      missingIndexesCount: after.missingIndexes.length,
    }),
  );

  if (!after.schemaValid) {
    process.exitCode = 1;
  }
}

async function runSync(args: readonly string[], confirmed: boolean): Promise<void> {
  const diagnostics = await getTursoCatalogDiagnostics();
  console.log(
    "[turso-catalog:sync] diagnóstico:",
    JSON.stringify({
      ok: diagnostics.ok,
      syncEnabled: diagnostics.syncEnabled,
      readSource: diagnostics.readSource,
      tursoConfigured: diagnostics.tursoConfigured,
      tursoConnected: diagnostics.tursoConnected,
      schemaValid: diagnostics.schemaValid,
      redisLockAvailable: diagnostics.redisLockAvailable,
      tursoCounts: diagnostics.tursoCounts,
      errors: diagnostics.errors,
    }),
  );

  if (!confirmed) {
    console.log(
      "[turso-catalog:sync] DRY-RUN (nenhuma sincronização executada). Passe --sync --confirm com TURSO_CATALOG_SYNC_ENABLED=true para executar um lote seguro.",
    );
    return;
  }

  const batchSize = readIntFlag(args, "--batch-size=");
  const maxBatches = readIntFlag(args, "--max-batches=");
  const syncOptions = getTursoConservativeInitialSyncOptions({
    ...(batchSize ? { batchSize } : {}),
    ...(maxBatches ? { maxBatches } : {}),
    resetCursor: hasFlag(args, "--reset-cursor"),
    reconcileUpdates: hasFlag(args, "--reconcile-updates"),
    reconcileDeletes: hasFlag(args, "--reconcile-deletes"),
  });

  const result = await syncCatalogNeonToTurso(syncOptions);
  console.log("[turso-catalog:sync] resultado:", JSON.stringify(result));

  if (!result.ok) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const confirmed = hasFlag(args, "--confirm");

  if (hasFlag(args, "--apply-schema")) {
    await runApplySchema(confirmed);
    return;
  }

  if (hasFlag(args, "--sync")) {
    await runSync(args, confirmed);
    return;
  }

  await runCheck();
}

main().catch((err) => {
  console.error(
    "[turso-catalog] erro inesperado:",
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
});

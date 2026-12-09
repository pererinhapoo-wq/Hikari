import {
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
  verifyTursoCatalogSearchFts5Integrity,
} from "../src/lib/turso-schema.server";
import {
  readTursoStagingConfig,
  getTursoStagingConfigStatus,
  maskTursoHostname,
  validateTursoStagingExpectedHost,
  sanitizeTursoStagingErrorMessage,
  TURSO_STAGING_EXPECTED_HOST_ENV,
} from "../src/lib/turso-staging.server";
import { verifyTursoCatalogReadiness } from "../src/lib/turso-catalog-config";

function sanitizeLog(text: string, secrets: { url?: string; authToken?: string; expectedHost?: string }): string {
  const sanitizedObj = sanitizeTursoStagingErrorMessage(text, secrets);
  return sanitizedObj.errorMessage;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

async function main(): Promise<void> {
  console.log("=======================================================");
  console.log("[migrate-turso-staging-fts5] Migration v5: Turso Staging FTS5 Trigger Repair & Index Rebuild");
  console.log("=======================================================");

  const args = process.argv.slice(2);
  const confirmed = hasFlag(args, "--confirm");

  const env = process.env;
  const cfg = readTursoStagingConfig(env);
  const secrets = {
    url: cfg.url,
    authToken: cfg.authToken,
    expectedHost: env[TURSO_STAGING_EXPECTED_HOST_ENV]?.trim(),
  };

  const hostValidation = validateTursoStagingExpectedHost(
    cfg.url,
    env[TURSO_STAGING_EXPECTED_HOST_ENV],
    {
      forbiddenUrls: [
        env.TURSO_CATALOG_DATABASE_URL,
        env.TURSO_DATABASE_URL,
      ],
    },
  );

  if (!cfg.configured || !hostValidation.ok) {
    const errMsg = !cfg.configured
      ? `Staging config invalid (${cfg.reason}). Production fallback disabled.`
      : `Host verification rejected (${hostValidation.reason}): ${hostValidation.errorMessage ?? "mismatch"}`;
    console.error(sanitizeLog(`::error::${errMsg}`, secrets));
    process.exit(1);
  }

  const masked = cfg.maskedHostname ?? maskTursoHostname(cfg.url);
  console.log(sanitizeLog(`[migrate-turso-staging-fts5] Hostname mascarado: ${masked}`, secrets));

  const status = getTursoStagingConfigStatus(env);
  if (!status.configured) {
    console.error(sanitizeLog(`::error::Staging configuration error: reason=${status.reason}`, secrets));
    process.exit(1);
  }

  console.log("[migrate-turso-staging-fts5] Inspecionando schema ANTES da migration v5...");
  const beforeInspection = await inspectTursoCatalogSchema({
    connectionProfile: "staging",
    searchModeOverride: "fts5_hybrid",
  });

  console.log(
    sanitizeLog(
      JSON.stringify(
        {
          previousVersion: beforeInspection.currentVersion,
          expectedVersion: beforeInspection.expectedVersion,
          schemaValid: beforeInspection.schemaValid,
          appliedMigrations: beforeInspection.appliedMigrations,
          pendingMigrations: beforeInspection.pendingMigrations,
          missingTriggers: beforeInspection.missingTriggers,
          invalidTriggers: beforeInspection.invalidTriggers,
        },
        null,
        2,
      ),
      secrets,
    ),
  );

  if (!confirmed) {
    console.log(
      "[migrate-turso-staging-fts5] DRY-RUN (nenhuma alteração aplicada). Passe --confirm para aplicar a migration v5.",
    );
    return;
  }

  console.log("[migrate-turso-staging-fts5] Executando ensureTursoCatalogSchema({ connectionProfile: 'staging', maxVersion: 5 })...");
  const ensureResult = await ensureTursoCatalogSchema({
    connectionProfile: "staging",
    maxVersion: 5,
  });

  console.log(
    sanitizeLog(
      `[migrate-turso-staging-fts5] Resultado da aplicação: ${JSON.stringify(ensureResult, null, 2)}`,
      secrets,
    ),
  );

  console.log("[migrate-turso-staging-fts5] Executando inspeção e validação de integridade pós-migration...");
  const afterInspection = await inspectTursoCatalogSchema({
    connectionProfile: "staging",
    searchModeOverride: "fts5_hybrid",
  });

  const integrity = await verifyTursoCatalogSearchFts5Integrity({
    connectionProfile: "staging",
  });

  const ftsReadiness = await verifyTursoCatalogReadiness({
    connectionProfile: "staging",
    searchModeOverride: "fts5_hybrid",
    bypassCache: true,
  });

  const report = {
    migratedAt: new Date().toISOString(),
    connectionProfile: "staging",
    maskedHostname: masked,
    previousVersion: beforeInspection.currentVersion,
    appliedVersion: afterInspection.currentVersion,
    ensureResult,
    schemaValid: afterInspection.schemaValid,
    appliedMigrations: afterInspection.appliedMigrations,
    existingTriggers: afterInspection.existingTriggers,
    missingTriggers: afterInspection.missingTriggers,
    invalidTriggers: afterInspection.invalidTriggers,
    integrity,
    ftsReadinessReady: ftsReadiness.ready,
    ftsErrorCode: ftsReadiness.errorCode ?? null,
  };

  console.log("=======================================================");
  console.log("[migrate-turso-staging-fts5] RELATÓRIO FINAL DE MIGRAÇÃO V5 STAGING");
  console.log("=======================================================");
  console.log(sanitizeLog(JSON.stringify(report, null, 2), secrets));
  console.log("=======================================================");

  if (!afterInspection.schemaValid || !integrity.ok || !ftsReadiness.ready) {
    console.error(sanitizeLog("::error::Validação pós-migration falhou: schema, triggers FTS5 ou integridade inválidos.", secrets));
    process.exit(1);
  }

  console.log("[migrate-turso-staging-fts5] Migration v5 aplicada e validada com sucesso no Turso Staging!");
}

main().catch((err) => {
  const env = process.env;
  const cfg = readTursoStagingConfig(env);
  const secrets = {
    url: cfg.url,
    authToken: cfg.authToken,
    expectedHost: env[TURSO_STAGING_EXPECTED_HOST_ENV]?.trim(),
  };
  const msg = err instanceof Error ? err.message : String(err);
  console.error(sanitizeLog(`[migrate-turso-staging-fts5] Erro fatal: ${msg}`, secrets));
  process.exit(1);
});

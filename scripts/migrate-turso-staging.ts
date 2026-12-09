import {
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
} from "../src/lib/turso-schema.server";
import {
  getTursoStagingConfigStatus,
  maskTursoHostname,
  sanitizeTursoStagingErrorMessage,
} from "../src/lib/turso-staging.server";
import { verifyTursoCatalogReadiness } from "../src/lib/turso-catalog-config";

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

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

async function main(): Promise<void> {
  console.log("=======================================================");
  console.log("[migrate-turso-staging] Iniciando Migração e Preparação STAGING (FTS5 v4)");
  console.log("=======================================================");

  const args = process.argv.slice(2);
  const confirmed = hasFlag(args, "--confirm");

  const urlEnv = process.env.TURSO_DATABASE_URL_STAGING?.trim() ?? "";
  const tokenEnv = process.env.TURSO_AUTH_TOKEN_STAGING?.trim() ?? "";

  if (!urlEnv || !tokenEnv) {
    console.error(
      "::error::TURSO_DATABASE_URL_STAGING and/or TURSO_AUTH_TOKEN_STAGING GitHub secrets are missing.",
    );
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
      `::error::Hostname fornecido (${maskTursoHostname(urlEnv)}) não corresponde a um banco de staging conhecido. Abortado por segurança.`,
    );
    process.exit(1);
  }

  const masked = maskTursoHostname(urlEnv);
  console.log(`[migrate-turso-staging] Hostname mascarado: ${masked}`);

  const status = getTursoStagingConfigStatus();
  console.log(
    "[migrate-turso-staging] Config status:",
    JSON.stringify({
      configured: status.configured,
      connectionProfile: status.connectionProfile,
      reason: status.reason,
      maskedHostname: status.maskedHostname,
    }),
  );

  if (!status.configured) {
    console.error(`::error::Staging configuration error: reason=${status.reason}`);
    process.exit(1);
  }

  const beforeInspection = await inspectTursoCatalogSchema({
    connectionProfile: "staging",
    searchModeOverride: "legacy",
  });

  console.log(
    "[migrate-turso-staging] Estado antes das migrations:",
    JSON.stringify({
      currentVersion: beforeInspection.currentVersion,
      expectedVersion: beforeInspection.expectedVersion,
      schemaValid: beforeInspection.schemaValid,
      appliedMigrations: beforeInspection.appliedMigrations,
      missingTables: beforeInspection.missingTables,
    }, null, 2),
  );

  if (!confirmed) {
    console.log(
      "[migrate-turso-staging] DRY-RUN (nenhuma alteração aplicada). Passe --confirm para executar ensureTursoCatalogSchema() e aplicar v1 -> v4.",
    );
    return;
  }

  console.log("[migrate-turso-staging] Executando ensureTursoCatalogSchema() (aplicando v1, v2, v3, 0004 FTS5)...");
  const ensureResult = await ensureTursoCatalogSchema({
    connectionProfile: "staging",
    maxVersion: 4,
  });

  console.log(
    "[migrate-turso-staging] Resultado da aplicação:",
    JSON.stringify(ensureResult, null, 2),
  );

  console.log("[migrate-turso-staging] Executando inspeção pós-migração...");
  const afterInspection = await inspectTursoCatalogSchema({
    connectionProfile: "staging",
    searchModeOverride: "fts5_hybrid",
  });

  const legacyReadiness = await verifyTursoCatalogReadiness({
    connectionProfile: "staging",
    searchModeOverride: "legacy",
    bypassCache: true,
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
    ensureResult,
    currentVersion: afterInspection.currentVersion,
    expectedVersion: afterInspection.expectedVersion,
    schemaValid: afterInspection.schemaValid,
    appliedMigrations: afterInspection.appliedMigrations,
    existingTables: afterInspection.existingTables,
    missingTables: afterInspection.missingTables,
    existingIndexesCount: afterInspection.existingIndexes.length,
    missingIndexesCount: afterInspection.missingIndexes.length,
    existingTriggers: afterInspection.existingTriggers,
    missingSearchTables: afterInspection.missingSearchTables,
    missingTriggers: afterInspection.missingTriggers,
    counts: afterInspection.counts,
    legacyReadinessReady: legacyReadiness.ready,
    legacyErrorCode: legacyReadiness.errorCode ?? null,
    ftsReadinessReady: ftsReadiness.ready,
    ftsErrorCode: ftsReadiness.errorCode ?? null,
  };

  console.log("=======================================================");
  console.log("[migrate-turso-staging] RELATÓRIO FINAL DE MIGRAÇÃO STAGING");
  console.log("=======================================================");
  console.log(sanitizeLog(JSON.stringify(report, null, 2)));
  console.log("=======================================================");
  console.log("[migrate-turso-staging] Migrações e FTS5 aplicadas com sucesso. Nenhuma escrita remota em produção realizada.");

  if (!afterInspection.schemaValid || !ftsReadiness.ready) {
    console.error("::error::Pós-validação falhou: schema ou readiness FTS5 não estão íntegros.");
    process.exit(1);
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("[migrate-turso-staging] Erro fatal:", sanitizeLog(msg));
  process.exit(1);
});

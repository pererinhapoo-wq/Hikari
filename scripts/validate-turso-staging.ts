import {
  getTursoStagingConfigStatus,
  pingTursoStaging,
  maskTursoHostname,
  sanitizeTursoStagingErrorMessage,
  validateTursoStagingExpectedHost,
} from "../src/lib/turso-staging.server";
import { inspectTursoCatalogSchema } from "../src/lib/turso-schema.server";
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

async function main(): Promise<void> {
  console.log("=======================================================");
  console.log("[turso-staging-validator] Iniciando Diagnóstico STAGING");
  console.log("=======================================================");

  const urlEnv = process.env.TURSO_DATABASE_URL_STAGING?.trim() ?? "";
  const tokenEnv = process.env.TURSO_AUTH_TOKEN_STAGING?.trim() ?? "";

  if (!urlEnv || !tokenEnv) {
    console.error(
      "::error::TURSO_DATABASE_URL_STAGING and/or TURSO_AUTH_TOKEN_STAGING GitHub secrets are missing.",
    );
    process.exit(1);
  }

  const expectedHostEnv = process.env.TURSO_STAGING_EXPECTED_HOST?.trim() ?? "";
  if (expectedHostEnv) {
    const hostCheck = validateTursoStagingExpectedHost(urlEnv, expectedHostEnv, {
      forbiddenUrls: [
        process.env.TURSO_CATALOG_DATABASE_URL,
        process.env.TURSO_DATABASE_URL,
      ],
    });
    if (!hostCheck.ok) {
      console.error(
        `::error::Staging host verification failed (${hostCheck.reason}): ${hostCheck.errorMessage ?? "mismatch"}`,
      );
      process.exit(1);
    }
  } else {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(urlEnv);
    } catch {
      console.error("::error::TURSO_DATABASE_URL_STAGING is not a valid URL.");
      process.exit(1);
    }
    const hostname = parsedUrl.hostname.toLowerCase();
    if (/(^|[.-])prod(?:uction)?([.-]|$)/i.test(hostname)) {
      console.error(
        `::error::Hostname fornecido (${maskTursoHostname(urlEnv)}) contém marcador de produção. Abortado por segurança.`,
      );
      process.exit(1);
    }
    if (!hostname.includes("hikari-staging")) {
      console.error(
        `::error::Hostname fornecido (${maskTursoHostname(urlEnv)}) não corresponde ao banco hikari-staging e TURSO_STAGING_EXPECTED_HOST não foi definido. Abortado por segurança.`,
      );
      process.exit(1);
    }
  }

  const masked = maskTursoHostname(urlEnv);
  console.log(`[turso-staging-validator] Hostname mascarado: ${masked}`);
  console.log("[turso-staging-validator] Verificando status da configuração...");

  const status = getTursoStagingConfigStatus();
  console.log(
    "[turso-staging-validator] Config status:",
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

  console.log("[turso-staging-validator] Executando ping e SELECT 1...");
  const ping = await pingTursoStaging({ connectionProfile: "staging" });
  console.log("[turso-staging-validator] Ping result:", JSON.stringify(ping));

  if (!ping.ok || ping.selectResult !== 1) {
    console.error(`::error::SELECT 1 failed or invalid result: ${ping.errorMessage ?? "unknown"}`);
    process.exit(1);
  }

  console.log("[turso-staging-validator] Conexão STAGING e SELECT 1 aprovados com sucesso!");

  console.log("[turso-staging-validator] Executando inspeção de schema (somente leitura)...");
  const schema = await inspectTursoCatalogSchema({
    connectionProfile: "staging",
    searchModeOverride: "legacy",
  });

  console.log("[turso-staging-validator] Readiness LEGACY...");
  const readiness = await verifyTursoCatalogReadiness({
    connectionProfile: "staging",
    searchModeOverride: "legacy",
    bypassCache: true,
  });

  const report = {
    validatedAt: new Date().toISOString(),
    connectionProfile: "staging",
    maskedHostname: masked,
    selectOneOk: ping.ok,
    schemaVersion: schema.currentVersion,
    expectedVersion: schema.expectedVersion,
    schemaValid: schema.schemaValid,
    counts: schema.counts,
    tablesFound: schema.existingTables,
    indexesCount: schema.existingIndexes.length,
    triggersCount: schema.existingTriggers.length,
    missingSearchTables: schema.missingSearchTables,
    missingTriggers: schema.missingTriggers,
    appliedMigrations: schema.appliedMigrations.map((m) => ({
      version: m.version,
      name: m.name,
      appliedAt: m.appliedAt,
    })),
    readinessReady: readiness.ready,
    readinessErrorCode: readiness.errorCode ?? null,
  };

  console.log("=======================================================");
  console.log("[turso-staging-validator] RELATÓRIO DE DIAGNÓSTICO STAGING");
  console.log("=======================================================");
  console.log(sanitizeLog(JSON.stringify(report, null, 2)));
  console.log("=======================================================");
  console.log("[turso-staging-validator] Nenhuma operação de escrita, migration ou backfill foi executada.");
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("[turso-staging-validator] Erro fatal:", sanitizeLog(msg));
  process.exit(1);
});

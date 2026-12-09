import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Client } from "@libsql/client/web";
import {
  verifyTursoCatalogReadiness,
  type TursoCatalogReadinessResult,
} from "../src/lib/turso-catalog-config";
import {
  inspectTursoCatalogSchema,
  type TursoSchemaInspectionResult,
} from "../src/lib/turso-schema.server";
import {
  TURSO_STAGING_EXPECTED_HOST_ENV,
  getTursoStagingConfigStatus,
  maskTursoHostname,
  pingTursoStaging,
  readTursoStagingConfig,
  sanitizeTursoStagingErrorMessage,
  validateTursoStagingExpectedHost,
  type TursoStagingEnvInput,
  type TursoStagingHostValidationResult,
} from "../src/lib/turso-staging.server";

export type TursoStagingDiagnosticOutcome =
  | "success"
  | "config_invalid"
  | "connection_failed"
  | "schema_invalid";

export interface TursoStagingDiagnosticOptions {
  envOverride?: TursoStagingEnvInput;
  clientOverride?: Client | null;
  timeoutMs?: number;
  logger?: {
    log?: (msg: string) => void;
    error?: (msg: string) => void;
  };
}

export interface TursoStagingDiagnosticReport {
  ok: boolean;
  outcome: TursoStagingDiagnosticOutcome;
  validatedAt: string;
  connectionProfile: "staging";
  maskedHostname: string | null;
  hostValidation: TursoStagingHostValidationResult;
  selectOneOk: boolean;
  schemaVersion?: number;
  expectedVersion?: number;
  schemaValid?: boolean;
  counts?: TursoSchemaInspectionResult["counts"];
  tablesFound?: string[];
  indexesCount?: number;
  triggersCount?: number;
  missingSearchTables?: string[];
  invalidSearchTables?: string[];
  missingTriggers?: string[];
  invalidTriggers?: string[];
  appliedMigrations?: Array<{ version: number; name: string; appliedAt: string }>;
  readinessReady?: boolean;
  readinessErrorCode?: string | null;
  errorMessage?: string;
}

function sanitizeText(
  text: unknown,
  env: TursoStagingEnvInput,
): string {
  const secrets = {
    url: env.TURSO_DATABASE_URL_STAGING?.trim(),
    authToken: env.TURSO_AUTH_TOKEN_STAGING?.trim(),
    expectedHost: env[TURSO_STAGING_EXPECTED_HOST_ENV]?.trim(),
  };
  return sanitizeTursoStagingErrorMessage(text, secrets).errorMessage;
}

export async function runTursoStagingDiagnostic(
  options?: TursoStagingDiagnosticOptions,
): Promise<TursoStagingDiagnosticReport> {
  const env: TursoStagingEnvInput =
    options?.envOverride ??
    (typeof process !== "undefined" ? (process.env as TursoStagingEnvInput) : {});

  const log = (msg: string) => {
    const clean = sanitizeText(msg, env);
    if (options?.logger?.log) options.logger.log(clean);
    else console.log(clean);
  };
  const logErr = (msg: string) => {
    const clean = sanitizeText(msg, env);
    if (options?.logger?.error) options.logger.error(clean);
    else console.error(clean);
  };

  log("=======================================================");
  log("[turso-staging-validator] Iniciando Diagnóstico STAGING");
  log("=======================================================");

  const urlEnv = env.TURSO_DATABASE_URL_STAGING?.trim() ?? "";
  const tokenEnv = env.TURSO_AUTH_TOKEN_STAGING?.trim() ?? "";
  const expectedHostEnv = env[TURSO_STAGING_EXPECTED_HOST_ENV]?.trim() ?? "";

  const hostValidation = validateTursoStagingExpectedHost(
    urlEnv,
    expectedHostEnv,
    {
      forbiddenUrls: [
        env.TURSO_CATALOG_DATABASE_URL,
        env.TURSO_DATABASE_URL,
      ],
    },
  );
  const cfg = readTursoStagingConfig(env);
  const status = getTursoStagingConfigStatus(env);
  const masked = maskTursoHostname(urlEnv);

  if (!urlEnv || !tokenEnv || !cfg.configured || !status.configured || !hostValidation.ok) {
    const message =
      !urlEnv || !tokenEnv
        ? "::error::TURSO_DATABASE_URL_STAGING and/or TURSO_AUTH_TOKEN_STAGING are missing."
        : !hostValidation.ok
          ? `::error::Staging host verification failed (${hostValidation.reason}): ${hostValidation.errorMessage ?? "mismatch"}`
          : `::error::Staging configuration error: reason=${status.reason}`;
    const safeMsg = sanitizeText(message, env);
    logErr(safeMsg);
    return {
      ok: false,
      outcome: "config_invalid",
      validatedAt: new Date().toISOString(),
      connectionProfile: "staging",
      maskedHostname: masked,
      hostValidation,
      selectOneOk: false,
      errorMessage: safeMsg,
    };
  }

  log(`[turso-staging-validator] Hostname mascarado: ${masked ?? "unknown"}`);
  log("[turso-staging-validator] Config status:");
  log(
    JSON.stringify({
      configured: status.configured,
      connectionProfile: status.connectionProfile,
      reason: status.reason,
      maskedHostname: status.maskedHostname,
      expectedHostVerified: hostValidation.ok,
    }),
  );

  log("[turso-staging-validator] Executando ping e SELECT 1...");
  const ping = await pingTursoStaging({
    connectionProfile: "staging",
    envOverride: env,
    clientOverride: options?.clientOverride,
    timeoutMs: options?.timeoutMs,
  });
  log(`[turso-staging-validator] Ping result: ${JSON.stringify(ping)}`);

  if (!ping.ok || ping.selectResult !== 1) {
    const safeMsg = sanitizeText(
      `::error::SELECT 1 failed or invalid result: ${ping.errorMessage ?? "unknown"}`,
      env,
    );
    logErr(safeMsg);
    return {
      ok: false,
      outcome: "connection_failed",
      validatedAt: new Date().toISOString(),
      connectionProfile: "staging",
      maskedHostname: masked,
      hostValidation,
      selectOneOk: false,
      errorMessage: safeMsg,
    };
  }

  log("[turso-staging-validator] Conexão STAGING e SELECT 1 aprovados com sucesso!");
  log("[turso-staging-validator] Executando inspeção de schema (somente leitura)...");

  const schema: TursoSchemaInspectionResult = await inspectTursoCatalogSchema({
    connectionProfile: "staging",
    searchModeOverride: "legacy",
    envOverride: env,
    clientOverride: options?.clientOverride,
    timeoutMs: options?.timeoutMs,
  });

  log("[turso-staging-validator] Readiness LEGACY...");
  const readiness: TursoCatalogReadinessResult =
    await verifyTursoCatalogReadiness({
      connectionProfile: "staging",
      searchModeOverride: "legacy",
      envOverride: env,
      clientOverride: options?.clientOverride,
      timeoutMs: options?.timeoutMs,
      bypassCache: true,
    });

  const outcome: TursoStagingDiagnosticOutcome =
    schema.schemaValid && readiness.ready ? "success" : "schema_invalid";

  const report: TursoStagingDiagnosticReport = {
    ok: outcome === "success",
    outcome,
    validatedAt: new Date().toISOString(),
    connectionProfile: "staging",
    maskedHostname: masked,
    hostValidation,
    selectOneOk: ping.ok,
    schemaVersion: schema.currentVersion,
    expectedVersion: schema.expectedVersion,
    schemaValid: schema.schemaValid,
    counts: schema.counts,
    tablesFound: schema.existingTables,
    indexesCount: schema.existingIndexes.length,
    triggersCount: schema.existingTriggers.length,
    missingSearchTables: schema.missingSearchTables,
    invalidSearchTables: schema.invalidSearchTables ?? [],
    missingTriggers: schema.missingTriggers,
    invalidTriggers: schema.invalidTriggers ?? [],
    appliedMigrations: schema.appliedMigrations.map((m) => ({
      version: m.version,
      name: m.name,
      appliedAt: m.appliedAt,
    })),
    readinessReady: readiness.ready,
    readinessErrorCode: readiness.errorCode ?? null,
    ...(outcome !== "success"
      ? {
          errorMessage: sanitizeText(
            readiness.errorMessage ?? "Staging LEGACY schema is not ready",
            env,
          ),
        }
      : {}),
  };

  log("=======================================================");
  log("[turso-staging-validator] RELATÓRIO DE DIAGNÓSTICO STAGING");
  log("=======================================================");
  log(JSON.stringify(report, null, 2));
  log("=======================================================");
  log(
    "[turso-staging-validator] Nenhuma operação de escrita, migration ou backfill foi executada.",
  );

  return report;
}

async function main(): Promise<void> {
  const report = await runTursoStagingDiagnostic();
  if (!report.ok) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main().catch((err) => {
    const env =
      typeof process !== "undefined" ? (process.env as TursoStagingEnvInput) : {};
    console.error(
      "[turso-staging-validator] Erro fatal:",
      sanitizeText(err, env),
    );
    process.exitCode = 1;
  });
}

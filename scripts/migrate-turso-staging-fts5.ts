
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

const REQUIRED_PREVIOUS_VERSION = 4;
const REQUIRED_TARGET_VERSION = 5;

function sanitizeLog(
  text: string,
  secrets: {
    url?: string;
    authToken?: string;
    expectedHost?: string;
  },
): string {
  return sanitizeTursoStagingErrorMessage(text, secrets).errorMessage;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function logError(
  message: string,
  secrets: {
    url?: string;
    authToken?: string;
    expectedHost?: string;
  },
): never {
  console.error(sanitizeLog(`::error::${message}`, secrets));
  process.exit(1);
}

async function main(): Promise<void> {
  console.log("=======================================================");
  console.log(
    "[migrate-turso-staging-fts5] Migration v5: FTS5 Trigger Repair",
  );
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

  // Nunca permite fallback para o banco de produção.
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

  if (!cfg.configured) {
    logError(
      `Configuração staging inválida (${cfg.reason}). Fallback de produção desabilitado.`,
      secrets,
    );
  }

  if (!hostValidation.ok) {
    logError(
      `Validação do hostname rejeitada (${hostValidation.reason}): ${
        hostValidation.errorMessage ?? "mismatch"
      }`,
      secrets,
    );
  }

  const status = getTursoStagingConfigStatus(env);

  if (!status.configured) {
    logError(
      `Configuração staging inválida: reason=${status.reason}`,
      secrets,
    );
  }

  const masked =
    cfg.maskedHostname ?? maskTursoHostname(cfg.url);

  console.log(
    sanitizeLog(
      `[migrate-turso-staging-fts5] Hostname: ${masked}`,
      secrets,
    ),
  );

  // Inspeção inicial: somente leitura.
  console.log(
    "[migrate-turso-staging-fts5] Inspecionando schema antes da migration...",
  );

  const beforeInspection = await inspectTursoCatalogSchema({
    connectionProfile: "staging",
    searchModeOverride: "fts5_hybrid",
  });

  const beforeReport = {
    previousVersion: beforeInspection.currentVersion,
    expectedVersion: beforeInspection.expectedVersion,
    schemaValid: beforeInspection.schemaValid,
    appliedMigrations: beforeInspection.appliedMigrations,
    pendingMigrations: beforeInspection.pendingMigrations,
    missingTriggers: beforeInspection.missingTriggers,
    invalidTriggers: beforeInspection.invalidTriggers,
  };

  console.log(
    sanitizeLog(
      JSON.stringify(beforeReport, null, 2),
      secrets,
    ),
  );

  // Não permite que ensureTursoCatalogSchema aplique v1-v4
  // inadvertidamente ou tente reaplicar uma v5 já registrada.
  if (beforeInspection.currentVersion !== REQUIRED_PREVIOUS_VERSION) {
    logError(
      [
        "Pré-condição da migration não atendida.",
        `Versão encontrada: ${beforeInspection.currentVersion}.`,
        `Versão exigida: ${REQUIRED_PREVIOUS_VERSION}.`,
        "Nenhuma migration foi executada.",
        "Se a versão 5 já estiver registrada, não tente reaplicar a v5.",
        "Inspecione o estado atual antes de criar uma nova migration de reparo.",
      ].join(" "),
      secrets,
    );
  }

  if (!confirmed) {
    console.log(
      "[migrate-turso-staging-fts5] DRY-RUN concluído. Nenhuma alteração foi aplicada.",
    );
    console.log(
      "[migrate-turso-staging-fts5] Use --confirm somente após revisar o relatório.",
    );
    return;
  }

  console.log(
    "[migrate-turso-staging-fts5] Pré-condição confirmada: staging na versão 4.",
  );

  console.log(
    "[migrate-turso-staging-fts5] Aplicando exclusivamente até a versão 5...",
  );

  // Não há retry automático.
  // Em caso de timeout, a operação remota pode ainda ter sido concluída.
  const ensureResult = await ensureTursoCatalogSchema({
    connectionProfile: "staging",
    maxVersion: REQUIRED_TARGET_VERSION,
  });

  console.log(
    sanitizeLog(
      `[migrate-turso-staging-fts5] Resultado: ${JSON.stringify(
        ensureResult,
        null,
        2,
      )}`,
      secrets,
    ),
  );

  console.log(
    "[migrate-turso-staging-fts5] Inspecionando schema após migration...",
  );

  const afterInspection = await inspectTursoCatalogSchema({
    connectionProfile: "staging",
    searchModeOverride: "fts5_hybrid",
  });

  // A versão 5 precisa estar registrada efetivamente.
  if (afterInspection.currentVersion !== REQUIRED_TARGET_VERSION) {
    logError(
      [
        "A migration não chegou à versão esperada.",
        `Versão encontrada: ${afterInspection.currentVersion}.`,
        `Versão esperada: ${REQUIRED_TARGET_VERSION}.`,
        "Não execute novamente sem inspecionar o estado remoto.",
      ].join(" "),
      secrets,
    );
  }

  console.log(
    "[migrate-turso-staging-fts5] Verificando integridade do índice FTS5...",
  );

  const integrity = await verifyTursoCatalogSearchFts5Integrity({
    connectionProfile: "staging",
  });

  console.log(
    "[migrate-turso-staging-fts5] Verificando readiness sem cache...",
  );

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
    expectedVersion: REQUIRED_TARGET_VERSION,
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
  console.log(
    "[migrate-turso-staging-fts5] RELATÓRIO FINAL",
  );
  console.log("=======================================================");

  console.log(
    sanitizeLog(
      JSON.stringify(report, null, 2),
      secrets,
    ),
  );

  console.log("=======================================================");

  if (
    !afterInspection.schemaValid ||
    !integrity.ok ||
    !ftsReadiness.ready
  ) {
    logError(
      "Validação pós-migration falhou: schema, triggers, integridade ou readiness inválidos. Não repita a migration automaticamente.",
      secrets,
    );
  }

  console.log(
    "[migrate-turso-staging-fts5] Migration v5 aplicada e validada no staging.",
  );

  console.log(
    "[migrate-turso-staging-fts5] Observação: este script não executa testes de paridade dos resultados de busca.",
  );
}

main().catch((err) => {
  const env = process.env;
  const cfg = readTursoStagingConfig(env);

  const secrets = {
    url: cfg.url,
    authToken: cfg.authToken,
    expectedHost: env[TURSO_STAGING_EXPECTED_HOST_ENV]?.trim(),
  };

  const msg =
    err instanceof Error ? err.message : String(err);

  console.error(
    sanitizeLog(
      `[migrate-turso-staging-fts5] Erro fatal: ${msg}`,
      secrets,
    ),
  );

  console.error(
    "[migrate-turso-staging-fts5] Se ocorreu timeout, inspecione a versão e o schema remoto antes de tentar novamente.",
  );

  process.exit(1);
});

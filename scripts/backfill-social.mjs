#!/usr/bin/env node

/**
 * Hikari Principal — Script de Backfill Seguro e Idempotente (CORE -> SOCIAL).
 *
 * REGRAS DE SEGURANÇA DESTA ETAPA:
 * - Modo exclusivo de operação: DRY-RUN (nenhuma escrita no CORE nem no SOCIAL).
 * - Execução real permanentemente bloqueada por barreira operacional de cutover.
 * - Sessões SQL abertas explicitamente em modo READ ONLY.
 * - Proteção contra ressurreição: ausência de registro no SOCIAL ou ausência de
 *   evento na outbox NÃO é tratada como prova de que nunca houve unfollow.
 * - Fronteira temporal em memória desabilitada: parâmetros fornecidos pelo
 *   chamador (`coverageVerified`, `coverageStartAt`, `clockSkewMs`) NÃO são
 *   aceitos como prova de cobertura histórica.
 * - Enquanto não existir uma fonte autoritativa e persistida no banco comprovando
 *   cobertura histórica contínua da outbox desde a origem do CORE, nenhum
 *   registro ausente no SOCIAL pode receber `safe_to_insert` (mantido
 *   inalcançável por política explícita nesta etapa).
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const DEFAULT_BATCH_SIZE = 100;
export const MAX_BATCH_SIZE = 1000;

/**
 * Bloqueio formal permanente de cutover para esta etapa operacional.
 * Não existe caminho de escrita implementado neste arquivo.
 */
export const CUTOVER_WRITE_LOCK = Object.freeze({
  locked: true,
  stage: "pre-cutover-audit",
  reason:
    "Execução de escrita permanentemente bloqueada nesta etapa operacional (somente Dry-Run READ-ONLY permitido).",
});

/**
 * Política explícita de cobertura histórica da outbox.
 * Não aceita flags em memória fornecidas pelo chamador.
 */
export const AUTHORITATIVE_OUTBOX_COVERAGE = Object.freeze({
  available: false,
  reason:
    "Schema atual do SOCIAL não possui fonte autoritativa persistida comprovando cobertura histórica completa da outbox sem lacunas.",
  requiredEvidence: Object.freeze([
    "Tabela/metadado autoritativo persistido no SOCIAL registrando o marco de ativação obrigatória da outbox.",
    "Comprovação auditável de encerramento de mutações diretas em user_follow no CORE.",
    "Verificação contínua de integridade da outbox sem lacunas até o instante da execução.",
  ]),
});

export const BACKFILL_CLASSIFICATIONS = Object.freeze([
  "safe_to_insert",
  "already_present",
  "blocked_possible_unfollow",
  "blocked_conflict",
  "invalid_source_record",
]);

export class BackfillSecurityError extends Error {
  constructor(message) {
    super(message);
    this.name = "BackfillSecurityError";
  }
}

export class BackfillConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "BackfillConfigurationError";
  }
}

export class BackfillInfrastructureError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "BackfillInfrastructureError";
  }
}

/**
 * Sanitiza mensagens de erro/log para impedir exposição de credenciais,
 * senhas, tokens ou connection strings completas.
 */
export function sanitizeErrorMessage(raw, secretStrings = []) {
  if (!raw) return "Erro desconhecido";
  let message =
    typeof raw === "string"
      ? raw
      : raw instanceof Error
        ? raw.message || String(raw)
        : String(raw);

  for (const secret of secretStrings) {
    if (typeof secret === "string" && secret.trim().length > 0) {
      message = message.split(secret).join("[REDACTED_URL]");
      message = message.split(secret.trim()).join("[REDACTED_URL]");
    }
  }

  message = message
    .replace(/(postgres(?:ql)?:\/\/)[^@\s/]+@/gi, "$1***@")
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+(@)/gi, "$1***$2")
    .replace(/(Bearer\s+)[a-zA-Z0-9_\-.]+/gi, "$1***")
    .replace(/(password\s*=\s*)[^\s;&]+/gi, "$1***")
    .replace(/(token\s*=\s*)[^\s;&]+/gi, "$1***");

  return message.slice(0, 500);
}

function parseTimestampMs(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function normalizeConnectionIdentity(rawUrl, label) {
  if (typeof rawUrl !== "string") {
    throw new BackfillConfigurationError(
      `BLOQUEIO: ${label} ausente ou inválida (esperado string não vazia).`,
    );
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new BackfillConfigurationError(
      `BLOQUEIO: ${label} está vazia ou contém apenas espaços.`,
    );
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BackfillConfigurationError(
      `BLOQUEIO: ${label} não é uma URL PostgreSQL válida.`,
    );
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new BackfillConfigurationError(
      `BLOQUEIO: ${label} deve usar protocolo postgres:// ou postgresql://.`,
    );
  }

  const host = parsed.hostname.toLowerCase();
  const port = parsed.port || "5432";
  const dbName = parsed.pathname.replace(/^\/+/, "") || "postgres";
  const endpointOption = parsed.searchParams.get("options") || "";

  return {
    trimmed,
    host,
    port,
    dbName,
    targetSignature: `${host}:${port}/${dbName}?options=${endpointOption}`,
  };
}

/**
 * Valida que DATABASE_URL (CORE) e DATABASE_URL_SOCIAL (SOCIAL) são válidas,
 * independentes e não apontam para o mesmo destino.
 */
export function validateDatabaseConnections({ coreUrl, socialUrl }) {
  const core = normalizeConnectionIdentity(coreUrl, "DATABASE_URL (CORE)");
  const social = normalizeConnectionIdentity(
    socialUrl,
    "DATABASE_URL_SOCIAL (SOCIAL)",
  );

  if (core.trimmed === social.trimmed) {
    throw new BackfillConfigurationError(
      "BLOQUEIO DE ISOLAMENTO: DATABASE_URL (CORE) e DATABASE_URL_SOCIAL (SOCIAL) não podem ser idênticas.",
    );
  }

  if (core.targetSignature === social.targetSignature) {
    throw new BackfillConfigurationError(
      "BLOQUEIO DE ISOLAMENTO: CORE e SOCIAL apontam para o mesmo host, porta e banco de dados.",
    );
  }

  return { coreUrl: core.trimmed, socialUrl: social.trimmed, core, social };
}

/**
 * Valida exclusivamente a barreira operacional e combinações de flags/env.
 * Impede escrita mesmo quando ambas as flags de autorização estão presentes.
 */
export function validateOperationalBarrier({
  execute = undefined,
  cliDryRun = false,
  env = process.env,
} = {}) {
  if (execute !== undefined && typeof execute !== "boolean") {
    throw new BackfillSecurityError(
      `BLOQUEIO DE SEGURANÇA: o parâmetro 'execute' aceita exclusivamente boolean (recebido: ${typeof execute}).`,
    );
  }

  if (typeof cliDryRun !== "boolean") {
    throw new BackfillSecurityError(
      "BLOQUEIO DE SEGURANÇA: flag 'cliDryRun' inválida.",
    );
  }

  const rawEnvExecute = env?.SOCIAL_BACKFILL_EXECUTE;
  let envExecute;
  if (rawEnvExecute !== undefined) {
    if (typeof rawEnvExecute !== "string") {
      throw new BackfillSecurityError(
        "BLOQUEIO DE SEGURANÇA: SOCIAL_BACKFILL_EXECUTE deve ser string 'true' ou 'false'.",
      );
    }
    if (rawEnvExecute === "true") {
      envExecute = true;
    } else if (rawEnvExecute === "false") {
      envExecute = false;
    } else {
      throw new BackfillSecurityError(
        "BLOQUEIO DE SEGURANÇA: SOCIAL_BACKFILL_EXECUTE possui valor inválido (permitido apenas 'true' ou 'false').",
      );
    }
  }

  if (execute !== undefined && envExecute !== undefined && execute !== envExecute) {
    throw new BackfillSecurityError(
      "BLOQUEIO DE SEGURANÇA: argumentos contraditórios entre 'execute' e SOCIAL_BACKFILL_EXECUTE.",
    );
  }

  if (cliDryRun && (execute === true || envExecute === true)) {
    throw new BackfillSecurityError(
      "BLOQUEIO DE SEGURANÇA: argumentos contraditórios (--dry-run combinado com solicitação de execução real).",
    );
  }

  const rawAuth = env?.SOCIAL_BACKFILL_OPERATIONAL_AUTHORIZATION;
  if (rawAuth !== undefined && rawAuth !== "CONFIRMED" && rawAuth !== "DENIED") {
    throw new BackfillSecurityError(
      "BLOQUEIO DE SEGURANÇA: SOCIAL_BACKFILL_OPERATIONAL_AUTHORIZATION possui valor inválido.",
    );
  }

  const wantsExecute = execute ?? envExecute ?? false;

  if (!wantsExecute && rawAuth === "CONFIRMED") {
    throw new BackfillSecurityError(
      "BLOQUEIO DE SEGURANÇA: configuração contraditória — SOCIAL_BACKFILL_OPERATIONAL_AUTHORIZATION=CONFIRMED sem solicitação ativa de execução.",
    );
  }

  if (wantsExecute && rawAuth !== "CONFIRMED") {
    throw new BackfillSecurityError(
      "BLOQUEIO DE SEGURANÇA: execução real recusada sem SOCIAL_BACKFILL_OPERATIONAL_AUTHORIZATION=CONFIRMED.",
    );
  }

  if (wantsExecute && rawAuth === "CONFIRMED" && CUTOVER_WRITE_LOCK.locked) {
    throw new BackfillSecurityError(
      `BLOQUEIO FORMAL DE CUTOVER: ${CUTOVER_WRITE_LOCK.reason}`,
    );
  }

  if (wantsExecute) {
    throw new BackfillSecurityError(
      "BLOQUEIO FORMAL DE CUTOVER: caminho de execução de escrita inexistente nesta etapa.",
    );
  }

  return { mode: "dry-run", executeRequested: false };
}

const NEGATIVE_OUTBOX_EVENTS = new Set([
  "unfollow",
  "cancel_request",
  "follow_request_rejected",
]);

const POSITIVE_OR_REQUEST_OUTBOX_EVENTS = new Set([
  "new_follower",
  "follow_accept",
  "follow_request",
]);

/**
 * Avalia de forma conservadora a sequência ordenada de eventos da outbox
 * quando o relacionamento não está presente em `user_follow` no SOCIAL.
 */
function evaluateOutboxHistoryForMissingFollow(events) {
  if (!Array.isArray(events) || events.length === 0) {
    return { conclusive: false, classification: null };
  }

  let sawNegative = false;
  let sawPositiveOrRequest = false;
  let lastPolarity = null;
  let lastEventTime = null;
  let hasTimestampTieConflict = false;

  for (const event of events) {
    const eventTime = parseTimestampMs(event?.createdAt);
    if (eventTime === null) {
      return { conclusive: true, classification: "blocked_conflict" };
    }

    let polarity;
    if (NEGATIVE_OUTBOX_EVENTS.has(event.eventType)) {
      polarity = "negative";
      sawNegative = true;
    } else if (POSITIVE_OR_REQUEST_OUTBOX_EVENTS.has(event.eventType)) {
      polarity = "positive";
      sawPositiveOrRequest = true;
    } else {
      return { conclusive: true, classification: "blocked_conflict" };
    }

    if (
      lastEventTime !== null &&
      eventTime === lastEventTime &&
      lastPolarity !== null &&
      lastPolarity !== polarity
    ) {
      hasTimestampTieConflict = true;
    }

    lastPolarity = polarity;
    lastEventTime = eventTime;
  }

  // Sequência ambígua/contraditória: empate positivo+negativo no mesmo instante
  // ou evento positivo/solicitação após evento negativo sem existir em `user_follow`.
  if (hasTimestampTieConflict || (sawNegative && lastPolarity === "positive")) {
    return { conclusive: true, classification: "blocked_conflict" };
  }

  if (sawNegative) {
    return { conclusive: true, classification: "blocked_possible_unfollow" };
  }

  if (sawPositiveOrRequest) {
    return { conclusive: true, classification: "blocked_conflict" };
  }

  return { conclusive: false, classification: null };
}

/**
 * Classifica um registro de `user_follow` do CORE em relação ao estado do SOCIAL.
 *
 * Regras obrigatórias:
 * - Qualquer falha de consulta/conexão no `socialClient` propaga erro de infraestrutura
 *   e NÃO é convertida em `blocked_conflict`.
 * - Parâmetros em memória como `temporalBoundary`, `coverageVerified`, `coverageStartAt`
 *   ou `clockSkewMs` nunca habilitam `safe_to_insert`.
 * - Sem fonte autoritativa e persistida de cobertura da outbox, registros ausentes
 *   permanecem bloqueados (`blocked_possible_unfollow` ou `blocked_conflict`).
 */
export async function classifyRecord({
  record,
  socialClient,
  seenPairs = null,
}) {
  if (!socialClient || typeof socialClient.query !== "function") {
    throw new BackfillInfrastructureError(
      "INFRAESTRUTURA: socialClient inválido para classificação.",
    );
  }

  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return "invalid_source_record";
  }

  const { followerId, followingId, createdAt } = record;

  if (typeof followerId !== "string" || typeof followingId !== "string") {
    return "invalid_source_record";
  }

  const cleanFollower = followerId.trim();
  const cleanFollowing = followingId.trim();

  if (!cleanFollower || !cleanFollowing || cleanFollower === cleanFollowing) {
    return "invalid_source_record";
  }

  const incomingTime = parseTimestampMs(createdAt);
  if (incomingTime === null) {
    return "invalid_source_record";
  }

  const pairKey = `${cleanFollower}\u0000${cleanFollowing}`;
  if (seenPairs instanceof Set) {
    if (seenPairs.has(pairKey)) {
      return "blocked_conflict";
    }
    seenPairs.add(pairKey);
  }

  // Não alterar silenciosamente IDs com espaços nas extremidades.
  if (followerId !== cleanFollower || followingId !== cleanFollowing) {
    return "invalid_source_record";
  }

  // 1. Verificar estado atual em SOCIAL user_follow
  const existing = await socialClient.query(
    `SELECT "followerId", "followingId", "createdAt"
     FROM "user_follow"
     WHERE "followerId" = $1 AND "followingId" = $2
     LIMIT 1`,
    [cleanFollower, cleanFollowing],
  );

  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    const existingTime = parseTimestampMs(row.createdAt);
    if (existingTime === null) {
      return "blocked_conflict";
    }
    return existingTime === incomingTime ? "already_present" : "blocked_conflict";
  }

  // 2. Verificar se há solicitação pendente ou rejeitada em SOCIAL user_follow_request
  const followRequests = await socialClient.query(
    `SELECT "status", "createdAt", "updatedAt"
     FROM "user_follow_request"
     WHERE "requesterId" = $1 AND "targetId" = $2
     LIMIT 1`,
    [cleanFollower, cleanFollowing],
  );

  if (followRequests.rows.length > 0) {
    const reqStatus = followRequests.rows[0]?.status;
    if (reqStatus === "rejected") {
      return "blocked_possible_unfollow";
    }
    return "blocked_conflict";
  }

  // 3. Reconstruir histórico completo na outbox para o par (todos os 6 tipos e todos os status)
  // Direção no schema do Hikari:
  // - new_follower, follow_request, unfollow, cancel_request: actorId = follower, targetUserId = following
  // - follow_accept, follow_request_rejected: actorId = following (dono do perfil), targetUserId = follower (solicitante)
  const outboxEvents = await socialClient.query(
    `SELECT "id", "eventType", "actorId", "targetUserId", "status", "createdAt", "processedAt"
     FROM "social_outbox_events"
     WHERE (
       ("actorId" = $1 AND "targetUserId" = $2 AND "eventType" IN ('new_follower', 'follow_request', 'unfollow', 'cancel_request'))
       OR
       ("actorId" = $2 AND "targetUserId" = $1 AND "eventType" IN ('follow_accept', 'follow_request_rejected'))
     )
     ORDER BY "createdAt" ASC, "id" ASC`,
    [cleanFollower, cleanFollowing],
  );

  const historyVerdict = evaluateOutboxHistoryForMissingFollow(outboxEvents.rows);
  if (historyVerdict.conclusive) {
    return historyVerdict.classification;
  }

  // 4. Bloqueio obrigatório: sem fonte autoritativa persistida de cobertura
  // completa da outbox, ausência de relacionamento e ausência de eventos
  // jamais provam que não houve remoção prévia.
  if (!AUTHORITATIVE_OUTBOX_COVERAGE.available) {
    return "blocked_possible_unfollow";
  }

  return "blocked_possible_unfollow";
}

function defaultPoolFactory(connectionString, role, logger, secretsToRedact) {
  const pool = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
  });

  pool.on("error", (err) => {
    const logWarn =
      typeof logger.warn === "function"
        ? logger.warn.bind(logger)
        : logger.log.bind(logger);
    logWarn(
      `[backfill] Erro em cliente ocioso do pool ${role.toUpperCase()}:`,
      sanitizeErrorMessage(err, secretsToRedact),
    );
  });

  return pool;
}

function validateBatchSize(batchSize) {
  if (
    typeof batchSize !== "number" ||
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > MAX_BATCH_SIZE
  ) {
    throw new BackfillConfigurationError(
      `BLOQUEIO: 'batchSize' deve ser um inteiro entre 1 e ${MAX_BATCH_SIZE}.`,
    );
  }
  return batchSize;
}

function validateCursor(cursor) {
  if (cursor === null || cursor === undefined) return null;
  if (typeof cursor !== "object" || Array.isArray(cursor)) {
    throw new BackfillConfigurationError("BLOQUEIO: 'cursor' inválido.");
  }
  const createdAtMs = parseTimestampMs(cursor.createdAt);
  if (
    createdAtMs === null ||
    typeof cursor.followerId !== "string" ||
    typeof cursor.followingId !== "string"
  ) {
    throw new BackfillConfigurationError(
      "BLOQUEIO: 'cursor' requer createdAt, followerId e followingId válidos.",
    );
  }
  return {
    createdAt: new Date(createdAtMs).toISOString(),
    followerId: cursor.followerId,
    followingId: cursor.followingId,
  };
}

async function fetchCoreBatch(coreClient, cursor, batchSize) {
  if (!cursor) {
    return coreClient.query(
      `SELECT "followerId", "followingId", "createdAt"
       FROM "user_follow"
       ORDER BY "createdAt" ASC, "followerId" ASC, "followingId" ASC
       LIMIT $1`,
      [batchSize],
    );
  }

  return coreClient.query(
    `SELECT "followerId", "followingId", "createdAt"
     FROM "user_follow"
     WHERE ("createdAt", "followerId", "followingId") > ($1::timestamptz, $2::text, $3::text)
     ORDER BY "createdAt" ASC, "followerId" ASC, "followingId" ASC
     LIMIT $4`,
    [cursor.createdAt, cursor.followerId, cursor.followingId, batchSize],
  );
}

/**
 * Executa o backfill exclusivamente em modo DRY-RUN READ-ONLY.
 */
export async function runBackfill({
  coreUrl = undefined,
  socialUrl = undefined,
  execute = undefined,
  cliDryRun = false,
  env = process.env,
  batchSize = DEFAULT_BATCH_SIZE,
  cursor = null,
  logger = console,
  poolFactory = null,
} = {}) {
  const safeLog = typeof logger?.log === "function" ? logger.log.bind(logger) : () => {};
  const safeError =
    typeof logger?.error === "function" ? logger.error.bind(logger) : safeLog;

  safeLog("[backfill] Iniciando validação operacional do backfill CORE -> SOCIAL...");

  // 1. Barreira operacional SEMPRE avaliada antes de qualquer conexão
  validateOperationalBarrier({ execute, cliDryRun, env });

  // 2. Validar parâmetros de lote e cursor
  const validatedBatchSize = validateBatchSize(batchSize);
  let activeCursor = validateCursor(cursor);

  // 3. Validar isolamento de conexões (zero fallback entre DATABASE_URL e DATABASE_URL_SOCIAL)
  const resolvedCoreUrl = coreUrl !== undefined ? coreUrl : env?.DATABASE_URL;
  const resolvedSocialUrl =
    socialUrl !== undefined ? socialUrl : env?.DATABASE_URL_SOCIAL;

  const { coreUrl: cleanCoreUrl, socialUrl: cleanSocialUrl } =
    validateDatabaseConnections({
      coreUrl: resolvedCoreUrl,
      socialUrl: resolvedSocialUrl,
    });

  safeLog(
    "[backfill] MODO DRY-RUN READ-ONLY ATIVO. Nenhuma escrita ou alteração será realizada.",
  );

  const secretsToRedact = [cleanCoreUrl, cleanSocialUrl];
  const createPool =
    typeof poolFactory === "function"
      ? poolFactory
      : (url, role) => defaultPoolFactory(url, role, logger, secretsToRedact);

  let corePool = null;
  let socialPool = null;
  let coreClient = null;
  let socialClient = null;
  let coreTxStarted = false;
  let socialTxStarted = false;

  try {
    try {
      corePool = createPool(cleanCoreUrl, "core");
      coreClient = await corePool.connect();
      await coreClient.query("BEGIN READ ONLY");
      coreTxStarted = true;
    } catch (err) {
      const sanitized = sanitizeErrorMessage(err, secretsToRedact);
      throw new BackfillInfrastructureError(
        `FALHA DE INFRAESTRUTURA (CORE): não foi possível estabelecer sessão READ ONLY: ${sanitized}`,
        { cause: err },
      );
    }

    try {
      socialPool = createPool(cleanSocialUrl, "social");
      socialClient = await socialPool.connect();
      await socialClient.query("BEGIN READ ONLY");
      socialTxStarted = true;
    } catch (err) {
      const sanitized = sanitizeErrorMessage(err, secretsToRedact);
      throw new BackfillInfrastructureError(
        `FALHA DE INFRAESTRUTURA (SOCIAL): não foi possível estabelecer sessão READ ONLY: ${sanitized}`,
        { cause: err },
      );
    }

    safeLog("[backfill] Conectado ao CORE e SOCIAL com sucesso (sessões READ ONLY).");

    const stats = {
      total: 0,
      batches: 0,
      safe_to_insert: 0,
      already_present: 0,
      blocked_possible_unfollow: 0,
      blocked_conflict: 0,
      invalid_source_record: 0,
    };

    const seenPairs = new Set();

    while (true) {
      let batchResult;
      try {
        batchResult = await fetchCoreBatch(
          coreClient,
          activeCursor,
          validatedBatchSize,
        );
      } catch (err) {
        const sanitized = sanitizeErrorMessage(err, secretsToRedact);
        throw new BackfillInfrastructureError(
          `FALHA DE INFRAESTRUTURA (LEITURA CORE): ${sanitized}`,
          { cause: err },
        );
      }

      const rows = batchResult?.rows ?? [];
      if (rows.length === 0) {
        break;
      }

      stats.batches += 1;

      for (const record of rows) {
        let classification;
        try {
          classification = await classifyRecord({
            record,
            socialClient,
            seenPairs,
          });
        } catch (err) {
          if (err instanceof BackfillConfigurationError) {
            throw err;
          }
          const sanitized = sanitizeErrorMessage(err, secretsToRedact);
          throw new BackfillInfrastructureError(
            `FALHA DE INFRAESTRUTURA (CONSULTA SOCIAL): ${sanitized}`,
            { cause: err },
          );
        }

        stats.total += 1;
        stats[classification] += 1;
        safeLog(
          `[backfill] Par (${String(record?.followerId)} -> ${String(record?.followingId)}): [${classification.toUpperCase()}]`,
        );
      }

      const lastRow = rows[rows.length - 1];
      const lastMs = parseTimestampMs(lastRow?.createdAt);
      if (
        lastMs === null ||
        typeof lastRow?.followerId !== "string" ||
        typeof lastRow?.followingId !== "string"
      ) {
        throw new BackfillInfrastructureError(
          "FALHA DE INFRAESTRUTURA (CURSOR CORE): registro retornado sem chave de paginação válida.",
        );
      }

      activeCursor = {
        createdAt: new Date(lastMs).toISOString(),
        followerId: lastRow.followerId,
        followingId: lastRow.followingId,
      };

      if (rows.length < validatedBatchSize) {
        break;
      }
    }

    safeLog("[backfill] Relatório de Dry-Run concluído com sucesso:", stats);
    return {
      success: true,
      mode: "dry-run",
      readOnly: true,
      authoritativeOutboxCoverage: AUTHORITATIVE_OUTBOX_COVERAGE.available,
      lastCursor: activeCursor,
      stats,
    };
  } catch (err) {
    safeError(
      "[backfill] Operação interrompida:",
      sanitizeErrorMessage(err, secretsToRedact),
    );
    throw err;
  } finally {
    if (coreClient) {
      if (coreTxStarted) {
        try {
          await coreClient.query("ROLLBACK");
        } catch {
          // Ignora falha de rollback em conexão já encerrada
        }
      }
      try {
        coreClient.release();
      } catch {
        // Ignora falha ao liberar cliente CORE
      }
    }

    if (socialClient) {
      if (socialTxStarted) {
        try {
          await socialClient.query("ROLLBACK");
        } catch {
          // Ignora falha de rollback em conexão já encerrada
        }
      }
      try {
        socialClient.release();
      } catch {
        // Ignora falha ao liberar cliente SOCIAL
      }
    }

    if (corePool) {
      try {
        await corePool.end();
      } catch {
        // Ignora falha ao encerrar pool CORE
      }
    }

    if (socialPool) {
      try {
        await socialPool.end();
      } catch {
        // Ignora falha ao encerrar pool SOCIAL
      }
    }
  }
}

export function parseCliArgs(argv = []) {
  let cliDryRun = false;
  let cliExecute;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      cliDryRun = true;
    } else if (arg === "--execute" || arg === "--execute=true") {
      cliExecute = true;
    } else if (arg === "--execute=false") {
      cliExecute = false;
    } else if (arg.startsWith("--execute=")) {
      throw new BackfillSecurityError(
        "BLOQUEIO DE SEGURANÇA: valor inválido para --execute (use apenas true ou false).",
      );
    } else if (
      arg === "--safe-to-insert" ||
      arg.startsWith("--safe-to-insert=") ||
      arg === "--allow-safe-insert" ||
      arg.startsWith("--temporal-boundary") ||
      arg.startsWith("--coverage-verified") ||
      arg.startsWith("--coverage-start-at") ||
      arg.startsWith("--clock-skew")
    ) {
      throw new BackfillSecurityError(
        `BLOQUEIO DE SEGURANÇA: flag proibida pela política de fronteira temporal (${arg}).`,
      );
    } else {
      throw new BackfillConfigurationError(
        `BLOQUEIO: argumento CLI desconhecido: ${arg}`,
      );
    }
  }

  return { cliDryRun, cliExecute };
}

function isMainModule(moduleUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  console.error("[backfill-social] BLOQUEADO: O banco Neon CORE antigo (DATABASE_URL) foi desativado operacionalmente. Nenhuma conexão, consulta, migration, backfill ou sincronização é permitida.");
  process.exit(1);
  try {
    const { cliDryRun, cliExecute } = parseCliArgs(process.argv.slice(2));
    runBackfill({
      execute: cliExecute,
      cliDryRun,
    }).catch((err) => {
      console.error(
        "[backfill] Falha fatal:",
        sanitizeErrorMessage(err, [
          process.env.DATABASE_URL,
          process.env.DATABASE_URL_SOCIAL,
        ]),
      );
      process.exit(1);
    });
  } catch (err) {
    console.error(
      "[backfill] Falha de argumentos CLI:",
      sanitizeErrorMessage(err, [
        process.env.DATABASE_URL,
        process.env.DATABASE_URL_SOCIAL,
      ]),
    );
    process.exit(1);
  }
}

#!/usr/bin/env node

/**
 * Reconciliação do estado atual de bloqueios e gerações do CORE para SOCIAL (ativos e inativos).
 *
 * Segurança:
 * - --dry-run é o padrão e mantém as duas sessões READ ONLY.
 * - --apply exige SOCIAL_BLOCK_FENCE_BACKFILL_CONFIRM=BACKFILL_SOCIAL_BLOCK_FENCES.
 * - CORE nunca recebe dados; no modo apply há apenas locks de tabela para consistência.
 * - Somente social_block_fences pode receber escrita.
 * - Nunca remove nem modifica user_block, user_block_generations ou a outbox legada.
 * - Valida que DATABASE_URL e DATABASE_URL_SOCIAL apontam para bancos diferentes.
 * - Logs nunca exibem URLs, senhas ou tokens.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const BACKFILL_CONFIRMATION = "BACKFILL_SOCIAL_BLOCK_FENCES";
export const SOCIAL_BLOCK_FENCE_LOCK_ID = "884192038472";

export class SocialBlockFenceBackfillError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "SocialBlockFenceBackfillError";
  }
}

export function sanitizeErrorMessage(raw, secrets = []) {
  let message =
    typeof raw === "string"
      ? raw
      : raw instanceof Error
        ? raw.message || String(raw)
        : String(raw ?? "Erro desconhecido");

  for (const secret of secrets) {
    if (typeof secret === "string" && secret.trim()) {
      message = message.split(secret).join("[REDACTED_URL]");
      message = message.split(secret.trim()).join("[REDACTED_URL]");
    }
  }

  return message
    .replace(/(postgres(?:ql)?:\/\/)[^@\s/]+@/gi, "$1***@")
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+(@)/gi, "$1***$2")
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_POSTGRES_URL]")
    .slice(0, 600);
}

function connectionIdentity(rawUrl, label) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new SocialBlockFenceBackfillError(`BLOQUEIO: ${label} ausente ou vazia.`);
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SocialBlockFenceBackfillError(`BLOQUEIO: ${label} não é uma URL PostgreSQL válida.`);
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new SocialBlockFenceBackfillError(`BLOQUEIO: ${label} precisa usar postgres:// ou postgresql://.`);
  }

  const host = parsed.hostname.toLowerCase();
  const port = parsed.port || "5432";
  const database = parsed.pathname.replace(/^\/+/, "") || "postgres";
  return {
    url: rawUrl.trim(),
    host,
    port,
    database,
    signature: `${host}:${port}/${database}`,
  };
}

export function validateConnections({ coreUrl, socialUrl }) {
  const core = connectionIdentity(coreUrl, "DATABASE_URL (CORE)");
  const social = connectionIdentity(socialUrl, "DATABASE_URL_SOCIAL (SOCIAL)");

  if (core.signature === social.signature) {
    throw new SocialBlockFenceBackfillError(
      "BLOQUEIO DE ISOLAMENTO: CORE e SOCIAL apontam para o mesmo host, porta e banco.",
    );
  }

  return {
    coreUrl: core.url,
    socialUrl: social.url,
    core: { host: core.host, port: core.port, database: core.database },
    social: { host: social.host, port: social.port, database: social.database },
  };
}

function normalizeSourceRow(row) {
  const blockerId = String(row.blockerId ?? "").trim();
  const blockedId = String(row.blockedId ?? "").trim();
  if (!blockerId || !blockedId || blockerId === blockedId) {
    throw new SocialBlockFenceBackfillError("BLOQUEIO DE INTEGRIDADE: par de bloqueio inválido no CORE.");
  }

  const active = row.active === true || row.active === "true" || row.blockExists === true;
  const observedGeneration = Math.max(
    0,
    Number(row.generation ?? 0) || 0,
    Number(row.outboxGeneration ?? 0) || 0,
  );
  const sourceGeneration = active ? Math.max(1, observedGeneration) : observedGeneration;
  if (!Number.isSafeInteger(sourceGeneration) || sourceGeneration < 0) {
    throw new SocialBlockFenceBackfillError("BLOQUEIO DE INTEGRIDADE: geração de bloqueio inválida no CORE.");
  }

  return { blockerId, blockedId, sourceGeneration, active };
}

export function buildBackfillPlan(sourceRows, targetRows) {
  const source = sourceRows.map(normalizeSourceRow);
  const target = new Map();

  for (const row of targetRows) {
    const blockerId = String(row.blockerId ?? "").trim();
    const blockedId = String(row.blockedId ?? "").trim();
    if (!blockerId || !blockedId) {
      throw new SocialBlockFenceBackfillError("BLOQUEIO DE INTEGRIDADE: cerca SOCIAL inválida.");
    }
    const key = `${blockerId}\u0000${blockedId}`;
    if (target.has(key)) {
      throw new SocialBlockFenceBackfillError("BLOQUEIO DE INTEGRIDADE: cerca duplicada no SOCIAL.");
    }
    target.set(key, {
      generation: Number(row.lastProcessedGeneration ?? 0) || 0,
      active: Boolean(row.active),
      lastBlockOperationId: row.lastBlockOperationId ?? null,
    });
  }

  const seenSource = new Set();
  const actions = [];
  for (const row of source) {
    const key = `${row.blockerId}\u0000${row.blockedId}`;
    if (seenSource.has(key)) {
      throw new SocialBlockFenceBackfillError("BLOQUEIO DE INTEGRIDADE: par duplicado no CORE.");
    }
    seenSource.add(key);
    const current = target.get(key);
    const nextGeneration = Math.max(
      row.sourceGeneration,
      current?.generation ?? 0,
      row.active ? 1 : 0,
    );

    let action;
    if (row.active) {
      if (!current) action = "insert_active";
      else if (!current.active) action = "reactivate";
      else if (nextGeneration > current.generation) action = "advance_generation_active";
      else action = "already_active";
    } else {
      if (!current) action = "insert_inactive";
      else if (current.active) action = "deactivate";
      else if (nextGeneration > current.generation) action = "advance_generation_inactive";
      else action = "already_inactive";
    }

    actions.push({
      blockerId: row.blockerId,
      blockedId: row.blockedId,
      generation: nextGeneration,
      active: row.active,
      action,
    });
  }

  const orphanedActiveFences = Array.from(target.entries()).filter(
    ([key, fence]) => fence.active && !seenSource.has(key),
  ).length;

  return {
    sourcePairCount: source.length,
    orphanedActiveFences,
    activeCoreBlocks: source.filter((x) => x.active).length,
    inactiveCorePairs: source.filter((x) => !x.active).length,
    targetFenceCount: target.size,
    insertActive: actions.filter((x) => x.action === "insert_active").length,
    insertInactive: actions.filter((x) => x.action === "insert_inactive").length,
    reactivate: actions.filter((x) => x.action === "reactivate").length,
    deactivate: actions.filter((x) => x.action === "deactivate").length,
    advanceGenerationActive: actions.filter((x) => x.action === "advance_generation_active").length,
    advanceGenerationInactive: actions.filter((x) => x.action === "advance_generation_inactive").length,
    alreadyActive: actions.filter((x) => x.action === "already_active").length,
    alreadyInactive: actions.filter((x) => x.action === "already_inactive").length,
    actions,
  };
}

function createPool(connectionString) {
  return new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
  });
}

async function readCoreActiveBlocks(coreClient) {
  const tableInfo = await coreClient.query(`
    SELECT
      to_regclass('public.user_block') IS NOT NULL AS has_user_block,
      to_regclass('public.user_block_generations') IS NOT NULL AS has_generations,
      to_regclass('public.core_social_outbox_events') IS NOT NULL AS has_outbox
  `);
  const schema = tableInfo.rows[0];
  if (!schema?.has_user_block) {
    throw new SocialBlockFenceBackfillError("BLOQUEIO DE SCHEMA: CORE não possui user_block.");
  }

  // No apply, congelar brevemente as tabelas de origem para impedir que um
  // bloqueio/desbloqueio antigo altere o snapshot durante a transferência.
  // LOCK TABLE não modifica registros no CORE.
  if (coreClient.__socialBlockFenceApplyLock === true) {
    const lockTables = ['"user_block"'];
    if (schema.has_generations) lockTables.push('"user_block_generations"');
    if (schema.has_outbox) lockTables.push('"core_social_outbox_events"');
    await coreClient.query(`LOCK TABLE ${lockTables.join(", ")} IN SHARE MODE`);
  }

  const pairSources = [`
    SELECT "blockerId", "blockedId" FROM "user_block"
  `];
  if (schema.has_generations) {
    pairSources.push(`
      SELECT "blockerId", "blockedId" FROM "user_block_generations"
    `);
  }
  if (schema.has_outbox) {
    pairSources.push(`
      SELECT "blockerId", "blockedId" FROM "core_social_outbox_events"
    `);
  }

  const generationJoin = schema.has_generations
    ? `LEFT JOIN "user_block_generations" g
         ON g."blockerId" = pairs."blockerId" AND g."blockedId" = pairs."blockedId"`
    : "";
  const outboxJoin = schema.has_outbox
    ? `LEFT JOIN (
         SELECT "blockerId", "blockedId", MAX("blockGeneration") AS "maxGeneration"
         FROM "core_social_outbox_events"
         GROUP BY "blockerId", "blockedId"
       ) o ON o."blockerId" = pairs."blockerId" AND o."blockedId" = pairs."blockedId"`
    : "";
  const generationExpr = schema.has_generations ? `COALESCE(g."generation", 0)` : "0";
  const outboxExpr = schema.has_outbox ? `COALESCE(o."maxGeneration", 0)` : "0";

  const result = await coreClient.query(`
    SELECT
      pairs."blockerId",
      pairs."blockedId",
      (b."blockerId" IS NOT NULL) AS active,
      ${generationExpr}::text AS generation,
      ${outboxExpr}::text AS "outboxGeneration"
    FROM (
      ${pairSources.join(" UNION ")}
    ) pairs
    LEFT JOIN "user_block" b
      ON b."blockerId" = pairs."blockerId"
     AND b."blockedId" = pairs."blockedId"
    ${generationJoin}
    ${outboxJoin}
    ORDER BY pairs."blockerId", pairs."blockedId"
  `);
  return result.rows;
}

async function readSocialFences(socialClient) {
  const tableInfo = await socialClient.query(`
    SELECT to_regclass('public.social_block_fences') IS NOT NULL AS has_fences
  `);
  if (!tableInfo.rows[0]?.has_fences) {
    throw new SocialBlockFenceBackfillError(
      "BLOQUEIO DE SCHEMA: SOCIAL não possui social_block_fences. Aplique primeiro as migrations SOCIAL.",
    );
  }

  const result = await socialClient.query(`
    SELECT
      "blockerId",
      "blockedId",
      "lastProcessedGeneration",
      "active",
      "lastBlockOperationId"
    FROM "social_block_fences"
  `);
  return result.rows;
}

async function applyBackfillPlan(socialClient, plan) {
  for (const action of plan.actions) {
    if (action.action === "already_active" || action.action === "already_inactive") {
      continue;
    }

    if (action.action === "insert_active" || action.action === "insert_inactive") {
      await socialClient.query(
        `INSERT INTO "social_block_fences" (
           "blockerId", "blockedId", "lastProcessedGeneration",
           "active", "lastBlockOperationId", "updatedAt"
         ) VALUES ($1, $2, $3, $4, NULL, clock_timestamp())
         ON CONFLICT ("blockerId", "blockedId") DO UPDATE SET
           "lastProcessedGeneration" = GREATEST(
             "social_block_fences"."lastProcessedGeneration",
             EXCLUDED."lastProcessedGeneration"
           ),
           "active" = EXCLUDED."active",
           "lastBlockOperationId" = CASE
             WHEN EXCLUDED."active" = true AND "social_block_fences"."active" = true
               THEN "social_block_fences"."lastBlockOperationId"
             ELSE NULL
           END,
           "updatedAt" = clock_timestamp()`,
        [action.blockerId, action.blockedId, action.generation, action.active],
      );
      continue;
    }

    if (action.action === "reactivate" || action.action === "deactivate") {
      await socialClient.query(
        `UPDATE "social_block_fences"
         SET
           "lastProcessedGeneration" = GREATEST("lastProcessedGeneration", $3),
           "active" = $4,
           "lastBlockOperationId" = NULL,
           "updatedAt" = clock_timestamp()
         WHERE "blockerId" = $1 AND "blockedId" = $2`,
        [action.blockerId, action.blockedId, action.generation, action.active],
      );
      continue;
    }

    await socialClient.query(
      `UPDATE "social_block_fences"
       SET
         "lastProcessedGeneration" = GREATEST("lastProcessedGeneration", $3),
         "lastBlockOperationId" = CASE
           WHEN $3 > "lastProcessedGeneration" THEN NULL
           ELSE "lastBlockOperationId"
         END,
         "updatedAt" = clock_timestamp()
       WHERE "blockerId" = $1 AND "blockedId" = $2
         AND "active" = $4`,
      [action.blockerId, action.blockedId, action.generation, action.active],
    );
  }

  if (plan.sourcePairCount === 0) return;
  const blockerIds = plan.actions.map((x) => x.blockerId);
  const blockedIds = plan.actions.map((x) => x.blockedId);
  const activeStates = plan.actions.map((x) => x.active);
  const verification = await socialClient.query(
    `SELECT count(*)::int AS mismatch_count
     FROM unnest($1::text[], $2::text[], $3::boolean[])
       AS source("blockerId", "blockedId", active)
     LEFT JOIN "social_block_fences" fence
       ON fence."blockerId" = source."blockerId"
      AND fence."blockedId" = source."blockedId"
     WHERE fence."blockerId" IS NULL
        OR fence."active" IS DISTINCT FROM source.active`,
    [blockerIds, blockedIds, activeStates],
  );
  const mismatchCount = Number(verification.rows[0]?.mismatch_count ?? 0);
  if (mismatchCount !== 0) {
    throw new SocialBlockFenceBackfillError(
      `FALHA DE INTEGRIDADE: ${mismatchCount} pares CORE/SOCIAL não ficaram com o mesmo estado ativo/inativo.`,
    );
  }
}

export async function runSocialBlockFenceBackfill({
  coreUrl = process.env.DATABASE_URL,
  socialUrl = process.env.DATABASE_URL_SOCIAL,
  mode = "dry-run",
  confirmation = process.env.SOCIAL_BLOCK_FENCE_BACKFILL_CONFIRM,
  poolFactory = createPool,
  logger = console,
} = {}) {
  if (mode !== "dry-run" && mode !== "apply") {
    throw new SocialBlockFenceBackfillError("Modo inválido. Use dry-run ou apply.");
  }
  if (mode === "apply" && confirmation !== BACKFILL_CONFIRMATION) {
    throw new SocialBlockFenceBackfillError(
      `BLOQUEIO: modo apply exige confirmação exata SOCIAL_BLOCK_FENCE_BACKFILL_CONFIRM=${BACKFILL_CONFIRMATION}.`,
    );
  }

  const identities = validateConnections({ coreUrl, socialUrl });
  const secrets = [identities.coreUrl, identities.socialUrl];
  const log = typeof logger?.log === "function" ? logger.log.bind(logger) : () => {};
  const error = typeof logger?.error === "function" ? logger.error.bind(logger) : log;

  let corePool;
  let socialPool;
  let coreClient;
  let socialClient;
  let coreTx = false;
  let socialTx = false;

  try {
    corePool = poolFactory(identities.coreUrl, "core");
    socialPool = poolFactory(identities.socialUrl, "social");
    coreClient = await corePool.connect();
    socialClient = await socialPool.connect();

    await coreClient.query(mode === "apply" ? "BEGIN" : "BEGIN READ ONLY");
    coreTx = true;
    coreClient.__socialBlockFenceApplyLock = mode === "apply";
    if (mode === "apply") {
      await socialClient.query("BEGIN");
      socialTx = true;
      await socialClient.query("SELECT pg_advisory_xact_lock($1::bigint)", [
        SOCIAL_BLOCK_FENCE_LOCK_ID,
      ]);
      // Runtime mutations do not take the backfill advisory lock, so also block
      // concurrent fence writes until the source snapshot and reconciliation commit.
      await socialClient.query(
        'LOCK TABLE "social_block_fences" IN SHARE ROW EXCLUSIVE MODE',
      );
    } else {
      await socialClient.query("BEGIN READ ONLY");
      socialTx = true;
    }

    const [coreDb, socialDb] = await Promise.all([
      coreClient.query("SELECT current_database() AS database"),
      socialClient.query("SELECT current_database() AS database"),
    ]);
    const sourceRows = await readCoreActiveBlocks(coreClient);
    const targetRows = await readSocialFences(socialClient);
    const plan = buildBackfillPlan(sourceRows, targetRows);

    if (mode === "dry-run") {
      await Promise.all([coreClient.query("ROLLBACK"), socialClient.query("ROLLBACK")]);
      coreTx = false;
      socialTx = false;
      const report = {
        success: true,
        mode,
        readOnly: true,
        identities: {
          core: { host: identities.core.host, database: coreDb.rows[0]?.database },
          social: { host: identities.social.host, database: socialDb.rows[0]?.database },
        },
        counts: {
          sourceCorePairs: plan.sourcePairCount,
          orphanedActiveFences: plan.orphanedActiveFences,
          activeCoreBlocks: plan.activeCoreBlocks,
          inactiveCorePairs: plan.inactiveCorePairs,
          existingSocialFences: plan.targetFenceCount,
          insertActive: plan.insertActive,
          insertInactive: plan.insertInactive,
          reactivate: plan.reactivate,
          deactivate: plan.deactivate,
          advanceGenerationActive: plan.advanceGenerationActive,
          advanceGenerationInactive: plan.advanceGenerationInactive,
          alreadyActive: plan.alreadyActive,
          alreadyInactive: plan.alreadyInactive,
        },
      };
      log("[social-block-backfill] Dry-run concluído:", report);
      return report;
    }

    if (plan.orphanedActiveFences > 0) {
      throw new SocialBlockFenceBackfillError(
        `BLOQUEIO DE INTEGRIDADE: ${plan.orphanedActiveFences} fences ativos no SOCIAL não possuem par correspondente no histórico CORE; revisar manualmente antes do apply.`,
      );
    }
    await applyBackfillPlan(socialClient, plan);
    await socialClient.query("COMMIT");
    socialTx = false;
    await coreClient.query("ROLLBACK");
    coreTx = false;

    const report = {
      success: true,
      mode,
      readOnly: false,
      identities: {
        core: { host: identities.core.host, database: coreDb.rows[0]?.database },
        social: { host: identities.social.host, database: socialDb.rows[0]?.database },
      },
      counts: {
        sourceCorePairs: plan.sourcePairCount,
        orphanedActiveFences: plan.orphanedActiveFences,
        activeCoreBlocks: plan.activeCoreBlocks,
        inactiveCorePairs: plan.inactiveCorePairs,
        existingSocialFences: plan.targetFenceCount,
        insertedActive: plan.insertActive,
        insertedInactive: plan.insertInactive,
        reactivated: plan.reactivate,
        deactivated: plan.deactivate,
        activeGenerationsAdvanced: plan.advanceGenerationActive,
        inactiveGenerationsAdvanced: plan.advanceGenerationInactive,
        alreadyActive: plan.alreadyActive,
        alreadyInactive: plan.alreadyInactive,
      },
    };
    log("[social-block-backfill] Apply concluído:", report);
    return report;
  } catch (err) {
    if (socialTx && socialClient) {
      try { await socialClient.query("ROLLBACK"); } catch {}
    }
    if (coreTx && coreClient) {
      try { await coreClient.query("ROLLBACK"); } catch {}
    }
    const message = sanitizeErrorMessage(err, secrets);
    error("[social-block-backfill] Falha:", message);
    throw new SocialBlockFenceBackfillError(message, { cause: err });
  } finally {
    if (coreClient) coreClient.release();
    if (socialClient) socialClient.release();
    if (corePool) await corePool.end();
    if (socialPool) await socialPool.end();
  }
}

function parseMode(argv) {
  let mode = "dry-run";
  for (const arg of argv) {
    if (arg === "--dry-run") {
      if (mode === "apply") throw new SocialBlockFenceBackfillError("Não combine --dry-run e --apply.");
      mode = "dry-run";
    } else if (arg === "--apply") {
      if (mode === "dry-run" && argv.includes("--dry-run")) {
        throw new SocialBlockFenceBackfillError("Não combine --dry-run e --apply.");
      }
      mode = "apply";
    } else {
      throw new SocialBlockFenceBackfillError(`Argumento CLI desconhecido: ${arg}`);
    }
  }
  return mode;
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
  let mode;
  try {
    mode = parseMode(process.argv.slice(2));
  } catch (err) {
    console.error("[social-block-backfill] Argumentos inválidos:", sanitizeErrorMessage(err));
    process.exit(1);
  }

  runSocialBlockFenceBackfill({ mode }).catch((err) => {
    console.error(
      "[social-block-backfill] Erro fatal:",
      sanitizeErrorMessage(err, [
        process.env.DATABASE_URL,
        process.env.DATABASE_URL_SOCIAL,
      ]),
    );
    process.exit(1);
  });
}

#!/usr/bin/env node

/**
 * Hikari Principal — Script de Backfill Seguro e Idempotente (CORE -> SOCIAL).
 * Modo padrão: DRY-RUN (Nenhuma escrita nos bancos).
 * Modo de execução real bloqueado por barreira dupla de segurança.
 */

import pg from "pg";

export async function classifyRecord({
  record,
  socialClient,
}) {
  const { followerId, followingId, createdAt } = record;

  if (!followerId || !followingId || typeof followerId !== "string" || typeof followingId !== "string") {
    return "invalid_source_record";
  }

  const cleanFollower = followerId.trim();
  const cleanFollowing = followingId.trim();

  if (!cleanFollower || !cleanFollowing || cleanFollower === cleanFollowing) {
    return "invalid_source_record";
  }

  try {
    const existing = await socialClient.query(
      `SELECT "followerId", "followingId", "createdAt" FROM "user_follow" WHERE "followerId" = $1 AND "followingId" = $2 LIMIT 1`,
      [cleanFollower, cleanFollowing]
    );

    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      const existingTime = new Date(row.createdAt).getTime();
      const incomingTime = new Date(createdAt).getTime();

      if (existingTime === incomingTime) {
        return "already_present";
      } else {
        return "blocked_conflict";
      }
    }

    const outboxCheck = await socialClient.query(
      `SELECT 1 FROM "social_outbox_events" WHERE "eventType" = 'unfollow' AND "actorId" = $1 AND "targetUserId" = $2 AND "createdAt" > $3 LIMIT 1`,
      [cleanFollower, cleanFollowing, createdAt]
    );

    if (outboxCheck.rows.length > 0) {
      return "blocked_possible_unfollow";
    }

    return "safe_to_insert";
  } catch (err) {
    console.warn("[backfill] Erro ao classificar registro:", err?.message || err);
    return "blocked_conflict";
  }
}

export async function runBackfill({
  coreUrl = process.env.DATABASE_URL,
  socialUrl = process.env.DATABASE_URL_SOCIAL,
  execute = process.env.SOCIAL_BACKFILL_EXECUTE === "true",
  logger = console,
} = {}) {
  logger.log("[backfill] Iniciando auditoria de backfill CORE -> SOCIAL...");

  if (!coreUrl || !socialUrl) {
    throw new Error(
      "BLOQUEIO: DATABASE_URL (CORE) e DATABASE_URL_SOCIAL (SOCIAL) são obrigatórias. Conexões ausentes."
    );
  }

  if (execute && process.env.SOCIAL_BACKFILL_OPERATIONAL_AUTHORIZATION !== "CONFIRMED") {
    throw new Error(
      "BLOQUEIO DE SEGURANÇA: A execução real está permanentemente bloqueada nesta etapa operacional por falta de autorização de cutover formal."
    );
  }

  if (!execute) {
    logger.log("[backfill] MODO DRY-RUN ATIVO. Nenhuma escrita ou alteração será realizada.");
  }

  const corePool = new pg.Pool({ connectionString: coreUrl, max: 1 });
  const socialPool = new pg.Pool({ connectionString: socialUrl, max: 1 });

  const coreClient = await corePool.connect();
  const socialClient = await socialPool.connect();

  try {
    logger.log("[backfill] Conectado ao CORE e SOCIAL com sucesso (modo leitura).");

    const coreRows = await coreClient.query(
      `SELECT "followerId", "followingId", "createdAt" FROM "user_follow" ORDER BY "createdAt" ASC`
    );

    logger.log(`[backfill] Total de registros encontrados no CORE: ${coreRows.rows.length}`);

    const stats = {
      total: coreRows.rows.length,
      safe_to_insert: 0,
      already_present: 0,
      blocked_possible_unfollow: 0,
      blocked_conflict: 0,
      invalid_source_record: 0,
    };

    for (const record of coreRows.rows) {
      const classification = await classifyRecord({ record, socialClient });
      stats[classification] += 1;
      logger.log(`[backfill] Par (${record.followerId} -> ${record.followingId}): [${classification.toUpperCase()}]`);
    }

    logger.log("[backfill] Relatório de Dry-Run concluído com sucesso:", stats);
    return { success: true, mode: "dry-run", stats };
  } finally {
    coreClient.release();
    socialClient.release();
    await corePool.end();
    await socialPool.end();
  }
}

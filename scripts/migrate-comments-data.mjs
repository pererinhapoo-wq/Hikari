#!/usr/bin/env node

/**
 * Hikari Principal — Script de Migração Segura e Idempotente de Comentários (CORE -> COMMENTS).
 *
 * REGRAS DE SEGURANÇA E ISOLAMENTO:
 * - Validação estrita de DATABASE_URL (CORE) e DATABASE_URL_COMMENTS (COMMENTS).
 * - Sessão CORE aberta estritamente em modo READ ONLY (`BEGIN READ ONLY`).
 * - Zero fallback silencioso entre bancos.
 * - Preserva IDs, autores, threads (parentId), curtidas/dislikes, denúncias, contadores e datas.
 * - Ordem hierárquica (comentários raiz primeiro, seguidos por respostas) para manter FKs intra-DB.
 * - Idempotência total (`ON CONFLICT DO NOTHING`).
 * - Validação rigorosa de contagens antes e depois da transferência.
 * - Não modifica nem apaga dados originais do CORE.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

export class CommentsMigrationError extends Error {
  constructor(message) {
    super(message);
    this.name = "CommentsMigrationError";
  }
}

export function sanitizeErrorMessage(raw) {
  if (!raw) return "Erro desconhecido";
  let message = typeof raw === "string" ? raw : raw.message || String(raw);
  return message
    .replace(/(postgres(?:ql)?:\/\/)[^@\s/]+@/gi, "$1***@")
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+(@)/gi, "$1***$2")
    .slice(0, 500);
}

function normalizeConnection(rawUrl, label) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new CommentsMigrationError(`BLOQUEIO: ${label} ausente ou inválida.`);
  }
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new CommentsMigrationError(`BLOQUEIO: ${label} deve usar protocolo postgres://.`);
  }
  return {
    trimmed,
    signature: `${parsed.hostname}:${parsed.port || "5432"}/${parsed.pathname.replace(/^\/+/, "")}`,
  };
}

export function validateCommentsMigrationConnections({ coreUrl, commentsUrl }) {
  const core = normalizeConnection(coreUrl, "DATABASE_URL (CORE)");
  const comments = normalizeConnection(commentsUrl, "DATABASE_URL_COMMENTS (COMMENTS)");

  if (core.trimmed === comments.trimmed || core.signature === comments.signature) {
    throw new CommentsMigrationError(
      "BLOQUEIO DE ISOLAMENTO: CORE e COMMENTS não podem apontar para o mesmo banco de dados.",
    );
  }
  return { coreUrl: core.trimmed, commentsUrl: comments.trimmed };
}

export async function runCommentsDataMigration({
  coreUrl = process.env.DATABASE_URL,
  commentsUrl = process.env.DATABASE_URL_COMMENTS,
  dryRun = false,
  logger = console,
} = {}) {
  const log = typeof logger?.log === "function" ? logger.log.bind(logger) : () => {};
  const errorLog = typeof logger?.error === "function" ? logger.error.bind(logger) : log;

  log("[comments-data-migrate] Validando conexões de bancos...");
  const validated = validateCommentsMigrationConnections({
    coreUrl,
    commentsUrl,
  });

  const corePool = new pg.Pool({ connectionString: validated.coreUrl, max: 1 });
  const commentsPool = new pg.Pool({ connectionString: validated.commentsUrl, max: 1 });

  let coreClient;
  let commentsClient;

  try {
    coreClient = await corePool.connect();
    await coreClient.query("BEGIN READ ONLY");

    commentsClient = await commentsPool.connect();

    log("[comments-data-migrate] Conectado ao CORE (READ ONLY) e COMMENTS com sucesso.");

    // 1. Contagens iniciais no CORE
    const coreCommentCount = await coreClient.query(`SELECT count(*)::int as count FROM "comment";`);
    const coreLikeCount = await coreClient.query(`SELECT count(*)::int as count FROM "comment_like";`);
    const coreReportCount = await coreClient.query(`SELECT count(*)::int as count FROM "comment_report";`);
    const coreTypingCount = await coreClient.query(`SELECT count(*)::int as count FROM "comment_typing";`);

    const stats = {
      core: {
        comments: coreCommentCount.rows[0].count,
        likes: coreLikeCount.rows[0].count,
        reports: coreReportCount.rows[0].count,
        typing: coreTypingCount.rows[0].count,
      },
      transferred: {
        comments: 0,
        likes: 0,
        reports: 0,
        typing: 0,
      },
    };

    log(`[comments-data-migrate] Registros encontrados no CORE — Comentários: ${stats.core.comments}, Curtidas: ${stats.core.likes}, Denúncias: ${stats.core.reports}, Digitação: ${stats.core.typing}`);

    if (dryRun) {
      log("[comments-data-migrate] Modo DRY-RUN ativo. Nenhuma alteração foi gravada em COMMENTS.");
      await coreClient.query("ROLLBACK");
      return { success: true, dryRun: true, stats };
    }

    // 2. Transferência hierárquica de comentários (raiz primeiro, depois replies ordenados por data)
    const commentsRes = await coreClient.query(
      `SELECT "id", "userId", "animeId", "episodeId", "content", "parentId", "isSpoiler", "imageUrl", "createdAt", "updatedAt"
       FROM "comment"
       ORDER BY ("parentId" IS NOT NULL) ASC, "createdAt" ASC;`
    );

    await commentsClient.query("BEGIN");
    try {
      for (const c of commentsRes.rows) {
        await commentsClient.query(
          `INSERT INTO "comment" ("id", "userId", "animeId", "episodeId", "content", "parentId", "isSpoiler", "imageUrl", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT ("id") DO NOTHING;`,
          [
            c.id,
            c.userId,
            c.animeId,
            c.episodeId,
            c.content,
            c.parentId,
            c.isSpoiler,
            c.imageUrl,
            c.createdAt,
            c.updatedAt,
          ]
        );
        stats.transferred.comments += 1;
      }

      // 3. Transferência de curtidas / dislikes (comment_like)
      const likesRes = await coreClient.query(
        `SELECT "id", "commentId", "userId", "type", "createdAt" FROM "comment_like";`
      );
      for (const l of likesRes.rows) {
        await commentsClient.query(
          `INSERT INTO "comment_like" ("id", "commentId", "userId", "type", "createdAt")
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT ("commentId", "userId") DO NOTHING;`,
          [l.id, l.commentId, l.userId, l.type || "like", l.createdAt]
        );
        stats.transferred.likes += 1;
      }

      // 4. Transferência de denúncias (comment_report)
      const reportsRes = await coreClient.query(
        `SELECT "id", "commentId", "userId", "reason", "status", "resolvedAt", "resolvedBy", "createdAt" FROM "comment_report";`
      );
      for (const r of reportsRes.rows) {
        await commentsClient.query(
          `INSERT INTO "comment_report" ("id", "commentId", "userId", "reason", "status", "resolvedAt", "resolvedBy", "createdAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT ("commentId", "userId") DO NOTHING;`,
          [r.id, r.commentId, r.userId, r.reason, r.status || "pending", r.resolvedAt, r.resolvedBy, r.createdAt]
        );
        stats.transferred.reports += 1;
      }

      // 5. Transferência de presença de digitação (comment_typing)
      const typingRes = await coreClient.query(
        `SELECT "animeId", "episodeId", "userId", "expiresAt", "updatedAt" FROM "comment_typing";`
      );
      for (const t of typingRes.rows) {
        await commentsClient.query(
          `INSERT INTO "comment_typing" ("animeId", "episodeId", "userId", "expiresAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT ("animeId", "episodeId", "userId") DO NOTHING;`,
          [t.animeId, t.episodeId, t.userId, t.expiresAt, t.updatedAt]
        );
        stats.transferred.typing += 1;
      }

      await commentsClient.query("COMMIT");
      log("[comments-data-migrate] Transferência concluída e confirmada com sucesso.");
    } catch (err) {
      await commentsClient.query("ROLLBACK");
      throw err;
    }

    // 6. Validação de contagens finais em COMMENTS
    const destCommentCount = await commentsClient.query(`SELECT count(*)::int as count FROM "comment";`);
    const destLikeCount = await commentsClient.query(`SELECT count(*)::int as count FROM "comment_like";`);
    const destReportCount = await commentsClient.query(`SELECT count(*)::int as count FROM "comment_report";`);

    log(`[comments-data-migrate] Validação de Integridade — Destino Comentários: ${destCommentCount.rows[0].count} (Core: ${stats.core.comments})`);

    await coreClient.query("ROLLBACK"); // Fecha transação read-only do core

    return {
      success: true,
      dryRun: false,
      stats,
      validation: {
        commentsMatch: stats.core.comments === destCommentCount.rows[0].count,
        likesMatch: stats.core.likes === destLikeCount.rows[0].count,
        reportsMatch: stats.core.reports === destReportCount.rows[0].count,
      },
    };
  } catch (err) {
    errorLog("[comments-data-migrate] Falha na migração de dados:", sanitizeErrorMessage(err));
    throw err;
  } finally {
    if (coreClient) coreClient.release();
    if (commentsClient) commentsClient.release();
    await corePool.end();
    await commentsPool.end();
  }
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
  const isDryRun = process.argv.includes("--dry-run");
  runCommentsDataMigration({ dryRun: isDryRun })
    .then((res) => {
      console.log("[comments-data-migrate] Resultado:", JSON.stringify(res, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error("[comments-data-migrate] Erro fatal:", err?.message || err);
      process.exit(1);
    });
}

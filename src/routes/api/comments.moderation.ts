import { createFileRoute } from "@tanstack/react-router";
import { getSql, type Sql } from "@/lib/db";
import { getCommentsSql } from "@/lib/comments-db";
import { resolveApiUser } from "@/lib/auth/api-session";
import { isAuthorizedAdminAccount } from "@/lib/auth/admin-guard";
import {
  buildBannedCommentResponse,
  getActiveUserBan,
} from "@/lib/moderation-bans.server";
import { bumpRedisRoomVersion } from "@/lib/redis";
import {
  assertCommentsWritesAllowed,
  buildCommentsMaintenanceResponse,
  CommentsMaintenanceBlockedError,
} from "@/lib/settings/comments-maintenance.server";

const ALLOWED_REPORT_REASONS = new Set([
  "spam",
  "hate",
  "spoiler",
  "sexual",
  "harassment",
  "other",
]);

export async function handlePostCommentsModeration(
  request: Request,
  deps?: {
    getSql?: () => Promise<Sql>;
    getCommentsSql?: () => Promise<Sql>;
  },
): Promise<Response> {
  try {
    const coreSql = await (deps?.getSql ?? getSql)();
    const apiUser = await resolveApiUser(request, coreSql);

    if (!apiUser?.id) {
      return Response.json(
        { error: "É necessário estar autenticado para realizar esta ação." },
        { status: 401 },
      );
    }

    const isAdmin = await isAuthorizedAdminAccount({
      userId: apiUser.id,
      email: apiUser.email,
    });
    if (!isAdmin) {
      const activeBan = await getActiveUserBan(coreSql, apiUser.id);
      if (activeBan) {
        return buildBannedCommentResponse(activeBan);
      }
    }

    let body: any;
    try {
      body = await request.json();
    } catch {
      return Response.json(
        { error: "Formato de dados inválido (esperado JSON)." },
        { status: 400 },
      );
    }

    const commentId =
      typeof body?.commentId === "string" ? body.commentId.trim() : "";
    const action =
      typeof body?.action === "string" ? body.action.trim().toLowerCase() : "";

    if (!commentId) {
      return Response.json(
        { error: "O campo 'commentId' é obrigatório." },
        { status: 400 },
      );
    }

    if (action !== "spoiler" && action !== "spam" && action !== "report") {
      return Response.json(
        { error: "Ação de moderação inválida." },
        { status: 400 },
      );
    }

    const commentsSql = await (deps?.getCommentsSql ?? getCommentsSql)();

    // Verifica se o comentário existe no COMMENTS DB
    const commentCheck = await commentsSql.query(
      `
        select "id", "userId", "isSpoiler", "animeId", "episodeId"
        from "comment"
        where "id" = $1
        limit 1
      `,
      [commentId],
    );

    const commentRows: any[] = Array.isArray(commentCheck)
      ? commentCheck
      : (commentCheck as any)?.rows ?? [];

    if (commentRows.length === 0) {
      return Response.json(
        { error: "Comentário não encontrado." },
        { status: 404 },
      );
    }

    const targetComment = commentRows[0];

    if (action === "spoiler") {
      if (!isAdmin) {
        return Response.json(
          {
            error:
              "Apenas administradores do Hikari podem marcar ou desmarcar comentários como spoiler.",
          },
          { status: 403 },
        );
      }

      const targetSpoilerState =
        typeof body?.isSpoiler === "boolean" ? body.isSpoiler : true;

      await assertCommentsWritesAllowed(coreSql);

      // Altera o estado de spoiler do comentário (somente admin)
      await commentsSql.query(
        `
          update "comment"
          set
            "isSpoiler" = $1,
            "updatedAt" = CURRENT_TIMESTAMP
          where "id" = $2
        `,
        [targetSpoilerState, commentId],
      );

      void bumpRedisRoomVersion(targetComment.animeId, targetComment.episodeId);

      return Response.json({
        success: true,
        action: "spoiler",
        isSpoiler: targetSpoilerState,
      });
    }

    if (action === "spam" || action === "report") {
      if (action === "report" && String(commentRows[0].userId) === apiUser.id) {
        return Response.json(
          { error: "Não é permitido denunciar o próprio comentário." },
          { status: 400 },
        );
      }

      const rawReason =
        typeof body?.reason === "string" ? body.reason.trim().toLowerCase() : "";

      const reason =
        action === "spam"
          ? "spam"
          : ALLOWED_REPORT_REASONS.has(rawReason)
            ? rawReason
            : "other";

      const reportId = `cr-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

      await assertCommentsWritesAllowed(coreSql);

      // Insere ou atualiza o registro na tabela "comment_report" no COMMENTS DB
      await commentsSql.query(
        `
          insert into "comment_report" (
            "id",
            "commentId",
            "userId",
            "reason",
            "status",
            "createdAt"
          )
          values ($1, $2, $3, $4, 'pending', CURRENT_TIMESTAMP)
          on conflict ("commentId", "userId")
          do update set
            "reason" = $4,
            "status" = 'pending'
        `,
        [reportId, commentId, apiUser.id, reason],
      );

      return Response.json({
        success: true,
        action,
      });
    }

    return Response.json(
      { error: "Ação não processada." },
      { status: 400 },
    );
  } catch (error) {
    if (error instanceof CommentsMaintenanceBlockedError) {
      return buildCommentsMaintenanceResponse(error);
    }
    console.error("[api/comments/moderation] Erro ao moderar comentário:", error);
    return Response.json(
      { error: "Não foi possível realizar esta ação." },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/comments/moderation")({
  server: {
    handlers: {
      POST: async ({ request }) => handlePostCommentsModeration(request),
    },
  },
});

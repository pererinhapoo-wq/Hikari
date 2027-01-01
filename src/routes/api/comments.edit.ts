import { createFileRoute } from "@tanstack/react-router";
import { LegacyCoreDisabledError, type getSql, type Sql } from "@/lib/db";
import { resolveCommentsAuxClients } from "@/lib/comments-compat.server";
import { getCommentsSql } from "@/lib/comments-db";
import { resolveApiUser } from "@/lib/auth/api-session";
import { isAuthorizedAdminAccount } from "@/lib/auth/admin-guard";
import {
  buildBannedCommentResponse,
  getActiveUserBan,
} from "@/lib/moderation-bans.server";
import { bumpRedisRoomVersion } from "@/lib/redis";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
} from "@/lib/security/adaptive-gate.server";
import {
  deleteCommentTreeAndCleanupBlobs,
  deleteUnreferencedBlobsSafely,
} from "@/lib/storage/blob-cleanup.server";
import {
  assertCommentsWritesAllowed,
  buildCommentsMaintenanceResponse,
  CommentsMaintenanceBlockedError,
} from "@/lib/settings/comments-maintenance.server";

export interface CommentsEditDeps {
  evaluateGate?: typeof evaluateAdaptiveGate;
  getSql?: typeof getSql;
  getCommentsSql?: typeof getCommentsSql;
  resolveUser?: typeof resolveApiUser;
  isAdmin?: typeof isAuthorizedAdminAccount;
  getActiveBan?: typeof getActiveUserBan;
  bumpRoom?: typeof bumpRedisRoomVersion;
  deleteBlobs?: typeof deleteUnreferencedBlobsSafely;
  deleteCommentTree?: typeof deleteCommentTreeAndCleanupBlobs;
  del?: (urlOrPathname: string | string[], options?: { token?: string }) => Promise<void>;
  token?: string;
}

export async function handlePostCommentsEdit(
  request: Request,
  deps?: CommentsEditDeps,
): Promise<Response> {
  try {
    const gate = await (deps?.evaluateGate ?? evaluateAdaptiveGate)({
      request,
      scope: "comments_write",
    });
    if (gate.status !== "allow") {
      return buildAdaptiveGateErrorResponse(gate);
    }

    const { adminSql, authSql } = await resolveCommentsAuxClients(deps?.getSql);
    const apiUser = await (deps?.resolveUser ?? resolveApiUser)(
      request,
      authSql ?? undefined,
    );

    if (!apiUser?.id) {
      return Response.json(
        { error: "É necessário estar autenticado para modificar um comentário." },
        { status: 401 },
      );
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

    if (action !== "edit" && action !== "delete") {
      return Response.json(
        { error: "Ação inválida (esperado 'edit' ou 'delete')." },
        { status: 400 },
      );
    }

    const commentsSql = await (deps?.getCommentsSql ?? getCommentsSql)();

    // Busca o comentário no COMMENTS DB (incluindo imageUrl atual para eventual limpeza pós-commit)
    const commentCheck = await commentsSql.query(
      `
        select "id", "userId", "content", "imageUrl", "isSpoiler", "parentId", "animeId", "episodeId"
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
    const isOwner = String(targetComment.userId) === apiUser.id;
    const isAdmin = await (deps?.isAdmin ?? isAuthorizedAdminAccount)({
      userId: apiUser.id,
      email: apiUser.email,
    });

    if (!isOwner && !isAdmin) {
      return Response.json(
        { error: "Você não tem permissão para alterar este comentário." },
        { status: 403 },
      );
    }

    if (!isAdmin && adminSql) {
      const activeBan = await (deps?.getActiveBan ?? getActiveUserBan)(adminSql, apiUser.id);
      if (activeBan) {
        return buildBannedCommentResponse(activeBan);
      }
    }

    if (action === "edit") {
      const rawContent =
        typeof body?.content === "string" ? body.content.trim() : "";
      const isSpoiler = Boolean(body?.isSpoiler);

      const previousImageUrl: string | null =
        typeof targetComment.imageUrl === "string" && targetComment.imageUrl.trim()
          ? targetComment.imageUrl.trim()
          : null;

      let nextImageUrl: string | null = previousImageUrl;
      if (body?.removeImage === true || body?.imageUrl === null) {
        nextImageUrl = null;
      } else if (typeof body?.imageUrl === "string") {
        const trimmedImg = body.imageUrl.trim();
        if (!trimmedImg) {
          nextImageUrl = null;
        } else {
          if (trimmedImg.toLowerCase().startsWith("blob:") || trimmedImg.toLowerCase().startsWith("data:")) {
            return Response.json(
              { error: "A URL da imagem do comentário deve ser persistente (https://)." },
              { status: 400 },
            );
          }
          if (!/^https?:\/\/.+/i.test(trimmedImg) || trimmedImg.length > 2048) {
            return Response.json(
              { error: "URL de imagem do comentário inválida." },
              { status: 400 },
            );
          }
          nextImageUrl = trimmedImg;
        }
      }

      if (!rawContent && !nextImageUrl) {
        return Response.json(
          { error: "O conteúdo do comentário não pode estar vazio." },
          { status: 400 },
        );
      }

      if (rawContent.length > 5000) {
        return Response.json(
          { error: "O comentário excede o limite de 5.000 caracteres." },
          { status: 400 },
        );
      }

      await assertCommentsWritesAllowed(
        adminSql ??
          (async () => {
            const { getHikariAdminSql } = await import(
              "@/lib/hikari-admin-db.server"
            );
            return getHikariAdminSql();
          }),
      );

      const updateResult = await commentsSql.query(
        `
          update "comment"
          set
            "content" = $1,
            "isSpoiler" = $2,
            "imageUrl" = $3,
            "updatedAt" = CURRENT_TIMESTAMP
          where "id" = $4
          returning "id", "content", "imageUrl", "isSpoiler", "updatedAt"
        `,
        [rawContent, isSpoiler, nextImageUrl, commentId],
      );

      const updatedRows: any[] = Array.isArray(updateResult)
        ? updateResult
        : (updateResult as any)?.rows ?? [];

      const updated = updatedRows[0] ?? {
        id: commentId,
        content: rawContent,
        imageUrl: nextImageUrl,
        isSpoiler,
        updatedAt: new Date().toISOString(),
      };

      if (previousImageUrl && previousImageUrl !== nextImageUrl) {
        try {
          await (deps?.deleteBlobs ?? deleteUnreferencedBlobsSafely)(
            [previousImageUrl],
            {
              commentsSql: commentsSql as Sql,
              del: deps?.del,
              token: deps?.token,
              reason: "comment_edit",
            } as any,
          );
        } catch {
          // fail-open: falha de Blob não reverte edição já salva
        }
      }

      void (deps?.bumpRoom ?? bumpRedisRoomVersion)(
        targetComment.animeId,
        targetComment.episodeId,
      );

      return Response.json({
        comment: {
          id: String(updated.id),
          content: String(updated.content),
          imageUrl: updated.imageUrl ?? null,
          isSpoiler: Boolean(updated.isSpoiler),
          updatedAt:
            updated.updatedAt instanceof Date
              ? updated.updatedAt.toISOString()
              : new Date(updated.updatedAt).toISOString(),
        },
      });
    }

    if (action === "delete") {
      const maintenancePermit = await assertCommentsWritesAllowed(
        adminSql ??
          (async () => {
            const { getHikariAdminSql } = await import(
              "@/lib/hikari-admin-db.server"
            );
            return getHikariAdminSql();
          }),
      );
      if (deps?.deleteCommentTree) {
        await deps.deleteCommentTree(
          commentsSql as Sql,
          commentId,
          { adminSql: (adminSql ?? undefined) as Sql, del: deps.del, token: deps.token },
        );
      } else {
        await deleteCommentTreeAndCleanupBlobs(
          commentsSql as Sql,
          commentId,
          {
            adminSql: adminSql ?? undefined,
            del: deps?.del,
            token: deps?.token,
            maintenancePermit,
          },
        );
      }

      void (deps?.bumpRoom ?? bumpRedisRoomVersion)(
        targetComment.animeId,
        targetComment.episodeId,
      );

      return Response.json({
        success: true,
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
    if (error instanceof LegacyCoreDisabledError) {
      return Response.json({ error: error.message }, { status: 503 });
    }
    console.error("[api/comments/edit] Erro ao editar/excluir comentário:", error);
    return Response.json(
      { error: "Não foi possível realizar esta ação no comentário." },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/comments/edit")({
  server: {
    handlers: {
      POST: ({ request }) => handlePostCommentsEdit(request),
    },
  },
});


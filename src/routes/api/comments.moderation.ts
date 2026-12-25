import { createFileRoute } from "@tanstack/react-router";
import { getSql, type Sql } from "@/lib/db";
import { getCommentsSql } from "@/lib/comments-db";
import { getOperationsSql } from "@/lib/operations-db";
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
import {
  resolveCommentAnimeCandidateIds,
  resolveCommentEquivalentEpisodeIds,
  type ResolvedCommentAnimeCandidates,
  type ResolvedCommentEpisodeCandidates,
} from "@/lib/comments-identity.server";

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
    getOperationsSql?: () => Promise<Sql>;
    catalogReadSourceOverride?: "neon" | "turso";
    resolveAnimeCandidates?: (
      animeId: string,
    ) => Promise<ResolvedCommentAnimeCandidates>;
    resolveEquivalentEpisodeIds?: (
      candidateAnimeIds: string[],
      episodeId: string,
    ) => Promise<ResolvedCommentEpisodeCandidates>;
    resolveUser?: typeof resolveApiUser;
    isAdmin?: typeof isAuthorizedAdminAccount;
  },
): Promise<Response> {
  try {
    let coreSqlInstance: Sql | null = null;
    const ensureCoreSql = async (): Promise<Sql> => {
      if (!coreSqlInstance) {
        coreSqlInstance = await (deps?.getSql ?? getSql)();
      }
      return coreSqlInstance;
    };

    const apiUser = await (deps?.resolveUser ?? resolveApiUser)(request);

    if (!apiUser?.id) {
      return Response.json(
        { error: "É necessário estar autenticado para realizar esta ação." },
        { status: 401 },
      );
    }

    const isAdmin = await (deps?.isAdmin ?? isAuthorizedAdminAccount)({
      userId: apiUser.id,
      email: apiUser.email,
    });
    const operationsSqlLoader = deps?.getOperationsSql ?? getOperationsSql;
    if (!isAdmin) {
      const activeBan = await getActiveUserBan(
        null,
        apiUser.id,
        undefined,
        await operationsSqlLoader(),
      );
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

    if (
      action !== "spoiler" &&
      action !== "spam" &&
      action !== "report" &&
      action !== "pin" &&
      action !== "unpin"
    ) {
      return Response.json(
        { error: "Ação de moderação inválida." },
        { status: 400 },
      );
    }

    const commentsSql = await (deps?.getCommentsSql ?? getCommentsSql)();

    const commentCheck = await commentsSql.query(
      `
        select "id", "userId", "isSpoiler", "animeId", "episodeId", "parentId"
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

    if (action === "pin" || action === "unpin") {
      if (!isAdmin) {
        return Response.json(
          { error: "Apenas administradores autorizados podem fixar ou desafixar comentários." },
          { status: 403 },
        );
      }

      if (action === "pin" && targetComment.parentId !== null) {
        return Response.json(
          { error: "Apenas comentários principais (sem respostas) podem ser fixados." },
          { status: 400 },
        );
      }

      const moderationIdentityDeps = {
        ensureCoreSql,
        catalogReadSourceOverride: deps?.catalogReadSourceOverride,
        resolveAnimeCandidates: deps?.resolveAnimeCandidates,
        resolveEquivalentEpisodeIds: deps?.resolveEquivalentEpisodeIds,
      };
      const resolvedIdentity = await resolveCommentAnimeCandidateIds(
        targetComment.animeId,
        moderationIdentityDeps,
      );
      const canonicalAnimeId = resolvedIdentity.canonicalId || targetComment.animeId;
      const candidateAnimeIds =
        resolvedIdentity.candidateIds.length > 0
          ? resolvedIdentity.candidateIds
          : [targetComment.animeId];

      const resolvedEpisode = await resolveCommentEquivalentEpisodeIds(
        canonicalAnimeId,
        candidateAnimeIds,
        targetComment.episodeId,
        moderationIdentityDeps,
      );
      const canonicalEpisodeId =
        resolvedEpisode.canonicalEpisodeId || targetComment.episodeId;

      await assertCommentsWritesAllowed(operationsSqlLoader);

      if (action === "pin") {
        const prevPinned = await commentsSql.query(
          `select "commentId" from "comment_pinned" where "animeId" = $1 and "episodeId" = $2`,
          [canonicalAnimeId, canonicalEpisodeId]
        );
        const prevRows = Array.isArray(prevPinned) ? prevPinned : (prevPinned as any)?.rows ?? [];
        const prevCommentId = prevRows[0]?.commentId;

        await commentsSql.query(
          `
            insert into "comment_pinned" ("animeId", "episodeId", "commentId", "pinnedBy", "pinnedAt")
            values ($1, $2, $3, $4, CURRENT_TIMESTAMP)
            on conflict ("animeId", "episodeId")
            do update set
              "commentId" = excluded."commentId",
              "pinnedBy" = excluded."pinnedBy",
              "pinnedAt" = CURRENT_TIMESTAMP
          `,
          [canonicalAnimeId, canonicalEpisodeId, commentId, apiUser.id]
        );

        const idsToUpdate = [commentId];
        if (prevCommentId && prevCommentId !== commentId) {
          idsToUpdate.push(prevCommentId);
        }
        await commentsSql.query(
          `update "comment" set "updatedAt" = CURRENT_TIMESTAMP where "id" = any($1::text[])`,
          [idsToUpdate]
        );

        void bumpRedisRoomVersion(canonicalAnimeId, canonicalEpisodeId);

        return Response.json({
          success: true,
          action: "pin",
          commentId,
        });
      } else {
        await commentsSql.query(
          `delete from "comment_pinned" where "animeId" = $1 and "episodeId" = $2 and "commentId" = $3`,
          [canonicalAnimeId, canonicalEpisodeId, commentId]
        );

        await commentsSql.query(
          `update "comment" set "updatedAt" = CURRENT_TIMESTAMP where "id" = $1`,
          [commentId]
        );

        void bumpRedisRoomVersion(canonicalAnimeId, canonicalEpisodeId);

        return Response.json({
          success: true,
          action: "unpin",
          commentId,
        });
      }
    }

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

      await assertCommentsWritesAllowed(operationsSqlLoader);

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

      await assertCommentsWritesAllowed(operationsSqlLoader);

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

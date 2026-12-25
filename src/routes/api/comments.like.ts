import { createFileRoute } from "@tanstack/react-router";
import { getSql, type Sql } from "@/lib/db";
import { getCommentsSql } from "@/lib/comments-db";
import { getOperationsSql } from "@/lib/operations-db";
import {
  fetchProfileIdentityByUserId,
  fetchProfileMapByUserIds,
} from "@/lib/profile-db";
import { resolveApiUser } from "@/lib/auth/api-session";
import {
  buildBannedCommentResponse,
  getActiveUserBan,
} from "@/lib/moderation-bans.server";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
} from "@/lib/security/adaptive-gate.server";
import {
  assertCommentsWritesAllowed,
  buildCommentsMaintenanceResponse,
  CommentsMaintenanceBlockedError,
} from "@/lib/settings/comments-maintenance.server";
import { resolveCommentAuthUserSql } from "@/lib/comments-identity.server";

async function resolveCoreActorDisplayName(
  coreSql: Sql,
  userId: string,
  fallbackName: string,
  profileSqlOverride?: Sql,
): Promise<string> {
  const [res, profile] = await Promise.all([
    coreSql.query(
      `
        select nullif(trim(u."name"), '') as "userName"
        from "user" u
        where u."id" = $1
        limit 1
      `,
      [userId],
    ),
    fetchProfileIdentityByUserId(userId, profileSqlOverride),
  ]);
  const rows: any[] = Array.isArray(res) ? res : (res as any)?.rows ?? [];
  const profileNick = profile?.nick ? String(profile.nick).trim() : "";
  const coreName = rows[0]?.userName ? String(rows[0].userName).trim() : "";
  return profileNick || coreName || fallbackName;
}

export async function handlePostCommentLike(
  request: Request,
  deps?: {
    getSql?: () => Promise<Sql>;
    getAuthSql?: () => Promise<Sql>;
    getCommentsSql?: () => Promise<Sql>;
    getProfileSql?: () => Promise<Sql>;
    getOperationsSql?: () => Promise<Sql>;
    resolveUser?: typeof resolveApiUser;
    evaluateGate?: typeof evaluateAdaptiveGate;
  },
): Promise<Response> {
  try {
    const gate = await (deps?.evaluateGate ?? evaluateAdaptiveGate)({
      request,
      scope: "comments_write",
    });
    if (gate.status !== "allow") {
      return buildAdaptiveGateErrorResponse(gate);
    }

    let coreSqlInstance: Sql | null = null;
    let coreSqlUnavailable = false;
    const tryGetCoreSql = async (): Promise<Sql | null> => {
      if (coreSqlInstance) return coreSqlInstance;
      if (coreSqlUnavailable) return null;
      try {
        coreSqlInstance = await (deps?.getSql ?? getSql)();
        return coreSqlInstance;
      } catch {
        coreSqlUnavailable = true;
        return null;
      }
    };

    const apiUser = await (deps?.resolveUser ?? resolveApiUser)(request);

    if (!apiUser?.id) {
      return Response.json(
        { error: "É necessário estar autenticado para reagir a um comentário." },
        { status: 401 },
      );
    }

    const operationsSqlLoader = deps?.getOperationsSql ?? getOperationsSql;
    const activeBan = await getActiveUserBan(
      null,
      apiUser.id,
      undefined,
      await operationsSqlLoader(),
    );
    if (activeBan) {
      return buildBannedCommentResponse(activeBan);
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
    const reaction =
      body?.reaction === undefined
        ? "like"
        : typeof body?.reaction === "string"
          ? body.reaction.trim().toLowerCase()
          : "";

    if (!commentId) {
      return Response.json(
        { error: "O campo 'commentId' é obrigatório." },
        { status: 400 },
      );
    }

    if (reaction !== "like" && reaction !== "dislike") {
      return Response.json(
        { error: "A reação deve ser 'like' ou 'dislike'." },
        { status: 400 },
      );
    }

    const commentsSql = await (deps?.getCommentsSql ?? getCommentsSql)();

    // 1. Consulta unificada no COMMENTS DB (existência do comentário + reação atual do usuário)
    const contextResult = await commentsSql.query(
      `
        select
          c."id" as "commentId",
          c."userId" as "commentAuthorId",
          c."animeId",
          c."episodeId",
          cl."id" as "existingReactionId",
          cl."type" as "existingReactionType"
        from "comment" c
        left join "comment_like" cl
          on cl."commentId" = c."id" and cl."userId" = $2
        where c."id" = $1
        limit 1
      `,
      [commentId, apiUser.id],
    );

    const contextRows: any[] = Array.isArray(contextResult)
      ? contextResult
      : (contextResult as any)?.rows ?? [];

    if (contextRows.length === 0) {
      return Response.json(
        { error: "Comentário não encontrado." },
        { status: 404 },
      );
    }

    const targetComment = contextRows[0];
    const commentAuthorId = targetComment?.commentAuthorId
      ? String(targetComment.commentAuthorId)
      : "";
    const targetAnimeId = targetComment?.animeId
      ? String(targetComment.animeId)
      : null;
    const targetEpisodeId = targetComment?.episodeId
      ? String(targetComment.episodeId)
      : null;

    const hasExisting = Boolean(targetComment?.existingReactionId);
    const existingType = targetComment?.existingReactionType || (hasExisting ? "like" : null);
    const wasLikedBefore = Boolean(hasExisting && existingType === "like");

    // Bloqueio mútuo (CORE DB): impede reações se houver bloqueio entre o usuário e o autor do comentário
    if (commentAuthorId && commentAuthorId !== apiUser.id) {
      const blockSql = await tryGetCoreSql();
      if (blockSql) {
        let blockRows: any[] = [];
        try {
          const blockCheck = await blockSql.query(
            `
              select 1 from "user_block"
              where ("blockerId" = $1 and "blockedId" = $2)
                 or ("blockerId" = $2 and "blockedId" = $1)
              limit 1
            `,
            [apiUser.id, commentAuthorId],
          );
          blockRows = Array.isArray(blockCheck)
            ? blockCheck
            : (blockCheck as any)?.rows ?? [];
        } catch (blockError) {
          console.warn(
            "[api/comments/like] Aviso: falha ao verificar user_block no CORE (fail-open):",
            blockError instanceof Error ? blockError.message : blockError,
          );
        }

        if (blockRows.length > 0) {
          return Response.json(
            {
              error:
                "Não é possível reagir a este comentário devido a um bloqueio ativo entre os usuários.",
            },
            { status: 403 },
          );
        }
      }
    }

    await assertCommentsWritesAllowed(operationsSqlLoader);

    let userReaction: "like" | "dislike" | null = null;

    // 2. Operação atômica de mutação no COMMENTS DB
    if (hasExisting && existingType === reaction) {
      await commentsSql.query(
        `
          delete from "comment_like"
          where "commentId" = $1 and "userId" = $2
        `,
        [commentId, apiUser.id],
      );
      userReaction = null;
    } else {
      const reactionId = `cl-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      await commentsSql.query(
        `
          insert into "comment_like" ("id", "commentId", "userId", "type", "createdAt")
          values ($1, $2, $3, $4, CURRENT_TIMESTAMP)
          on conflict ("commentId", "userId")
          do update set "type" = excluded."type"
        `,
        [reactionId, commentId, apiUser.id, reaction],
      );
      userReaction = reaction;
    }

    // 3. Contagem consolidada em uma única consulta agregada no COMMENTS DB
    const countsResult = await commentsSql.query(
      `
        select
          count(*) filter (where "type" = 'like' or "type" is null)::int as "likes",
          count(*) filter (where "type" = 'dislike')::int as "dislikes"
        from "comment_like"
        where "commentId" = $1
      `,
      [commentId],
    );

    const countsRows: any[] = Array.isArray(countsResult)
      ? countsResult
      : (countsResult as any)?.rows ?? [];

    const counts = countsRows[0] ?? {
      likes: 0,
      dislikes: 0,
    };

    // 4. Sincronização de notificação no CORE DB (apenas se o autor for outro usuário e CORE estiver disponível)
    if (commentAuthorId && commentAuthorId !== apiUser.id) {
      try {
        const notifSql = await tryGetCoreSql();
        if (notifSql) {
          const profileSql = deps?.getProfileSql
            ? await deps.getProfileSql()
            : undefined;
          const authUserSql = await resolveCommentAuthUserSql({
            getAuthSql: deps?.getAuthSql,
            hasExplicitCoreSqlOverride: Boolean(deps?.getSql),
            ensureCoreSql: async () => notifSql,
          });
          if (userReaction === "like") {
            const actorName = await resolveCoreActorDisplayName(
              authUserSql,
              apiUser.id,
              apiUser.name || "Usuário",
              profileSql,
            );
            const likeMessage = `${actorName} curtiu seu comentário.`;

            // Busca notificação existente no CORE DB
            const existingNotifResult = await notifSql.query(
              `
                select "id", "actorId"
                from "notification"
                where "userId" = $1
                  and "type" = 'comment_like'
                  and "commentId" = $2
                order by "createdAt" desc
              `,
              [commentAuthorId, commentId],
            );
          const existingNotifRows: any[] = Array.isArray(existingNotifResult)
            ? existingNotifResult
            : (existingNotifResult as any)?.rows ?? [];

            if (existingNotifRows.length > 0) {
              const keepId = String(existingNotifRows[0].id);

              if (existingNotifRows.length > 1) {
                await notifSql.query(
                  `
                    delete from "notification"
                    where "userId" = $1
                      and "type" = 'comment_like'
                      and "commentId" = $2
                      and "id" <> $3
                  `,
                  [commentAuthorId, commentId, keepId],
                );
              }

              if (String(existingNotifRows[0].actorId ?? "") !== apiUser.id) {
                await notifSql.query(
                  `
                    update "notification"
                    set
                      "actorId" = $1,
                      "message" = $2,
                      "read" = false,
                      "createdAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
                      "animeId" = $3,
                      "episodeId" = $4
                    where "id" = $5
                  `,
                  [
                    apiUser.id,
                    likeMessage,
                    targetAnimeId,
                    targetEpisodeId,
                    keepId,
                  ],
                );
              } else {
                await notifSql.query(
                  `
                    update "notification"
                    set
                      "message" = $1,
                      "animeId" = $2,
                      "episodeId" = $3
                    where "id" = $4
                  `,
                  [likeMessage, targetAnimeId, targetEpisodeId, keepId],
                );
              }
            } else {
              const notificationId = `notif-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
              const dedupKey = `comment_like:${commentAuthorId}:${commentId}`;
              await notifSql.query(
                `
                  insert into "notification" (
                    "id",
                    "userId",
                    "actorId",
                    "type",
                    "message",
                    "read",
                    "createdAt",
                    "commentId",
                    "animeId",
                    "episodeId",
                    "dedupKey"
                  )
                  values (
                    $1,
                    $2,
                    $3,
                    'comment_like',
                    $4,
                    false,
                    (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
                    $5,
                    $6,
                    $7,
                    $8
                  )
                  on conflict ("dedupKey") do update
                  set
                    "actorId" = excluded."actorId",
                    "message" = excluded."message",
                    "read" = false,
                    "createdAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
                    "animeId" = coalesce(excluded."animeId", "notification"."animeId"),
                    "episodeId" = coalesce(excluded."episodeId", "notification"."episodeId")
                `,
                [
                  notificationId,
                  commentAuthorId,
                  apiUser.id,
                  likeMessage,
                  commentId,
                  targetAnimeId,
                  targetEpisodeId,
                  dedupKey,
                ],
              );
            }
          } else if (wasLikedBefore) {
            // Busca no COMMENTS DB o próximo liker recente e hidrata o nome no CORE2/CORE + PROFILE DB
            const remainingCandidatesResult = await commentsSql.query(
              `
                select cl."userId"
                from "comment_like" cl
                where cl."commentId" = $1
                  and (cl."type" = 'like' or cl."type" is null)
                  and cl."userId" <> $2
                order by cl."createdAt" desc
                limit 10
              `,
              [commentId, commentAuthorId],
            );
            const candidateRows: any[] = Array.isArray(remainingCandidatesResult)
              ? remainingCandidatesResult
              : (remainingCandidatesResult as any)?.rows ?? [];
            const candidateUserIds = candidateRows
              .map((r) => String(r?.userId || "").trim())
              .filter(Boolean);

            let remainingLiker: { userId: string; actorName: string } | null = null;
            if (candidateUserIds.length > 0) {
              const [coreUsersRes, profileMap] = await Promise.all([
                authUserSql.query(
                  `
                    select
                      u."id" as "userId",
                      nullif(trim(u."name"), '') as "userName"
                    from "user" u
                    where u."id" = any($1::text[])
                  `,
                  [candidateUserIds],
                ),
                fetchProfileMapByUserIds(candidateUserIds, profileSql),
              ]);
              const coreUsersRows: any[] = Array.isArray(coreUsersRes)
                ? coreUsersRes
                : (coreUsersRes as any)?.rows ?? [];
              const nameById = new Map<string, string>();
              for (const row of coreUsersRows) {
                const uid = String(row?.userId || "").trim();
                if (!uid) continue;
                const profileNick = profileMap.get(uid)?.nick?.trim() || "";
                const coreName = row?.userName ? String(row.userName).trim() : "";
                nameById.set(uid, profileNick || coreName || "Usuário");
              }
              for (const cid of candidateUserIds) {
                const actorName = nameById.get(cid);
                if (actorName !== undefined) {
                  remainingLiker = { userId: cid, actorName };
                  break;
                }
              }
            }

            if (remainingLiker?.userId) {
              const remainingMessage = `${remainingLiker.actorName} curtiu seu comentário.`;
              await notifSql.query(
                `
                  update "notification"
                  set
                    "actorId" = $1,
                    "message" = $2
                  where "userId" = $3
                    and "type" = 'comment_like'
                    and "commentId" = $4
                `,
                [
                  remainingLiker.userId,
                  remainingMessage,
                  commentAuthorId,
                  commentId,
                ],
              );
            } else {
              await notifSql.query(
                `
                  delete from "notification"
                  where "userId" = $1
                    and "type" = 'comment_like'
                    and "commentId" = $2
                `,
                [commentAuthorId, commentId],
              );
            }
          }
        }
      } catch (notifError) {
        console.error(
          "[api/comments/like] Erro ao sincronizar notificação de curtida:",
          notifError,
        );
      }
    }

    return Response.json({
      likes: Number(counts.likes) || 0,
      dislikes: Number(counts.dislikes) || 0,
      liked: userReaction === "like",
      disliked: userReaction === "dislike",
      userReaction,
    });
  } catch (error) {
    if (error instanceof CommentsMaintenanceBlockedError) {
      return buildCommentsMaintenanceResponse(error);
    }
    console.error("[api/comments/like] Erro ao registrar reação:", error);
    return Response.json(
      { error: "Não foi possível registrar a reação." },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/comments/like")({
  server: {
    handlers: {
      POST: async ({ request }) => handlePostCommentLike(request),
    },
  },
});

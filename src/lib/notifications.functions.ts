import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { authMiddleware } from "@/lib/auth/middleware";
import { getLegacyCoreSql, isLegacyCoreDisabled, type Sql } from "@/lib/db";
import { getCommentsSql } from "@/lib/comments-db";
import { getSocialSql } from "@/lib/social-db";
import {
  getBlockedUserIds,
  socialFilterFollowingSet,
  socialFilterPendingRequestsSet,
} from "@/lib/social-queries";
import type {
  CreateNotificationParams,
  DispatchEpisodeNotificationsParams,
  NotificationType,
} from "@/lib/notification-create.server";

export type {
  CreateNotificationParams,
  DispatchEpisodeNotificationsParams,
  NotificationType,
};

export async function executeCreateNotification(
  sql: Sql,
  params: CreateNotificationParams,
): Promise<{ success: boolean; notificationId?: string; reason?: string }> {
  const { executeCreateNotification: runCreateNotification } = await import(
    "@/lib/notification-create.server"
  );
  return runCreateNotification(sql, params);
}

export async function dispatchEpisodePublishedNotifications(
  sql: Sql,
  params: DispatchEpisodeNotificationsParams,
): Promise<{
  notifiedCount: number;
  excludedUserIds: string[];
  resolvedAuthorId: string | null;
}> {
  const { dispatchEpisodePublishedNotifications: runDispatch } = await import(
    "@/lib/notification-create.server"
  );
  return runDispatch(sql, params);
}

export type NotificationItem = {
  id: string;
  type: string;
  message: string;
  read: boolean;
  createdAt: string;

  actorId: string | null;
  actorName: string | null;
  actorNick: string | null;
  actorImage: string | null;

  commentId: string | null;
  animeId: string | null;
  episodeId: string | null;

  animeTitle?: string | null;
  animeCover?: string | null;
  animeSeasonNumber?: number | null;

  commentContent?: string | null;
  commentHasMedia?: boolean;
  commentIsSpoiler?: boolean;

  parentCommentId?: string | null;
  parentCommentContent?: string | null;
  parentCommentHasMedia?: boolean;
  parentCommentIsSpoiler?: boolean;
  parentCommentAuthorName?: string | null;

  commentLikes?: number;
  likeAvatars?: Array<{
    id: string;
    name: string | null;
    nick?: string | null;
    image: string | null;
  }>;

  isFollowingActor?: boolean;
  hasPendingFollowRequestToActor?: boolean;
  actorAllowFollowers?: boolean;
  groupedIds?: string[];
  groupedFollowers?: Array<{
    id: string;
    name: string | null;
    nick: string | null;
    image: string | null;
  }>;
  totalFollowersCount?: number;
};

export type GetNotificationsParams = {
  limit?: number;
  offset?: number;
  filter?: "all" | "unread";
};

export type GetNotificationsResult = {
  notifications: NotificationItem[];
  unreadCount: number;
  totalCount: number;
  hasMore: boolean;
  limit: number;
  offset: number;
  nextOffset: number;
};



export interface RawNotificationRow {
  id: string;
  type: string;
  message: string;
  read: boolean;
  createdAt: string;
  actorId: string | null;
  actorName: string | null;
  actorNick: string | null;
  actorImage: string | null;
  actorAllowFollowers?: boolean;
  commentId: string | null;
  animeId: string | null;
  episodeId: string | null;
  commentContent: string | null;
  commentImageUrl: string | null;
  commentIsSpoiler: boolean | null;
  parentCommentId: string | null;
  parentCommentContent: string | null;
  parentCommentImageUrl: string | null;
  parentCommentIsSpoiler: boolean | null;
  parentCommentAuthorName: string | null;
  commentLikes: number | null;
  dedupKey?: string | null;
}

import { FALLBACK_ANIMES } from "@/lib/fallback-catalog";
import { resolveCatalogMetadataMap } from "@/lib/anime-identity";
import { displayTitle } from "@/lib/types";

const ANIME_META_TTL_MS = 1000 * 60 * 30;

type CachedAnimeMeta = {
  title: string | null;
  cover: string | null;
  seasonNumber: number | null;
  expiresAt: number;
};

const animeMetaCache = new Map<string, CachedAnimeMeta>();

function extractSeasonNumberFromText(value: string | null | undefined): number | null {
  if (!value) return null;
  const text = value.trim();
  if (!text) return null;

  const patterns = [
    /\b(?:season|temporada)\s*(\d{1,2})\b/i,
    /\b(\d{1,2})\s*(?:ª|º|a|o)\s*temporada\b/i,
    /\b(\d{1,2})(?:st|nd|rd|th)\s+season\b/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 50) {
        return parsed;
      }
    }
  }

  return null;
}

function inferSeasonNumber(params: {
  titles: Array<string | null | undefined>;
  format?: string | null;
  tvPrequelCount?: number;
}): number | null {
  for (const title of params.titles) {
    const explicit = extractSeasonNumberFromText(title);
    if (explicit !== null) {
      return explicit;
    }
  }

  const normalizedFormat = (params.format ?? "").toUpperCase();
  if (
    normalizedFormat === "TV" ||
    normalizedFormat === "TV_SHORT" ||
    normalizedFormat === "ONA"
  ) {
    const prequels = Math.max(0, Number(params.tvPrequelCount ?? 0) || 0);
    return prequels + 1;
  }

  return null;
}

export async function resolveAnimeMetadataMap(
  animeIds: string[],
  sqlOverride?: Sql | null,
): Promise<
  Map<
    string,
    {
      title: string | null;
      cover: string | null;
      seasonNumber: number | null;
      canonicalId?: string | null;
    }
  >
> {
  const result = new Map<
    string,
    {
      title: string | null;
      cover: string | null;
      seasonNumber: number | null;
      canonicalId?: string | null;
    }
  >();
  const cleanIds = Array.from(
    new Set(animeIds.map((raw) => raw.trim()).filter(Boolean)),
  );
  if (cleanIds.length === 0) {
    return result;
  }

  // 1. Consulta prioritária no catálogo local do PostgreSQL (ativos + aliases + tombstones)
  try {
    const dbSql = sqlOverride !== undefined ? sqlOverride : await getLegacyCoreSql("Notificações");
    if (dbSql) {
      const dbMetaMap = await resolveCatalogMetadataMap(dbSql, cleanIds);
      for (const reqId of cleanIds) {
        const dbMeta = dbMetaMap.get(reqId);
        if (!dbMeta) continue;
        result.set(reqId, {
          title: dbMeta.title || null,
          cover: dbMeta.cover || null,
          seasonNumber: inferSeasonNumber({
            titles: [
              dbMeta.titleEnglish,
              dbMeta.titleRomaji,
              dbMeta.titleNative,
              dbMeta.title,
            ],
            format: dbMeta.format,
          }),
          canonicalId: dbMeta.isActive ? dbMeta.canonicalId : reqId,
        });
      }
    }
  } catch {
    // Fail-open quando banco não está disponível (ex: testes unitários isolados)
  }

  const now = Date.now();
  const numericToFetch: number[] = [];

  for (const id of cleanIds) {
    if (result.has(id)) continue;

    const cached = animeMetaCache.get(id);
    if (cached && cached.expiresAt > now) {
      result.set(id, {
        title: cached.title,
        cover: cached.cover,
        seasonNumber: cached.seasonNumber,
      });
      continue;
    }

    const numericId = Number(id);
    const fallback = FALLBACK_ANIMES.find(
      (a) =>
        a.id === id ||
        (!Number.isNaN(numericId) &&
          numericId > 0 &&
          (a.anilistId === numericId || a.malId === numericId)),
    );

    if (fallback) {
      const meta = {
        title: displayTitle(fallback) || null,
        cover: fallback.cover || null,
        seasonNumber: inferSeasonNumber({
          titles: [
            fallback.titles.english,
            fallback.titles.romaji,
            fallback.titles.native,
          ],
          format: fallback.format,
        }),
      };
      result.set(id, meta);
      animeMetaCache.set(id, { ...meta, expiresAt: now + ANIME_META_TTL_MS });
      continue;
    }

    if (Number.isInteger(numericId) && numericId > 0) {
      numericToFetch.push(numericId);
    }
  }

  if (numericToFetch.length > 0) {
    try {
      const uniqueNumeric = Array.from(new Set(numericToFetch)).slice(0, 50);
      const { handleProxyRequest } = await import("@/routes/api-anilist");
      const response = await handleProxyRequest(
        new Request("https://hikari.internal/api-anilist", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            query: `
            query ($ids: [Int]) {
              Page(perPage: 50) {
                media(id_in: $ids, type: ANIME) {
                  id
                  format
                  title {
                    english
                    romaji
                    native
                  }
                  coverImage {
                    extraLarge
                    large
                  }
                  relations {
                    edges {
                      relationType(version: 2)
                      node {
                        id
                        type
                        format
                      }
                    }
                  }
                }
              }
            }
          `,
            variables: { ids: uniqueNumeric },
          }),
        }),
        {
          query: `
            query ($ids: [Int]) {
              Page(perPage: 50) {
                media(id_in: $ids, type: ANIME) {
                  id
                  format
                  title {
                    english
                    romaji
                    native
                  }
                  coverImage {
                    extraLarge
                    large
                  }
                  relations {
                    edges {
                      relationType(version: 2)
                      node {
                        id
                        type
                        format
                      }
                    }
                  }
                }
              }
            }
          `,
          variables: { ids: uniqueNumeric },
        },
      );

      if (response.ok) {
        const json = (await response.json()) as {
          data?: {
            Page?: {
              media?: Array<{
                id?: number;
                format?: string | null;
                title?: {
                  english?: string | null;
                  romaji?: string | null;
                  native?: string | null;
                } | null;
                coverImage?: {
                  extraLarge?: string | null;
                  large?: string | null;
                } | null;
                relations?: {
                  edges?: Array<{
                    relationType?: string | null;
                    node?: {
                      id?: number;
                      type?: string | null;
                      format?: string | null;
                    } | null;
                  }> | null;
                } | null;
              }>;
            };
          };
        };

        const mediaList = json?.data?.Page?.media ?? [];
        for (const media of mediaList) {
          if (!media?.id) continue;
          const key = String(media.id);
          const title =
            media.title?.english?.trim() ||
            media.title?.romaji?.trim() ||
            media.title?.native?.trim() ||
            null;
          const cover =
            media.coverImage?.extraLarge?.trim() ||
            media.coverImage?.large?.trim() ||
            null;

          const tvPrequelCount = (media.relations?.edges ?? []).filter(
            (edge) => {
              const rel = (edge?.relationType ?? "").toUpperCase();
              const nodeType = (edge?.node?.type ?? "").toUpperCase();
              const nodeFormat = (edge?.node?.format ?? "").toUpperCase();
              return (
                rel === "PREQUEL" &&
                nodeType === "ANIME" &&
                (nodeFormat === "TV" ||
                  nodeFormat === "TV_SHORT" ||
                  nodeFormat === "ONA")
              );
            },
          ).length;

          const seasonNumber = inferSeasonNumber({
            titles: [
              media.title?.english,
              media.title?.romaji,
              media.title?.native,
            ],
            format: media.format,
            tvPrequelCount,
          });

          result.set(key, { title, cover, seasonNumber });
          animeMetaCache.set(key, {
            title,
            cover,
            seasonNumber,
            expiresAt: now + ANIME_META_TTL_MS,
          });
        }
      }
    } catch {
      // Falha silenciosa de metadados externos: a notificação continua sendo exibida normalmente.
    }
  }

  return result;
}

/**
 * Reconcilia banimentos temporários expirados do usuário sob demanda antes de listar/contar notificações,
 * garantindo entrega confiável da notificação de liberação compatível com arquitetura serverless/sem cron.
 */
async function reconcileUserBanOnNotificationRead(sql: Sql, userId: string): Promise<void> {
  try {
    const { getActiveUserBan } = await import("@/lib/moderation-bans.server");
    await getActiveUserBan(sql, userId);
  } catch {
    // Fail-open para não bloquear carregamento de notificações
  }
}

/**
 * Consulta lista de notificações do usuário com suporte a paginação e isolamento.
 * Isola consultas de `"comment"` e `"comment_like"` no banco COMMENTS sem joins entre bancos.
 */
export async function executeGetNotifications(
  sql: Sql,
  userId: string,
  params?: GetNotificationsParams,
  socialSqlOverride?: Sql,
  commentsSqlOverride?: Sql,
  profileSqlOverride?: Sql,
): Promise<GetNotificationsResult> {
  await reconcileUserBanOnNotificationRead(sql, userId);

  const limit = Math.min(50, Math.max(1, Number(params?.limit ?? 20)));
  const offset = Math.max(0, Number(params?.offset ?? 0));
  const filter = params?.filter === "unread" ? "unread" : "all";

  // 1. Busca metadados leves das notificações no CORE (sem tocar em "comment" ou "comment_like")
  const [candidateRows, unreadCandidateRows] = await Promise.all([
    sql<{
      id: string;
      type: string;
      read: boolean;
      commentId: string | null;
    }>`
      select n."id", n."type", n."read", n."commentId"
      from "notification" n
      where n."userId" = ${userId}
        and (${filter} = 'all' or n."read" = false)
        and (
          n."actorId" is null
          or not exists (
            select 1 from "user_block" ub
            where (ub."blockerId" = ${userId} and ub."blockedId" = n."actorId")
               or (ub."blockerId" = n."actorId" and ub."blockedId" = ${userId})
          )
        )
      order by n."createdAt" desc, n."id" desc
    `,
    filter === "unread"
      ? Promise.resolve<
          Array<{ id: string; type: string; read: boolean; commentId: string | null }>
        >([])
      : sql<{
          id: string;
          type: string;
          read: boolean;
          commentId: string | null;
        }>`
          select n."id", n."type", n."read", n."commentId"
          from "notification" n
          where n."userId" = ${userId}
            and n."read" = false
            and (
              n."actorId" is null
              or not exists (
                select 1 from "user_block" ub
                where (ub."blockerId" = ${userId} and ub."blockedId" = n."actorId")
                   or (ub."blockerId" = n."actorId" and ub."blockedId" = ${userId})
              )
            )
          order by n."createdAt" desc, n."id" desc
        `,
  ]);

  const allCheckedPool = filter === "unread" ? candidateRows : [...candidateRows, ...unreadCandidateRows];
  const allReferencedCommentIds = Array.from(
    new Set(
      allCheckedPool
        .map((r) => (r.commentId ? String(r.commentId) : ""))
        .filter(Boolean),
    ),
  );
  const allLikeCommentIds = Array.from(
    new Set(
      allCheckedPool
        .filter((r) => r.type === "comment_like" && Boolean(r.commentId))
        .map((r) => String(r.commentId)),
    ),
  );

  let commentsSql: Sql | null = commentsSqlOverride ?? null;
  const existingCommentIds = new Set<string>();
  const commentLikesCountMap = new Map<string, number>();

  if (allReferencedCommentIds.length > 0) {
    commentsSql = commentsSql ?? (await getCommentsSql());
    const [existingRows, likeCountRows] = await Promise.all([
      commentsSql<{ id: string }>`
        select c."id"
        from "comment" c
        where c."id" = any(${allReferencedCommentIds}::text[])
      `,
      allLikeCommentIds.length > 0
        ? commentsSql<{ commentId: string; likesCount: number }>`
            select
              cl."commentId",
              count(*)::int as "likesCount"
            from "comment_like" cl
            where (cl."type" = 'like' or cl."type" is null)
              and cl."userId" <> ${userId}
              and cl."commentId" = any(${allLikeCommentIds}::text[])
            group by cl."commentId"
          `
        : Promise.resolve<Array<{ commentId: string; likesCount: number }>>([]),
    ]);

    for (const r of existingRows) {
      if (r?.id) existingCommentIds.add(String(r.id));
    }
    for (const r of likeCountRows) {
      if (r?.commentId) {
        commentLikesCountMap.set(String(r.commentId), Number(r.likesCount ?? 0) || 0);
      }
    }
  }

  const isNotificationCandidateValid = (r: {
    type: string;
    commentId: string | null;
  }): boolean => {
    if (r.commentId && !existingCommentIds.has(String(r.commentId))) {
      return false;
    }
    if (r.type === "comment_like") {
      if (!r.commentId) return false;
      return (commentLikesCountMap.get(String(r.commentId)) ?? 0) > 0;
    }
    return true;
  };

  const validCandidates = candidateRows.filter(isNotificationCandidateValid);
  const validUnreadCandidates =
    filter === "unread"
      ? validCandidates
      : unreadCandidateRows.filter(isNotificationCandidateValid);

  const totalCount = validCandidates.length;
  const unreadCount = validUnreadCandidates.length;
  const slicedCandidates = validCandidates.slice(offset, offset + limit + 1);
  const hasMore = slicedCandidates.length > limit;
  const pageCandidates = hasMore ? slicedCandidates.slice(0, limit) : slicedCandidates;
  const pageIds = pageCandidates.map((r) => String(r.id));

  // 2. Busca detalhes das notificações e nome/imagem base da conta no CORE
  type CoreNotificationPageRow = {
    id: string;
    type: string;
    message: string;
    read: boolean;
    createdAt: string;
    actorId: string | null;
    userActorName: string | null;
    userActorImage: string | null;
    commentId: string | null;
    animeId: string | null;
    episodeId: string | null;
  };

  const corePageRows: CoreNotificationPageRow[] =
    pageIds.length > 0
      ? await sql<CoreNotificationPageRow>`
          select
            n."id",
            n."type",
            n."message",
            n."read",
            to_char(n."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAt",
            n."actorId",
            u."name" as "userActorName",
            u."image" as "userActorImage",
            n."commentId",
            nullif(trim(n."animeId"), '') as "animeId",
            nullif(trim(n."episodeId"), '') as "episodeId"
          from "notification" n
          left join "user" u on u."id" = n."actorId"
          where n."id" = any(${pageIds}::text[])
          order by n."createdAt" desc, n."id" desc
        `
      : [];

  // 3. Hidrata comentários/respostas e curtidores da página atual no COMMENTS DB
  const pageCommentIds = Array.from(
    new Set(
      corePageRows
        .map((r) => (r.commentId ? String(r.commentId) : ""))
        .filter(Boolean),
    ),
  );
  const pageLikeCommentIds = Array.from(
    new Set(
      corePageRows
        .filter((r) => r.type === "comment_like" && Boolean(r.commentId))
        .map((r) => String(r.commentId)),
    ),
  );

  type CommentPageMetaRow = {
    id: string;
    animeId: string | null;
    episodeId: string | null;
    content: string | null;
    imageUrl: string | null;
    isSpoiler: boolean | null;
    parentId: string | null;
    parentContent: string | null;
    parentImageUrl: string | null;
    parentIsSpoiler: boolean | null;
    parentUserId: string | null;
  };

  const commentMetaById = new Map<string, CommentPageMetaRow>();
  const likerIdsByCommentId = new Map<string, string[]>();
  const coreUserLookupIds = new Set<string>();

  if (pageCommentIds.length > 0) {
    const resolvedCommentsSql = commentsSql ?? (await getCommentsSql());
    const [commentRows, likeActorRows] = await Promise.all([
      resolvedCommentsSql<CommentPageMetaRow>`
        select
          c."id",
          nullif(trim(c."animeId"), '') as "animeId",
          nullif(trim(c."episodeId"), '') as "episodeId",
          c."content",
          c."imageUrl",
          coalesce(c."isSpoiler", false) as "isSpoiler",
          c."parentId",
          pc."content" as "parentContent",
          pc."imageUrl" as "parentImageUrl",
          coalesce(pc."isSpoiler", false) as "parentIsSpoiler",
          pc."userId" as "parentUserId"
        from "comment" c
        left join "comment" pc on pc."id" = c."parentId"
        where c."id" = any(${pageCommentIds}::text[])
      `,
      pageLikeCommentIds.length > 0
        ? resolvedCommentsSql<{ commentId: string; userId: string }>`
            select
              cl."commentId",
              cl."userId"
            from "comment_like" cl
            where cl."userId" <> ${userId}
              and (cl."type" = 'like' or cl."type" is null)
              and cl."commentId" = any(${pageLikeCommentIds}::text[])
            order by cl."createdAt" desc
          `
        : Promise.resolve<Array<{ commentId: string; userId: string }>>([]),
    ]);

    for (const cRow of commentRows) {
      commentMetaById.set(String(cRow.id), cRow);
      if (cRow.parentUserId) {
        coreUserLookupIds.add(String(cRow.parentUserId));
      }
    }

    for (const lRow of likeActorRows) {
      const cid = String(lRow.commentId);
      const uid = String(lRow.userId);
      const list = likerIdsByCommentId.get(cid) ?? [];
      if (list.length < 5 && !list.includes(uid)) {
        list.push(uid);
        likerIdsByCommentId.set(cid, list);
        coreUserLookupIds.add(uid);
      }
    }
  }

  // 4. Hidrata nomes/avatares de atores, autores pai e curtidores via CORE ("user") + PROFILE ("profile")
  const coreUserById = new Map<
    string,
    { id: string; name: string | null; nick: string | null; image: string | null }
  >();
  const pageActorIds = corePageRows
    .map((r) => r.actorId)
    .filter((id): id is string => Boolean(id));
  const allProfileLookupIds = Array.from(
    new Set([...pageActorIds, ...Array.from(coreUserLookupIds)]),
  );

  const { fetchProfileMapByUserIds } = await import("@/lib/profile-db");
  const [userRows, profileMap] = await Promise.all([
    coreUserLookupIds.size > 0
      ? sql<{
          id: string;
          name: string | null;
          image: string | null;
        }>`
          select u."id", u."name", u."image"
          from "user" u
          where u."id" = any(${Array.from(coreUserLookupIds)}::text[])
        `
      : Promise.resolve<Array<{ id: string; name: string | null; image: string | null }>>([]),
    fetchProfileMapByUserIds(allProfileLookupIds, profileSqlOverride),
  ]);

  for (const u of userRows) {
    const uid = String(u.id);
    const prof = profileMap.get(uid);
    const resolvedName =
      prof?.displayName?.trim() ||
      prof?.nick?.trim() ||
      (u.name ? String(u.name).trim() : "") ||
      "Usuário";
    coreUserById.set(uid, {
      id: uid,
      name: resolvedName,
      nick: prof?.nick ?? null,
      image: prof?.avatarUrl || (u.image ? String(u.image) : null),
    });
  }

  const items: RawNotificationRow[] = corePageRows.map((n) => {
    const cMeta = n.commentId ? commentMetaById.get(String(n.commentId)) : undefined;
    const parentAuthor = cMeta?.parentUserId
      ? coreUserById.get(String(cMeta.parentUserId))
      : undefined;
    const actorProfile = n.actorId ? profileMap.get(n.actorId) : undefined;
    const actorName = n.actorId
      ? actorProfile?.displayName?.trim() ||
        actorProfile?.nick?.trim() ||
        n.userActorName?.trim() ||
        "Usuário"
      : null;
    const actorNick = n.actorId ? actorProfile?.nick ?? null : null;
    const actorImage = n.actorId
      ? actorProfile?.avatarUrl || n.userActorImage || null
      : null;
    return {
      id: n.id,
      type: n.type,
      message: n.message,
      read: n.read,
      createdAt: n.createdAt,
      actorId: n.actorId,
      actorName,
      actorNick,
      actorImage,
      actorAllowFollowers: n.actorId ? (actorProfile?.allowFollowers ?? true) : true,
      commentId: n.commentId,
      animeId: n.animeId || cMeta?.animeId || null,
      episodeId: n.episodeId || cMeta?.episodeId || null,
      commentContent: cMeta?.content ?? null,
      commentImageUrl: cMeta?.imageUrl ?? null,
      commentIsSpoiler: cMeta?.isSpoiler ?? null,
      parentCommentId: cMeta?.parentId ?? null,
      parentCommentContent: cMeta?.parentContent ?? null,
      parentCommentImageUrl: cMeta?.parentImageUrl ?? null,
      parentCommentIsSpoiler: cMeta?.parentIsSpoiler ?? null,
      parentCommentAuthorName: cMeta?.parentUserId
        ? parentAuthor?.name ?? "Usuário"
        : null,
      commentLikes:
        n.type === "comment_like" && n.commentId
          ? commentLikesCountMap.get(String(n.commentId)) ?? 0
          : 0,
    };
  });

  // Verifica se o usuário atual já segue os atores das notificações
  const actorIds: string[] = Array.from(
    new Set<string>(
      items
        .map((r: RawNotificationRow) => r.actorId)
        .filter((id): id is string => Boolean(id) && id !== userId),
    ),
  );

  let followingActorIdSet = new Set<string>();
  let pendingFollowRequestActorIdSet = new Set<string>();
  if (actorIds.length > 0) {
    const blockedSet = await getBlockedUserIds(sql, userId);
    const unblockedActorIds = actorIds.filter((id) => !blockedSet.has(id));
    if (unblockedActorIds.length > 0) {
      try {
        const socialSql = socialSqlOverride ?? (await getSocialSql());
        const [followSet, reqSet] = await Promise.all([
          socialFilterFollowingSet(socialSql, userId, unblockedActorIds),
          socialFilterPendingRequestsSet(socialSql, userId, unblockedActorIds),
        ]);
        followingActorIdSet = followSet;
        pendingFollowRequestActorIdSet = reqSet;
      } catch {
        // Fail-open se SOCIAL não estiver acessível durante carregamento de notificações
      }
    }
  }

  const avatarsByCommentId = new Map<
    string,
    Array<{ id: string; name: string | null; nick: string | null; image: string | null }>
  >();
  for (const [cid, uids] of likerIdsByCommentId.entries()) {
    avatarsByCommentId.set(
      cid,
      uids
        .map((uid) => coreUserById.get(uid))
        .filter((u): u is { id: string; name: string | null; nick: string | null; image: string | null } => Boolean(u)),
    );
  }

  // Resolve metadados de anime
  const distinctAnimeIds: string[] = Array.from(
    new Set<string>(
      items
        .map((r: RawNotificationRow) => (typeof r.animeId === "string" ? r.animeId.trim() : ""))
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const animeMetaMap = await resolveAnimeMetadataMap(distinctAnimeIds, sql);

  const unbundledNotifications: NotificationItem[] = items.map((r: RawNotificationRow) => {
    const rawAnimeId = r.animeId ? String(r.animeId) : null;
    const commentId = r.commentId ? String(r.commentId) : null;
    const animeMeta = rawAnimeId ? animeMetaMap.get(rawAnimeId) : undefined;
    const animeId = animeMeta?.canonicalId || rawAnimeId;
    const isFollowingActor = Boolean(r.actorId && followingActorIdSet.has(r.actorId));
    const hasPendingFollowRequestToActor = Boolean(
      r.actorId && pendingFollowRequestActorIdSet.has(r.actorId),
    );

    return {
      id: r.id,
      type: r.type,
      message: r.message,
      read: Boolean(r.read),
      createdAt: r.createdAt,
      actorId: r.actorId,
      actorName: r.actorName,
      actorNick: r.actorNick,
      actorImage: r.actorImage,
      commentId,
      animeId,
      episodeId: r.episodeId,
      animeTitle: animeMeta?.title ?? null,
      animeCover: animeMeta?.cover ?? null,
      animeSeasonNumber: animeMeta?.seasonNumber ?? null,
      commentContent: r.commentContent,
      commentHasMedia: Boolean(r.commentImageUrl),
      commentIsSpoiler: Boolean(r.commentIsSpoiler),
      parentCommentId: r.parentCommentId,
      parentCommentContent: r.parentCommentContent,
      parentCommentHasMedia: Boolean(r.parentCommentImageUrl),
      parentCommentIsSpoiler: Boolean(r.parentCommentIsSpoiler),
      parentCommentAuthorName: r.parentCommentAuthorName,
      commentLikes: Number(r.commentLikes ?? 0) || 0,
      likeAvatars:
        r.type === "comment_like" && commentId
          ? avatarsByCommentId.get(commentId) ?? []
          : [],
      isFollowingActor,
      hasPendingFollowRequestToActor,
      actorAllowFollowers: r.actorAllowFollowers ?? true,
    };
  });

  // Agrupamento de novos seguidores:
  // Quando houver 1 ou 2 novos seguidores, mostrar notificações individuais.
  // A partir de 3 novos seguidores, agrupar em uma notificação.
  const followerItems = unbundledNotifications.filter((n) => n.type === "new_follower");
  let notifications: NotificationItem[] = unbundledNotifications;

  if (followerItems.length >= 3) {
    const newest = followerItems[0];
    const groupedIds = followerItems.map((f) => f.id);
    const allRead = followerItems.every((f) => f.read);

    const distinctFollowers = Array.from(
      new Map(
        followerItems
          .filter((f) => Boolean(f.actorId))
          .map((f) => [
            f.actorId!,
            {
              id: f.actorId!,
              name: f.actorName,
              nick: f.actorNick,
              image: f.actorImage,
            },
          ]),
      ).values(),
    );

    const firstNames = distinctFollowers
      .slice(0, 2)
      .map((f) => f.name || (f.nick ? `@${f.nick}` : "Usuário"))
      .join(", ");
    const remainingCount = followerItems.length - 2;
    const groupMessage =
      remainingCount > 0
        ? `${firstNames} e mais ${remainingCount} pessoas começaram a seguir você.`
        : `Você tem ${followerItems.length} novos seguidores.`;

    const groupedItem: NotificationItem = {
      id: `grouped-followers-${newest.id}`,
      type: "grouped_followers",
      message: groupMessage,
      read: allRead,
      createdAt: newest.createdAt,
      actorId: newest.actorId,
      actorName: newest.actorName,
      actorNick: newest.actorNick,
      actorImage: newest.actorImage,
      commentId: null,
      animeId: null,
      episodeId: null,
      commentLikes: 0,
      likeAvatars: [],
      groupedIds,
      groupedFollowers: distinctFollowers,
      totalFollowersCount: followerItems.length,
    };

    let inserted = false;
    const collapsed: NotificationItem[] = [];
    for (const item of unbundledNotifications) {
      if (item.type === "new_follower") {
        if (!inserted) {
          collapsed.push(groupedItem);
          inserted = true;
        }
      } else {
        collapsed.push(item);
      }
    }
    notifications = collapsed;
  }

  return {
    notifications,
    unreadCount,
    totalCount,
    hasMore,
    limit,
    offset,
    nextOffset: offset + items.length,
  };
}

/**
 * Consulta quantidade de notificações não lidas sem cruzar bancos SQL.
 */
export async function executeGetUnreadNotificationCount(
  sql: Sql,
  userId: string,
  commentsSqlOverride?: Sql,
): Promise<{ unreadCount: number }> {
  await reconcileUserBanOnNotificationRead(sql, userId);

  const unreadCandidates = await sql<{
    id: string;
    type: string;
    commentId: string | null;
  }>`
    select n."id", n."type", n."commentId"
    from "notification" n
    where n."userId" = ${userId}
      and n."read" = false
      and (
        n."actorId" is null
        or not exists (
          select 1 from "user_block" ub
          where (ub."blockerId" = ${userId} and ub."blockedId" = n."actorId")
             or (ub."blockerId" = n."actorId" and ub."blockedId" = ${userId})
        )
      )
  `;

  if (unreadCandidates.length === 0) {
    return { unreadCount: 0 };
  }

  const commentIds = Array.from(
    new Set(
      unreadCandidates
        .map((r) => (r.commentId ? String(r.commentId) : ""))
        .filter(Boolean),
    ),
  );

  if (commentIds.length === 0) {
    return {
      unreadCount: unreadCandidates.filter((r) => r.type !== "comment_like").length,
    };
  }

  const likeCommentIds = Array.from(
    new Set(
      unreadCandidates
        .filter((r) => r.type === "comment_like" && Boolean(r.commentId))
        .map((r) => String(r.commentId)),
    ),
  );

  const commentsSql = commentsSqlOverride ?? (await getCommentsSql());
  const [existingRows, activeLikeRows] = await Promise.all([
    commentsSql<{ id: string }>`
      select c."id"
      from "comment" c
      where c."id" = any(${commentIds}::text[])
    `,
    likeCommentIds.length > 0
      ? commentsSql<{ commentId: string }>`
          select distinct cl."commentId"
          from "comment_like" cl
          where cl."commentId" = any(${likeCommentIds}::text[])
            and (cl."type" = 'like' or cl."type" is null)
            and cl."userId" <> ${userId}
        `
      : Promise.resolve<Array<{ commentId: string }>>([]),
  ]);

  const existingSet = new Set(existingRows.map((r) => String(r.id)));
  const activeLikeSet = new Set(activeLikeRows.map((r) => String(r.commentId)));

  let unreadCount = 0;
  for (const row of unreadCandidates) {
    if (row.commentId && !existingSet.has(String(row.commentId))) continue;
    if (
      row.type === "comment_like" &&
      (!row.commentId || !activeLikeSet.has(String(row.commentId)))
    ) {
      continue;
    }
    unreadCount += 1;
  }

  return { unreadCount };
}

/**
 * Marca uma notificação como lida com validação de titularidade.
 */
export async function executeMarkNotificationAsRead(
  sql: Sql,
  userId: string,
  notificationId: string,
): Promise<{ success: boolean }> {
  if (notificationId.startsWith("grouped-followers-")) {
    const result = await sql`
      update "notification"
      set "read" = true
      where "userId" = ${userId}
        and "type" = 'new_follower'
        and "read" = false
      returning "id"
    `;
    return { success: result.length > 0 };
  }

  const result = await sql`
    update "notification"
    set "read" = true
    where "id" = ${notificationId}
      and "userId" = ${userId}
      and "read" = false
    returning "id"
  `;
  return { success: result.length > 0 };
}

/**
 * Marca todas as notificações do usuário como lidas.
 */
export async function executeMarkAllNotificationsAsRead(
  sql: Sql,
  userId: string,
): Promise<{ success: boolean; updatedCount: number }> {
  const result = await sql`
    update "notification"
    set "read" = true
    where "userId" = ${userId}
      and "read" = false
    returning "id"
  `;
  return { success: true, updatedCount: result.length };
}

/**
 * Exclui uma notificação individual com validação de titularidade.
 */
export async function executeDeleteNotification(
  sql: Sql,
  userId: string,
  notificationId: string,
): Promise<{ success: boolean }> {
  if (notificationId.startsWith("grouped-followers-")) {
    const result = await sql`
      delete from "notification"
      where "userId" = ${userId}
        and "type" = 'new_follower'
      returning "id"
    `;
    return { success: result.length > 0 };
  }

  const result = await sql`
    delete from "notification"
    where "id" = ${notificationId}
      and "userId" = ${userId}
    returning "id"
  `;
  return { success: result.length > 0 };
}

/**
 * Exclui todas as notificações do usuário autenticado.
 */
export async function executeDeleteAllNotifications(
  sql: Sql,
  userId: string,
): Promise<{ success: boolean; deletedCount: number }> {
  const result = await sql`
    delete from "notification"
    where "userId" = ${userId}
    returning "id"
  `;
  return { success: true, deletedCount: result.length };
}

/* ============================================================ */
/* SERVER FUNCTIONS AUTENTICADAS (TanStack Start)                */
/* ============================================================ */

export const getNotificationsSchema = z.object({
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).optional(),
  filter: z.enum(["all", "unread"]).optional(),
});

export const singleNotificationSchema = z.object({
  id: z.string().trim().min(1, "ID da notificação é obrigatório"),
});

/**
 * Listar notificações do usuário autenticado com paginação sob demanda.
 */
export const getNotifications = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator((d?: GetNotificationsParams) =>
    getNotificationsSchema.optional().parse(d),
  )
  .handler(async ({ context, data }): Promise<GetNotificationsResult> => {
    if (isLegacyCoreDisabled()) {
      return {
        notifications: [],
        unreadCount: 0,
        totalCount: 0,
        hasMore: false,
        limit: data?.limit ?? 20,
        offset: data?.offset ?? 0,
        nextOffset: data?.offset ?? 0,
      };
    }
    const sql = await getLegacyCoreSql("Notificações");
    return executeGetNotifications(sql, context.userId, data);
  });

/**
 * Consultar quantidade de notificações não lidas.
 */
export const getUnreadNotificationCount = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<{ unreadCount: number }> => {
    if (isLegacyCoreDisabled()) {
      return { unreadCount: 0 };
    }
    const sql = await getLegacyCoreSql("Notificações");
    return executeGetUnreadNotificationCount(sql, context.userId);
  });

/**
 * Marcar uma notificação como lida.
 */
export const markNotificationAsRead = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator((d: { id: string }) => singleNotificationSchema.parse(d))
  .handler(async ({ context, data }) => {
    const sql = await getLegacyCoreSql("Notificações");
    return executeMarkNotificationAsRead(sql, context.userId, data.id);
  });

/**
 * Marcar todas as notificações como lidas.
 */
export const markAllNotificationsAsRead = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getLegacyCoreSql("Notificações");
    return executeMarkAllNotificationsAsRead(sql, context.userId);
  });

/**
 * Excluir uma notificação individual.
 */
export const deleteNotification = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator((d: { id: string }) => singleNotificationSchema.parse(d))
  .handler(async ({ context, data }) => {
    const sql = await getLegacyCoreSql("Notificações");
    return executeDeleteNotification(sql, context.userId, data.id);
  });

/**
 * Excluir todas as notificações do usuário autenticado.
 */
export const deleteAllNotifications = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getLegacyCoreSql("Notificações");
    return executeDeleteAllNotifications(sql, context.userId);
  });

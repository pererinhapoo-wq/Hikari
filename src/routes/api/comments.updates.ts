import { createFileRoute } from "@tanstack/react-router";
import { getSql, type Sql } from "@/lib/db";
import { getCommentsSql } from "@/lib/comments-db";
import { getOperationsSql } from "@/lib/operations-db";
import { fetchProfileMapByUserIds } from "@/lib/profile-db";
import { resolveApiUser } from "@/lib/auth/api-session";
import { getTypingViewForViewer } from "@/lib/comment-typing.server";
import {
  buildPublicCommentUpdatesRedisKey,
  getRedisPublicCommentUpdatesWithFence,
  getRedisRoomSyncState,
  isValidPublicCommentUpdatesPayload,
  setRedisCacheSyncedAt,
  setRedisPublicCommentUpdatesWithFence,
  type ConventionalRedisCooldownState,
  type PublicCommentUpdatesCacheKeyParams,
  type RedisEvalClient,
} from "@/lib/redis";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
} from "@/lib/security/adaptive-gate.server";
import {
  hasPlausibleHikariAuthCredential,
  hasPotentialAuthCredentials,
} from "@/lib/ssr-cache-policy";
import {
  resolveCommentAnimeCandidateIds,
  resolveCommentAuthUserSql,
  resolveCommentEquivalentEpisodeIds,
  type ResolvedCommentAnimeCandidates,
  type ResolvedCommentEpisodeCandidates,
} from "@/lib/comments-identity.server";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
};

const MAX_UPDATES_SINCE_LENGTH = 64;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const publicCommentUpdatesInFlight = new Map<
  string,
  Promise<Record<string, unknown>>
>();

async function fetchCoreAuthorsByUserIds(
  coreSql: Sql,
  rawUserIds: string[],
  profileSqlOverride?: Sql,
): Promise<Map<string, { userName: string; userImage: string | null; userNick: string | null }>> {
  const uniqueIds = Array.from(
    new Set(rawUserIds.map((id) => id.trim()).filter(Boolean)),
  );
  const map = new Map<
    string,
    { userName: string; userImage: string | null; userNick: string | null }
  >();
  if (uniqueIds.length === 0) {
    return map;
  }

  let rows: any[] = [];
  let userQueryFailed = false;
  const [userRes, profileMap] = await Promise.all([
    coreSql
      .query(
        `
          select
            u."id" as "userId",
            u."name" as "userName",
            u."image" as "userImage"
          from "user" u
          where u."id" = any($1::text[])
        `,
        [uniqueIds],
      )
      .catch((err) => {
        userQueryFailed = true;
        console.warn(
          "[api/comments/updates] Falha ao consultar tabela user para autores (fallback para PROFILE):",
          err instanceof Error ? err.message : err,
        );
        return [];
      }),
    fetchProfileMapByUserIds(uniqueIds, profileSqlOverride),
  ]);
  rows = Array.isArray(userRes) ? userRes : (userRes as any)?.rows ?? [];

  if (userQueryFailed) {
    for (const uid of uniqueIds) {
      const profile = profileMap.get(uid);
      const userNick = profile?.nick ? String(profile.nick).trim() || null : null;
      map.set(uid, {
        userName: userNick || "Usuário",
        userImage: profile?.avatarUrl ?? null,
        userNick,
      });
    }
    return map;
  }

  for (const row of rows) {
    const uid = String(row?.userId || "").trim();
    if (!uid) continue;
    const profile = profileMap.get(uid);
    const userNick = profile?.nick ? String(profile.nick).trim() || null : null;
    const coreName = row?.userName ? String(row.userName).trim() : "";
    const coreImage = row?.userImage ? String(row.userImage) : null;
    map.set(uid, {
      userName: userNick || coreName || "Usuário",
      userImage: profile?.avatarUrl || coreImage,
      userNick,
    });
  }
  return map;
}

export async function handleGetCommentUpdates(
  request: Request,
  deps?: {
    getSql?: () => Promise<Sql>;
    getAuthSql?: () => Promise<Sql>;
    getCommentsSql?: () => Promise<Sql>;
    getProfileSql?: () => Promise<Sql>;
    getOperationsSql?: () => Promise<Sql>;
    catalogReadSourceOverride?: "neon" | "turso";
    resolveAnimeCandidates?: (
      animeId: string,
    ) => Promise<ResolvedCommentAnimeCandidates>;
    resolveEquivalentEpisodeIds?: (
      candidateAnimeIds: string[],
      episodeId: string,
    ) => Promise<ResolvedCommentEpisodeCandidates>;
    evaluateGate?: typeof evaluateAdaptiveGate;
    getSyncState?: typeof getRedisRoomSyncState;
    getTyping?: typeof getTypingViewForViewer;
    resolveUser?: (
      request: Request,
      sql?: Sql,
    ) => Promise<{
      id: string;
      name: string;
      email: string | null;
      image: string | null;
    } | null>;
    redisOverride?: RedisEvalClient | null;
    cooldownState?: ConventionalRedisCooldownState;
  },
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const animeId = url.searchParams.get("animeId")?.trim() ?? "";
    const rawEpisodeId = url.searchParams.get("episodeId")?.trim() ?? "";
    const episodeId = rawEpisodeId || "anime";
    const rawSince = url.searchParams.get("since")?.trim() ?? "";
    const includeComments = url.searchParams.get("includeComments") === "1";
    const includeTyping = url.searchParams.get("includeTyping") === "1";

    if (
      !animeId ||
      animeId.length > 100 ||
      episodeId.length > 100 ||
      hasControlCharacters(animeId) ||
      hasControlCharacters(episodeId)
    ) {
      return Response.json(
        { error: "Parâmetros 'animeId' e 'episodeId' inválidos." },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    if (
      !rawSince ||
      rawSince.length > MAX_UPDATES_SINCE_LENGTH ||
      hasControlCharacters(rawSince)
    ) {
      return Response.json(
        { error: "O parâmetro 'since' é obrigatório." },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const sinceDate = new Date(rawSince);
    if (Number.isNaN(sinceDate.getTime())) {
      return Response.json(
        { error: "Timestamp 'since' inválido." },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const gate = await (deps?.evaluateGate ?? evaluateAdaptiveGate)({
      request,
      scope: "comments_read",
    });
    if (gate.status !== "allow") {
      return buildAdaptiveGateErrorResponse(gate);
    }

    const resolveTyping = deps?.getTyping ?? getTypingViewForViewer;

    // Verificar no Redis antes de abrir conexão ou consultar o Neon
    let shortCircuitEmpty = false;
    try {
      const syncState = deps?.getSyncState
        ? await deps.getSyncState(animeId, episodeId)
        : deps?.redisOverride === null
          ? { roomts: null, cacheSyncedAt: null }
          : await getRedisRoomSyncState(animeId, episodeId);
      const now = Date.now();
      const MAX_CACHE_AGE_MS = 45000;

      if (
        syncState.roomts !== null &&
        syncState.cacheSyncedAt !== null &&
        now - syncState.cacheSyncedAt <= MAX_CACHE_AGE_MS &&
        syncState.roomts <= sinceDate.getTime()
      ) {
        shortCircuitEmpty = true;
      }
    } catch {
      // Fallback para Neon em caso de erro no Redis
    }

    // Política fail-closed para cache compartilhado:
    // Qualquer credencial potencial/plausível, fallback dev-user ou sessão ativa bloqueia leitura/escrita em cache público.
    const hasPotentialAuth = hasPotentialAuthCredentials(request.headers);
    const hasAuthCredential = hasPlausibleHikariAuthCredential(request.headers);
    const hasAnyAuthSignal = hasPotentialAuth || hasAuthCredential;
    const isExplicitDevAuthBypass = process.env.VITE_AUTH_ENABLED === "false";

    let preResolvedAnonymousVerified = false;
    let preResolvedUser: {
      id: string;
      name: string;
      email: string | null;
      image: string | null;
    } | null = null;

    if (!hasAnyAuthSignal && !isExplicitDevAuthBypass) {
      if (deps?.resolveUser) {
        preResolvedUser = await deps.resolveUser(request).catch(() => null);
        preResolvedAnonymousVerified = preResolvedUser === null;
      } else {
        preResolvedAnonymousVerified = true;
      }
    }

    const canUsePublicCache = preResolvedAnonymousVerified;

    // Visitante anônimo sem typing não precisa abrir CORE nem COMMENTS no short-circuit
    if (shortCircuitEmpty && !includeTyping && !hasAnyAuthSignal && canUsePublicCache) {
      return Response.json(
        {
          items: [],
          serverTime: new Date().toISOString(),
        },
        { headers: NO_STORE_HEADERS },
      );
    }

    const loadCommentsSql = deps?.getCommentsSql ?? getCommentsSql;
    const loadOperationsSql = deps?.getOperationsSql ?? getOperationsSql;

    let coreSql: Sql | null = null;
    const ensureCoreSql = async (): Promise<Sql> => {
      if (!coreSql) {
        coreSql = await (deps?.getSql ?? getSql)();
      }
      return coreSql;
    };

    let currentUserId: string | null = preResolvedUser?.id ?? null;
    if (hasAuthCredential || (!canUsePublicCache && hasPotentialAuth)) {
      const apiUser = await (deps?.resolveUser ?? resolveApiUser)(request);
      currentUserId = apiUser?.id ?? null;
    } else if (!canUsePublicCache && deps?.resolveUser && !preResolvedUser) {
      const apiUser = await deps.resolveUser(request);
      currentUserId = apiUser?.id ?? null;
    } else if (!canUsePublicCache && isExplicitDevAuthBypass) {
      const apiUser = await (deps?.resolveUser ?? resolveApiUser)(request);
      currentUserId = apiUser?.id ?? null;
    }

    if (shortCircuitEmpty) {
      const typing = includeTyping
        ? await resolveTyping(loadCommentsSql, {
            animeId,
            episodeId,
            viewerUserId: currentUserId,
            operationsSql: loadOperationsSql,
          })
        : null;
      const serverTime = new Date().toISOString();
      return Response.json(
        {
          items: [],
          serverTime,
          ...(typing ? { typing } : {}),
        },
        { headers: NO_STORE_HEADERS },
      );
    }

    // Cache Redis curto (15s) para payload público de atualizações (sem incluir estado individual nem typing congelado)
    const cacheKeyParams: PublicCommentUpdatesCacheKeyParams = {
      animeId,
      episodeId,
      since: rawSince,
      includeComments,
    };

    let expectedCacheGens: string[] | null = null;
    if (canUsePublicCache && currentUserId === null) {
      const cached = await getRedisPublicCommentUpdatesWithFence(
        cacheKeyParams,
        {
          redisOverride: deps?.redisOverride,
          cooldownState: deps?.cooldownState,
        },
      ).catch(() => null);

      if (cached?.status === "hit") {
        const typing = includeTyping
          ? await resolveTyping(loadCommentsSql, {
              animeId,
              episodeId,
              viewerUserId: null,
              operationsSql: loadOperationsSql,
            })
          : null;
        return Response.json(
          {
            ...cached.data,
            ...(typing ? { typing } : {}),
          },
          { headers: NO_STORE_HEADERS },
        );
      }
      if (cached?.status === "miss") {
        expectedCacheGens = cached.gens;
      }
    }

    const fetchUpdatesFromDb = async (
      effectiveUserId: string | null,
    ): Promise<{
      payload: Record<string, unknown>;
      typing: Awaited<ReturnType<typeof getTypingViewForViewer>> | null;
    }> => {
      const commentsSql = await loadCommentsSql();
      const identityDeps = {
        ensureCoreSql,
        catalogReadSourceOverride: deps?.catalogReadSourceOverride,
        resolveAnimeCandidates: deps?.resolveAnimeCandidates,
        resolveEquivalentEpisodeIds: deps?.resolveEquivalentEpisodeIds,
      };
      const resolvedIdentity = await resolveCommentAnimeCandidateIds(
        animeId,
        identityDeps,
      );
      const canonicalAnimeId = resolvedIdentity.canonicalId || animeId;
      const candidateAnimeIds =
        resolvedIdentity.candidateIds.length > 0
          ? resolvedIdentity.candidateIds
          : [animeId];

      const resolvedEpisode = episodeId
        ? await resolveCommentEquivalentEpisodeIds(
            canonicalAnimeId,
            candidateAnimeIds,
            episodeId,
            identityDeps,
          )
        : null;
      const candidateEpisodeIds = resolvedEpisode
        ? resolvedEpisode.candidateEpisodeIds
        : [episodeId];

      // Leitura bem-sucedida do Neon (reconciliação segura): atualiza cacheSyncedAt no Redis
      if (deps?.redisOverride !== null) {
        void setRedisCacheSyncedAt(animeId, episodeId, Date.now()).catch(
          () => {},
        );
      }

      const [rawPollRows, typing] = await Promise.all([
        commentsSql.query(
          `
            with server_now as (
              select to_char(CURRENT_TIMESTAMP at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "serverTime"
            )
            select
              sn."serverTime",
              c."id",
              c."parentId",
              c."userId",
              to_char(c."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAtIso"
            from server_now sn
            left join "comment" c
              on c."animeId" = any($1::text[])
             and c."episodeId" = any($2::text[])
             and c."createdAt" >= $3::timestamptz
             and ($4::text is null or c."userId" <> $4)
            order by c."createdAt" asc nulls last, c."id" asc nulls last
            limit 200
          `,
          [candidateAnimeIds, candidateEpisodeIds, rawSince, effectiveUserId],
        ),
        includeTyping
          ? resolveTyping(async () => commentsSql, {
              animeId,
              episodeId,
              viewerUserId: effectiveUserId,
              operationsSql: loadOperationsSql,
            })
          : Promise.resolve(null),
      ]);

      const pollRows: any[] = Array.isArray(rawPollRows)
        ? rawPollRows
        : (rawPollRows as any)?.rows ?? [];

      const serverTime = pollRows[0]?.serverTime
        ? String(pollRows[0].serverTime)
        : new Date().toISOString();

      const items = pollRows
        .filter((row) => row?.id)
        .map((row) => ({
          id: String(row.id),
          parentId: row.parentId ? String(row.parentId) : null,
          userId: String(row.userId),
          createdAt: row.createdAtIso ? String(row.createdAtIso) : serverTime,
        }));

      if (!includeComments) {
        return {
          payload: {
            items,
            serverTime,
          },
          typing,
        };
      }

      const rawCountRows = await commentsSql.query(
        `
          select
            count(*)::int as "totalCount",
            count(*) filter (where c."parentId" is null)::int as "totalRoots"
          from "comment" c
          where c."animeId" = any($1::text[])
            and c."episodeId" = any($2::text[])
        `,
        [candidateAnimeIds, candidateEpisodeIds],
      );

      const countRows: any[] = Array.isArray(rawCountRows)
        ? rawCountRows
        : (rawCountRows as any)?.rows ?? [];
      const totalCount = Number(countRows[0]?.totalCount) || 0;
      const totalRoots = Number(countRows[0]?.totalRoots) || 0;

      if (items.length === 0) {
        return {
          payload: {
            items: [],
            comments: [],
            totalCount,
            totalRoots,
            serverTime,
          },
          typing,
        };
      }

      const newIds = items.map((item) => item.id);
      const rawCommentRows = await commentsSql.query(
        `
          with recursive needed_comments as (
            select c."id", c."parentId", 1 as "depth", array[c."id"] as "path"
            from "comment" c
            where c."id" = any($1::text[])
              and c."animeId" = any($2::text[])
              and c."episodeId" = any($3::text[])
            union all
            select p."id", p."parentId", nc."depth" + 1 as "depth", nc."path" || p."id" as "path"
            from "comment" p
            inner join needed_comments nc on nc."parentId" = p."id"
            where nc."parentId" is not null
              and not (p."id" = any(nc."path"))
              and nc."depth" <= 500
          ),
          unique_ids as (
            select distinct "id" from needed_comments
          ),
          like_counts as (
            select
              cl."commentId",
              count(*) filter (where cl."type" = 'like' or cl."type" is null)::int as "likes",
              count(*) filter (where cl."type" = 'dislike')::int as "dislikes"
            from "comment_like" cl
            inner join unique_ids ui on ui."id" = cl."commentId"
            group by cl."commentId"
          )
          select
            c."id",
            c."animeId",
            c."episodeId",
            c."content",
            c."imageUrl",
            c."parentId",
            c."isSpoiler",
            c."createdAt",
            to_char(c."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAtIso",
            c."updatedAt",
            to_char(c."updatedAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "updatedAtIso",
            c."userId",
            coalesce(lc."likes", 0)::int as "likes",
            coalesce(lc."dislikes", 0)::int as "dislikes",
            case
              when $4::text is not null and (my_cl."type" = 'like' or (my_cl."type" is null and my_cl."id" is not null)) then true
              else false
            end as "liked",
            case
              when $4::text is not null and my_cl."type" = 'dislike' then true
              else false
            end as "disliked",
            case
              when $4::text is null then null
              when my_cl."type" = 'dislike' then 'dislike'
              when my_cl."type" = 'like' or (my_cl."type" is null and my_cl."id" is not null) then 'like'
              else null
            end as "userReaction",
            case
              when cp."commentId" is not null then true
              else false
            end as "isPinned",
            to_char(cp."pinnedAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "pinnedAtIso"
          from unique_ids ui
          inner join "comment" c on c."id" = ui."id"
          left join like_counts lc on lc."commentId" = c."id"
          left join "comment_pinned" cp
            on cp."animeId" = c."animeId"
            and cp."episodeId" = c."episodeId"
            and cp."commentId" = c."id"
          left join "comment_like" my_cl
            on my_cl."commentId" = c."id"
            and $4::text is not null
            and my_cl."userId" = $4
          order by c."createdAt" asc, c."id" asc
        `,
        [newIds, candidateAnimeIds, candidateEpisodeIds, effectiveUserId],
      );

      const commentRows: any[] = Array.isArray(rawCommentRows)
        ? rawCommentRows
        : (rawCommentRows as any)?.rows ?? [];

      const authorIds = commentRows
        .map((row) => String(row?.userId || "").trim())
        .filter(Boolean);
      const authorsMap =
        authorIds.length > 0
          ? await fetchCoreAuthorsByUserIds(
              await resolveCommentAuthUserSql({
                getAuthSql: deps?.getAuthSql,
                hasExplicitCoreSqlOverride: Boolean(deps?.getSql),
                ensureCoreSql,
              }),
              authorIds,
              deps?.getProfileSql ? await deps.getProfileSql() : undefined,
            )
          : new Map<
              string,
              { userName: string; userImage: string | null; userNick: string | null }
            >();

      const comments = commentRows.map((row) => {
        const uid = String(row.userId);
        const author = authorsMap.get(uid);
        return {
          id: String(row.id),
          animeId: String(row.animeId),
          episodeId: String(row.episodeId),
          content: String(row.content ?? ""),
          imageUrl: row.imageUrl ? String(row.imageUrl) : null,
          parentId: row.parentId ? String(row.parentId) : null,
          isSpoiler: Boolean(row.isSpoiler),
          isPinned: Boolean(row.isPinned),
          pinnedAt: row.pinnedAtIso ? String(row.pinnedAtIso) : null,
          createdAt: row.createdAtIso
            ? String(row.createdAtIso)
            : row.createdAt instanceof Date
              ? row.createdAt.toISOString()
              : new Date(row.createdAt).toISOString(),
          updatedAt: row.updatedAtIso
            ? String(row.updatedAtIso)
            : row.updatedAt instanceof Date
              ? row.updatedAt.toISOString()
              : new Date(row.updatedAt).toISOString(),
          userId: uid,
          userName: author?.userName ?? "Usuário",
          userImage: author?.userImage ?? null,
          userNick: author?.userNick ?? null,
          likes: Number(row.likes) || 0,
          dislikes: Number(row.dislikes) || 0,
          liked: Boolean(row.liked),
          disliked: Boolean(row.disliked),
          userReaction:
            row.userReaction === "like" || row.userReaction === "dislike"
              ? row.userReaction
              : null,
        };
      });

      return {
        payload: {
          items,
          comments,
          totalCount,
          totalRoots,
          serverTime,
        },
        typing,
      };
    };

    const canUseInFlightCoalescing =
      canUsePublicCache &&
      currentUserId === null &&
      !deps?.getSql &&
      !deps?.getAuthSql &&
      !deps?.getCommentsSql &&
      !deps?.getOperationsSql &&
      !deps?.getProfileSql &&
      !deps?.resolveUser &&
      !deps?.getTyping &&
      deps?.redisOverride === undefined;

    let basePayload: Record<string, unknown>;
    let typing: Awaited<ReturnType<typeof getTypingViewForViewer>> | null = null;

    if (canUseInFlightCoalescing) {
      const inFlightKey = buildPublicCommentUpdatesRedisKey(cacheKeyParams);
      let inFlight = publicCommentUpdatesInFlight.get(inFlightKey);
      if (!inFlight) {
        inFlight = (async () => {
          const out = await fetchUpdatesFromDb(null);
          typing = out.typing;
          return out.payload;
        })();
        publicCommentUpdatesInFlight.set(inFlightKey, inFlight);
        try {
          basePayload = await inFlight;
        } finally {
          if (publicCommentUpdatesInFlight.get(inFlightKey) === inFlight) {
            publicCommentUpdatesInFlight.delete(inFlightKey);
          }
        }
      } else {
        basePayload = await inFlight;
        if (includeTyping) {
          typing = await resolveTyping(loadCommentsSql, {
            animeId,
            episodeId,
            viewerUserId: null,
            operationsSql: loadOperationsSql,
          });
        }
      }
    } else {
      const out = await fetchUpdatesFromDb(currentUserId);
      basePayload = out.payload;
      typing = out.typing;
    }

    if (
      canUsePublicCache &&
      expectedCacheGens &&
      currentUserId === null &&
      isValidPublicCommentUpdatesPayload(basePayload, includeComments)
    ) {
      await setRedisPublicCommentUpdatesWithFence(
        cacheKeyParams,
        basePayload,
        expectedCacheGens,
        {
          redisOverride: deps?.redisOverride,
          cooldownState: deps?.cooldownState,
        },
      ).catch(() => "failed");
    }

    return Response.json(
      {
        ...basePayload,
        ...(typing ? { typing } : {}),
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    console.error("[api/comments/updates] Erro no GET:", error);
    return Response.json(
      { error: "Não foi possível verificar novos comentários." },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}

export const Route = createFileRoute("/api/comments/updates")({
  server: {
    handlers: {
      GET: async ({ request }) => handleGetCommentUpdates(request),
    },
  },
});


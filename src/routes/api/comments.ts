import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import { getCommentsSql } from "@/lib/comments-db";
import { getOperationsSql } from "@/lib/operations-db";
import {
  fetchProfileIdentityByUserId,
  fetchProfileMapByUserIds,
  fetchProfileUserIdsByNicks,
} from "@/lib/profile-db";
import { resolveApiUser } from "@/lib/auth/api-session";
import { isHikariAdmin } from "@/lib/auth/admin";
import { executeCreateNotification } from "@/lib/notifications.functions";
import { setTypingStatus } from "@/lib/comment-typing.server";
import {
  buildBannedCommentResponse,
  getActiveUserBan,
} from "@/lib/moderation-bans.server";
import {
  resolveCommentAnimeCandidateIds,
  resolveCommentAuthUserSql,
  resolveCommentEquivalentEpisodeIds,
  type ResolvedCommentAnimeCandidates,
  type ResolvedCommentEpisodeCandidates,
} from "@/lib/comments-identity.server";
import {
  buildPublicCommentsListRedisKey,
  bumpRedisRoomVersion,
  getRedisPublicCommentsListWithFence,
  isValidPublicCommentsListPayload,
  setRedisPublicCommentsListWithFence,
  getRedisInternalClient,
  getRedisInternalConfigStatus,
  type ConventionalRedisCooldownState,
  type PublicCommentsListCacheKeyParams,
  type RedisEvalClient,
} from "@/lib/redis";
import {
  hasPlausibleHikariAuthCredential,
  hasPotentialAuthCredentials,
} from "@/lib/ssr-cache-policy";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
} from "@/lib/security/adaptive-gate.server";
import { isAllowedCommentImageUrl } from "@/lib/storage/imagekit-comments.server";
import {
  assertCommentsWritesAllowed,
  buildCommentsMaintenanceResponse,
  CommentsMaintenanceBlockedError,
} from "@/lib/settings/comments-maintenance.server";
import type { Sql } from "@/lib/db";

const GET_COMMENTS_NO_STORE_HEADERS = {
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
};

const MAX_COMMENT_QUERY_ID_LENGTH = 200;
const MAX_COMMENT_CURSOR_LENGTH = 2048;
const MAX_CURSOR_TIMESTAMP_LENGTH = 64;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const publicCommentsListInFlight = new Map<
  string,
  Promise<
    | { kind: "ok"; payload: Record<string, unknown> }
    | { kind: "error"; status: number; error: string }
  >
>();

async function fetchCoreCommentAuthors(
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
          "[api/comments] Falha ao consultar tabela user para autores (fallback para PROFILE):",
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

export async function handleGetComments(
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
    const animeId = url.searchParams.get("animeId")?.trim();
    const rawEpisodeId = url.searchParams.get("episodeId")?.trim();
    const rawCursor = url.searchParams.get("cursor")?.trim();
    const rawLimit = url.searchParams.get("limit")?.trim();
    const rawSortBy = url.searchParams.get("sortBy")?.trim().toLowerCase();
    const rawTargetCommentId = url.searchParams.get("targetCommentId")?.trim();

    if (
      !animeId ||
      animeId.length > MAX_COMMENT_QUERY_ID_LENGTH ||
      hasControlCharacters(animeId)
    ) {
      return Response.json(
        { error: "O parâmetro 'animeId' é obrigatório e deve ser válido." },
        {
          status: 400,
          headers: GET_COMMENTS_NO_STORE_HEADERS,
        },
      );
    }

    if (
      rawEpisodeId &&
      (rawEpisodeId.length > MAX_COMMENT_QUERY_ID_LENGTH ||
        hasControlCharacters(rawEpisodeId))
    ) {
      return Response.json(
        { error: "O parâmetro 'episodeId' é inválido." },
        {
          status: 400,
          headers: GET_COMMENTS_NO_STORE_HEADERS,
        },
      );
    }

    if (
      rawTargetCommentId &&
      (rawTargetCommentId.length > MAX_COMMENT_QUERY_ID_LENGTH ||
        hasControlCharacters(rawTargetCommentId))
    ) {
      return Response.json(
        { error: "O parâmetro 'targetCommentId' é inválido." },
        {
          status: 400,
          headers: GET_COMMENTS_NO_STORE_HEADERS,
        },
      );
    }

    const episodeId = rawEpisodeId || undefined;
    const targetCommentId = rawTargetCommentId || undefined;

    // Validação controlada do limite (padrão 15, mínimo 1, máximo 50)
    let limit = 15;
    if (rawLimit) {
      const parsed = parseInt(rawLimit, 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        limit = Math.min(Math.max(1, parsed), 50);
      }
    }

    // Modalidades de ordenação permitidas
    let sortBy: "recent" | "oldest" | "highlight" = "recent";
    if (
      rawSortBy === "oldest" ||
      rawSortBy === "highlight" ||
      rawSortBy === "recent"
    ) {
      sortBy = rawSortBy;
    }

    // Validação e decodificação segura do cursor (Base64 URL-safe com precisão de microssegundos)
    let parsedCursor: {
      v: 1;
      sortBy: "recent" | "oldest";
      createdAt: string;
      id: string;
    } | null = null;

    if (rawCursor) {
      if (
        rawCursor.length > MAX_COMMENT_CURSOR_LENGTH ||
        hasControlCharacters(rawCursor)
      ) {
        return Response.json(
          { error: "Cursor de paginação inválido ou excede o limite permitido." },
          {
            status: 400,
            headers: GET_COMMENTS_NO_STORE_HEADERS,
          },
        );
      }

      if (sortBy === "highlight") {
        return Response.json(
          {
            error:
              "A ordenação por Destaque não suporta paginação por cursor sem persistência de snapshot de sessão. Utilize 'recent' ou 'oldest' para paginação determinística.",
          },
          {
            status: 400,
            headers: GET_COMMENTS_NO_STORE_HEADERS,
          },
        );
      }

      try {
        const jsonStr = Buffer.from(rawCursor, "base64url").toString("utf8");
        const data = JSON.parse(jsonStr);

        if (data && typeof data === "object" && data.sortBy === "highlight") {
          return Response.json(
            {
              error:
                "A ordenação por Destaque não suporta paginação por cursor sem persistência de snapshot de sessão. Utilize 'recent' ou 'oldest' para paginação determinística.",
            },
            {
              status: 400,
              headers: GET_COMMENTS_NO_STORE_HEADERS,
            },
          );
        }

        if (
          !data ||
          typeof data !== "object" ||
          data.v !== 1 ||
          (data.sortBy !== "recent" && data.sortBy !== "oldest") ||
          typeof data.createdAt !== "string" ||
          !data.createdAt.trim() ||
          data.createdAt.trim().length > MAX_CURSOR_TIMESTAMP_LENGTH ||
          hasControlCharacters(data.createdAt) ||
          typeof data.id !== "string" ||
          !data.id.trim() ||
          data.id.trim().length > MAX_COMMENT_QUERY_ID_LENGTH ||
          hasControlCharacters(data.id)
        ) {
          return Response.json(
            { error: "Cursor de paginação inválido ou corrompido." },
            {
              status: 400,
              headers: GET_COMMENTS_NO_STORE_HEADERS,
            },
          );
        }

        // Valida formato do timestamp ISO UTC
        const dateParsed = new Date(data.createdAt);
        if (Number.isNaN(dateParsed.getTime())) {
          return Response.json(
            { error: "Timestamp do cursor inválido." },
            {
              status: 400,
              headers: GET_COMMENTS_NO_STORE_HEADERS,
            },
          );
        }

        parsedCursor = {
          v: 1,
          sortBy: data.sortBy,
          createdAt: data.createdAt.trim(),
          id: data.id.trim(),
        };

        // Se o cursor foi emitido para uma ordenação cronológica específica, o cursor prevalece para manter a consistência do lote
        sortBy = parsedCursor.sortBy;
      } catch {
        return Response.json(
          { error: "Cursor de paginação inválido ou formato Base64 corrompido." },
          {
            status: 400,
            headers: GET_COMMENTS_NO_STORE_HEADERS,
          },
        );
      }
    }

    const gate = await (deps?.evaluateGate ?? evaluateAdaptiveGate)({
      request,
      scope: "comments_read",
    });
    if (gate.status !== "allow") {
      return buildAdaptiveGateErrorResponse(gate);
    }

    // Política fail-closed para cache público compartilhado:
    // Qualquer sinal de credencial, fallback dev-user ou sessão ativa desativa leitura e escrita em cache compartilhado.
    const hasAuthCredentials =
      hasPotentialAuthCredentials(request.headers) ||
      hasPlausibleHikariAuthCredential(request.headers);
    const isExplicitDevAuthBypass = process.env.VITE_AUTH_ENABLED === "false";

    let preResolvedAnonymousVerified = false;
    let preResolvedUser: {
      id: string;
      name: string;
      email: string | null;
      image: string | null;
    } | null = null;

    if (!hasAuthCredentials && !isExplicitDevAuthBypass) {
      if (deps?.resolveUser) {
        preResolvedUser = await deps.resolveUser(request).catch(() => null);
        preResolvedAnonymousVerified = preResolvedUser === null;
      } else {
        preResolvedAnonymousVerified = true;
      }
    }

    const canUsePublicCache = preResolvedAnonymousVerified;
    const cacheKeyParams: PublicCommentsListCacheKeyParams = {
      animeId,
      episodeId: episodeId ?? null,
      limit,
      sortBy,
      cursor: parsedCursor,
      targetCommentId: targetCommentId ?? null,
    };

    let expectedCacheGens: string[] | null = null;
    if (canUsePublicCache) {
      const cached = await getRedisPublicCommentsListWithFence(cacheKeyParams, {
        redisOverride: deps?.redisOverride,
        cooldownState: deps?.cooldownState,
      }).catch(() => null);

      if (cached?.status === "hit") {
        return Response.json(cached.data, {
          headers: GET_COMMENTS_NO_STORE_HEADERS,
        });
      }
      if (cached?.status === "miss") {
        expectedCacheGens = cached.gens;
      }
    }

    const executeDbQuery = async (): Promise<
      | {
          kind: "ok";
          payload: Record<string, unknown>;
          currentUserId: string | null;
          isAdmin: boolean;
          currentUserBan: unknown;
        }
      | { kind: "error"; status: number; error: string }
    > => {
      let coreSqlInstance: Sql | null = null;
      const ensureCoreSql = async (): Promise<Sql> => {
        if (!coreSqlInstance) {
          coreSqlInstance = await (deps?.getSql ?? getSql)();
        }
        return coreSqlInstance;
      };
      const commentsSql = await (deps?.getCommentsSql ?? getCommentsSql)();

      let apiUser = preResolvedUser;
      if (!canUsePublicCache) {
        apiUser = await (deps?.resolveUser ?? resolveApiUser)(request);
      }

      const currentUserId = apiUser?.id ?? null;
      const isAdmin = Boolean(apiUser?.email && isHikariAdmin(apiUser.email));
      const currentUserBan = currentUserId
        ? await (deps?.getOperationsSql ?? getOperationsSql)()
            .then((opsSql) =>
              getActiveUserBan(null, currentUserId, undefined, opsSql),
            )
            .catch(() => null)
        : null;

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
      const candidateAnimeIdSet = new Set(candidateAnimeIds);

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
        : null;
      const candidateEpisodeIdSet = candidateEpisodeIds
        ? new Set(candidateEpisodeIds)
        : null;

      // 1. Contagens totais no COMMENTS DB
      const countParams: unknown[] = [candidateAnimeIds];
      let countSql = `
        select
          count(*)::int as "totalCount",
          count(*) filter (where c."parentId" is null)::int as "totalRoots",
          to_char(CURRENT_TIMESTAMP at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "serverTime"
        from "comment" c
        where c."animeId" = any($1::text[])
      `;
      if (candidateEpisodeIds && candidateEpisodeIds.length > 0) {
        countSql += ' and c."episodeId" = any($2::text[])';
        countParams.push(candidateEpisodeIds);
      }
      const countRows: any[] = (await commentsSql.query(
        countSql,
        countParams,
      )) as any[];
      const totalCount = Number(countRows[0]?.totalCount) || 0;
      const totalRoots = Number(countRows[0]?.totalRoots) || 0;
      const serverTime = countRows[0]?.serverTime
        ? String(countRows[0].serverTime)
        : new Date().toISOString();

      // 2. Localização antecipada de link direto / comentário alvo (targetCommentId)
      let targetFound = false;
      let resolvedTargetRootId: string | null = null;

      if (targetCommentId) {
        const targetChainSql = `
          with recursive target_chain as (
            select c."id", c."parentId", c."animeId", c."episodeId", 1 as "depth", array[c."id"] as "path"
            from "comment" c
            where c."id" = $1
            union all
            select p."id", p."parentId", p."animeId", p."episodeId", tc."depth" + 1 as "depth", tc."path" || p."id" as "path"
            from "comment" p
            inner join target_chain tc on tc."parentId" = p."id"
            where tc."parentId" is not null and not (p."id" = any(tc."path"))
              and tc."depth" <= 500
          )
          select "id", "parentId", "animeId", "episodeId", "depth"
          from target_chain
          where "parentId" is null or "depth" > 500
          limit 1
        `;
        const targetCheckRows: any[] = (await commentsSql.query(
          targetChainSql,
          [targetCommentId],
        )) as any[];
        const rootCandidate = targetCheckRows[0];
        if (rootCandidate && (Number(rootCandidate.depth) || 0) > 500) {
          return {
            kind: "error",
            status: 500,
            error:
              "A cadeia de respostas do comentário alvo excedeu o limite máximo de segurança de 500 níveis. A operação foi interrompida.",
          };
        }
        if (
          rootCandidate &&
          candidateAnimeIdSet.has(String(rootCandidate.animeId)) &&
          (!candidateEpisodeIdSet ||
            candidateEpisodeIdSet.has(String(rootCandidate.episodeId)))
        ) {
          targetFound = true;
          resolvedTargetRootId = String(rootCandidate.id);
        } else {
          targetFound = false;
        }
      }

      // 3. Seleção dos comentários principais (parentId IS NULL) aplicando o cursor
      const rootParams: unknown[] = [candidateAnimeIds];
      let paramIndex = 2;
      let episodeFilterC = "";
      let episodeFilterR = "";
      if (candidateEpisodeIds && candidateEpisodeIds.length > 0) {
        episodeFilterC = `and c."episodeId" = any($${paramIndex}::text[])`;
        episodeFilterR = `and r."episodeId" = any($${paramIndex}::text[])`;
        rootParams.push(candidateEpisodeIds);
        paramIndex++;
      }

      let rootSelectionSql: string;
      const fetchLimit = limit + 1;

      if (sortBy === "highlight") {
        // Lote inicial por Destaque calculado globalmente no banco (hasMore e nextCursor permanecem nulos para integridade)
        rootSelectionSql = `
          with like_counts_root as (
            select
              cl."commentId",
              count(*) filter (where cl."type" = 'like' or cl."type" is null)::int as "likes",
              count(*) filter (where cl."type" = 'dislike')::int as "dislikes"
            from "comment_like" cl
            inner join "comment" c on c."id" = cl."commentId"
            where c."animeId" = any($1::text[]) ${episodeFilterC} and c."parentId" is null
            group by cl."commentId"
          ),
          reply_counts_root as (
            select
              r."parentId" as "rootId",
              count(*)::int as "repliesCount"
            from "comment" r
            where r."animeId" = any($1::text[]) ${episodeFilterR} and r."parentId" is not null
            group by r."parentId"
          )
          select
            c."id",
            to_char(c."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAtIso",
            c."createdAt",
            (coalesce(lc."likes", 0) * 2 + coalesce(rc."repliesCount", 0) - coalesce(lc."dislikes", 0)) as "highlightScore"
          from "comment" c
          left join like_counts_root lc on lc."commentId" = c."id"
          left join reply_counts_root rc on rc."rootId" = c."id"
          where c."animeId" = any($1::text[])
            ${episodeFilterC}
            and c."parentId" is null
          order by "highlightScore" desc, c."createdAt" desc, c."id" desc
          limit ${limit}
        `;
      } else {
        // Modos cronológicos determinísticos (recent / oldest) com cursor por tupla composta (createdAt, id)
        const isOldest =
          (parsedCursor ? parsedCursor.sortBy : sortBy) === "oldest";
        const orderDirection = isOldest ? "asc" : "desc";
        const comparator = isOldest ? ">" : "<";

        let cursorClause = "";
        if (parsedCursor) {
          cursorClause = `and (c."createdAt", c."id") ${comparator} ($${paramIndex}::timestamptz, $${paramIndex + 1})`;
          rootParams.push(parsedCursor.createdAt);
          rootParams.push(parsedCursor.id);
        }

        rootSelectionSql = `
          select
            c."id",
            to_char(c."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAtIso",
            c."createdAt"
          from "comment" c
          where c."animeId" = any($1::text[])
            ${episodeFilterC}
            and c."parentId" is null
            ${cursorClause}
          order by c."createdAt" ${orderDirection}, c."id" ${orderDirection}
          limit ${fetchLimit}
        `;
      }

      const rootResult: any[] = (await commentsSql.query(
        rootSelectionSql,
        rootParams,
      )) as any[];

      // Verificar comentário fixado para este episódio (comment_pinned)
      const pinnedCheck = await commentsSql.query(
        `
          select "commentId", to_char("pinnedAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "pinnedAtIso"
          from "comment_pinned"
          where "animeId" = any($1::text[])
            ${candidateEpisodeIds && candidateEpisodeIds.length > 0 ? 'and "episodeId" = any($2::text[])' : ''}
          limit 1
        `,
        candidateEpisodeIds && candidateEpisodeIds.length > 0 ? [candidateAnimeIds, candidateEpisodeIds] : [candidateAnimeIds],
      );
      const pinnedRows: any[] = Array.isArray(pinnedCheck) ? pinnedCheck : (pinnedCheck as any)?.rows ?? [];
      const pinnedCommentId = pinnedRows[0]?.commentId ? String(pinnedRows[0].commentId) : null;

      let processedRoots = [...rootResult];
      if (pinnedCommentId) {
        if (!parsedCursor) {
          // Primeira página: garante que o comentário fixado esteja no topo (index 0)
          const existingIdx = processedRoots.findIndex((r) => String(r.id) === pinnedCommentId);
          let pinnedRootObj: any = null;
          if (existingIdx >= 0) {
            pinnedRootObj = processedRoots.splice(existingIdx, 1)[0];
          } else {
            // Busca o comentário fixado diretamente se não estiver no lote
            const pinnedFetch = await commentsSql.query(
              `
                select
                  c."id",
                  to_char(c."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAtIso",
                  c."createdAt"
                from "comment" c
                where c."id" = $1
                  and c."animeId" = any($2::text[])
                  ${candidateEpisodeIds && candidateEpisodeIds.length > 0 ? 'and c."episodeId" = any($3::text[])' : ''}
                  and c."parentId" is null
                limit 1
              `,
              candidateEpisodeIds && candidateEpisodeIds.length > 0
                ? [pinnedCommentId, candidateAnimeIds, candidateEpisodeIds]
                : [pinnedCommentId, candidateAnimeIds],
            );
            const pFetchRows: any[] = Array.isArray(pinnedFetch) ? pinnedFetch : (pinnedFetch as any)?.rows ?? [];
            if (pFetchRows.length > 0) {
              pinnedRootObj = pFetchRows[0];
            }
          }
          if (pinnedRootObj) {
            processedRoots.unshift(pinnedRootObj);
          }
        } else {
          // Páginas posteriores: remove o comentário fixado se ele aparecer para evitar duplicação
          processedRoots = processedRoots.filter((r) => String(r.id) !== pinnedCommentId);
        }
      }

      const hasMore =
        sortBy === "highlight" ? false : processedRoots.length > limit;
      const pagedRoots =
        sortBy === "highlight"
          ? processedRoots.slice(0, limit)
          : hasMore
            ? processedRoots.slice(0, limit)
            : processedRoots;

      let nextCursor: string | null = null;
      if (sortBy !== "highlight" && hasMore && pagedRoots.length > 0) {
        const lastRoot = pagedRoots[pagedRoots.length - 1];
        const effectiveSortBy: "recent" | "oldest" =
          (parsedCursor ? parsedCursor.sortBy : sortBy) === "oldest"
            ? "oldest"
            : "recent";
        const cursorPayload = {
          v: 1,
          sortBy: effectiveSortBy,
          createdAt: String(lastRoot.createdAtIso),
          id: String(lastRoot.id),
        };
        nextCursor = Buffer.from(JSON.stringify(cursorPayload)).toString(
          "base64url",
        );
      }

      // 4. Agrupamento dos IDs dos comentários-raiz a serem recuperados com suas respostas
      const rootIdSet = new Set<string>(pagedRoots.map((r) => String(r.id)));

      // Se targetCommentId foi localizado mas sua raiz não está no lote atual, adiciona a raiz para recuperar a thread completa
      if (
        targetFound &&
        resolvedTargetRootId &&
        !rootIdSet.has(resolvedTargetRootId)
      ) {
        rootIdSet.add(resolvedTargetRootId);
      }

      const allRootIds = Array.from(rootIdSet);

      // Se não há nenhum comentário-raiz selecionado, retorna lista vazia (também elegível ao cache anônimo)
      if (allRootIds.length === 0) {
        return {
          kind: "ok",
          payload: {
            comments: [],
            nextCursor: null,
            hasMore: false,
            totalCount,
            totalRoots,
            targetFound,
            currentUserId,
            isAdmin,
            currentUserBan,
            serverTime,
          },
          currentUserId,
          isAdmin,
          currentUserBan,
        };
      }

      // 5. Recuperação recursiva de todas as respostas associadas aos comentários-raiz selecionados
      const threadHierarchySql = `
        with recursive root_ids as (
          select r."id", r."ord"::int as "root_order"
          from unnest($1::text[]) with ordinality as r("id", "ord")
        ),
        thread_hierarchy as (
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
            1 as "depth",
            array[c."id"] as "path",
            r."root_order" as "root_order"
          from "comment" c
          inner join root_ids r on r."id" = c."id"

          union all

          select
            child."id",
            child."animeId",
            child."episodeId",
            child."content",
            child."imageUrl",
            child."parentId",
            child."isSpoiler",
            child."createdAt",
            to_char(child."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAtIso",
            child."updatedAt",
            to_char(child."updatedAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "updatedAtIso",
            child."userId",
            parent."depth" + 1 as "depth",
            parent."path" || child."id" as "path",
            parent."root_order" as "root_order"
          from "comment" child
          inner join thread_hierarchy parent on child."parentId" = parent."id"
          where not (child."id" = any(parent."path"))
            and parent."depth" <= 500
        ),
        like_counts as (
          select
            cl."commentId",
            count(*) filter (where cl."type" = 'like' or cl."type" is null)::int as "likes",
            count(*) filter (where cl."type" = 'dislike')::int as "dislikes"
          from "comment_like" cl
          inner join thread_hierarchy th on th."id" = cl."commentId"
          group by cl."commentId"
        )
        select
          th."id",
          th."animeId",
          th."episodeId",
          th."content",
          th."imageUrl",
          th."parentId",
          th."isSpoiler",
          th."createdAt",
          th."createdAtIso",
          th."updatedAt",
          th."updatedAtIso",
          th."userId",
          th."depth",
          coalesce(lc."likes", 0)::int as "likes",
          coalesce(lc."dislikes", 0)::int as "dislikes",
          case
            when $2::text is not null and (my_cl."type" = 'like' or (my_cl."type" is null and my_cl."id" is not null)) then true
            else false
          end as "liked",
          case
            when $2::text is not null and my_cl."type" = 'dislike' then true
            else false
          end as "disliked",
          case
            when $2::text is null then null
            when my_cl."type" = 'dislike' then 'dislike'
            when my_cl."type" = 'like' or (my_cl."type" is null and my_cl."id" is not null) then 'like'
            else null
          end as "userReaction",
          case
            when cp."commentId" is not null then true
            else false
          end as "isPinned",
          to_char(cp."pinnedAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "pinnedAtIso"
        from thread_hierarchy th
        left join like_counts lc on lc."commentId" = th."id"
        left join "comment_pinned" cp
          on cp."animeId" = th."animeId"
          and cp."episodeId" = th."episodeId"
          and cp."commentId" = th."id"
        left join "comment_like" my_cl
          on my_cl."commentId" = th."id"
          and $2::text is not null
          and my_cl."userId" = $2
        order by th."root_order" asc, th."createdAt" asc
      `;

      const rawRows = await commentsSql.query(threadHierarchySql, [
        allRootIds,
        currentUserId,
      ]);
      const rows: any[] = Array.isArray(rawRows)
        ? rawRows
        : (rawRows as any)?.rows ?? [];

      // Se a hierarquia ultrapassou o limite máximo de segurança (500 níveis),
      // NUNCA descarta silenciosamente as respostas além do limite apresentando uma árvore
      // incompleta como se estivesse completa. Retorna erro explícito 500 com diagnóstico.
      const depthExceeded = rows.some((row) => (Number(row.depth) || 0) > 500);
      if (depthExceeded) {
        return {
          kind: "error",
          status: 500,
          error:
            "A hierarquia de respostas excedeu o limite máximo de segurança de 500 níveis. A operação foi interrompida para evitar consumo excessivo de recursos e nunca apresentar uma árvore incompleta como íntegra.",
        };
      }

      const authorIds = rows
        .map((row) => String(row?.userId || "").trim())
        .filter(Boolean);
      const profileSql =
        authorIds.length > 0 && deps?.getProfileSql
          ? await deps.getProfileSql()
          : undefined;
      const authUserSql =
        authorIds.length > 0
          ? await resolveCommentAuthUserSql({
              getAuthSql: deps?.getAuthSql,
              hasExplicitCoreSqlOverride: Boolean(deps?.getSql),
              ensureCoreSql,
            })
          : null;
      const authorsMap = authUserSql
        ? await fetchCoreCommentAuthors(authUserSql, authorIds, profileSql)
        : new Map<
            string,
            { userName: string; userImage: string | null; userNick: string | null }
          >();

      const comments = rows.map((row) => {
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
        kind: "ok",
        payload: {
          comments,
          nextCursor,
          hasMore,
          totalCount,
          totalRoots,
          targetFound,
          currentUserId,
          isAdmin,
          currentUserBan,
          serverTime,
        },
        currentUserId,
        isAdmin,
        currentUserBan,
      };
    };

    let result:
      | {
          kind: "ok";
          payload: Record<string, unknown>;
          currentUserId: string | null;
          isAdmin: boolean;
          currentUserBan: unknown;
        }
      | { kind: "error"; status: number; error: string };

    const canUseInFlightCoalescing =
      canUsePublicCache &&
      !deps?.getSql &&
      !deps?.getAuthSql &&
      !deps?.getCommentsSql &&
      !deps?.getOperationsSql &&
      !deps?.getProfileSql &&
      !deps?.resolveUser &&
      deps?.redisOverride === undefined;

    if (canUseInFlightCoalescing) {
      const inFlightKey = buildPublicCommentsListRedisKey(cacheKeyParams);
      let inFlight = publicCommentsListInFlight.get(inFlightKey);
      if (!inFlight) {
        inFlight = (async () => {
          const out = await executeDbQuery();
          if (out.kind === "error") {
            return out;
          }
          return { kind: "ok" as const, payload: out.payload };
        })();
        publicCommentsListInFlight.set(inFlightKey, inFlight);
        try {
          const coalesced = await inFlight;
          result =
            coalesced.kind === "error"
              ? coalesced
              : {
                  kind: "ok",
                  payload: coalesced.payload,
                  currentUserId: null,
                  isAdmin: false,
                  currentUserBan: null,
                };
        } finally {
          if (publicCommentsListInFlight.get(inFlightKey) === inFlight) {
            publicCommentsListInFlight.delete(inFlightKey);
          }
        }
      } else {
        const coalesced = await inFlight;
        result =
          coalesced.kind === "error"
            ? coalesced
            : {
                kind: "ok",
                payload: coalesced.payload,
                currentUserId: null,
                isAdmin: false,
                currentUserBan: null,
              };
      }
    } else {
      result = await executeDbQuery();
    }

    if (result.kind === "error") {
      return Response.json(
        { error: result.error },
        {
          status: result.status,
          headers: GET_COMMENTS_NO_STORE_HEADERS,
        },
      );
    }

    if (
      canUsePublicCache &&
      expectedCacheGens &&
      result.currentUserId === null &&
      !result.isAdmin &&
      result.currentUserBan === null &&
      isValidPublicCommentsListPayload(result.payload)
    ) {
      await setRedisPublicCommentsListWithFence(
        cacheKeyParams,
        result.payload,
        expectedCacheGens,
        {
          redisOverride: deps?.redisOverride,
          cooldownState: deps?.cooldownState,
        },
      ).catch(() => "failed");
    }

    return Response.json(result.payload, {
      headers: GET_COMMENTS_NO_STORE_HEADERS,
    });
  } catch (error: any) {
    console.error("[api/comments] Erro no GET:", error);
    const errorMsg = String(error?.message || error || "").toLowerCase();
    const isTimeout =
      errorMsg.includes("timeout") ||
      errorMsg.includes("canceling statement") ||
      errorMsg.includes("statement_timeout") ||
      errorMsg.includes("query_canceled") ||
      error?.code === "57014";

    if (isTimeout) {
      return Response.json(
        {
          error:
            "Tempo limite da consulta excedido ao recuperar a hierarquia de comentários. A discussão pode ser extensa demais para carregar em uma única operação.",
        },
        {
          status: 504,
          headers: GET_COMMENTS_NO_STORE_HEADERS,
        },
      );
    }

    return Response.json(
      { error: "Não foi possível carregar os comentários." },
      {
        status: 500,
        headers: GET_COMMENTS_NO_STORE_HEADERS,
      },
    );
  }
}

const COMMENTS_RATE_LIMIT_SCRIPT = `
local cooldown_key = KEYS[1]
local window_key = KEYS[2]
local cooldown_sec = tonumber(ARGV[1])
local window_sec = tonumber(ARGV[2])
local max_posts = tonumber(ARGV[3])

local cooldown_ttl = redis.call("TTL", cooldown_key)
if cooldown_ttl and cooldown_ttl > 0 then
  return {1, cooldown_ttl}
end

local current_count = tonumber(redis.call("GET", window_key) or "0")
if current_count >= max_posts then
  local window_ttl = redis.call("TTL", window_key)
  if not window_ttl or window_ttl < 0 then
    window_ttl = window_sec
  end
  return {2, window_ttl}
end

redis.call("SET", cooldown_key, "1", "EX", cooldown_sec)
local new_count = redis.call("INCR", window_key)
if new_count == 1 then
  redis.call("EXPIRE", window_key, window_sec)
else
  local ttl = redis.call("TTL", window_key)
  if not ttl or ttl < 0 then
    redis.call("EXPIRE", window_key, window_sec)
  end
end

return {0, 0}
`;

async function checkCommentRateLimit(
  userId: string,
  deps?: any,
): Promise<{ allowed: boolean; status?: number; retryAfter?: number }> {
  if (!deps?.getRedisClient) {
    const configStatus = getRedisInternalConfigStatus();
    if (!configStatus.configured) {
      return { allowed: true };
    }
  }

  const client = (deps?.getRedisClient ?? getRedisInternalClient)({ silent: true });
  if (!client) {
    return { allowed: true };
  }

  const cooldownKey = `comment:cooldown:${userId}`;
  const windowKey = `comment:window:${userId}`;

  try {
    const raw = await (client as any).eval(
      COMMENTS_RATE_LIMIT_SCRIPT,
      [cooldownKey, windowKey],
      ["3", "60", "10"],
    );

    const arr = Array.isArray(raw) ? raw : [0, 0];
    const status = Number(arr[0]) || 0;
    const ttl = Math.max(1, Number(arr[1]) || 3);

    if (status === 1) {
      return { allowed: false, status: 1, retryAfter: ttl };
    } else if (status === 2) {
      return { allowed: false, status: 2, retryAfter: ttl };
    }

    return { allowed: true };
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    console.warn("[api/comments] Aviso de falha operacional no Redis para rate limit (fail-open):", errMessage);
    return { allowed: true };
  }
}

export async function handlePostComments(
  request: Request,
  deps?: {
    getSql?: () => Promise<Sql>;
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
    resolveUser?: typeof resolveApiUser;
    isAllowedImageUrl?: (url: string) => boolean;
    getRedisClient?: typeof getRedisInternalClient;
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
          const ensureCoreSql = async (): Promise<Sql> => {
            if (!coreSqlInstance) {
              coreSqlInstance = await (deps?.getSql ?? getSql)();
            }
            return coreSqlInstance;
          };
          const tryGetCoreSql = async (): Promise<Sql | null> => {
            if (coreSqlInstance) return coreSqlInstance;
            if (coreSqlUnavailable) return null;
            try {
              return await ensureCoreSql();
            } catch {
              coreSqlUnavailable = true;
              return null;
            }
          };

          const apiUser = await (deps?.resolveUser ?? resolveApiUser)(request);

          if (!apiUser?.id) {
            return Response.json(
              { error: "É necessário estar autenticado para comentar." },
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

          const rateLimitCheck = await checkCommentRateLimit(apiUser.id, deps);
          if (!rateLimitCheck.allowed) {
            const retryAfter = rateLimitCheck.retryAfter ?? 3;
            const message =
              rateLimitCheck.status === 1
                ? `Por favor, aguarde ${retryAfter} segundos antes de publicar novamente.`
                : "Você atingiu o limite de publicações por minuto. Tente novamente em instantes.";
            return Response.json(
              { error: message },
              {
                status: 429,
                headers: {
                  ...GET_COMMENTS_NO_STORE_HEADERS,
                  "Retry-After": String(retryAfter),
                },
              },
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

          const animeId =
            typeof body?.animeId === "string" ? body.animeId.trim() : "";
          const rawEpisodeId =
            typeof body?.episodeId === "string" ? body.episodeId.trim() : "";
          const episodeId = rawEpisodeId || "anime";
          const rawContent =
            typeof body?.content === "string" ? body.content.trim() : "";
          const rawImageUrl =
            typeof body?.imageUrl === "string" ? body.imageUrl.trim() : "";
          const imageUrl = rawImageUrl ? rawImageUrl.slice(0, 2000) : null;
          const isSpoiler = Boolean(body?.isSpoiler);
          const rawParentId =
            typeof body?.parentId === "string" ? body.parentId.trim() : null;
          const parentId = rawParentId || null;

          if (!animeId) {
            return Response.json(
              { error: "O campo 'animeId' é obrigatório." },
              { status: 400 },
            );
          }

          if (animeId.length > 100) {
            return Response.json(
              { error: "'animeId' excede o limite permitido." },
              { status: 400 },
            );
          }

          if (episodeId.length > 100) {
            return Response.json(
              { error: "'episodeId' excede o limite permitido." },
              { status: 400 },
            );
          }

          if (!rawContent && !imageUrl) {
            return Response.json(
              { error: "O comentário deve conter texto ou uma imagem." },
              { status: 400 },
            );
          }

          if (rawContent.length > 5000) {
            return Response.json(
              { error: "O comentário excede o limite de 5.000 caracteres." },
              { status: 400 },
            );
          }

          if (
            imageUrl &&
            !(deps?.isAllowedImageUrl ?? isAllowedCommentImageUrl)(imageUrl)
          ) {
            return Response.json(
              { error: "A URL da mídia informada não é permitida nos comentários." },
              { status: 400 },
            );
          }

          const maintenancePermit = await assertCommentsWritesAllowed(operationsSqlLoader);
          const commentsSql = await (deps?.getCommentsSql ?? getCommentsSql)();

          const postIdentityDeps = {
            ensureCoreSql,
            catalogReadSourceOverride: deps?.catalogReadSourceOverride,
            resolveAnimeCandidates: deps?.resolveAnimeCandidates,
            resolveEquivalentEpisodeIds: deps?.resolveEquivalentEpisodeIds,
          };
          const resolvedPostAnime = await resolveCommentAnimeCandidateIds(
            animeId,
            postIdentityDeps,
          );
          const targetAnimeId = resolvedPostAnime.canonicalId || animeId;
          const postAnimeCandidates =
            resolvedPostAnime.candidateIds.length > 0
              ? resolvedPostAnime.candidateIds
              : [animeId];
          const postAnimeIdSet = new Set(postAnimeCandidates);

          const resolvedPostEp = await resolveCommentEquivalentEpisodeIds(
            targetAnimeId,
            postAnimeCandidates,
            episodeId,
            postIdentityDeps,
          );
          const targetEpisodeId =
            resolvedPostEp.canonicalEpisodeId || episodeId;
          const postEpIdSet = new Set(resolvedPostEp.candidateEpisodeIds);

          // Validação do comentário pai no COMMENTS DB se for uma resposta
          let parentAuthorId: string | null = null;
          if (parentId) {
            const parentCheck = await commentsSql.query(
              `
                select "id", "userId", "animeId", "episodeId"
                from "comment"
                where "id" = $1
                limit 1
              `,
              [parentId],
            );

            const parentRows: any[] = Array.isArray(parentCheck)
              ? parentCheck
              : (parentCheck as any)?.rows ?? [];

            if (parentRows.length === 0) {
              return Response.json(
                { error: "O comentário original não foi encontrado." },
                { status: 404 },
              );
            }

            const parent = parentRows[0];
            if (
              !postAnimeIdSet.has(String(parent.animeId)) ||
              !postEpIdSet.has(String(parent.episodeId))
            ) {
              return Response.json(
                {
                  error:
                    "A resposta deve pertencer ao mesmo anime e episódio do comentário original.",
                },
                { status: 400 },
              );
            }

            parentAuthorId = parent.userId ? String(parent.userId) : null;

            // Bloqueio mútuo (CORE DB): impede resposta se houver bloqueio em qualquer direção
            if (parentAuthorId && parentAuthorId !== apiUser.id) {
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
                    [apiUser.id, parentAuthorId],
                  );
                  blockRows = Array.isArray(blockCheck)
                    ? blockCheck
                    : (blockCheck as any)?.rows ?? [];
                } catch (blockError) {
                  console.warn(
                    "[api/comments] Aviso: falha ao verificar user_block no CORE (fail-open):",
                    blockError instanceof Error ? blockError.message : blockError,
                  );
                }

                if (blockRows.length > 0) {
                  return Response.json(
                    {
                      error:
                        "Não é possível interagir ou responder a este comentário devido a um bloqueio ativo entre os usuários.",
                    },
                    { status: 403 },
                  );
                }
              }
            }
          }

          const commentId = `c-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

          await commentsSql.query(
            `
              insert into "comment" (
                "id",
                "userId",
                "animeId",
                "episodeId",
                "content",
                "imageUrl",
                "parentId",
                "isSpoiler",
                "createdAt",
                "updatedAt"
              ) values ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            `,
            [
              commentId,
              apiUser.id,
              targetAnimeId,
              targetEpisodeId,
              rawContent,
              imageUrl,
              parentId,
              isSpoiler,
            ],
          );

          await setTypingStatus(async () => commentsSql, {
            animeId: targetAnimeId,
            episodeId: targetEpisodeId,
            userId: apiUser.id,
            active: false,
            operationsSql: operationsSqlLoader,
            maintenancePermit,
          }).catch(() => {});

          void bumpRedisRoomVersion(targetAnimeId, targetEpisodeId);

          // Busca perfil no PROFILE DB para obter o nick e avatar
          const profileSql = deps?.getProfileSql
            ? await deps.getProfileSql()
            : undefined;
          const senderIdentity = await fetchProfileIdentityByUserId(
            apiUser.id,
            profileSql,
          );
          const userNick = senderIdentity?.nick
            ? String(senderIdentity.nick).trim() || null
            : null;
          const resolvedAuthorImage =
            senderIdentity?.avatarUrl || apiUser.image || null;

          const resolvedAuthorName = userNick || apiUser.name || "Usuário";

          // Gera notificação no CORE DB para o autor do comentário respondido (nunca auto-notificação)
          if (parentId && parentAuthorId && parentAuthorId !== apiUser.id) {
            try {
              const notifSql = await tryGetCoreSql();
              if (notifSql) {
                const replyMessage = `${resolvedAuthorName} respondeu ao seu comentário.`;
                await executeCreateNotification(notifSql, {
                  userId: parentAuthorId,
                  actorId: apiUser.id,
                  type: "comment_reply",
                  message: replyMessage,
                  commentId,
                  animeId: targetAnimeId,
                  episodeId: targetEpisodeId,
                });
              }
            } catch (notifError) {
              console.error(
                "[api/comments] Erro ao criar notificação de resposta:",
                notifError,
              );
            }
          } else if (!parentId && rawContent) {
            // Se houver menção direta (@nick) em comentário principal, notifica o usuário mencionado
            const mentionMatches = Array.from(
              String(rawContent).matchAll(/(?:^|\s)@([a-z0-9_]{3,30})\b/gi),
            );
            const mentionedNicks: string[] = Array.from(
              new Set<string>(
                mentionMatches
                  .map((m) => (m[1] ? m[1].toLowerCase() : ""))
                  .filter(Boolean),
              ),
            ).slice(0, 3);

            if (mentionedNicks.length > 0) {
              try {
                const coreNotifSql = await tryGetCoreSql();
                if (coreNotifSql) {
                  const mentionedMap = await fetchProfileUserIdsByNicks(
                    mentionedNicks,
                    profileSql,
                  );
                  const candidateTargetIds = Array.from(
                    new Set<string>(
                      Array.from(mentionedMap.values()).filter(
                        (uid: string) => Boolean(uid) && uid !== apiUser.id,
                      ),
                    ),
                  );

                  let blockedIdSet = new Set<string>();
                  if (candidateTargetIds.length > 0) {
                    const blockRes = await coreNotifSql.query<{
                      blockerId: string;
                      blockedId: string;
                    }>(
                      `
                        select "blockerId", "blockedId"
                        from "user_block"
                        where ("blockerId" = $1 and "blockedId" = any($2::text[]))
                           or ("blockedId" = $1 and "blockerId" = any($2::text[]))
                      `,
                      [apiUser.id, candidateTargetIds],
                    );
                    const blockRows: Array<{
                      blockerId?: string;
                      blockedId?: string;
                    }> = Array.isArray(blockRes)
                      ? blockRes
                      : (blockRes as any)?.rows ?? [];
                    blockedIdSet = new Set(
                      blockRows
                        .flatMap((row) => [
                          String(row?.blockerId || ""),
                          String(row?.blockedId || ""),
                        ])
                        .filter((uid) => Boolean(uid) && uid !== apiUser.id),
                    );
                  }

                  const targetUserIds = candidateTargetIds.filter(
                    (uid) => !blockedIdSet.has(uid),
                  );

                  if (targetUserIds.length > 0) {
                    const commentMessage = `${resolvedAuthorName} mencionou você em um comentário.`;
                    const valuePlaceholders: string[] = [];
                    const insertParams: unknown[] = [];
                    let paramIndex = 1;

                    for (const targetUserId of targetUserIds) {
                      const notificationId = `notif-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
                      const dedupKey = `comment:${targetUserId}:${apiUser.id}:${commentId}`;
                      valuePlaceholders.push(
                        `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, 'comment', $${paramIndex + 3}, false, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), $${paramIndex + 4}, $${paramIndex + 5}, $${paramIndex + 6}, $${paramIndex + 7})`,
                      );
                      insertParams.push(
                        notificationId,
                        targetUserId,
                        apiUser.id,
                        commentMessage,
                        commentId,
                        targetAnimeId,
                        targetEpisodeId,
                        dedupKey,
                      );
                      paramIndex += 8;
                    }

                    await coreNotifSql.query(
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
                        values ${valuePlaceholders.join(", ")}
                        on conflict ("dedupKey") do nothing
                      `,
                      insertParams,
                    );
                  }
                }
              } catch (mentionError) {
                console.error(
                  "[api/comments] Erro ao criar notificação de comentário:",
                  mentionError,
                );
              }
            }
          }

          const nowIso = new Date().toISOString();

          const createdComment = {
            id: commentId,
            animeId: targetAnimeId,
            episodeId: targetEpisodeId,
            content: rawContent,
            imageUrl,
            parentId,
            isSpoiler,
            createdAt: nowIso,
            updatedAt: nowIso,
            userId: apiUser.id,
            userName: resolvedAuthorName,
            userImage: resolvedAuthorImage,
            userNick,
            likes: 0,
            dislikes: 0,
            liked: false,
            disliked: false,
            userReaction: null,
          };

          return Response.json(
            { comment: createdComment },
            { status: 201 },
          );
        } catch (error) {
          if (error instanceof CommentsMaintenanceBlockedError) {
            return buildCommentsMaintenanceResponse(error);
          }
          console.error("[api/comments] Erro no POST:", error);
          return Response.json(
            { error: "Não foi possível publicar o comentário." },
            { status: 500 },
          );
        }
}

export const Route = createFileRoute("/api/comments")({
  server: {
    handlers: {
      GET: async ({ request }) => handleGetComments(request),
      POST: async ({ request }) => handlePostComments(request),
    },
  },
});

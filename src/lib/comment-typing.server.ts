import { type Sql } from "@/lib/db";
import {
  getRedisTypingStatus,
  setRedisTypingStatus as setRedisTyping,
} from "@/lib/redis";
import {
  assertCommentsWritesAllowed,
  isCommentsWritesBlocked,
  type CommentsMaintenancePermit,
  type CoreSqlOrLoader,
  type OperationsSqlOrLoader,
} from "@/lib/settings/comments-maintenance.server";

export const TYPING_TTL_MS = 4500;

export interface ActiveTyper {
  userId: string;
  remainingMs: number;
}

export interface TypingViewPayload {
  isTyping: boolean;
  typingCount: number;
  expiresInMs: number;
}

export function normalizeTypingRoom(
  rawAnimeId: unknown,
  rawEpisodeId: unknown,
): { animeId: string; episodeId: string } | null {
  const animeId = typeof rawAnimeId === "string" ? rawAnimeId.trim() : "";
  if (!animeId || animeId.length > 100) {
    return null;
  }

  const rawEp = typeof rawEpisodeId === "string" ? rawEpisodeId.trim() : "";
  const episodeId = rawEp || "anime";
  if (episodeId.length > 100) {
    return null;
  }

  return { animeId, episodeId };
}

export function computeTypingView(
  activeTypers: ReadonlyArray<ActiveTyper>,
  viewerUserId: string | null,
): TypingViewPayload {
  const others = viewerUserId
    ? activeTypers.filter((t) => t.userId !== viewerUserId && t.remainingMs > 0)
    : activeTypers.filter((t) => t.remainingMs > 0);

  if (others.length === 0) {
    return {
      isTyping: false,
      typingCount: 0,
      expiresInMs: 0,
    };
  }

  const maxRemaining = Math.max(...others.map((t) => t.remainingMs));
  return {
    isTyping: true,
    typingCount: others.length,
    expiresInMs: Math.max(400, Math.min(TYPING_TTL_MS, Math.ceil(maxRemaining))),
  };
}

export type CommentsSqlOrLoader = Sql | (() => Promise<Sql>);

async function resolveCommentsSql(sqlOrLoader: CommentsSqlOrLoader): Promise<Sql> {
  return typeof sqlOrLoader === "function" && !("query" in sqlOrLoader)
    ? await sqlOrLoader()
    : sqlOrLoader;
}

async function queryRoomTypers(
  sql: Sql,
  animeId: string,
  episodeId: string,
  operationsSqlOrLoader?: OperationsSqlOrLoader,
): Promise<ActiveTyper[]> {
  const rawRows = await sql.query<{
    userId: string;
    remainingMs: number | string;
    isExpired: boolean;
  }>(
    `
      select
        "userId",
        (extract(epoch from ("expiresAt" - CURRENT_TIMESTAMP)) * 1000) as "remainingMs",
        ("expiresAt" <= CURRENT_TIMESTAMP) as "isExpired"
      from "comment_typing"
      where "animeId" = $1
        and "episodeId" = $2
    `,
    [animeId, episodeId],
  );

  const rows = Array.isArray(rawRows)
    ? rawRows
    : ((
        rawRows as {
          rows?: Array<{
            userId: string;
            remainingMs: number | string;
            isExpired: boolean;
          }>;
        }
      )?.rows ?? []);

  let hasExpired = false;
  const active: ActiveTyper[] = [];

  for (const row of rows) {
    const remainingMs = Math.max(0, Number(row.remainingMs) || 0);
    if (Boolean(row.isExpired) || remainingMs <= 0) {
      hasExpired = true;
      continue;
    }
    const userId = String(row.userId || "").trim();
    if (userId) {
      active.push({ userId, remainingMs });
    }
  }

  // Only issue a DELETE when expired records are present and COMMENTS writes are allowed
  if (hasExpired && !(await isCommentsWritesBlocked(operationsSqlOrLoader))) {
    await sql
      .query(
        `
          delete from "comment_typing"
          where "animeId" = $1
            and "episodeId" = $2
            and "expiresAt" <= CURRENT_TIMESTAMP
        `,
        [animeId, episodeId],
      )
      .catch((err) => {
        console.warn("[comment-typing] Expired row cleanup warning:", err);
      });
  }

  return active;
}

export async function getTypingViewForViewer(
  sqlOrLoader: CommentsSqlOrLoader,
  params: {
    animeId: string;
    episodeId: string;
    viewerUserId: string | null;
    operationsSql?: OperationsSqlOrLoader;
    coreSql?: CoreSqlOrLoader;
  },
): Promise<TypingViewPayload> {
  const room = normalizeTypingRoom(params.animeId, params.episodeId);
  if (!room) {
    return { isTyping: false, typingCount: 0, expiresInMs: 0 };
  }

  // Tenta Redis primeiro (fail-open) — evita abrir conexão no COMMENTS DB quando em cache
  const redisView = await getRedisTypingStatus(room.animeId, room.episodeId, params.viewerUserId);
  if (redisView !== null) {
    return redisView;
  }

  // Fallback para Neon PostgreSQL (COMMENTS DB)
  const commentsSql = await resolveCommentsSql(sqlOrLoader);
  const typers = await queryRoomTypers(
    commentsSql,
    room.animeId,
    room.episodeId,
    params.operationsSql ?? params.coreSql,
  );
  return computeTypingView(typers, params.viewerUserId);
}

export async function setTypingStatus(
  sqlOrLoader: CommentsSqlOrLoader,
  params: {
    animeId: string;
    episodeId: string;
    userId: string;
    active: boolean;
    operationsSql?: OperationsSqlOrLoader;
    coreSql?: CoreSqlOrLoader;
    maintenancePermit?: CommentsMaintenancePermit | null;
  },
): Promise<void> {
  const { animeId, episodeId, userId, active } = params;
  const room = normalizeTypingRoom(animeId, episodeId);
  if (!room) return;

  await assertCommentsWritesAllowed(params.operationsSql ?? params.coreSql, {
    permit: params.maintenancePermit,
  });

  // Atualiza Redis em background/fail-open
  void setRedisTyping(room.animeId, room.episodeId, userId, active).catch(() => {});

  // Atualiza Neon (COMMENTS DB)
  const sql = await resolveCommentsSql(sqlOrLoader);
  if (active) {
    await sql.query(
      `
        insert into "comment_typing" (
          "animeId",
          "episodeId",
          "userId",
          "expiresAt",
          "updatedAt"
        )
        values (
          $1,
          $2,
          $3,
          CURRENT_TIMESTAMP + interval '4500 milliseconds',
          CURRENT_TIMESTAMP
        )
        on conflict ("animeId", "episodeId", "userId")
        do update set
          "expiresAt" = CURRENT_TIMESTAMP + interval '4500 milliseconds',
          "updatedAt" = CURRENT_TIMESTAMP
      `,
      [room.animeId, room.episodeId, userId],
    ).catch(() => {});
  } else {
    await sql.query(
      `
        delete from "comment_typing"
        where "animeId" = $1
          and "episodeId" = $2
          and "userId" = $3
      `,
      [room.animeId, room.episodeId, userId],
    ).catch(() => {});
  }
}


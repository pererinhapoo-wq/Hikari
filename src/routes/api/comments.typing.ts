import { createFileRoute } from "@tanstack/react-router";
import { getSql, type Sql } from "@/lib/db";
import { getCommentsSql } from "@/lib/comments-db";
import { getOperationsSql } from "@/lib/operations-db";
import { resolveApiUser } from "@/lib/auth/api-session";
import {
  getTypingViewForViewer,
  normalizeTypingRoom,
  setTypingStatus,
} from "@/lib/comment-typing.server";
import {
  buildBannedCommentResponse,
  getActiveUserBan,
} from "@/lib/moderation-bans.server";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
} from "@/lib/security/adaptive-gate.server";
import { hasPlausibleHikariAuthCredential } from "@/lib/ssr-cache-policy";
import {
  assertCommentsWritesAllowed,
  buildCommentsMaintenanceResponse,
  CommentsMaintenanceBlockedError,
} from "@/lib/settings/comments-maintenance.server";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
};

export interface CommentsTypingDeps {
  getSql?: () => Promise<Sql>;
  getCommentsSql?: () => Promise<Sql>;
  getOperationsSql?: () => Promise<Sql>;
  evaluateGate?: typeof evaluateAdaptiveGate;
}

export async function handleGetCommentsTyping(
  request: Request,
  deps?: CommentsTypingDeps,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const room = normalizeTypingRoom(
      url.searchParams.get("animeId"),
      url.searchParams.get("episodeId"),
    );

    if (!room) {
      return Response.json(
        { error: "Parâmetros 'animeId' e 'episodeId' inválidos." },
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

    const loadCoreSql = deps?.getSql ?? getSql;
    let resolvedCoreSql: Sql | null = null;
    const ensureCoreSql = async (): Promise<Sql> => {
      if (!resolvedCoreSql) {
        resolvedCoreSql = await loadCoreSql();
      }
      return resolvedCoreSql;
    };

    let viewerUserId: string | null = null;
    if (hasPlausibleHikariAuthCredential(request.headers)) {
      const coreSql = await ensureCoreSql();
      const apiUser = await resolveApiUser(request, coreSql);
      viewerUserId = apiUser?.id ?? null;
    }

    const view = await getTypingViewForViewer(deps?.getCommentsSql ?? getCommentsSql, {
      animeId: room.animeId,
      episodeId: room.episodeId,
      viewerUserId,
      operationsSql: deps?.getOperationsSql ?? getOperationsSql,
    });

    return Response.json(view, { headers: NO_STORE_HEADERS });
  } catch (error) {
    console.error("[api/comments/typing] Erro no GET:", error);
    return Response.json(
      { error: "Não foi possível obter o status de digitação." },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}

export async function handlePostCommentsTyping(
  request: Request,
  deps?: CommentsTypingDeps,
): Promise<Response> {
  try {
    const gate = await (deps?.evaluateGate ?? evaluateAdaptiveGate)({
      request,
      scope: "comments_write",
    });
    if (gate.status !== "allow") {
      return buildAdaptiveGateErrorResponse(gate);
    }

    const coreSql = await (deps?.getSql ?? getSql)();
    const apiUser = await resolveApiUser(request, coreSql);

    if (!apiUser?.id) {
      return Response.json(
        { error: "Autenticação necessária." },
        { status: 401, headers: NO_STORE_HEADERS },
      );
    }

    const operationsSqlLoader = deps?.getOperationsSql ?? getOperationsSql;
    const activeBan = await getActiveUserBan(
      coreSql,
      apiUser.id,
      undefined,
      await operationsSqlLoader(),
    );
    if (activeBan) {
      return buildBannedCommentResponse(activeBan);
    }

    let body: { animeId?: unknown; episodeId?: unknown; active?: unknown } | null = null;
    try {
      const rawText = await request.text();
      body = rawText ? JSON.parse(rawText) : null;
    } catch {
      return Response.json(
        { error: "Formato de dados inválido." },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const room = normalizeTypingRoom(body?.animeId, body?.episodeId);
    if (!room) {
      return Response.json(
        { error: "Os campos 'animeId' e 'episodeId' são obrigatórios." },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const maintenancePermit = await assertCommentsWritesAllowed(operationsSqlLoader);

    await setTypingStatus(deps?.getCommentsSql ?? getCommentsSql, {
      animeId: room.animeId,
      episodeId: room.episodeId,
      userId: apiUser.id,
      active: Boolean(body?.active),
      operationsSql: operationsSqlLoader,
      maintenancePermit,
    });

    return Response.json({ ok: true }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    if (error instanceof CommentsMaintenanceBlockedError) {
      return buildCommentsMaintenanceResponse(error);
    }
    console.error("[api/comments/typing] Erro no POST:", error);
    return Response.json(
      { error: "Não foi possível atualizar o status de digitação." },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}

export const Route = createFileRoute("/api/comments/typing")({
  server: {
    handlers: {
      GET: async ({ request }) => handleGetCommentsTyping(request),
      POST: async ({ request }) => handlePostCommentsTyping(request),
    },
  },
});

import { createFileRoute } from "@tanstack/react-router";
import { resolveApiUser } from "@/lib/auth/api-session";
import { getSql } from "@/lib/db";
import {
  parseSyntheticEpisodeId,
  resolveAnimeCandidateIdsFromDb,
  resolveEquivalentEpisodeIdsFromDb,
} from "@/lib/anime-identity";
import {
  recordProgressInRedis,
  getProgressEntryWithTimestampFromRedis,
  ProgressRedisUnavailableError,
  isRedisTimeoutError,
  sanitizeRedisErrorMessage,
} from "@/lib/redis";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
} from "@/lib/security/adaptive-gate.server";
import type { Sql } from "@/lib/db";

export interface ProgressGetDeps {
  getSql?: () => Promise<Sql>;
  getProgressEntryFromRedis?: typeof getProgressEntryWithTimestampFromRedis;
  resolveProgressUserKey?: (request: Request, sessionId?: string) => Promise<string>;
  evaluateGate?: typeof evaluateAdaptiveGate;
}

export interface ProgressPostDeps {
  recordProgressInRedis?: typeof recordProgressInRedis;
  resolveProgressUserKey?: (request: Request, sessionId?: string) => Promise<string>;
}

const MAX_PROGRESS_BODY_BYTES = 1024;
const VALID_PROGRESS_EVENTS = new Set(["interval", "pause", "seek", "hide"]);
const NO_CACHE_HEADERS = {
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
};

function hasSessionCredentials(request: Request): boolean {
  const authHeader = request.headers.get("authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return true;
  }
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) {
    return false;
  }
  return (
    cookieHeader.includes("session_token=") ||
    cookieHeader.includes("session_data=")
  );
}

async function resolveProgressUserKey(
  request: Request,
  sessionId?: string,
): Promise<string> {
  const cleanSessionId = sessionId?.trim();
  const fallbackKey = cleanSessionId ? `anon:${cleanSessionId}` : "anon:default";

  if (!hasSessionCredentials(request)) {
    return fallbackKey;
  }

  try {
    const apiUser = await resolveApiUser(request);
    if (apiUser?.id && apiUser.id !== "dev-user") {
      return apiUser.id;
    }
  } catch {
    // Fallback anônimo seguro sem tocar no banco
  }

  return fallbackKey;
}

type ProgressCandidate = {
  position: number;
  duration: number;
  updatedAtMs: number;
};

function pickNewerProgressCandidate(
  current: ProgressCandidate | null,
  incoming: { position: number; duration: number; updated_at?: string | Date | null } | null,
): ProgressCandidate | null {
  if (!incoming || incoming.position <= 0) return current;
  const parsedMs =
    incoming.updated_at instanceof Date
      ? incoming.updated_at.getTime()
      : typeof incoming.updated_at === "string" && incoming.updated_at.trim()
        ? Date.parse(incoming.updated_at)
        : 0;
  const incomingMs = Number.isFinite(parsedMs) ? parsedMs : 0;
  const candidate: ProgressCandidate = {
    position: Math.max(0, Number(incoming.position) || 0),
    duration: Math.max(0, Number(incoming.duration) || 0),
    updatedAtMs: incomingMs,
  };
  if (!current) return candidate;
  if (candidate.updatedAtMs > current.updatedAtMs) return candidate;
  if (
    candidate.updatedAtMs === current.updatedAtMs &&
    candidate.position > current.position
  ) {
    return candidate;
  }
  return current;
}

export async function handleProgressGetRequest(
  request: Request,
  deps?: ProgressGetDeps,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const episodeId = url.searchParams.get("episodeId")?.trim();
    const sessionId = url.searchParams.get("sessionId")?.trim();

    if (!episodeId || episodeId.length > 128 || episodeId.includes("|")) {
      return Response.json(
        { error: "episodeId inválido" },
        { status: 400 },
      );
    }

    if (sessionId && (sessionId.length > 128 || sessionId.includes("|"))) {
      return Response.json(
        { error: "sessionId inválido" },
        { status: 400 },
      );
    }

    const resolveUserKeyFn = deps?.resolveProgressUserKey ?? resolveProgressUserKey;
    const readRedisFn =
      deps?.getProgressEntryFromRedis ?? getProgressEntryWithTimestampFromRedis;
    const getSqlFn = deps?.getSql ?? getSql;

    // Resolver chave de sessão: userId se autenticado, senão anon:<sessionId>
    const userKey = await resolveUserKeyFn(request, sessionId);

    // 1. Tentar ler do Redis para o episodeId requisitado
    const cached = await readRedisFn(userKey, episodeId);
    let bestCandidate = pickNewerProgressCandidate(null, cached);

    // Gate adaptativo somente em miss anônimo antes de abrir conexão com o Neon
    if (userKey.startsWith("anon:") && !bestCandidate) {
      const gate = await (deps?.evaluateGate ?? evaluateAdaptiveGate)({
        request,
        scope: "progress_anon_miss",
      });
      if (gate.status !== "allow") {
        return buildAdaptiveGateErrorResponse(gate);
      }
    }

    // 2. Consultar Postgres e verificar IDs equivalentes (históricos/sintéticos) mantendo o mais recente
    try {
      const sql = await getSqlFn();

      const directEpHit = await sql.query<{ animeId: string }>(
        `SELECT "animeId" FROM "catalog_episode" WHERE "id" = $1 LIMIT 1`,
        [episodeId],
      );
      let matchedAnimeId = directEpHit?.[0]?.animeId?.trim();

      // Fast-path: se o episódio está ativo e não tem histórico nem sintético,
      // comparar apenas Redis(episodeId) vs Postgres(episodeId)
      if (matchedAnimeId) {
        const metaRows = await sql.query<{ hasHistory: boolean }>(
          `SELECT (
             (ca."episode_history" IS NOT NULL AND jsonb_typeof(ca."episode_history") = 'array' AND jsonb_array_length(ca."episode_history") > 0)
             OR EXISTS (SELECT 1 FROM "catalog_anime_id_alias" a WHERE a."current_id" = ca."id")
           ) AS "hasHistory"
           FROM "catalog_anime" ca
           WHERE ca."id" = $1
           LIMIT 1`,
          [matchedAnimeId],
        );
        const hasHistory = Boolean(metaRows?.[0]?.hasHistory);
        const directPgRows = await sql.query<{
          position: number;
          duration: number;
          updated_at: string;
        }>(
          `SELECT position, duration, updated_at::text FROM progress WHERE user_key = $1 AND episode_id = $2 LIMIT 1`,
          [userKey, episodeId],
        );
        if (directPgRows?.[0]) {
          bestCandidate = pickNewerProgressCandidate(bestCandidate, directPgRows[0]);
        }
        if (!hasHistory && bestCandidate) {
          return Response.json(
            {
              position: bestCandidate.position,
              duration: bestCandidate.duration,
            },
            { headers: NO_CACHE_HEADERS },
          );
        }
      }

      if (!matchedAnimeId) {
        const animeHit = await sql.query<{ animeId: string }>(
          `
            SELECT "animeId" FROM "catalog_episode" WHERE "id" = $1
            UNION
            SELECT "id" AS "animeId" FROM "catalog_anime"
            WHERE "episode_history" @> jsonb_build_array(jsonb_build_object('episodeId', $1::text))
            UNION
            SELECT COALESCE("current_id", "old_id") AS "animeId" FROM "catalog_anime_id_alias"
            WHERE "episode_history" @> jsonb_build_array(jsonb_build_object('episodeId', $1::text))
            LIMIT 5
          `,
          [episodeId],
        );
        matchedAnimeId = animeHit?.[0]?.animeId?.trim();
      }

      if (!matchedAnimeId) {
        const syn = parseSyntheticEpisodeId(episodeId);
        if (syn) {
          matchedAnimeId = syn.animeId;
        }
      }

      let candidateEpIds = [episodeId];
      if (matchedAnimeId) {
        const resolvedAnime = await resolveAnimeCandidateIdsFromDb(
          sql,
          matchedAnimeId,
        );
        const resolvedEp = await resolveEquivalentEpisodeIdsFromDb(
          sql,
          resolvedAnime.candidateIds,
          episodeId,
        );
        if (resolvedEp.candidateEpisodeIds.length > 0) {
          candidateEpIds = resolvedEp.candidateEpisodeIds;
        }
      }

      const altIds = candidateEpIds.filter((id) => id !== episodeId);
      if (altIds.length > 0) {
        const altRedisResults = await Promise.all(
          altIds.map((altEpId) => readRedisFn(userKey, altEpId)),
        );
        for (const altCached of altRedisResults) {
          bestCandidate = pickNewerProgressCandidate(bestCandidate, altCached);
        }
      }

      const pgRows = await sql.query<{
        position: number;
        duration: number;
        updated_at: string;
      }>(
        `SELECT position, duration, updated_at::text
         FROM progress
         WHERE user_key = $1 AND episode_id = ANY($2::text[])
         ORDER BY updated_at DESC, position DESC
         LIMIT 5`,
        [userKey, candidateEpIds],
      );
      for (const pgRow of pgRows) {
        bestCandidate = pickNewerProgressCandidate(bestCandidate, pgRow);
      }
    } catch {
      // fallback safe para Redis caso Postgres falhe
    }

    if (bestCandidate && bestCandidate.position > 0) {
      return Response.json(
        {
          position: bestCandidate.position,
          duration: bestCandidate.duration,
        },
        { headers: NO_CACHE_HEADERS },
      );
    }

    // 3. Padrão zero
    return Response.json(
      { position: 0, duration: 0 },
      { headers: NO_CACHE_HEADERS },
    );
  } catch {
    return Response.json(
      { error: "Falha ao consultar progresso" },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/progress")({
  server: {
    handlers: {
      GET: async ({ request }) => handleProgressGetRequest(request),

      POST: async ({ request }) => handleProgressPostRequest(request),
    },
  },
});

export async function handleProgressPostRequest(
  request: Request,
  deps?: ProgressPostDeps,
): Promise<Response> {
  try {
    // Limite estrito de 1KB
    const contentLength = request.headers.get("content-length");
    if (contentLength) {
      const declaredBytes = Number.parseInt(contentLength, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_PROGRESS_BODY_BYTES) {
        return new Response("Payload too large", { status: 413 });
      }
    }

    const rawText = await request.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_PROGRESS_BODY_BYTES) {
      return new Response("Payload too large", { status: 413 });
    }

    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return Response.json({ error: "JSON inválido" }, { status: 400 });
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ error: "JSON inválido" }, { status: 400 });
    }

    const { episodeId, position, duration, sessionId, event } = body;

    if (
      typeof episodeId !== "string" ||
      !episodeId.trim() ||
      episodeId.trim().length > 128 ||
      episodeId.includes("|") ||
      typeof position !== "number" ||
      !Number.isFinite(position) ||
      position < 0 ||
      typeof duration !== "number" ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      typeof sessionId !== "string" ||
      !sessionId.trim() ||
      sessionId.trim().length > 128 ||
      sessionId.includes("|") ||
      typeof event !== "string" ||
      !VALID_PROGRESS_EVENTS.has(event)
    ) {
      return Response.json(
        { error: "Dados inválidos" },
        { status: 400 },
      );
    }

    // Validação de range (position <= duration + 5)
    if (position > duration + 5) {
      return Response.json(
        { error: "Posição fora do range válido" },
        { status: 400 },
      );
    }

    // Chave de sessão: userId se autenticado, senão anon:<sessionId>
    const resolveUserKeyFn = deps?.resolveProgressUserKey ?? resolveProgressUserKey;
    const userKey = await resolveUserKeyFn(request, sessionId);

    // Gravar no Redis sem tocar no Postgres (com rate limit de max 1 aceite a cada 5s)
    const recordFn = deps?.recordProgressInRedis ?? recordProgressInRedis;
    let result: { accepted: boolean; storage?: "redis" | "memory" };
    try {
      result = await recordFn({
        userKey,
        episodeId: episodeId.trim(),
        position: Math.floor(position),
        duration: Math.floor(duration),
        event: event as "interval" | "pause" | "seek" | "hide",
      });
    } catch (err) {
      const { errorName, errorMessage } = sanitizeRedisErrorMessage(err);
      console.error("[api/progress] Falha ao persistir progresso:", {
        errorName,
        errorMessage,
      });
      if (isRedisTimeoutError(err)) {
        return Response.json(
          { error: "Timeout ao persistir progresso" },
          { status: 504 },
        );
      }
      if (err instanceof ProgressRedisUnavailableError) {
        return Response.json(
          { error: "Serviço de progresso indisponível" },
          { status: 503 },
        );
      }
      return Response.json(
        { error: "Falha ao persistir progresso no Redis" },
        { status: 503 },
      );
    }

    // Se excedente de rate limit: responder 202 e descartar
    if (!result.accepted) {
      return new Response(null, { status: 202 });
    }

    // Gravado com sucesso: responder 204
    return new Response(null, { status: 204 });
  } catch (err) {
    console.error("[api/progress] Erro no POST:", err);
    return Response.json(
      { error: "Erro interno" },
      { status: 500 },
    );
  }
}

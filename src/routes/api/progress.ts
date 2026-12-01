import { createFileRoute } from "@tanstack/react-router";
import { resolveApiUser } from "@/lib/auth/api-session";
import { getSql } from "@/lib/db";
import {
  resolveAnimeCandidateIdsFromDb,
  resolveEquivalentEpisodeIdsFromDb,
} from "@/lib/anime-identity";
import {
  recordProgressInRedis,
  getProgressFromRedis,
  ProgressRedisUnavailableError,
  isRedisTimeoutError,
  sanitizeRedisErrorMessage,
} from "@/lib/redis";

export interface ProgressPostDeps {
  recordProgressInRedis?: typeof recordProgressInRedis;
  resolveProgressUserKey?: (request: Request, sessionId?: string) => Promise<string>;
}

const MAX_PROGRESS_BODY_BYTES = 1024;
const VALID_PROGRESS_EVENTS = new Set(["interval", "pause", "seek", "hide"]);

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

export const Route = createFileRoute("/api/progress")({
  server: {
    handlers: {
      GET: async ({ request }) => {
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

          // Resolver chave de sessão: userId se autenticado, senão anon:<sessionId>
          const userKey = await resolveProgressUserKey(request, sessionId);

          // 1. Tentar ler do Redis
          const cached = await getProgressFromRedis(userKey, episodeId);
          if (cached && cached.position > 0) {
            return Response.json(cached, {
              headers: {
                "Cache-Control": "private, no-cache, no-store, must-revalidate",
              },
            });
          }

          // 2. Fallback para Postgres
          try {
            const sql = await getSql();
            const rows = await sql.query<{
              position: number;
              duration: number;
            }>(
              `SELECT position, duration FROM progress WHERE user_key = $1 AND episode_id = $2 LIMIT 1`,
              [userKey, episodeId],
            );
            if (rows && rows.length > 0) {
              return Response.json(
                {
                  position: Number(rows[0].position) || 0,
                  duration: Number(rows[0].duration) || 0,
                },
                {
                  headers: {
                    "Cache-Control": "private, no-cache, no-store, must-revalidate",
                  },
                },
              );
            }

            // Otimização Etapa 2.1: Verificar primeiro o caminho direto em catalog_episode (índice primário),
            // evitando varreduras JSONB caras em catalog_anime e catalog_anime_id_alias para episódios normais.
            const directEpHit = await sql.query<{ animeId: string }>(
              `SELECT "animeId" FROM "catalog_episode" WHERE "id" = $1 LIMIT 1`,
              [episodeId],
            );
            let matchedAnimeId = directEpHit?.[0]?.animeId?.trim();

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
              const altIds = resolvedEp.candidateEpisodeIds.filter(
                (id) => id !== episodeId,
              );
              if (altIds.length > 0) {
                for (const altEpId of altIds) {
                  const altCached = await getProgressFromRedis(userKey, altEpId);
                  if (altCached && altCached.position > 0) {
                    return Response.json(altCached, {
                      headers: {
                        "Cache-Control": "private, no-cache, no-store, must-revalidate",
                      },
                    });
                  }
                }
                const altRows = await sql.query<{
                  position: number;
                  duration: number;
                }>(
                  `SELECT position, duration FROM progress WHERE user_key = $1 AND episode_id = ANY($2::text[]) ORDER BY updated_at DESC LIMIT 1`,
                  [userKey, altIds],
                );
                if (altRows && altRows.length > 0) {
                  return Response.json(
                    {
                      position: Number(altRows[0].position) || 0,
                      duration: Number(altRows[0].duration) || 0,
                    },
                    {
                      headers: {
                        "Cache-Control": "private, no-cache, no-store, must-revalidate",
                      },
                    },
                  );
                }
              }
            }
          } catch {
            // fallback safe
          }

          // 3. Padrão zero
          return Response.json(
            { position: 0, duration: 0 },
            {
              headers: {
                "Cache-Control": "private, no-cache, no-store, must-revalidate",
              },
            },
          );
        } catch {
          return Response.json(
            { error: "Falha ao consultar progresso" },
            { status: 500 },
          );
        }
      },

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

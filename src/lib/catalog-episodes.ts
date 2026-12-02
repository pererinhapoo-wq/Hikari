import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";
import { z } from "zod";
import { adminMiddleware, bearerForwardMiddleware } from "@/lib/auth/middleware";
import { getSql, type Sql } from "@/lib/db";
import {
  normalizeAnimeRecentBadges,
  normalizeEpisodeAudio,
  type Episode,
  type Season,
} from "@/lib/types";
import {
  emitCacheDiagnostic,
  getActiveRedisCatalogSource,
  getRedisCatalogEpisodesWithFence,
  setRedisCatalogEpisodesWithFence,
  invalidateRedisCatalogEpisodes,
  invalidateRedisAnimeJikanEpisodes,
  notifyJikanEpisodesRamInvalidation,
  getRedisPublicCatalogEpisodesWithFence,
  setRedisPublicCatalogEpisodes,
  invalidateRedisPublicCatalogEpisodes,
  getRedisPaginatedPublicEpisodesWithFence,
  setRedisPaginatedPublicEpisodesWithFence,
  invalidateRedisPublicPaginatedEpisodes,
  getRedisPublicCatalogAnimeOptionsWithFence,
  setRedisPublicCatalogAnimeOptions,
  invalidateRedisPublicCatalogAnimeOptions,
  resolveRedisReadDiagnosticStatus,
  scheduleRedisBackgroundWrite,
  type RedisCatalogReadSource,
  type RedisEvalClient,
  type RedisInvalidationResult,
} from "@/lib/redis";
import {
  readTombstones,
  readTombstoneRecords,
  isEpisodeTombstoned,
  type TombstoneRecord,
} from "@/lib/catalog-storage";
import { readOutbox, type OutboxOperation } from "@/lib/episode-writer";
import {
  hasEpisodePlayableSource,
  isHikariPlayableUrl,
  sanitizePlayableVideoUrl,
} from "@/lib/published-episodes";
import {
  buildHikariPlayerEpisodeUrl,
  normalizeHikariPlayerEpisodeId,
} from "@/lib/hikari-player";
import { resolveAnimeCandidateIdsFromDb } from "@/lib/anime-identity";
import {
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  getSharedPublicVisibilityEpoch,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
  normalizeCountryOfOrigin,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import {
  isTursoSchemaNotReadyError,
  logTursoSchemaFallbackWarning,
} from "@/lib/turso-catalog-config";

const loadTursoCatalogRead = createServerOnlyFn(() =>
  import("@/lib/turso-catalog-read.server"),
);

export const getCatalogEpisodesSchema = z.object({
  animeId: z.string().min(1, "animeId é obrigatório"),
  includeUnpublished: z.boolean().optional(),
});

export type GetCatalogEpisodesInput = z.infer<typeof getCatalogEpisodesSchema>;

export interface CatalogEpisodeItem {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  title: string | null;
  thumbnail: string | null;
  duration: string | null;
  synopsis: string | null;
  videoUrl: string | null;
  videoUrl2: string | null;
  videoUrl3: string | null;
  videoUrl4: string | null;
  videoUrl5: string | null;
  hikariPlayerEpisodeId?: string | null;
  audio?: string | null;
  hasValidDubSource?: boolean;
  openingStartSeconds?: number | null;
  openingEndSeconds?: number | null;
  published: boolean;
  publishedAt: string | null;
  createdAt?: string;
  updatedAt?: string;
  badgeLancamento?: boolean;
  badgeNovo?: boolean;
  badgeFinal?: boolean;
}

export interface CatalogSeasonItem {
  animeId: string;
  number: number;
  title: string | null;
  position: number;
  createdAt?: string;
}

export interface CatalogEpisodesResult {
  animeId: string;
  seasons: CatalogSeasonItem[];
  episodes: CatalogEpisodeItem[];
}

// Cache em memória com staleTime de aproximadamente 2 minutos
const STALE_TIME_MS = 2 * 60 * 1000;

interface CacheEntry {
  timestamp: number;
  data: CatalogEpisodesResult;
}

const clientCatalogEpisodesCache = new Map<string, CacheEntry>();
const clientInFlightPromises = new Map<string, Promise<CatalogEpisodesResult>>();

const SERVER_CATALOG_EPISODES_TTL_MS = 180 * 1000; // 180s por instância
const SERVER_CATALOG_EPISODES_MAX_ENTRIES = 300;
const serverCatalogEpisodesCache = new Map<
  string,
  {
    timestamp: number;
    visEpoch: number;
    source: RedisCatalogReadSource;
    animeId: string;
    data: CatalogEpisodesResult;
    candidateIds: string[];
  }
>();
const serverCatalogEpisodesInFlight = new Map<string, Promise<CatalogEpisodesResult>>();
let serverCatalogEpisodesCacheEpoch = 0;

function setServerCatalogEpisodesRamCache(
  key: string,
  animeId: string,
  source: RedisCatalogReadSource,
  data: CatalogEpisodesResult,
  candidateIds: string[],
  visEpoch: number,
): void {
  if (
    !serverCatalogEpisodesCache.has(key) &&
    serverCatalogEpisodesCache.size >= SERVER_CATALOG_EPISODES_MAX_ENTRIES
  ) {
    const oldestKey = serverCatalogEpisodesCache.keys().next().value;
    if (oldestKey !== undefined) {
      serverCatalogEpisodesCache.delete(oldestKey);
    }
  }
  serverCatalogEpisodesCache.set(key, {
    timestamp: Date.now(),
    visEpoch,
    source,
    animeId,
    data,
    candidateIds,
  });
}

function invalidateServerCatalogEpisodesRam(ids: string[]): void {
  serverCatalogEpisodesCacheEpoch += 1;
  if (ids.length === 0) {
    serverCatalogEpisodesCache.clear();
    serverCatalogEpisodesInFlight.clear();
    return;
  }
  const targetSet = new Set(ids);
  for (const [entryKey, entry] of serverCatalogEpisodesCache.entries()) {
    if (
      targetSet.has(entryKey) ||
      targetSet.has(entry.animeId) ||
      entry.candidateIds.some((cid) => targetSet.has(cid))
    ) {
      serverCatalogEpisodesCache.delete(entryKey);
    }
  }
  for (const flightKey of serverCatalogEpisodesInFlight.keys()) {
    const rawId = flightKey.replace(/^(?:neon|turso):/, "");
    if (targetSet.has(flightKey) || targetSet.has(rawId)) {
      serverCatalogEpisodesInFlight.delete(flightKey);
    }
  }
}

export function invalidateCatalogEpisodesLocalCache(...animeIds: (string | undefined)[]): void {
  const ids = Array.from(
    new Set(
      animeIds
        .filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
        .map((id) => id.trim()),
    ),
  );
  invalidateServerCatalogEpisodesRam(ids);
  if (ids.length > 0) {
    for (const id of ids) {
      clientCatalogEpisodesCache.delete(id);
      clientInFlightPromises.delete(id);
    }
    notifyJikanEpisodesRamInvalidation(ids);
  } else {
    clientCatalogEpisodesCache.clear();
    clientInFlightPromises.clear();
    notifyJikanEpisodesRamInvalidation([]);
  }
}

/**
 * Invalida o cache em memória de episódios para um anime específico (ou todo o cache).
 */
export function invalidateCatalogEpisodesCache(...animeIds: (string | undefined)[]): void {
  const ids = Array.from(
    new Set(
      animeIds
        .filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
        .map((id) => id.trim()),
    ),
  );
  const activeSource = getActiveRedisCatalogSource();
  invalidateCatalogEpisodesLocalCache(...ids);
  if (ids.length > 0) {
    for (const id of ids) {
      void invalidateRedisCatalogEpisodes(id, undefined, activeSource).catch(() => {});
    }
    void invalidateRedisAnimeJikanEpisodes(ids[0], { extraIds: ids.slice(1) }).catch(() => {});
  } else {
    void invalidateRedisCatalogEpisodes(undefined, undefined, activeSource).catch(() => {});
    void invalidateRedisAnimeJikanEpisodes().catch(() => {});
  }
}

export async function invalidateCatalogEpisodesCacheAsync(
  ...animeIds: (string | undefined)[]
): Promise<RedisInvalidationResult> {
  const ids = Array.from(
    new Set(
      animeIds
        .filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
        .map((id) => id.trim()),
    ),
  );
  const activeSource = getActiveRedisCatalogSource();
  invalidateCatalogEpisodesLocalCache(...ids);
  const results = ids.length > 0
    ? await Promise.allSettled([
        ...ids.map(async (id) => invalidateRedisCatalogEpisodes(id, undefined, activeSource)),
        invalidateRedisAnimeJikanEpisodes(ids[0], { extraIds: ids.slice(1) }),
      ])
    : await Promise.allSettled([
        invalidateRedisCatalogEpisodes(undefined, undefined, activeSource),
        invalidateRedisAnimeJikanEpisodes(),
      ]);

  const errors: string[] = [];
  for (const res of results) {
    if (res.status === "rejected") {
      errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
    } else if (res.value && typeof res.value === "object" && "ok" in res.value && !res.value.ok) {
      errors.push(res.value.error || "Falha na invalidação Redis de episódios");
    }
  }
  if (errors.length > 0) {
    return { ok: false, error: errors.join("; ") };
  }
  return { ok: true };
}

/**
 * Alimenta o cache de episódios (útil para pré-carregamento no loader).
 */
export function primeCatalogEpisodesCache(
  animeId: string,
  data: CatalogEpisodesResult,
): void {
  if (!animeId) return;
  clientCatalogEpisodesCache.set(animeId, {
    timestamp: Date.now(),
    data,
  });
}

export function getCachedCatalogEpisodes(
  animeId: string,
): CatalogEpisodesResult | null {
  if (!animeId) return null;
  const cached = clientCatalogEpisodesCache.get(animeId.trim());
  if (cached && Date.now() - cached.timestamp < STALE_TIME_MS) {
    return cached.data;
  }
  return null;
}

/**
 * Consulta server-side segura de episódios (publicados ou todos no caso administrativo)
 * e metadados de temporadas de um anime.
 */
export async function executeGetCatalogEpisodes(
  animeId: string,
  options?: {
    includeUnpublished?: boolean;
    redisOverride?: RedisEvalClient | null;
    sqlOverride?: Sql;
  },
): Promise<CatalogEpisodesResult> {
  const cleanId = animeId?.trim();
  if (!cleanId) {
    return { animeId: "", seasons: [], episodes: [] };
  }

  const wantUnpublished = Boolean(options?.includeUnpublished);
  const redisOverride = options?.redisOverride;
  const activeSource: RedisCatalogReadSource = options?.sqlOverride
    ? "neon"
    : getActiveRedisCatalogSource();
  const ramKey = `${activeSource}:${cleanId}`;
  const currentVisEpoch = getSharedPublicVisibilityEpoch();

  if (!wantUnpublished) {
    // 1. RAM L1 primeiro (0 consultas Neon/Turso/Redis em L1 HIT)
    const cachedRam = serverCatalogEpisodesCache.get(ramKey);
    if (
      cachedRam &&
      cachedRam.source === activeSource &&
      cachedRam.visEpoch === currentVisEpoch &&
      Date.now() - cachedRam.timestamp < SERVER_CATALOG_EPISODES_TTL_MS
    ) {
      emitCacheDiagnostic({
        domain: "catalog_episodes",
        event: "l1_hit",
        key: ramKey,
      });
      return cachedRam.data;
    }

    const existingFlight = serverCatalogEpisodesInFlight.get(ramKey);
    if (existingFlight) {
      return existingFlight;
    }
  }

  const requestEpoch = serverCatalogEpisodesCacheEpoch;

  const runFetch = async (): Promise<CatalogEpisodesResult> => {
    const startMs = performance.now();
    let visCtx: VisibilityIndexContext = EMPTY_PUBLIC_VISIBILITY_CONTEXT;
    let resolvedVisEpoch = currentVisEpoch;
    let knownAliasIds: string[] = [cleanId];
    let redisRead: Awaited<ReturnType<typeof getRedisCatalogEpisodesWithFence>> | null = null;

    if (!wantUnpublished) {
      try {
        const { getServerPublicVisibilityContext, getAliasesForCanonicalFromVisibility } =
          await import("@/lib/public-visibility-server");
        visCtx = await getServerPublicVisibilityContext(undefined, { redisOverride });
        resolvedVisEpoch = getSharedPublicVisibilityEpoch();
        if (isPubliclyBlockedId(cleanId, visCtx)) {
          return { animeId: cleanId, seasons: [], episodes: [] };
        }
        const canonicalFromAlias = visCtx.aliasToCanonicalId?.get(cleanId);
        const visAliases = getAliasesForCanonicalFromVisibility(
          visCtx,
          canonicalFromAlias ?? cleanId,
        );
        knownAliasIds = Array.from(
          new Set(
            [cleanId, canonicalFromAlias, ...visAliases].filter((v): v is string =>
              Boolean(v && v.trim()),
            ),
          ),
        );
        if (knownAliasIds.some((aid) => isPubliclyBlockedId(aid, visCtx))) {
          return { animeId: cleanId, seasons: [], episodes: [] };
        }

        // 2. Tentar Redis L2 com fence antes de consultar banco
        redisRead = await getRedisCatalogEpisodesWithFence(cleanId, knownAliasIds, {
          redisOverride,
          sourceScope: activeSource,
        });
        if (redisRead.status === "hit" && redisRead.data) {
          if (
            redisRead.data.episodes.some((ep) => isPubliclyBlockedId(ep.animeId, visCtx))
          ) {
            return { animeId: cleanId, seasons: [], episodes: [] };
          }
          if (
            requestEpoch === serverCatalogEpisodesCacheEpoch &&
            resolvedVisEpoch === getSharedPublicVisibilityEpoch()
          ) {
            setServerCatalogEpisodesRamCache(
              ramKey,
              cleanId,
              activeSource,
              redisRead.data,
              knownAliasIds,
              resolvedVisEpoch,
            );
          }
          emitCacheDiagnostic({
            domain: "catalog_episodes",
            event: "l2_hit",
            key: ramKey,
            durationMs: performance.now() - startMs,
          });
          return redisRead.data;
        }
        emitCacheDiagnostic({
          domain: "catalog_episodes",
          event: "miss",
          key: ramKey,
          status: resolveRedisReadDiagnosticStatus(redisRead),
        });
      } catch {
        // fail-open para consulta direta no DB ativo
      }
    }

    let usedTursoSchemaFallback = false;
    try {
      if (!wantUnpublished && !options?.sqlOverride && typeof window === "undefined" && activeSource === "turso") {
        try {
          const dbStart = performance.now();
          const { getTursoPublishedEpisodes } = await loadTursoCatalogRead();
          const result = await getTursoPublishedEpisodes(cleanId, {
            visCtx: visCtx !== EMPTY_PUBLIC_VISIBILITY_CONTEXT ? visCtx : undefined,
          });
          const candidateIds = Array.from(
            new Set([cleanId, ...knownAliasIds, ...result.episodes.map((ep) => ep.animeId)]),
          );

          emitCacheDiagnostic({
            domain: "catalog_episodes",
            event: "turso_query",
            key: ramKey,
            count: result.episodes.length,
            durationMs: performance.now() - dbStart,
            meta: { source: "turso" },
          });

          if (
            requestEpoch === serverCatalogEpisodesCacheEpoch &&
            resolvedVisEpoch === getSharedPublicVisibilityEpoch()
          ) {
            setServerCatalogEpisodesRamCache(
              ramKey,
              cleanId,
              activeSource,
              result,
              candidateIds,
              resolvedVisEpoch,
            );
            if (redisRead && redisRead.status === "miss" && redisRead.gens) {
              scheduleRedisBackgroundWrite(
                setRedisCatalogEpisodesWithFence(
                  cleanId,
                  result,
                  candidateIds,
                  redisRead.gens,
                  { redisOverride, sourceScope: activeSource },
                ),
                "setRedisCatalogEpisodesWithFence",
              );
            }
            emitCacheDiagnostic({
              domain: "catalog_episodes",
              event: "rebuild",
              key: ramKey,
              count: result.episodes.length,
              durationMs: performance.now() - startMs,
            });
          }

          return result;
        } catch (tursoErr) {
          if (!isTursoSchemaNotReadyError(tursoErr)) {
            throw tursoErr;
          }
          usedTursoSchemaFallback = true;
          logTursoSchemaFallbackWarning("catalog_episodes", tursoErr);
        }
      }

      const dbStart = performance.now();
      const sql = options?.sqlOverride ?? (await getSql());

      const candidateIds = [...knownAliasIds];
      try {
        const candidateInfo = await resolveAnimeCandidateIdsFromDb(sql, cleanId);
        for (const c of candidateInfo.candidateIds) {
          if (c && !candidateIds.includes(c)) {
            candidateIds.push(c);
          }
        }
      } catch {
        // ignore
      }

      if (!wantUnpublished) {
        if (candidateIds.some((cid) => isPubliclyBlockedId(cid, visCtx))) {
          return { animeId: cleanId, seasons: [], episodes: [] };
        }
      }

      // Executa consultas de episódios e temporadas em paralelo após resolver candidateIds.
      // No modo público (!wantUnpublished), bloqueia episódios e temporadas pertencentes a animes arquivados.
      // No painel administrativo (wantUnpublished), mantém visíveis episódios e temporadas preservados.
      const [episodeRows, seasonRows] = await Promise.all([
        sql.query<CatalogEpisodeItem>(
          wantUnpublished
            ? `SELECT
                 e."id",
                 e."animeId",
                 e."seasonNumber",
                 e."number",
                 e."title",
                 e."thumbnail",
                 e."duration",
                 e."synopsis",
                 e."videoUrl",
                 e."videoUrl2",
                 e."videoUrl3",
                 e."videoUrl4",
                 e."videoUrl5",
                 e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
                 e."audio",
                 EXISTS (
                   SELECT 1
                   FROM "episode_sources" es
                   WHERE es."episode_id" = e."id"
                     AND es."lang" = 'dub'
                     AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
                 ) AS "hasValidDubSource",
                 e."opening_start_seconds" AS "openingStartSeconds",
                 e."opening_end_seconds" AS "openingEndSeconds",
                 COALESCE(e."badge_lancamento", false) AS "badgeLancamento",
                 COALESCE(e."badge_novo", false) AS "badgeNovo",
                 COALESCE(e."badge_final", false) AS "badgeFinal",
                 e."published",
                 e."publishedAt",
                 e."createdAt",
                 e."updatedAt"
               FROM "catalog_episode" e
               WHERE e."animeId" = ANY($1::text[])
               ORDER BY e."seasonNumber" ASC, e."number" ASC;`
            : `SELECT
                 e."id",
                 e."animeId",
                 e."seasonNumber",
                 e."number",
                 e."title",
                 e."thumbnail",
                 e."duration",
                 e."synopsis",
                 e."videoUrl",
                 e."videoUrl2",
                 e."videoUrl3",
                 e."videoUrl4",
                 e."videoUrl5",
                 e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
                 e."audio",
                 EXISTS (
                   SELECT 1
                   FROM "episode_sources" es
                   WHERE es."episode_id" = e."id"
                     AND es."lang" = 'dub'
                     AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
                 ) AS "hasValidDubSource",
                 e."opening_start_seconds" AS "openingStartSeconds",
                 e."opening_end_seconds" AS "openingEndSeconds",
                 COALESCE(e."badge_lancamento", false) AS "badgeLancamento",
                 COALESCE(e."badge_novo", false) AS "badgeNovo",
                 COALESCE(e."badge_final", false) AS "badgeFinal",
                 e."published",
                 e."publishedAt",
                 e."createdAt",
                 e."updatedAt"
               FROM "catalog_episode" e
               LEFT JOIN "catalog_anime" a ON a."id" = e."animeId"
               WHERE e."animeId" = ANY($1::text[])
                 AND e."published" = true
                 AND (a."id" IS NULL OR a."archived_at" IS NULL)
               ORDER BY e."seasonNumber" ASC, e."number" ASC;`,
          [candidateIds],
        ),
        sql.query<CatalogSeasonItem>(
          wantUnpublished
            ? `SELECT
                 s."animeId",
                 s."number",
                 s."title",
                 s."position",
                 s."createdAt"
               FROM "catalog_season" s
               WHERE s."animeId" = ANY($1::text[])
               ORDER BY s."position" ASC, s."number" ASC;`
            : `SELECT
                 s."animeId",
                 s."number",
                 s."title",
                 s."position",
                 s."createdAt"
               FROM "catalog_season" s
               LEFT JOIN "catalog_anime" a ON a."id" = s."animeId"
               WHERE s."animeId" = ANY($1::text[])
                 AND (a."id" IS NULL OR a."archived_at" IS NULL)
               ORDER BY s."position" ASC, s."number" ASC;`,
          [candidateIds],
        ),
      ]);

      const result: CatalogEpisodesResult = {
        animeId: cleanId,
        seasons: seasonRows,
        episodes: episodeRows,
      };

      emitCacheDiagnostic({
        domain: "catalog_episodes",
        event: "neon_query",
        key: ramKey,
        count: episodeRows.length,
        durationMs: performance.now() - dbStart,
      });

      if (
        !wantUnpublished &&
        !usedTursoSchemaFallback &&
        requestEpoch === serverCatalogEpisodesCacheEpoch &&
        resolvedVisEpoch === getSharedPublicVisibilityEpoch()
      ) {
        setServerCatalogEpisodesRamCache(
          ramKey,
          cleanId,
          activeSource,
          result,
          candidateIds,
          resolvedVisEpoch,
        );
        if (redisRead && redisRead.status === "miss" && redisRead.gens) {
          scheduleRedisBackgroundWrite(
            setRedisCatalogEpisodesWithFence(
              cleanId,
              result,
              candidateIds,
              redisRead.gens,
              { redisOverride, sourceScope: activeSource },
            ),
            "setRedisCatalogEpisodesWithFence",
          );
        }
        emitCacheDiagnostic({
          domain: "catalog_episodes",
          event: "rebuild",
          key: ramKey,
          count: episodeRows.length,
          durationMs: performance.now() - startMs,
        });
      }

      return result;
    } catch (err) {
      const isTursoPath = !wantUnpublished && !options?.sqlOverride && activeSource === "turso";
      emitCacheDiagnostic({
        domain: "catalog_episodes",
        event: isTursoPath ? "turso_query_error" : "neon_query_error",
        key: ramKey,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!wantUnpublished && activeSource === "turso") {
        throw err;
      }
      console.warn("[Hikari] Falha segura ao consultar catalog_episode:", err);
      return {
        animeId: cleanId,
        seasons: [],
        episodes: [],
      };
    }
  };

  if (wantUnpublished) {
    return runFetch();
  }

  let flightRef: Promise<CatalogEpisodesResult> | null = null;
  const currentFlight = runFetch().finally(() => {
    if (serverCatalogEpisodesInFlight.get(ramKey) === flightRef) {
      serverCatalogEpisodesInFlight.delete(ramKey);
    }
  });
  flightRef = currentFlight;
  serverCatalogEpisodesInFlight.set(ramKey, currentFlight);
  return currentFlight;
}


/**
 * Server Function GET para consultar episódios publicados de um anime no PostgreSQL (acesso público).
 * Caso `includeUnpublished: true` seja solicitado, exige sessão administrativa autorizada no servidor.
 */
export const getCatalogEpisodes = createServerFn({
  method: "GET",
})
  .middleware([bearerForwardMiddleware])
  .validator(getCatalogEpisodesSchema)
  .handler(async ({ data, context }): Promise<CatalogEpisodesResult> => {
    const wantUnpublished = Boolean(data.includeUnpublished);
    if (wantUnpublished) {
      const { assertSameSiteRequest } = await import(
        "@/lib/auth/isolation.server"
      );
      const { verifyAdminServerCaller } = await import(
        "@/lib/auth/admin.server"
      );
      assertSameSiteRequest();
      await verifyAdminServerCaller(context?.bearerToken);
    }

    return executeGetCatalogEpisodes(data.animeId, {
      includeUnpublished: wantUnpublished,
    });
  });

/**
 * Server Function GET para recuperar todos os episódios (inclusive rascunhos)
 * no painel administrativo a partir do PostgreSQL.
 */
export const getAdminCatalogEpisodes = createServerFn({
  method: "GET",
})
  .middleware([adminMiddleware])
  .validator(getCatalogEpisodesSchema)
  .handler(async ({ data }): Promise<CatalogEpisodesResult> => {
    return executeGetCatalogEpisodes(data.animeId, {
      includeUnpublished: true,
    });
  });

export interface PublicEpisodeRow {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  title: string | null;
  thumbnail: string | null;
  duration: string | null;
  synopsis: string | null;
  videoUrl: string | null;
  videoUrl2: string | null;
  videoUrl3: string | null;
  videoUrl4: string | null;
  videoUrl5: string | null;
  hikariPlayerEpisodeId?: string | null;
  audio?: string | null;
  hasValidDubSource?: boolean;
  openingStartSeconds?: number | null;
  openingEndSeconds?: number | null;
  published: boolean;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  badgeLancamento?: boolean;
  badgeNovo?: boolean;
  badgeFinal?: boolean;
  animeTitle: string | null;
  animeTitleRomaji: string | null;
  animeTitleEnglish: string | null;
  animeTitleNative: string | null;
  animeCover: string | null;
  animeBanner: string | null;
  animeStatus: string | null;
  animeEpisodesCount: number | null;
  animeCreatedAt: string | null;
  animeUpdatedAt: string | null;
  animeAnilistId?: number | null;
  animeMalId?: number | null;
  animeKitsuId?: number | null;
  animeCountryOfOrigin?: string | null;
  animeDuplicateOfId?: string | null;
  seasonTitle: string | null;
}

export type PublicEpisodesFetchStatus = "success" | "empty" | "error";

export interface PublicEpisodesResult {
  status: PublicEpisodesFetchStatus;
  episodes: PublicEpisodeRow[];
  total: number;
  error?: string;
}

const PUBLIC_CATALOG_EPISODES_CACHE_TTL_MS = 180 * 1000; // 180 segundos
const PUBLIC_CATALOG_EPISODES_MAX_RAM_ENTRIES = 20;

const publicCatalogEpisodesCache = new Map<
  string,
  { data: PublicEpisodesResult; visEpoch: number; timestamp: number }
>();
const publicCatalogEpisodesInFlight = new Map<
  string,
  Promise<PublicEpisodesResult>
>();
let publicCatalogEpisodesCacheEpoch = 0;

export function invalidatePublicCatalogEpisodesLocalCache(): void {
  publicCatalogEpisodesCacheEpoch += 1;
  publicCatalogEpisodesCache.clear();
  publicCatalogEpisodesInFlight.clear();
  paginatedEpisodesCacheEpoch += 1;
  clientPaginatedEpisodesCache.clear();
  clientPaginatedEpisodesInFlight.clear();
  publicCatalogAnimeOptionsCacheEpoch += 1;
  cachedPublicCatalogAnimeOptionsBySource.clear();
  publicCatalogAnimeOptionsInFlightBySource.clear();
}

export function invalidatePublicCatalogEpisodesCache(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): void {
  const activeSource = sourceScope ?? getActiveRedisCatalogSource();
  invalidatePublicCatalogEpisodesLocalCache();
  void invalidateRedisPublicCatalogEpisodes(redisOverride, activeSource).catch(() => {});
  void invalidateRedisPublicPaginatedEpisodes(redisOverride, activeSource).catch(() => {});
  void invalidateRedisPublicCatalogAnimeOptions(redisOverride, activeSource).catch(() => {});
}

export async function invalidatePublicCatalogEpisodesCacheAsync(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const activeSource = sourceScope ?? getActiveRedisCatalogSource();
  invalidatePublicCatalogEpisodesLocalCache();
  const results = await Promise.allSettled([
    invalidateRedisPublicCatalogEpisodes(redisOverride, activeSource),
    invalidateRedisPublicPaginatedEpisodes(redisOverride, activeSource),
    invalidateRedisPublicCatalogAnimeOptions(redisOverride, activeSource),
  ]);
  const failed = results.filter((r) => r.status === "rejected" || (r.status === "fulfilled" && !r.value.ok));
  if (failed.length > 0) {
    return { ok: false, error: `${failed.length} invalidation domain(s) failed` };
  }
  return { ok: true };
}

function setPublicCatalogEpisodesRamCache(
  cacheKey: string,
  data: PublicEpisodesResult,
  visEpoch: number,
): void {
  if (
    !publicCatalogEpisodesCache.has(cacheKey) &&
    publicCatalogEpisodesCache.size >= PUBLIC_CATALOG_EPISODES_MAX_RAM_ENTRIES
  ) {
    const oldestKey = publicCatalogEpisodesCache.keys().next().value;
    if (oldestKey !== undefined) {
      publicCatalogEpisodesCache.delete(oldestKey);
    }
  }
  publicCatalogEpisodesCache.set(cacheKey, {
    data,
    visEpoch,
    timestamp: Date.now(),
  });
}

function filterPublicEpisodeRows(
  rows: ReadonlyArray<PublicEpisodeRow>,
  visCtx: VisibilityIndexContext,
): PublicEpisodeRow[] {
  return rows.filter(
    (row) =>
      !isPubliclyBlockedAnime(
        {
          id: row.animeId,
          animeId: row.animeId,
          animeAnilistId: row.animeAnilistId,
          animeMalId: row.animeMalId,
          animeKitsuId: row.animeKitsuId,
          animeCountryOfOrigin: row.animeCountryOfOrigin,
          duplicateOfId: row.animeDuplicateOfId,
        },
        visCtx,
      ),
  );
}

function buildPublicEpisodeVisibilitySqlConditions(
  visCtx: VisibilityIndexContext,
  params: unknown[],
  includeOriginCol = true,
): string[] {
  const conds: string[] = [];
  if (includeOriginCol) {
    conds.push(`COALESCE(UPPER(BTRIM(a."country_of_origin")), '') <> 'CN'`);
  }
  if (visCtx.blockedCatalogIds.size > 0) {
    params.push(Array.from(visCtx.blockedCatalogIds));
    conds.push(`NOT (e."animeId" = ANY($${params.length}::text[]))`);
  }
  if (visCtx.blockedAnilistIds.size > 0) {
    params.push(Array.from(visCtx.blockedAnilistIds));
    conds.push(
      `(a."anilistId" IS NULL OR NOT (a."anilistId" = ANY($${params.length}::integer[])))`,
    );
  }
  if (visCtx.blockedMalIds.size > 0) {
    params.push(Array.from(visCtx.blockedMalIds));
    conds.push(
      `(a."malId" IS NULL OR NOT (a."malId" = ANY($${params.length}::integer[])))`,
    );
  }
  if (visCtx.blockedKitsuIds.size > 0) {
    params.push(Array.from(visCtx.blockedKitsuIds));
    conds.push(
      `(a."kitsuId" IS NULL OR NOT (a."kitsuId" = ANY($${params.length}::integer[])))`,
    );
  }
  return conds;
}

async function queryPublicCatalogEpisodesFromDb(
  limit: number,
  offset: number,
  options?: {
    visCtx?: VisibilityIndexContext;
    redisOverride?: RedisEvalClient | null;
    sqlOverride?: Sql;
  },
): Promise<PublicEpisodesResult> {
  try {
    const dbStart = performance.now();
    const sql = options?.sqlOverride ?? (await getSql());
    let visCtx = options?.visCtx;
    if (!visCtx) {
      const { getServerPublicVisibilityContext } = await import(
        "@/lib/public-visibility-server"
      );
      visCtx = await getServerPublicVisibilityContext(undefined, {
        redisOverride: options?.redisOverride,
      });
    }

    const runQuery = async (includeOriginCol: boolean) => {
      const params: unknown[] = [limit, offset];
      const visConds = buildPublicEpisodeVisibilitySqlConditions(
        visCtx,
        params,
        includeOriginCol,
      );
      const visSql = visConds.length > 0 ? `AND ${visConds.join(" AND ")}` : "";
      return sql.query<PublicEpisodeRow>(
        `SELECT
           e."id",
           e."animeId",
           e."seasonNumber",
           e."number",
           e."title",
           e."thumbnail",
           e."duration",
           e."synopsis",
           e."videoUrl",
           e."videoUrl2",
           e."videoUrl3",
           e."videoUrl4",
           e."videoUrl5",
           e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
           e."audio",
           EXISTS (
             SELECT 1
             FROM "episode_sources" es
             WHERE es."episode_id" = e."id"
               AND es."lang" = 'dub'
               AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
           ) AS "hasValidDubSource",
           e."opening_start_seconds" AS "openingStartSeconds",
           e."opening_end_seconds" AS "openingEndSeconds",
           e."published",
           e."publishedAt",
           e."createdAt",
           e."updatedAt",
           COALESCE(e."badge_lancamento", false) AS "badgeLancamento",
           COALESCE(e."badge_novo", false) AS "badgeNovo",
           COALESCE(e."badge_final", false) AS "badgeFinal",
           COALESCE(NULLIF(a."title", ''), a."titleRomaji", a."titleEnglish", 'Anime') AS "animeTitle",
           a."titleRomaji" AS "animeTitleRomaji",
           a."titleEnglish" AS "animeTitleEnglish",
           a."titleNative" AS "animeTitleNative",
           a."cover" AS "animeCover",
           a."banner" AS "animeBanner",
           a."status" AS "animeStatus",
           a."episodesCount" AS "animeEpisodesCount",
           a."createdAt" AS "animeCreatedAt",
           a."updatedAt" AS "animeUpdatedAt",
           a."anilistId" AS "animeAnilistId",
           a."malId" AS "animeMalId",
           a."kitsuId" AS "animeKitsuId",
           ${
             includeOriginCol
               ? `a."country_of_origin" AS "animeCountryOfOrigin",
           a."duplicate_of_id" AS "animeDuplicateOfId",`
               : `NULL::text AS "animeCountryOfOrigin",
           NULL::text AS "animeDuplicateOfId",`
           }
           s."title" AS "seasonTitle"
         FROM "catalog_episode" e
         LEFT JOIN "catalog_anime" a ON a."id" = e."animeId"
         LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
         WHERE e."published" = true
           AND (a."id" IS NULL OR a."archived_at" IS NULL)
           ${visSql}
         ORDER BY e."publishedAt" DESC NULLS LAST, e."createdAt" DESC, e."seasonNumber" DESC, e."number" DESC
         LIMIT $1 OFFSET $2;`,
        params,
      );
    };

    let rows: PublicEpisodeRow[];
    try {
      rows = await runQuery(true);
    } catch (err: unknown) {
      if ((err as { code?: string } | null)?.code === "42703") {
        rows = await runQuery(false);
      } else {
        throw err;
      }
    }

    const mapped = (Array.isArray(rows) ? rows : []).map((row) => ({
      ...row,
      audio: row.audio ?? null,
      animeCountryOfOrigin: normalizeCountryOfOrigin(row.animeCountryOfOrigin),
      animeDuplicateOfId: row.animeDuplicateOfId ?? null,
      hasValidDubSource: Boolean(row.hasValidDubSource),
      badgeLancamento: Boolean(row.badgeLancamento),
      badgeNovo: Boolean(row.badgeNovo),
      badgeFinal: Boolean(row.badgeFinal),
    }));

    const episodes = filterPublicEpisodeRows(mapped, visCtx);
    emitCacheDiagnostic({
      domain: "public_catalog_episodes",
      event: "neon_query",
      count: episodes.length,
      durationMs: performance.now() - dbStart,
      meta: { limit, offset },
    });

    return {
      status: episodes.length > 0 ? "success" : "empty",
      episodes,
      total: episodes.length,
    };
  } catch (err: any) {
    emitCacheDiagnostic({
      domain: "public_catalog_episodes",
      event: "neon_query_error",
      error: err?.message || String(err),
    });
    console.warn("[Hikari] Falha segura ao consultar episódios públicos do PostgreSQL:", err);
    return {
      status: "error",
      episodes: [],
      total: 0,
      error: err?.message || String(err),
    };
  }
}

export async function executeGetPublicCatalogEpisodes(options?: {
  limit?: number;
  offset?: number;
  redisOverride?: RedisEvalClient | null;
  sqlOverride?: Sql;
}): Promise<PublicEpisodesResult> {
  const rawLimit =
    typeof options?.limit === "number" &&
    Number.isFinite(options.limit) &&
    options.limit > 0
      ? Math.floor(options.limit)
      : 10000;
  const limit = rawLimit > 0 ? rawLimit : 10000;
  const offset =
    typeof options?.offset === "number" &&
    Number.isFinite(options.offset) &&
    options.offset >= 0
      ? Math.floor(options.offset)
      : 0;

  const activeSource: RedisCatalogReadSource = options?.sqlOverride
    ? "neon"
    : getActiveRedisCatalogSource();
  const cacheKey = `${activeSource}:${limit === 10000 && offset === 0 ? "default" : `${limit}:${offset}`}`;
  const redisOverride = options?.redisOverride;
  const currentVisEpoch = getSharedPublicVisibilityEpoch();

  // 1. Primeira camada: cache local em memória (180s)
  const now = Date.now();
  const cached = publicCatalogEpisodesCache.get(cacheKey);
  if (
    cached &&
    cached.visEpoch === currentVisEpoch &&
    now - cached.timestamp < PUBLIC_CATALOG_EPISODES_CACHE_TTL_MS
  ) {
    emitCacheDiagnostic({
      domain: "public_catalog_episodes",
      event: "l1_hit",
      key: cacheKey,
    });
    return cached.data;
  }

  // Deduplicação singleflight por chave (source/limit/offset)
  const existingFlight = publicCatalogEpisodesInFlight.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const requestEpoch = publicCatalogEpisodesCacheEpoch;
  let flightRef: Promise<PublicEpisodesResult> | null = null;
  const currentFlight = (async (): Promise<PublicEpisodesResult> => {
    const startMs = performance.now();
    try {
      const { getServerPublicVisibilityContext } = await import(
        "@/lib/public-visibility-server"
      );

      // 2. Segunda camada: Redis compartilhado com verificação de geração (fence)
      const redisRead = await getRedisPublicCatalogEpisodesWithFence(
        limit,
        offset,
        redisOverride,
        activeSource,
      );
      if (redisRead.status === "hit" && redisRead.data) {
        const visCtx = await getServerPublicVisibilityContext(undefined, { redisOverride });
        const visEpochAfterRead = getSharedPublicVisibilityEpoch();
        const filtered = filterPublicEpisodeRows(redisRead.data.episodes, visCtx);
        const normalizedHit: PublicEpisodesResult =
          filtered.length === redisRead.data.episodes.length
            ? redisRead.data
            : {
                ...redisRead.data,
                status:
                  filtered.length > 0
                    ? "success"
                    : redisRead.data.status === "error"
                      ? "error"
                      : "empty",
                episodes: filtered,
                total: filtered.length,
              };
        if (
          normalizedHit.status !== "error" &&
          requestEpoch === publicCatalogEpisodesCacheEpoch &&
          visEpochAfterRead === getSharedPublicVisibilityEpoch()
        ) {
          setPublicCatalogEpisodesRamCache(cacheKey, normalizedHit, visEpochAfterRead);
        }
        emitCacheDiagnostic({
          domain: "public_catalog_episodes",
          event: "l2_hit",
          key: cacheKey,
          durationMs: performance.now() - startMs,
        });
        return normalizedHit;
      }

      emitCacheDiagnostic({
        domain: "public_catalog_episodes",
        event: "miss",
        key: cacheKey,
        status: resolveRedisReadDiagnosticStatus(redisRead),
      });

      // 3. Terceira camada: DB ativo em miss de RAM + Redis (Turso ou Neon, fallback estrito em SCHEMA_NOT_READY)
      const visCtx = await getServerPublicVisibilityContext(undefined, { redisOverride });
      const visEpochOnRebuild = getSharedPublicVisibilityEpoch();
      const fetchStartedAt = Date.now();
      let result: PublicEpisodesResult;
      let usedTursoSchemaFallback = false;
      if (!options?.sqlOverride && typeof window === "undefined" && activeSource === "turso") {
        const dbStart = performance.now();
        try {
          const { getTursoPublicCatalogEpisodes } = await loadTursoCatalogRead();
          result = await getTursoPublicCatalogEpisodes({ limit, offset }, { visCtx });
          emitCacheDiagnostic({
            domain: "public_catalog_episodes",
            event: result.status === "error" ? "turso_query_error" : "turso_query",
            key: cacheKey,
            count: result.total,
            durationMs: performance.now() - dbStart,
            meta: { limit, offset },
            ...(result.error ? { error: result.error } : {}),
          });
          if (result.status === "error" && isTursoSchemaNotReadyError(result)) {
            usedTursoSchemaFallback = true;
            logTursoSchemaFallbackWarning("public_catalog_episodes", result.error);
            result = await queryPublicCatalogEpisodesFromDb(limit, offset, {
              visCtx,
              redisOverride,
            });
          }
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          emitCacheDiagnostic({
            domain: "public_catalog_episodes",
            event: "turso_query_error",
            key: cacheKey,
            durationMs: performance.now() - dbStart,
            error: message,
          });
          if (isTursoSchemaNotReadyError(err)) {
            usedTursoSchemaFallback = true;
            logTursoSchemaFallbackWarning("public_catalog_episodes", err);
            result = await queryPublicCatalogEpisodesFromDb(limit, offset, {
              visCtx,
              redisOverride,
            });
          } else {
            result = {
              status: "error",
              episodes: [],
              total: 0,
              error: message,
            };
          }
        }
      } else {
        result = await queryPublicCatalogEpisodesFromDb(limit, offset, {
          visCtx,
          redisOverride,
          sqlOverride: options?.sqlOverride,
        });
      }

      if (
        result.status !== "error" &&
        !usedTursoSchemaFallback &&
        requestEpoch === publicCatalogEpisodesCacheEpoch &&
        visEpochOnRebuild === getSharedPublicVisibilityEpoch()
      ) {
        setPublicCatalogEpisodesRamCache(cacheKey, result, visEpochOnRebuild);
        if (redisRead.fence) {
          scheduleRedisBackgroundWrite(
            setRedisPublicCatalogEpisodes(
              result,
              limit,
              offset,
              redisRead.fence,
              fetchStartedAt,
              redisOverride,
              activeSource,
            ),
            "setRedisPublicCatalogEpisodes",
          );
        }
        emitCacheDiagnostic({
          domain: "public_catalog_episodes",
          event: "rebuild",
          key: cacheKey,
          count: result.total,
          durationMs: performance.now() - startMs,
        });
      }
      return result;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: "error",
        episodes: [],
        total: 0,
        error: message,
      };
    } finally {
      if (publicCatalogEpisodesInFlight.get(cacheKey) === flightRef) {
        publicCatalogEpisodesInFlight.delete(cacheKey);
      }
    }
  })();

  flightRef = currentFlight;
  publicCatalogEpisodesInFlight.set(cacheKey, currentFlight);
  return currentFlight;
}

export const getPublicCatalogEpisodesSchema = z
  .object({
    limit: z.number().optional(),
    offset: z.number().optional(),
  })
  .optional();

/**
 * Server Function GET para consulta pública de episódios publicados no PostgreSQL
 * acessível tanto no SSR quanto via RPC no cliente.
 */
export const getPublicCatalogEpisodes = createServerFn({
  method: "GET",
})
  .validator((d?: { limit?: number; offset?: number }) => d ?? {})
  .handler(async ({ data }): Promise<PublicEpisodesResult> => {
    return executeGetPublicCatalogEpisodes(data);
  });

export const getPaginatedPublicCatalogEpisodes = createServerFn({
  method: "GET",
})
  .validator((d?: PaginatedPublicEpisodesInput) => d ?? {})
  .handler(async ({ data }): Promise<PaginatedPublicEpisodesResult> => {
    return executeGetPaginatedPublicCatalogEpisodes(data);
  });

export const getPublicCatalogAnimeOptionsFn = createServerFn({
  method: "GET",
})
  .handler(async (): Promise<PublicCatalogAnimeOption[]> => {
    return executeGetPublicCatalogAnimeOptions();
  });

export interface PaginatedPublicEpisodesInput {
  page?: number;
  pageSize?: number;
  animeId?: string | null;
  q?: string | null;
}

export interface PaginatedPublicEpisodesResult {
  status: PublicEpisodesFetchStatus;
  episodes: PublicEpisodeRow[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  error?: string;
}

export interface PublicCatalogAnimeOption {
  id: string;
  title: string;
}

const DEFAULT_PUBLIC_EPISODES_PAGE_SIZE = 24;
const MAX_PUBLIC_EPISODES_PAGE_SIZE = 100;
const PG_INT32_MAX = 2147483647;

/**
 * Lista espelhada de BLOCKED_STREAMING_HOSTS (`src/lib/published-episodes.ts`)
 * para pré-filtragem SQL de URLs externas não reproduzíveis (YouTube, Crunchyroll, etc.).
 * Qualquer alteração nos domínios bloqueados em `published-episodes.ts` deve ser mantida em sincronia.
 */
const BLOCKED_STREAMING_HOSTS_SQL_PATTERN =
  "(?:^|\\.)(crunchyroll\\.com|funimation\\.com|vrv\\.co|netflix\\.com|hidive\\.com|hulu\\.com|tubitv\\.com|bilibili\\.tv|iq\\.com|iqiyi\\.com|disneyplus\\.com|primevideo\\.com|amazon\\.com|viz\\.com|adultswim\\.com|retrocrush\\.tv|starplus\\.com|max\\.com|hbomax\\.com|dailymotion\\.com|anilist\\.co|myanimelist\\.net|kitsu\\.io|youtu\\.be|youtube\\.com|youtube-nocookie\\.com|vimeo\\.com)$";

const IPV4_OCTET_SQL = "(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})";
const IPV4_ADDR_SQL = `(?:${IPV4_OCTET_SQL}\\.){3}${IPV4_OCTET_SQL}`;
const IPV6_HOST_SQL_PATTERN =
  "\\[(?:" +
  "(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|" +
  "(?:[0-9a-f]{1,4}:){1,7}:|" +
  "(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}|" +
  "(?:[0-9a-f]{1,4}:){1,5}(?::[0-9a-f]{1,4}){1,2}|" +
  "(?:[0-9a-f]{1,4}:){1,4}(?::[0-9a-f]{1,4}){1,3}|" +
  "(?:[0-9a-f]{1,4}:){1,3}(?::[0-9a-f]{1,4}){1,4}|" +
  "(?:[0-9a-f]{1,4}:){1,2}(?::[0-9a-f]{1,4}){1,5}|" +
  "[0-9a-f]{1,4}:(?::[0-9a-f]{1,4}){1,6}|" +
  ":(?:(?::[0-9a-f]{1,4}){1,7}|:)|" +
  `(?:[0-9a-f]{1,4}:){6}${IPV4_ADDR_SQL}|` +
  `(?:[0-9a-f]{1,4}:){1,4}:${IPV4_ADDR_SQL}|` +
  `::(?:ffff(?::0{1,4})?:)?${IPV4_ADDR_SQL}` +
  ")\\]";
const URL_HOST_SQL_PATTERN = `(?:${IPV6_HOST_SQL_PATTERN}|${IPV4_ADDR_SQL}|[a-z0-9.-]+)`;

/**
 * Condição SQL equivalente à regra de `isHikariPlayableUrl` sobre os 5 slots de vídeo:
 * - Exige protocolo http/https, host válido (incluindo IPv6 RFC-válido), porta opcional <= 65535
 *   e ausência de domínios bloqueados.
 * - Verifica todos os 5 slots (`videoUrl` a `videoUrl5`) para não descartar episódios cujo link válido
 *   esteja em `videoUrl2`..`videoUrl5`.
 * - Limitação conhecida: casos extremos da especificação WHATWG `new URL()` (ex.: IPv4 com octetos > 255
 *   ou caracteres Unicode/punycode atípicos no host) não são reproduzíveis com 100% de fidelidade em
 *   regex SQL pura; por isso, a função paginada também valida as linhas retornadas via `isHikariPlayableUrl` em JS.
 */
export const PLAYABLE_EPISODE_SQL_CONDITION = `(
  EXISTS (
    SELECT 1
    FROM unnest(ARRAY[e."videoUrl", e."videoUrl2", e."videoUrl3", e."videoUrl4", e."videoUrl5"]) AS u
    WHERE u IS NOT NULL
      AND BTRIM(u, E' \\t\\r\\n') <> ''
      AND BTRIM(u, E' \\t\\r\\n') <> '#'
      AND BTRIM(u, E' \\t\\r\\n') ~* '^https?://(?:[^/@#\\s]+@)?${URL_HOST_SQL_PATTERN}(?::[0-9]{1,5})?(?:[/?#].*)?$'
      AND (
        SUBSTRING(BTRIM(u, E' \\t\\r\\n') FROM '(?i)^https?://(?:[^/@#\\s]+@)?${URL_HOST_SQL_PATTERN}:([0-9]{1,5})(?:[/?#]|$)') IS NULL
        OR SUBSTRING(BTRIM(u, E' \\t\\r\\n') FROM '(?i)^https?://(?:[^/@#\\s]+@)?${URL_HOST_SQL_PATTERN}:([0-9]{1,5})(?:[/?#]|$)')::integer <= 65535
      )
      AND LOWER(SUBSTRING(BTRIM(u, E' \\t\\r\\n') FROM '(?i)^https?://(?:[^/@#\\s]+@)?(${URL_HOST_SQL_PATTERN})')) !~ '${BLOCKED_STREAMING_HOSTS_SQL_PATTERN}'
  )
  OR (
    e."hikari_player_episode_id" IS NOT NULL
    AND BTRIM(e."hikari_player_episode_id", E' \\t\\r\\n') <> ''
    AND CHAR_LENGTH(BTRIM(e."hikari_player_episode_id", E' \\t\\r\\n')) <= 128
    AND BTRIM(e."hikari_player_episode_id", E' \\t\\r\\n') ~ '^[A-Za-z0-9._-]+$'
    AND BTRIM(e."hikari_player_episode_id", E' \\t\\r\\n') NOT IN ('.', '..')
    AND BTRIM(e."hikari_player_episode_id", E' \\t\\r\\n') NOT LIKE '%..%'
    AND LOWER(BTRIM(e."hikari_player_episode_id", E' \\t\\r\\n')) !~ '(?:hikari-player|\\.(?:vercel\\.app|com|net|org|io|dev|app|tv|br|me|co|xyz)(?:$|[:/?#]))'
  )
)`;

export const FIRST_PLAYABLE_VIDEO_URL_SQL = `COALESCE(
  (
    SELECT t.u
    FROM unnest(ARRAY[e."videoUrl", e."videoUrl2", e."videoUrl3", e."videoUrl4", e."videoUrl5"]) WITH ORDINALITY AS t(u, ord)
    WHERE t.u IS NOT NULL
      AND BTRIM(t.u, E' \\t\\r\\n') <> ''
      AND BTRIM(t.u, E' \\t\\r\\n') <> '#'
      AND BTRIM(t.u, E' \\t\\r\\n') ~* '^https?://(?:[^/@#\\s]+@)?${URL_HOST_SQL_PATTERN}(?::[0-9]{1,5})?(?:[/?#].*)?$'
      AND (
        SUBSTRING(BTRIM(t.u, E' \\t\\r\\n') FROM '(?i)^https?://(?:[^/@#\\s]+@)?${URL_HOST_SQL_PATTERN}:([0-9]{1,5})(?:[/?#]|$)') IS NULL
        OR SUBSTRING(BTRIM(t.u, E' \\t\\r\\n') FROM '(?i)^https?://(?:[^/@#\\s]+@)?${URL_HOST_SQL_PATTERN}:([0-9]{1,5})(?:[/?#]|$)')::integer <= 65535
      )
      AND LOWER(SUBSTRING(BTRIM(t.u, E' \\t\\r\\n') FROM '(?i)^https?://(?:[^/@#\\s]+@)?(${URL_HOST_SQL_PATTERN})')) !~ '${BLOCKED_STREAMING_HOSTS_SQL_PATTERN}'
    ORDER BY t.ord ASC
    LIMIT 1
  ),
  e."videoUrl"
)`;

export interface ParsedEpisodeSearchQuery {
  hasQuery: boolean;
  likePattern: string | null;
  exactEpisodeNumber: number | null;
}

export function parsePublicEpisodeSearchQuery(
  rawQuery?: string | null,
): ParsedEpisodeSearchQuery {
  const clean = typeof rawQuery === "string" ? rawQuery.trim() : "";
  if (!clean) {
    return {
      hasQuery: false,
      likePattern: null,
      exactEpisodeNumber: null,
    };
  }

  const escaped = clean.replace(/[\\%_]/g, "\\$&");
  const likePattern = `%${escaped}%`;

  const normalizedForNumber = clean
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

  let exactEpisodeNumber: number | null = null;
  const numMatch = normalizedForNumber.match(
    /^(?:(?:episodio|ep)\.?\s*)?(\d+)$/i,
  );
  if (numMatch) {
    const parsedNum = Number(numMatch[1]);
    if (
      Number.isSafeInteger(parsedNum) &&
      parsedNum >= 0 &&
      parsedNum <= PG_INT32_MAX
    ) {
      exactEpisodeNumber = parsedNum;
    }
  }

  return {
    hasQuery: true,
    likePattern,
    exactEpisodeNumber,
  };
}

export function buildPaginatedPublicEpisodesWhereClause(filters?: {
  animeId?: string | null;
  q?: string | null;
  visibilityCtx?: VisibilityIndexContext;
  includeOriginCol?: boolean;
}): {
  whereClause: string;
  params: unknown[];
} {
  const visCtx = filters?.visibilityCtx ?? EMPTY_PUBLIC_VISIBILITY_CONTEXT;
  const includeOriginCol = filters?.includeOriginCol !== false;
  const params: unknown[] = [];

  const conditions: string[] = [
    `e."published" = true`,
    PLAYABLE_EPISODE_SQL_CONDITION,
    `(a."id" IS NULL OR a."archived_at" IS NULL)`,
    ...buildPublicEpisodeVisibilitySqlConditions(visCtx, params, includeOriginCol),
  ];

  const cleanAnimeId =
    typeof filters?.animeId === "string" ? filters.animeId.trim() : "";
  if (cleanAnimeId && cleanAnimeId.toLowerCase() !== "all") {
    params.push(cleanAnimeId);
    conditions.push(`e."animeId" = $${params.length}`);
  }

  const parsedSearch = parsePublicEpisodeSearchQuery(filters?.q);
  if (parsedSearch.hasQuery && parsedSearch.likePattern) {
    params.push(parsedSearch.likePattern);
    const likeParamRef = `$${params.length}`;

    const textConditions = [
      `COALESCE(a."title", '') ILIKE ${likeParamRef} ESCAPE '\\'`,
      `COALESCE(a."titleRomaji", '') ILIKE ${likeParamRef} ESCAPE '\\'`,
      `COALESCE(a."titleEnglish", '') ILIKE ${likeParamRef} ESCAPE '\\'`,
      `COALESCE(a."titleNative", '') ILIKE ${likeParamRef} ESCAPE '\\'`,
      `COALESCE(a."search_blob", '') ILIKE ${likeParamRef} ESCAPE '\\'`,
      `COALESCE(e."title", '') ILIKE ${likeParamRef} ESCAPE '\\'`,
    ];

    if (parsedSearch.exactEpisodeNumber !== null) {
      params.push(parsedSearch.exactEpisodeNumber);
      const numParamRef = `$${params.length}`;
      textConditions.push(`e."number" = ${numParamRef}`);
    }

    conditions.push(`(${textConditions.join(" OR ")})`);
  }

  return {
    whereClause: conditions.join(" AND "),
    params,
  };
}

function hasAnyPlayableSlot(row: {
  videoUrl?: string | null;
  videoUrl2?: string | null;
  videoUrl3?: string | null;
  videoUrl4?: string | null;
  videoUrl5?: string | null;
  hikariPlayerEpisodeId?: string | null;
}): boolean {
  return (
    [
      row.videoUrl,
      row.videoUrl2,
      row.videoUrl3,
      row.videoUrl4,
      row.videoUrl5,
    ].some((url) => isHikariPlayableUrl(url)) ||
    buildHikariPlayerEpisodeUrl(row.hikariPlayerEpisodeId) !== null
  );
}

/**
 * Consulta paginada server-side de episódios públicos no PostgreSQL para futura
 * integração com a rota `/episodes` (Etapa 8A).
 *
 * - Independente de `executeGetPublicCatalogEpisodes()` e sem conexão com Redis nesta etapa.
 * - Suporta `page`, `pageSize` (máximo 100), `animeId` e `q` (busca segura parametrizada).
 * - Preserva a ordenação determinística e a semântica de `isHikariPlayableUrl`.
 */
const MAX_PAGINATED_EPISODES_L1_ENTRIES = 40;
const clientPaginatedEpisodesCache = new Map<
  string,
  { timestamp: number; visEpoch: number; data: PaginatedPublicEpisodesResult }
>();
const clientPaginatedEpisodesInFlight = new Map<
  string,
  Promise<PaginatedPublicEpisodesResult>
>();
const PAGINATED_EPISODES_L1_TTL_MS = 60 * 1000;
let paginatedEpisodesCacheEpoch = 0;

export async function executeGetPaginatedPublicCatalogEpisodes(
  options?: PaginatedPublicEpisodesInput & {
    redisOverride?: RedisEvalClient | null;
    sqlOverride?: Sql;
  },
): Promise<PaginatedPublicEpisodesResult> {
  const page =
    typeof options?.page === "number" &&
    Number.isFinite(options.page) &&
    options.page >= 1
      ? Math.floor(options.page)
      : 1;

  const rawPageSize =
    typeof options?.pageSize === "number" &&
    Number.isFinite(options.pageSize) &&
    options.pageSize >= 1
      ? Math.floor(options.pageSize)
      : DEFAULT_PUBLIC_EPISODES_PAGE_SIZE;
  const pageSize = Math.min(rawPageSize, MAX_PUBLIC_EPISODES_PAGE_SIZE);
  const offset = (page - 1) * pageSize;
  const animeId = options?.animeId ?? null;
  const q = options?.q ?? null;
  const redisOverride = options?.redisOverride;

  const activeSource: RedisCatalogReadSource = options?.sqlOverride
    ? "neon"
    : getActiveRedisCatalogSource();
  const cacheKey = `${activeSource}:${page}:${pageSize}:${animeId ?? "all"}:${q?.trim().toLowerCase() ?? ""}`;
  const currentVisEpoch = getSharedPublicVisibilityEpoch();

  const now = Date.now();
  const cached = clientPaginatedEpisodesCache.get(cacheKey);
  if (
    cached &&
    cached.visEpoch === currentVisEpoch &&
    now - cached.timestamp < PAGINATED_EPISODES_L1_TTL_MS
  ) {
    emitCacheDiagnostic({
      domain: "paginated_episodes",
      event: "l1_hit",
      key: cacheKey,
    });
    return cached.data;
  }

  const existingFlight = clientPaginatedEpisodesInFlight.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const requestEpoch = paginatedEpisodesCacheEpoch;
  const flight = (async (): Promise<PaginatedPublicEpisodesResult> => {
    const startMs = performance.now();
    try {
      const { getServerPublicVisibilityContext } = await import(
        "@/lib/public-visibility-server"
      );

      const redisRead = await getRedisPaginatedPublicEpisodesWithFence(
        { page, pageSize, animeId, q },
        { redisOverride, sourceScope: activeSource },
      );
      if (redisRead.status === "hit" && redisRead.data) {
        const visCtx = await getServerPublicVisibilityContext(undefined, { redisOverride });
        const visEpochAfterRead = getSharedPublicVisibilityEpoch();
        const filtered = filterPublicEpisodeRows(redisRead.data.episodes, visCtx);
        const normalizedHit: PaginatedPublicEpisodesResult =
          filtered.length === redisRead.data.episodes.length
            ? redisRead.data
            : {
                ...redisRead.data,
                status: filtered.length > 0 ? "success" : "empty",
                episodes: filtered,
                totalCount: filtered.length,
              };
        if (
          normalizedHit.status !== "error" &&
          requestEpoch === paginatedEpisodesCacheEpoch &&
          visEpochAfterRead === getSharedPublicVisibilityEpoch()
        ) {
          if (clientPaginatedEpisodesCache.size >= MAX_PAGINATED_EPISODES_L1_ENTRIES) {
            const firstKey = clientPaginatedEpisodesCache.keys().next().value;
            if (firstKey !== undefined) clientPaginatedEpisodesCache.delete(firstKey);
          }
          clientPaginatedEpisodesCache.set(cacheKey, {
            timestamp: Date.now(),
            visEpoch: visEpochAfterRead,
            data: normalizedHit,
          });
        }
        emitCacheDiagnostic({
          domain: "paginated_episodes",
          event: "l2_hit",
          key: cacheKey,
          durationMs: performance.now() - startMs,
        });
        return normalizedHit;
      }

      emitCacheDiagnostic({
        domain: "paginated_episodes",
        event: "miss",
        key: cacheKey,
        status: resolveRedisReadDiagnosticStatus(redisRead),
      });

      const dbStart = performance.now();
      const visCtx = await getServerPublicVisibilityContext(undefined, { redisOverride });
      const visEpochOnRebuild = getSharedPublicVisibilityEpoch();

      let usedTursoSchemaFallback = false;
      if (!options?.sqlOverride && typeof window === "undefined" && activeSource === "turso") {
        try {
          const { getTursoPaginatedPublicEpisodes } = await loadTursoCatalogRead();
          const result = await getTursoPaginatedPublicEpisodes(
            { page, pageSize, animeId, q },
            { visCtx },
          );

          emitCacheDiagnostic({
            domain: "paginated_episodes",
            event: result.status === "error" ? "turso_query_error" : "turso_query",
            key: cacheKey,
            count: result.episodes.length,
            durationMs: performance.now() - dbStart,
            meta: { source: "turso" },
            ...(result.error ? { error: result.error } : {}),
          });

          if (result.status === "error" && isTursoSchemaNotReadyError(result)) {
            usedTursoSchemaFallback = true;
            logTursoSchemaFallbackWarning("paginated_episodes", result.error);
          } else {
            if (
              result.status !== "error" &&
              requestEpoch === paginatedEpisodesCacheEpoch &&
              visEpochOnRebuild === getSharedPublicVisibilityEpoch()
            ) {
              if (clientPaginatedEpisodesCache.size >= MAX_PAGINATED_EPISODES_L1_ENTRIES) {
                const firstKey = clientPaginatedEpisodesCache.keys().next().value;
                if (firstKey !== undefined) clientPaginatedEpisodesCache.delete(firstKey);
              }
              clientPaginatedEpisodesCache.set(cacheKey, {
                timestamp: Date.now(),
                visEpoch: visEpochOnRebuild,
                data: result,
              });

              if (redisRead.status === "miss" && redisRead.gens) {
                scheduleRedisBackgroundWrite(
                  setRedisPaginatedPublicEpisodesWithFence(
                    { page, pageSize, animeId, q },
                    result,
                    redisRead.gens,
                    { redisOverride, sourceScope: activeSource },
                  ),
                  "setRedisPaginatedPublicEpisodesWithFence",
                );
              }
              emitCacheDiagnostic({
                domain: "paginated_episodes",
                event: "rebuild",
                key: cacheKey,
                count: result.episodes.length,
                durationMs: performance.now() - startMs,
              });
            }

            return result;
          }
        } catch (tursoErr: unknown) {
          if (isTursoSchemaNotReadyError(tursoErr)) {
            usedTursoSchemaFallback = true;
            logTursoSchemaFallbackWarning("paginated_episodes", tursoErr);
          } else {
            const message =
              tursoErr instanceof Error ? tursoErr.message : String(tursoErr);
            emitCacheDiagnostic({
              domain: "paginated_episodes",
              event: "turso_query_error",
              key: cacheKey,
              error: message,
            });
            return {
              status: "error",
              episodes: [],
              totalCount: 0,
              page,
              pageSize,
              totalPages: 0,
              error: message,
            };
          }
        }
      }

      const sql = options?.sqlOverride ?? (await getSql());

      const runPaginatedQuery = async (includeOriginCol: boolean) => {
        const { whereClause, params } = buildPaginatedPublicEpisodesWhereClause({
          animeId,
          q,
          visibilityCtx: visCtx,
          includeOriginCol,
        });

        const countSql = `
          SELECT COUNT(*)::integer AS "totalCount"
          FROM "catalog_episode" e
          LEFT JOIN "catalog_anime" a ON a."id" = e."animeId"
          WHERE ${whereClause};
        `;

        const limitParamIdx = params.length + 1;
        const offsetParamIdx = params.length + 2;
        const listSql = `
          SELECT
            e."id",
            e."animeId",
            e."seasonNumber",
            e."number",
            e."title",
            e."thumbnail",
            e."duration",
            e."synopsis",
            e."videoUrl",
            e."videoUrl2",
            e."videoUrl3",
            e."videoUrl4",
            e."videoUrl5",
            e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
            e."audio",
            EXISTS (
              SELECT 1
              FROM "episode_sources" es
              WHERE es."episode_id" = e."id"
                AND es."lang" = 'dub'
                AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
            ) AS "hasValidDubSource",
            e."opening_start_seconds" AS "openingStartSeconds",
            e."opening_end_seconds" AS "openingEndSeconds",
            e."published",
            e."publishedAt",
            e."createdAt",
            e."updatedAt",
            COALESCE(e."badge_lancamento", false) AS "badgeLancamento",
            COALESCE(e."badge_novo", false) AS "badgeNovo",
            COALESCE(e."badge_final", false) AS "badgeFinal",
            COALESCE(NULLIF(a."title", ''), a."titleRomaji", a."titleEnglish", 'Anime') AS "animeTitle",
            a."titleRomaji" AS "animeTitleRomaji",
            a."titleEnglish" AS "animeTitleEnglish",
            a."titleNative" AS "animeTitleNative",
            a."cover" AS "animeCover",
            a."banner" AS "animeBanner",
            a."status" AS "animeStatus",
            a."episodesCount" AS "animeEpisodesCount",
            a."createdAt" AS "animeCreatedAt",
            a."updatedAt" AS "animeUpdatedAt",
            a."anilistId" AS "animeAnilistId",
            a."malId" AS "animeMalId",
            a."kitsuId" AS "animeKitsuId",
            ${
              includeOriginCol
                ? `a."country_of_origin" AS "animeCountryOfOrigin",
            a."duplicate_of_id" AS "animeDuplicateOfId",`
                : `NULL::text AS "animeCountryOfOrigin",
            NULL::text AS "animeDuplicateOfId",`
            }
            s."title" AS "seasonTitle"
          FROM "catalog_episode" e
          LEFT JOIN "catalog_anime" a ON a."id" = e."animeId"
          LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
          WHERE ${whereClause}
          ORDER BY e."publishedAt" DESC NULLS LAST, e."createdAt" DESC, e."seasonNumber" DESC, e."number" DESC, e."id" DESC
          LIMIT $${limitParamIdx} OFFSET $${offsetParamIdx};
        `;

        const [countRows, rawRows] = await Promise.all([
          sql.query<{ totalCount: number }>(countSql, params),
          sql.query<PublicEpisodeRow>(listSql, [...params, pageSize, offset]),
        ]);

        return { countRows, rawRows, listSql, params };
      };

      let queryResult: Awaited<ReturnType<typeof runPaginatedQuery>>;
      try {
        queryResult = await runPaginatedQuery(true);
      } catch (err: unknown) {
        if ((err as { code?: string } | null)?.code === "42703") {
          queryResult = await runPaginatedQuery(false);
        } else {
          throw err;
        }
      }

      const { countRows, rawRows, listSql, params } = queryResult;
      const totalCount = Math.max(0, Number(countRows?.[0]?.totalCount ?? 0));
      const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 0;

      const isAllowedRow = (row: PublicEpisodeRow): boolean =>
        hasAnyPlayableSlot(row) &&
        !isPubliclyBlockedAnime(
          {
            id: row.animeId,
            animeId: row.animeId,
            animeAnilistId: row.animeAnilistId,
            animeMalId: row.animeMalId,
            animeKitsuId: row.animeKitsuId,
            animeCountryOfOrigin: row.animeCountryOfOrigin,
            duplicateOfId:
              row.animeDuplicateOfId ??
              (row as { duplicateOfId?: string | null }).duplicateOfId,
          },
          visCtx,
        );

      const verifiedRows: PublicEpisodeRow[] = [];
      for (const row of Array.isArray(rawRows) ? rawRows : []) {
        if (isAllowedRow(row)) {
          verifiedRows.push(row);
        }
      }

      let nextLookaheadOffset = offset + (Array.isArray(rawRows) ? rawRows.length : 0);
      let lastBatchLength = Array.isArray(rawRows) ? rawRows.length : 0;
      let lookaheadAttempts = 0;
      while (
        verifiedRows.length < pageSize &&
        lastBatchLength === pageSize &&
        lookaheadAttempts < 2
      ) {
        lookaheadAttempts += 1;
        const missingCount = pageSize - verifiedRows.length;
        const extraRows = await sql.query<PublicEpisodeRow>(listSql, [
          ...params,
          missingCount,
          nextLookaheadOffset,
        ]);
        lastBatchLength = Array.isArray(extraRows) ? extraRows.length : 0;
        nextLookaheadOffset += lastBatchLength;
        if (lastBatchLength === 0) break;
        for (const row of extraRows) {
          if (isAllowedRow(row)) {
            verifiedRows.push(row);
          }
        }
        if (lastBatchLength < missingCount) break;
      }

      const episodes = verifiedRows.map((row) => ({
        ...row,
        audio: row.audio ?? null,
        animeCountryOfOrigin: normalizeCountryOfOrigin(row.animeCountryOfOrigin),
        animeDuplicateOfId:
          row.animeDuplicateOfId ??
          (row as { duplicateOfId?: string | null }).duplicateOfId ??
          null,
        hasValidDubSource: Boolean(row.hasValidDubSource),
        badgeLancamento: Boolean(row.badgeLancamento),
        badgeNovo: Boolean(row.badgeNovo),
        badgeFinal: Boolean(row.badgeFinal),
      }));

      emitCacheDiagnostic({
        domain: "paginated_episodes",
        event: "neon_query",
        key: cacheKey,
        count: episodes.length,
        durationMs: performance.now() - dbStart,
      });

      const result: PaginatedPublicEpisodesResult = {
        status: episodes.length > 0 ? "success" : "empty",
        episodes,
        totalCount,
        page,
        pageSize,
        totalPages,
      };

      if (
        !usedTursoSchemaFallback &&
        requestEpoch === paginatedEpisodesCacheEpoch &&
        visEpochOnRebuild === getSharedPublicVisibilityEpoch()
      ) {
        if (clientPaginatedEpisodesCache.size >= MAX_PAGINATED_EPISODES_L1_ENTRIES) {
          const firstKey = clientPaginatedEpisodesCache.keys().next().value;
          if (firstKey !== undefined) clientPaginatedEpisodesCache.delete(firstKey);
        }
        clientPaginatedEpisodesCache.set(cacheKey, {
          timestamp: Date.now(),
          visEpoch: visEpochOnRebuild,
          data: result,
        });

        if (redisRead.status === "miss" && redisRead.gens) {
          scheduleRedisBackgroundWrite(
            setRedisPaginatedPublicEpisodesWithFence(
              { page, pageSize, animeId, q },
              result,
              redisRead.gens,
              { redisOverride, sourceScope: activeSource },
            ),
            "setRedisPaginatedPublicEpisodesWithFence",
          );
        }
        emitCacheDiagnostic({
          domain: "paginated_episodes",
          event: "rebuild",
          key: cacheKey,
          count: episodes.length,
          durationMs: performance.now() - startMs,
        });
      }

      return result;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const isTursoPath = !options?.sqlOverride && activeSource === "turso";
      emitCacheDiagnostic({
        domain: "paginated_episodes",
        event: isTursoPath ? "turso_query_error" : "neon_query_error",
        key: cacheKey,
        error: message,
      });
      console.warn(
        "[Hikari] Falha segura ao consultar episódios públicos paginados:",
        err,
      );
      return {
        status: "error",
        episodes: [],
        totalCount: 0,
        page,
        pageSize,
        totalPages: 0,
        error: message,
      };
    } finally {
      clientPaginatedEpisodesInFlight.delete(cacheKey);
    }
  })();

  clientPaginatedEpisodesInFlight.set(cacheKey, flight);
  return flight;
}

const PUBLIC_CATALOG_ANIME_OPTIONS_CACHE_TTL_MS = 180 * 1000; // 180s
const cachedPublicCatalogAnimeOptionsBySource = new Map<
  RedisCatalogReadSource,
  {
    data: PublicCatalogAnimeOption[];
    visEpoch: number;
    timestamp: number;
  }
>();
const publicCatalogAnimeOptionsInFlightBySource = new Map<
  RedisCatalogReadSource,
  Promise<PublicCatalogAnimeOption[]>
>();
let publicCatalogAnimeOptionsCacheEpoch = 0;

/**
 * Consulta leve e independente para obter apenas os animes que possuem ao menos
 * um episódio publicado e reproduzível no catálogo público.
 * Evita carregar milhares de episódios apenas para popular o seletor de filtro.
 */
export async function executeGetPublicCatalogAnimeOptions(options?: {
  redisOverride?: RedisEvalClient | null;
  sqlOverride?: Sql;
}): Promise<PublicCatalogAnimeOption[]> {
  const redisOverride = options?.redisOverride;
  const activeSource: RedisCatalogReadSource = options?.sqlOverride
    ? "neon"
    : getActiveRedisCatalogSource();
  const currentVisEpoch = getSharedPublicVisibilityEpoch();

  const now = Date.now();
  const cachedOptions = cachedPublicCatalogAnimeOptionsBySource.get(activeSource);
  if (
    cachedOptions &&
    cachedOptions.visEpoch === currentVisEpoch &&
    now - cachedOptions.timestamp < PUBLIC_CATALOG_ANIME_OPTIONS_CACHE_TTL_MS
  ) {
    emitCacheDiagnostic({
      domain: "public_catalog_anime_options",
      event: "l1_hit",
    });
    return cachedOptions.data;
  }

  const existingOptionsFlight = publicCatalogAnimeOptionsInFlightBySource.get(activeSource);
  if (existingOptionsFlight) {
    return existingOptionsFlight;
  }

  const requestEpoch = publicCatalogAnimeOptionsCacheEpoch;
  let flightRef: Promise<PublicCatalogAnimeOption[]> | null = null;

  const currentFlight = (async (): Promise<PublicCatalogAnimeOption[]> => {
    const startMs = performance.now();
    try {
      const { getServerPublicVisibilityContext } = await import(
        "@/lib/public-visibility-server"
      );

      const redisRead = await getRedisPublicCatalogAnimeOptionsWithFence(
        redisOverride,
        activeSource,
      );
      if (redisRead.status === "hit" && redisRead.data) {
        const visCtx = await getServerPublicVisibilityContext(undefined, { redisOverride });
        const visEpochAfterRead = getSharedPublicVisibilityEpoch();
        const filteredRedis = redisRead.data.filter(
          (opt) => !isPubliclyBlockedId(opt.id, visCtx),
        );
        if (
          requestEpoch === publicCatalogAnimeOptionsCacheEpoch &&
          visEpochAfterRead === getSharedPublicVisibilityEpoch()
        ) {
          cachedPublicCatalogAnimeOptionsBySource.set(activeSource, {
            data: filteredRedis,
            visEpoch: visEpochAfterRead,
            timestamp: Date.now(),
          });
        }
        emitCacheDiagnostic({
          domain: "public_catalog_anime_options",
          event: "l2_hit",
          durationMs: performance.now() - startMs,
        });
        return filteredRedis;
      }

      emitCacheDiagnostic({
        domain: "public_catalog_anime_options",
        event: "miss",
        status: resolveRedisReadDiagnosticStatus(redisRead),
      });

      const fetchStartedAt = Date.now();
      const visCtx = await getServerPublicVisibilityContext(undefined, { redisOverride });
      const visEpochOnRebuild = getSharedPublicVisibilityEpoch();
      const dbStart = performance.now();

      let validRows: PublicCatalogAnimeOption[] | null = null;
      let usedTursoSchemaFallback = false;
      if (!options?.sqlOverride && typeof window === "undefined" && activeSource === "turso") {
        try {
          const { getTursoPublicCatalogAnimeOptions } = await loadTursoCatalogRead();
          validRows = await getTursoPublicCatalogAnimeOptions({ visCtx });
          emitCacheDiagnostic({
            domain: "public_catalog_anime_options",
            event: "turso_query",
            count: validRows.length,
            durationMs: performance.now() - dbStart,
          });
        } catch (tursoErr) {
          if (!isTursoSchemaNotReadyError(tursoErr)) {
            throw tursoErr;
          }
          usedTursoSchemaFallback = true;
          logTursoSchemaFallbackWarning("public_catalog_anime_options", tursoErr);
        }
      }
      if (validRows === null) {
        const sql = options?.sqlOverride ?? (await getSql());

        const runOptionsQuery = async (includeOriginCol: boolean) => {
          const params: unknown[] = [];
          const conds: string[] = [`a."archived_at" IS NULL`];
          if (includeOriginCol) {
            conds.push(`COALESCE(UPPER(BTRIM(a."country_of_origin")), '') <> 'CN'`);
          }
          if (visCtx.blockedCatalogIds.size > 0) {
            params.push(Array.from(visCtx.blockedCatalogIds));
            conds.push(`NOT (a."id" = ANY($${params.length}::text[]))`);
          }
          if (visCtx.blockedAnilistIds.size > 0) {
            params.push(Array.from(visCtx.blockedAnilistIds));
            conds.push(
              `(a."anilistId" IS NULL OR NOT (a."anilistId" = ANY($${params.length}::integer[])))`,
            );
          }
          if (visCtx.blockedMalIds.size > 0) {
            params.push(Array.from(visCtx.blockedMalIds));
            conds.push(
              `(a."malId" IS NULL OR NOT (a."malId" = ANY($${params.length}::integer[])))`,
            );
          }
          if (visCtx.blockedKitsuIds.size > 0) {
            params.push(Array.from(visCtx.blockedKitsuIds));
            conds.push(
              `(a."kitsuId" IS NULL OR NOT (a."kitsuId" = ANY($${params.length}::integer[])))`,
            );
          }
          return sql.query<PublicCatalogAnimeOption>(
            `SELECT
               a."id",
               COALESCE(
                 NULLIF(BTRIM(a."title"), ''),
                 NULLIF(BTRIM(a."titleRomaji"), ''),
                 NULLIF(BTRIM(a."titleEnglish"), ''),
                 NULLIF(BTRIM(a."titleNative"), ''),
                 'Anime'
               ) AS "title"
             FROM "catalog_anime" a
             WHERE ${conds.join(" AND ")}
               AND EXISTS (
               SELECT 1
               FROM "catalog_episode" e
               WHERE e."animeId" = a."id"
                 AND e."published" = true
                 AND ${PLAYABLE_EPISODE_SQL_CONDITION}
             )
             ORDER BY LOWER(
               COALESCE(
                 NULLIF(BTRIM(a."title"), ''),
                 NULLIF(BTRIM(a."titleRomaji"), ''),
                 NULLIF(BTRIM(a."titleEnglish"), ''),
                 NULLIF(BTRIM(a."titleNative"), ''),
                 'Anime'
               )
             ) ASC, a."id" ASC;`,
            params,
          );
        };

        let rows: PublicCatalogAnimeOption[];
        try {
          rows = await runOptionsQuery(true);
        } catch (err: unknown) {
          if ((err as { code?: string } | null)?.code === "42703") {
            rows = await runOptionsQuery(false);
          } else {
            throw err;
          }
        }

        validRows = (Array.isArray(rows) ? rows : []).filter(
          (opt) => !isPubliclyBlockedId(opt.id, visCtx),
        );
        emitCacheDiagnostic({
          domain: "public_catalog_anime_options",
          event: "neon_query",
          count: validRows.length,
          durationMs: performance.now() - dbStart,
        });
      }

      if (
        !usedTursoSchemaFallback &&
        requestEpoch === publicCatalogAnimeOptionsCacheEpoch &&
        visEpochOnRebuild === getSharedPublicVisibilityEpoch()
      ) {
        cachedPublicCatalogAnimeOptionsBySource.set(activeSource, {
          data: validRows,
          visEpoch: visEpochOnRebuild,
          timestamp: Date.now(),
        });
        if (redisRead.fence) {
          scheduleRedisBackgroundWrite(
            setRedisPublicCatalogAnimeOptions(
              validRows,
              redisRead.fence,
              fetchStartedAt,
              redisOverride,
              activeSource,
            ),
            "setRedisPublicCatalogAnimeOptions",
          );
        }
        emitCacheDiagnostic({
          domain: "public_catalog_anime_options",
          event: "rebuild",
          count: validRows.length,
          durationMs: performance.now() - startMs,
        });
      }
      return validRows;
    } catch (err) {
      const isTursoPath = !options?.sqlOverride && activeSource === "turso";
      emitCacheDiagnostic({
        domain: "public_catalog_anime_options",
        event: isTursoPath ? "turso_query_error" : "neon_query_error",
        error: err instanceof Error ? err.message : String(err),
      });
      if (activeSource === "turso") {
        throw err;
      }
      console.warn(
        "[Hikari] Falha segura ao consultar opções de animes públicos:",
        err,
      );
      return [];
    } finally {
      if (publicCatalogAnimeOptionsInFlightBySource.get(activeSource) === flightRef) {
        publicCatalogAnimeOptionsInFlightBySource.delete(activeSource);
      }
    }
  })();

  flightRef = currentFlight;
  publicCatalogAnimeOptionsInFlightBySource.set(activeSource, currentFlight);
  return currentFlight;
}

/**
 * Constrói temporadas resolvidas a partir dos dados remotos e do fallback local.
 */
/**
 * Constrói temporadas resolvidas a partir dos dados remotos do PostgreSQL e do catálogo local.
 *
 * Implementação segura da Etapa 3 (HIKARI):
 * 1. Não descarta episódios locais apenas porque uma temporada possui outros episódios no servidor (Resolve Problema A).
 * 2. Reconhece slots por (animeId, seasonNumber, episodeNumber).
 * 3. Preserva episódios locais ausentes no PostgreSQL (ex: novos episódios criados offline ou em rascunho).
 * 4. Preserva episódios locais em estado "pending" ou "conflict".
 * 5. Utiliza dados canônicos do PostgreSQL para episódios confirmados no servidor quando não houver pendências locais.
 * 6. Evita duplicação quando o mesmo registro aparecer em ambas as fontes.
 * 7. Não oculta episódios confirmados no PostgreSQL por tombstones legados/antigos, a não ser que haja
 *    uma operação de exclusão ativa e intencional no Outbox (Resolve Problema B).
 * 8. Aplica isolamento estrito de tombstones por anime (um tombstone do anime X nunca oculta do anime Y).
 * 9. Idempotente e determinístico: múltiplas execuções com as mesmas entradas produzem idêntico resultado.
 */
export function buildResolvedSeasons(
  animeId: string,
  remoteData: CatalogEpisodesResult,
  safeLocalSeasons: Season[],
  options?: { outbox?: OutboxOperation[]; tombstones?: TombstoneRecord[] },
): Season[] {
  const cleanId = animeId?.trim() || "";

  // 1. Ler operações do Outbox para este anime (respeita estado pending/conflict/delete)
  const animeOutbox =
    options?.outbox !== undefined
      ? options.outbox.filter((o) => o.animeId === cleanId)
      : typeof window !== "undefined"
        ? readOutbox().filter((o) => o.animeId === cleanId)
        : [];

  // 2. Ler registros estruturados de tombstones
  const allTombstones =
    options?.tombstones !== undefined
      ? options.tombstones
      : typeof window !== "undefined"
        ? readTombstoneRecords()
        : [];

  // Filtra tombstones aplicáveis a este anime (isolamento estrito: ignora tombstones de outro anime ou sem anime)
  const applicableTombstones = allTombstones.filter(
    (t) => t.animeId === cleanId,
  );

  // Regra de Tombstone para Episódios Confirmados no PostgreSQL:
  // Um episódio confirmado no servidor só é ocultado se houver uma exclusão ATIVA na Outbox local.
  // Tombstones antigos ou órfãos sem exclusão ativa no Outbox NÃO ocultam registros do banco.
  const isRemoteEpisodeDeleted = (rep: CatalogEpisodeItem): boolean => {
    return animeOutbox.some(
      (op) =>
        op.type === "delete" &&
        (op.episodeId === rep.id ||
          (op.seasonNumber === (rep.seasonNumber || 1) &&
            op.episodeNumber === rep.number)),
    );
  };

  // Regra de Tombstone para Episódios Exclusivamente Locais:
  const isLocalEpisodeDeleted = (lep: Episode, sNum: number): boolean => {
    // Se o usuário adicionou um novo upsert local, não filtra (republicação/recriação)
    const hasActiveUpsert = animeOutbox.some(
      (op) =>
        op.type === "upsert" &&
        (op.episodeId === lep.id ||
          (op.seasonNumber === sNum && op.episodeNumber === lep.number)),
    );
    if (hasActiveUpsert) return false;

    // Se houver exclusão pendente na Outbox
    const hasActiveDelete = animeOutbox.some(
      (op) =>
        op.type === "delete" &&
        (op.episodeId === lep.id ||
          (op.seasonNumber === sNum && op.episodeNumber === lep.number)),
    );
    if (hasActiveDelete) return true;

    // Se houver tombstone correspondente a este anime
    return isEpisodeTombstoned(applicableTombstones, cleanId, lep.id, sNum, lep.number);
  };

  const safeLocal = Array.isArray(safeLocalSeasons)
    ? safeLocalSeasons.map((s) => ({
        ...s,
        episodes: Array.isArray(s.episodes) ? [...s.episodes] : [],
      }))
    : [];

  const remoteEpisodes = Array.isArray(remoteData?.episodes)
    ? remoteData.episodes
    : [];
  const remoteSeasons = Array.isArray(remoteData?.seasons)
    ? remoteData.seasons
    : [];

  // Mapear metadados remotos de temporadas por número
  const seasonMetaMap = new Map<number, CatalogSeasonItem>();
  for (const s of remoteSeasons) {
    seasonMetaMap.set(s.number, s);
  }

  // Mapear temporadas locais por número
  const localSeasonByNumber = new Map<number, Season>();
  for (const ls of safeLocal) {
    localSeasonByNumber.set(ls.number, ls);
  }

  // Agrupar episódios remotos por temporada (aplicando verificação de exclusão ativa)
  const remoteEpsBySeason = new Map<number, CatalogEpisodeItem[]>();
  for (const ep of remoteEpisodes) {
    if (isRemoteEpisodeDeleted(ep)) continue;
    const sNum = ep.seasonNumber || 1;
    const list = remoteEpsBySeason.get(sNum) ?? [];
    list.push(ep);
    remoteEpsBySeason.set(sNum, list);
  }

  // Identificar todas as temporadas existentes (locais + remotas)
  const allSeasonNumbers = new Set<number>();
  for (const ls of safeLocal) {
    allSeasonNumbers.add(ls.number);
  }
  for (const s of remoteSeasons) {
    allSeasonNumbers.add(s.number);
  }
  for (const ep of remoteEpisodes) {
    allSeasonNumbers.add(ep.seasonNumber || 1);
  }

  if (allSeasonNumbers.size === 0) {
    return safeLocal;
  }

  const resolvedSeasons: Season[] = [];

  for (const sNum of Array.from(allSeasonNumbers)) {
    const localSeason = localSeasonByNumber.get(sNum);
    const remoteEpsForSeason = remoteEpsBySeason.get(sNum) ?? [];
    const seasonMeta = seasonMetaMap.get(sNum);

    // Episódios locais filtrando tombstones válidos deste anime
    const localEps = (localSeason?.episodes ?? []).filter(
      (lep) => !isLocalEpisodeDeleted(lep, sNum),
    );

    // Mapas de busca remota por número e por ID
    const remoteByNumber = new Map<number, CatalogEpisodeItem>();
    const remoteById = new Map<string, CatalogEpisodeItem>();
    for (const rep of remoteEpsForSeason) {
      remoteByNumber.set(rep.number, rep);
      remoteById.set(rep.id, rep);
    }

    // Mapas de busca local por número e por ID
    const localByNumber = new Map<number, Episode>();
    const localById = new Map<string, Episode>();
    for (const lep of localEps) {
      localByNumber.set(lep.number, lep);
      localById.set(lep.id, lep);
    }

    // Identificar todos os números de episódios nesta temporada (remotos + locais)
    const allEpisodeNumbers = new Set<number>();
    for (const rep of remoteEpsForSeason) {
      allEpisodeNumbers.add(rep.number);
    }
    for (const lep of localEps) {
      allEpisodeNumbers.add(lep.number);
    }

    const sortedEpNumbers = Array.from(allEpisodeNumbers).sort((a, b) => a - b);
    const resolvedEpisodes: Episode[] = [];

    for (const epNum of sortedEpNumbers) {
      const rep = remoteByNumber.get(epNum);
      const lep = localByNumber.get(epNum);

      if (rep && lep) {
        // Colisão de slot: o episódio existe tanto local quanto remotamente
        const op = animeOutbox.find(
          (o) =>
            o.episodeId === lep.id ||
            (o.seasonNumber === sNum && o.episodeNumber === epNum),
        );

        if (op?.status === "conflict") {
          // Preserva a versão local com status de conflito para resolução
          resolvedEpisodes.push(lep);
        } else if (op?.status === "pending" || (op && op.type === "upsert")) {
          // Preserva a versão local pendente (trabalho não salvo pelo usuário)
          resolvedEpisodes.push(lep);
        } else {
          // Confirmado / sincronizado: utiliza dados canônicos do PostgreSQL com fallback seguro
          const repHasCanonicalSources = hasEpisodePlayableSource(rep);
          resolvedEpisodes.push({
            id: rep.id,
            number: rep.number,
            title: rep.title?.trim() || lep.title?.trim() || `Episódio ${rep.number}`,
            thumbnail: rep.thumbnail?.trim() || lep.thumbnail?.trim() || undefined,
            duration: rep.duration?.trim() || lep.duration?.trim() || undefined,
            synopsis: rep.synopsis?.trim() || lep.synopsis?.trim() || undefined,
            videoUrl: repHasCanonicalSources
              ? rep.videoUrl?.trim() || undefined
              : rep.videoUrl?.trim() || sanitizePlayableVideoUrl(lep.videoUrl) || undefined,
            videoUrl2: repHasCanonicalSources
              ? rep.videoUrl2?.trim() || undefined
              : rep.videoUrl2?.trim() || sanitizePlayableVideoUrl(lep.videoUrl2) || undefined,
            videoUrl3: repHasCanonicalSources
              ? rep.videoUrl3?.trim() || undefined
              : rep.videoUrl3?.trim() || sanitizePlayableVideoUrl(lep.videoUrl3) || undefined,
            videoUrl4: repHasCanonicalSources
              ? rep.videoUrl4?.trim() || undefined
              : rep.videoUrl4?.trim() || sanitizePlayableVideoUrl(lep.videoUrl4) || undefined,
            videoUrl5: repHasCanonicalSources
              ? rep.videoUrl5?.trim() || undefined
              : rep.videoUrl5?.trim() || sanitizePlayableVideoUrl(lep.videoUrl5) || undefined,
            hikariPlayerEpisodeId:
              normalizeHikariPlayerEpisodeId(rep.hikariPlayerEpisodeId) ?? undefined,
            audio:
              rep.audio !== undefined
                ? (normalizeEpisodeAudio(rep.audio) ?? undefined)
                : (normalizeEpisodeAudio(lep.audio) ?? undefined),
            ...(rep.hasValidDubSource !== undefined
              ? { hasValidDubSource: Boolean(rep.hasValidDubSource) }
              : {}),
            openingStartSeconds:
              typeof rep.openingStartSeconds === "number" ? rep.openingStartSeconds : null,
            openingEndSeconds:
              typeof rep.openingEndSeconds === "number" ? rep.openingEndSeconds : null,
            aired:
              lep.aired ||
              (rep.publishedAt ? new Date(rep.publishedAt).toLocaleDateString("pt-BR") : undefined),
            published: rep.published ?? lep.published ?? false,
            publishedAt:
              (rep.published ?? lep.published ?? false)
                ? (rep.publishedAt ?? lep.publishedAt ?? null)
                : null,
            createdAt: rep.createdAt ?? lep.createdAt ?? null,
            recentBadges: normalizeAnimeRecentBadges({
              lancamento: rep.badgeLancamento,
              novo: rep.badgeNovo,
              final: rep.badgeFinal,
            }),
          });
        }
      } else if (rep && !lep) {
        // Existe apenas no PostgreSQL (reconstruído a partir do servidor)
        const localByIdMatch = localById.get(rep.id);
        resolvedEpisodes.push({
          id: rep.id,
          number: rep.number,
          title: rep.title?.trim() || localByIdMatch?.title?.trim() || `Episódio ${rep.number}`,
          thumbnail: rep.thumbnail?.trim() || localByIdMatch?.thumbnail?.trim() || undefined,
          duration: rep.duration?.trim() || localByIdMatch?.duration?.trim() || undefined,
          synopsis: rep.synopsis?.trim() || localByIdMatch?.synopsis?.trim() || undefined,
          videoUrl: rep.videoUrl?.trim() || localByIdMatch?.videoUrl?.trim() || undefined,
          videoUrl2: rep.videoUrl2?.trim() || localByIdMatch?.videoUrl2?.trim() || undefined,
          videoUrl3: rep.videoUrl3?.trim() || localByIdMatch?.videoUrl3?.trim() || undefined,
          videoUrl4: rep.videoUrl4?.trim() || localByIdMatch?.videoUrl4?.trim() || undefined,
          videoUrl5: rep.videoUrl5?.trim() || localByIdMatch?.videoUrl5?.trim() || undefined,
          hikariPlayerEpisodeId:
            normalizeHikariPlayerEpisodeId(rep.hikariPlayerEpisodeId) ?? undefined,
          audio:
            rep.audio !== undefined
              ? (normalizeEpisodeAudio(rep.audio) ?? undefined)
              : (normalizeEpisodeAudio(localByIdMatch?.audio) ?? undefined),
          ...(rep.hasValidDubSource !== undefined
            ? { hasValidDubSource: Boolean(rep.hasValidDubSource) }
            : {}),
          openingStartSeconds:
            typeof rep.openingStartSeconds === "number" ? rep.openingStartSeconds : null,
          openingEndSeconds:
            typeof rep.openingEndSeconds === "number" ? rep.openingEndSeconds : null,
          aired:
            localByIdMatch?.aired ||
            (rep.publishedAt ? new Date(rep.publishedAt).toLocaleDateString("pt-BR") : undefined),
          published: rep.published ?? false,
          publishedAt: rep.published
            ? (rep.publishedAt ?? localByIdMatch?.publishedAt ?? null)
            : null,
          createdAt: rep.createdAt ?? localByIdMatch?.createdAt ?? null,
          recentBadges: normalizeAnimeRecentBadges({
            lancamento: rep.badgeLancamento,
            novo: rep.badgeNovo,
            final: rep.badgeFinal,
          }),
        });
      } else if (!rep && lep) {
        // Se este ID já foi mapeado por um episódio remoto em outro slot da mesma temporada
        // e não há alteração pendente/conflito no outbox, não duplica
        if (remoteById.has(lep.id)) {
          const op = animeOutbox.find(
            (o) =>
              o.episodeId === lep.id ||
              (o.seasonNumber === sNum && o.episodeNumber === epNum),
          );
          if (!op) {
            continue;
          }
        }
        // Existe apenas localmente (PRESERVADO — resolve o Problema A!)
        resolvedEpisodes.push(lep);
      }
    }

    // Ordenar episódios numericamente
    resolvedEpisodes.sort((a, b) => a.number - b.number);

    const seasonTitle =
      (localSeason?.title && localSeason.title !== `Temporada ${sNum}`
        ? localSeason.title
        : seasonMeta?.title?.trim()) ||
      localSeason?.title?.trim() ||
      `Temporada ${sNum}`;

    const seasonId = localSeason?.id || `s-${cleanId}-${sNum}`;

    resolvedSeasons.push({
      id: seasonId,
      number: sNum,
      title: seasonTitle,
      episodes: resolvedEpisodes,
    });
  }

  // Ordenar temporadas pela posição (se cadastrada) ou pelo número
  resolvedSeasons.sort((a, b) => {
    const posA = seasonMetaMap.get(a.number)?.position ?? a.number;
    const posB = seasonMetaMap.get(b.number)?.position ?? b.number;
    if (posA !== posB) return posA - posB;
    return a.number - b.number;
  });

  return resolvedSeasons;
}

/**
 * Obtém sincronamente temporadas resolvidas se já estiverem em cache (staleTime 2min).
 */
export function getCachedResolvedSeasons(
  animeId: string,
  localSeasons?: Season[],
): Season[] | null {
  if (!animeId) return null;
  const entry = clientCatalogEpisodesCache.get(animeId);
  if (!entry) return null;

  const isFresh = Date.now() - entry.timestamp < STALE_TIME_MS;
  if (!isFresh) return null;

  const safeLocalSeasons = Array.isArray(localSeasons)
    ? localSeasons.map((s) => ({
        ...s,
        episodes: Array.isArray(s.episodes) ? [...s.episodes] : [],
      }))
    : [];

  return buildResolvedSeasons(animeId, entry.data, safeLocalSeasons);
}

/**
 * Resolve temporadas e episódios combinando a fonte canônica do PostgreSQL com o fallback local.
 *
 * Comportamento:
 * 1. Consulta episódios publicados no banco (com cache in-memory de 2 minutos).
 * 2. Se a consulta falhar, devolve as temporadas locais sem alterações destrutivas.
 * 3. Se não houver registros publicados no banco, preserva as temporadas locais.
 * 4. Se houver registros publicados, usa o banco como fonte canônica para os episódios retornados.
 * 5. Aproveita metadados locais como fallback quando campos remotos estiverem vazios.
 * 6. Não inventa episódios.
 * 7. Não modifica os dados originais do IndexedDB.
 * 8. Preserva a ordem correta dos episódios e temporadas.
 */
export async function resolveEpisodes(
  animeId: string,
  localSeasons?: Season[],
): Promise<Season[]> {
  const tombstones =
    typeof window !== "undefined" ? new Set(readTombstones()) : new Set<string>();

  const safeLocalSeasons = Array.isArray(localSeasons)
    ? localSeasons.map((s) => ({
        ...s,
        episodes: Array.isArray(s.episodes)
          ? s.episodes.filter((ep) => !tombstones.has(ep.id))
          : [],
      }))
    : [];

  if (!animeId || typeof animeId !== "string" || !animeId.trim()) {
    return safeLocalSeasons;
  }

  const cleanId = animeId.trim();

  try {
    // 1. Verifica cache local válido (staleTime 2 minutos)
    const cachedEntry = clientCatalogEpisodesCache.get(cleanId);
    if (cachedEntry && Date.now() - cachedEntry.timestamp < STALE_TIME_MS) {
      return buildResolvedSeasons(cleanId, cachedEntry.data, safeLocalSeasons);
    }

    // 2. Consulta remota ou deduplica com requisição em voo
    let fetchPromise = clientInFlightPromises.get(cleanId);
    if (!fetchPromise) {
      if (typeof window === "undefined") {
        fetchPromise = executeGetCatalogEpisodes(cleanId);
      } else {
        fetchPromise = getCatalogEpisodes({ data: { animeId: cleanId } });
      }
      clientInFlightPromises.set(cleanId, fetchPromise);
    }

    const remoteData = await fetchPromise;
    clientInFlightPromises.delete(cleanId);

    // Atualiza cache em memória
    clientCatalogEpisodesCache.set(cleanId, {
      timestamp: Date.now(),
      data: remoteData,
    });

    return buildResolvedSeasons(cleanId, remoteData, safeLocalSeasons);
  } catch (err) {
    clientInFlightPromises.delete(cleanId);
    console.warn("[Hikari] Erro ao resolver episódios, usando fallback local:", err);
    return safeLocalSeasons;
  }
}

/**
 * Converte um item de episódio canônico do PostgreSQL para a interface Episode do Hikari.
 * Preserva estritamente todos os campos: ID canônico, número, título, sinopse, thumbnail,
 * duração, estado de publicação (inclusive rascunho sem vídeo) e as 5 fontes de reprodução.
 */
export function catalogItemToEpisode(item: CatalogEpisodeItem): Episode {
  return {
    id: item.id,
    number: item.number,
    title: item.title?.trim() || `Episódio ${item.number}`,
    thumbnail: item.thumbnail?.trim() || undefined,
    duration: item.duration?.trim() || undefined,
    synopsis: item.synopsis?.trim() || undefined,
    videoUrl: item.videoUrl?.trim() || undefined,
    videoUrl2: item.videoUrl2?.trim() || undefined,
    videoUrl3: item.videoUrl3?.trim() || undefined,
    videoUrl4: item.videoUrl4?.trim() || undefined,
    videoUrl5: item.videoUrl5?.trim() || undefined,
    hikariPlayerEpisodeId:
      normalizeHikariPlayerEpisodeId(item.hikariPlayerEpisodeId) ?? undefined,
    audio: normalizeEpisodeAudio(item.audio) ?? undefined,
    ...(item.hasValidDubSource !== undefined
      ? { hasValidDubSource: Boolean(item.hasValidDubSource) }
      : {}),
    openingStartSeconds:
      typeof item.openingStartSeconds === "number" ? item.openingStartSeconds : null,
    openingEndSeconds:
      typeof item.openingEndSeconds === "number" ? item.openingEndSeconds : null,
    published: item.published ?? false,
    publishedAt: item.published ? (item.publishedAt ?? null) : null,
    createdAt: item.createdAt ?? null,
    recentBadges: normalizeAnimeRecentBadges({
      lancamento: item.badgeLancamento,
      novo: item.badgeNovo,
      final: item.badgeFinal,
    }),
    aired: item.publishedAt
      ? new Date(item.publishedAt).toLocaleDateString("pt-BR")
      : undefined,
  };
}

export interface MergeAdminEpisodesInput {
  animeId: string;
  localSeasons?: Season[] | null;
  serverResult: CatalogEpisodesResult;
  outboxOps?: OutboxOperation[];
}

export interface MergeAdminEpisodesResult {
  seasons: Season[];
  totalServerEpisodes: number;
  recoveredCount: number;
  preservedPendingCount: number;
  preservedConflictCount: number;
  localOnlyCount: number;
}

/**
 * Mescla de forma segura e não destrutiva as temporadas e episódios recuperados do PostgreSQL
 * com o estado do painel administrativo.
 *
 * Regras da Etapa 2:
 * 1. O PostgreSQL é a fonte canônica para os episódios confirmados no servidor.
 * 2. Preserva episódios com estado "pending" ou "conflict" no Outbox.
 * 3. Não descarta episódios locais apenas porque ainda não existem no PostgreSQL.
 * 4. Não trata episódios ausentes na resposta do servidor como exclusões.
 * 5. Em colisão de slot (mesma temporada e número):
 *    - Se o local estiver confirmado ("synced"), atualiza com os dados do PostgreSQL.
 *    - Se o local estiver com alterações "pending", preserva a versão local pendente para que o administrador não perca trabalho.
 *    - Se o local estiver em "conflict", preserva os dados locais e o aviso de conflito para resolução explícita.
 * 6. Preserva todos os campos canônicos: ID, número, temporada, título, sinopse, thumbnail, duração,
 *    estado de publicação, data e todas as 5 fontes de reprodução (videoUrl a videoUrl5).
 * 7. Reconstrói temporadas a partir de catalog_season e catalog_episode quando o IndexedDB estiver vazio.
 * 8. Não executa mutações, exclusões ou chamadas de gravação na base de dados (opera puramente em memória).
 */
export function mergeAdminEpisodesWithServer(
  input: MergeAdminEpisodesInput,
): MergeAdminEpisodesResult {
  const { animeId, localSeasons, serverResult, outboxOps = [] } = input;

  const animeOutbox = outboxOps.filter((o) => o.animeId === animeId);
  const serverEpisodes = serverResult?.episodes || [];
  const serverSeasonsMeta = serverResult?.seasons || [];

  let recoveredCount = 0;
  let preservedPendingCount = 0;
  let preservedConflictCount = 0;
  let localOnlyCount = 0;

  const safeLocalSeasons = Array.isArray(localSeasons)
    ? localSeasons.map((s) => ({
        ...s,
        episodes: Array.isArray(s.episodes) ? [...s.episodes] : [],
      }))
    : [];

  // Mapear metadados de temporadas remotas por número
  const serverSeasonMetaMap = new Map<number, CatalogSeasonItem>();
  for (const s of serverSeasonsMeta) {
    serverSeasonMetaMap.set(s.number, s);
  }

  // Identificar todas as temporadas relevantes (locais + remotas)
  const seasonNumbersSet = new Set<number>();
  for (const s of safeLocalSeasons) {
    seasonNumbersSet.add(s.number);
  }
  for (const ep of serverEpisodes) {
    seasonNumbersSet.add(ep.seasonNumber || 1);
  }
  for (const sm of serverSeasonsMeta) {
    seasonNumbersSet.add(sm.number);
  }

  // Se nenhuma temporada existir, fornece pelo menos a Temporada 1
  if (seasonNumbersSet.size === 0) {
    seasonNumbersSet.add(1);
  }

  const mergedSeasons: Season[] = [];

  for (const sNum of Array.from(seasonNumbersSet)) {
    const localSeason = safeLocalSeasons.find((s) => s.number === sNum);
    const serverEpsForSeason = serverEpisodes.filter(
      (e) => (e.seasonNumber || 1) === sNum,
    );
    const seasonMeta = serverSeasonMetaMap.get(sNum);

    const localEpisodes = localSeason?.episodes || [];

    // Mapas para busca rápida por número e por ID
    const serverByNumber = new Map<number, CatalogEpisodeItem>();
    for (const sep of serverEpsForSeason) {
      serverByNumber.set(sep.number, sep);
    }

    const allNumbers = new Set<number>();
    for (const lep of localEpisodes) {
      allNumbers.add(lep.number);
    }
    for (const sep of serverEpsForSeason) {
      allNumbers.add(sep.number);
    }

    const sortedNumbers = Array.from(allNumbers).sort((a, b) => a - b);
    const mergedEpisodes: Episode[] = [];

    for (const epNum of sortedNumbers) {
      const lep = localEpisodes.find((e) => e.number === epNum);
      const sep = serverByNumber.get(epNum);

      if (lep && sep) {
        // Colisão de slot: existe tanto local quanto no PostgreSQL
        const outboxOp = animeOutbox.find(
          (o) =>
            o.episodeId === lep.id ||
            (o.seasonNumber === sNum && o.episodeNumber === epNum),
        );

        if (outboxOp?.status === "conflict") {
          // Mantém versão local com erro de conflito
          mergedEpisodes.push(lep);
          preservedConflictCount++;
        } else if (outboxOp?.status === "pending" || outboxOp) {
          // Mantém versão local com alteração pendente
          mergedEpisodes.push(lep);
          preservedPendingCount++;
        } else {
          // Confirmado / sincronizado: atualiza com os dados canônicos do PostgreSQL preservando thumbnail local se servidor estiver vazio
          const serverEp = catalogItemToEpisode(sep);
          mergedEpisodes.push({
            ...serverEp,
            thumbnail: serverEp.thumbnail || lep.thumbnail?.trim() || undefined,
          });
          recoveredCount++;
        }
      } else if (lep && !sep) {
        // Episódio existe apenas localmente (ex: rascunho offline ou pendente de criação)
        const outboxOp = animeOutbox.find(
          (o) =>
            o.episodeId === lep.id ||
            (o.seasonNumber === sNum && o.episodeNumber === epNum),
        );
        if (outboxOp?.status === "conflict") {
          preservedConflictCount++;
        } else if (outboxOp?.status === "pending" || outboxOp) {
          preservedPendingCount++;
        } else {
          localOnlyCount++;
        }
        mergedEpisodes.push(lep);
      } else if (!lep && sep) {
        // Episódio existe no PostgreSQL mas não existia no local (ex: outro dispositivo / IndexedDB vazio)
        mergedEpisodes.push(catalogItemToEpisode(sep));
        recoveredCount++;
      }
    }

    // Ordenar episódios numericamente
    mergedEpisodes.sort((a, b) => a.number - b.number);

    // Determinar título da temporada respeitando metadados salvos
    const seasonTitle =
      (localSeason?.title && localSeason.title !== `Temporada ${sNum}`
        ? localSeason.title
        : seasonMeta?.title?.trim()) ||
      localSeason?.title?.trim() ||
      `Temporada ${sNum}`;

    const seasonId = localSeason?.id || `s-${animeId}-${sNum}`;

    mergedSeasons.push({
      id: seasonId,
      number: sNum,
      title: seasonTitle,
      episodes: mergedEpisodes,
    });
  }

  // Ordenar temporadas por position (se cadastrada) ou por number
  mergedSeasons.sort((a, b) => {
    const posA = serverSeasonMetaMap.get(a.number)?.position ?? a.number;
    const posB = serverSeasonMetaMap.get(b.number)?.position ?? b.number;
    if (posA !== posB) return posA - posB;
    return a.number - b.number;
  });

  return {
    seasons: mergedSeasons,
    totalServerEpisodes: serverEpisodes.length,
    recoveredCount,
    preservedPendingCount,
    preservedConflictCount,
    localOnlyCount,
  };
}

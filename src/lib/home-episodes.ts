import { createServerOnlyFn } from "@tanstack/react-start";
import { getSql, type Sql } from "@/lib/db";
import { getCore2Sql, isCore2FeatureEnabled } from "@/lib/core2-db";
import {
  applyCore2RecentEpisodeHydration,
  collectRecentEpisodeIdsNeedingHydration,
  loadRecentEpisodePlayerIdsFromCore2,
} from "@/lib/core2-recent-episodes.server";
import {
  FIRST_PLAYABLE_VIDEO_URL_SQL,
  PLAYABLE_EPISODE_SQL_CONDITION,
  invalidatePublicCatalogEpisodesCache,
  invalidatePublicCatalogEpisodesCacheAsync,
} from "@/lib/catalog-episodes.server";
import { buildEpisodeDubbedSqlCondition } from "@/lib/published-episodes";
import {
  emitCacheDiagnostic,
  getActiveRedisCatalogSource,
  getRedisHomePublicEpisodesWithFence,
  setRedisHomePublicEpisodes,
  invalidateRedisHomePublicEpisodes,
  resolveRedisReadDiagnosticStatus,
  scheduleRedisBackgroundWrite,
  type RedisCatalogReadSource,
  type RedisEvalClient,
  type RedisInvalidationResult,
} from "@/lib/redis";
import {
  getSharedPublicVisibilityEpoch,
  isPubliclyBlockedAnime,
  normalizeCountryOfOrigin,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import {
  isTursoSchemaNotReadyError,
  logTursoSchemaFallbackWarning,
} from "@/lib/turso-errors";

const loadTursoCatalogRead = createServerOnlyFn(() =>
  import("@/lib/turso-catalog-read.server"),
);

export interface HomeEpisodeRow {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  title: string | null;
  thumbnail: string | null;
  duration: string | null;
  synopsis: null;
  videoUrl: string | null;
  videoUrl2: null;
  videoUrl3: null;
  videoUrl4: null;
  videoUrl5: null;
  hikariPlayerEpisodeId?: string | null;
  audio?: string | null;
  hasValidDubSource?: boolean;
  published: boolean;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  badgeLancamento: boolean;
  badgeNovo: boolean;
  badgeFinal: boolean;
  animeTitle: string | null;
  animeTitleRomaji: string | null;
  animeTitleEnglish: string | null;
  animeTitleNative: string | null;
  animeCover: string | null;
  animeBanner: string | null;
  animeStatus: string | null;
  animeEpisodesCount: number | null;
  animeCreatedAt: null;
  animeUpdatedAt: null;
  animeAnilistId?: number | null;
  animeMalId?: number | null;
  animeKitsuId?: number | null;
  animeCountryOfOrigin?: string | null;
  animeDuplicateOfId?: string | null;
  seasonTitle: string | null;
}

export interface HomeEpisodesResult {
  status: "success" | "empty" | "error";
  episodes: HomeEpisodeRow[];
  total: number;
  errorCode?: string;
  error?: string;
}

const HOME_PUBLIC_EPISODES_CACHE_TTL_MS = 180 * 1000; // 180 segundos
const MAX_HOME_EPISODES_L1_ENTRIES = 50;

interface HomeEpisodesCacheEntry {
  timestamp: number;
  visEpoch: number;
  data: HomeEpisodesResult;
}

const clientHomeEpisodesCache = new Map<string, HomeEpisodesCacheEntry>();
import { RequestScopedPromiseCache } from "@/lib/request-scoped-promise-cache.server";
const clientHomeEpisodesInFlight = new RequestScopedPromiseCache<HomeEpisodesResult>();
let homePublicEpisodesCacheEpoch = 0;

export function invalidateHomePublicEpisodesLocalCache(options?: {
  sourceScope?: RedisCatalogReadSource;
}): void {
  homePublicEpisodesCacheEpoch += 1;
  if (options?.sourceScope) {
    const prefix = `${options.sourceScope}:`;
    for (const k of clientHomeEpisodesCache.keys()) {
      if (k.startsWith(prefix)) clientHomeEpisodesCache.delete(k);
    }
    clientHomeEpisodesInFlight.deletePrefix(prefix);
    return;
  }
  clientHomeEpisodesCache.clear();
  clientHomeEpisodesInFlight.clear();
}

export function invalidateHomePublicEpisodesCache(
  sourceScope?: RedisCatalogReadSource,
): void {
  const activeSource = sourceScope ?? getActiveRedisCatalogSource();
  invalidateHomePublicEpisodesLocalCache(
    sourceScope ? { sourceScope } : undefined,
  );
  void invalidateRedisHomePublicEpisodes(undefined, activeSource).catch(() => {});
  invalidatePublicCatalogEpisodesCache(undefined, sourceScope);
  import("@/lib/home-hero.server")
    .then((m) =>
      m.invalidateHomeHeroCache(sourceScope ? { sourceScope } : undefined),
    )
    .catch(() => {});
  import("@/lib/home-trending.server")
    .then((m) =>
      m.invalidateHomeTrendingCache({
        skipHero: true,
        ...(sourceScope ? { sourceScope } : {}),
      }),
    )
    .catch(() => {});
}

export async function invalidateHomePublicEpisodesCacheAsync(options?: {
  skipHeroAndTrending?: boolean;
  redisOverride?: RedisEvalClient | null;
  sourceScope?: RedisCatalogReadSource;
}): Promise<RedisInvalidationResult> {
  const activeSource = options?.sourceScope ?? getActiveRedisCatalogSource();
  invalidateHomePublicEpisodesLocalCache(
    options?.sourceScope ? { sourceScope: options.sourceScope } : undefined,
  );

  const settled = await Promise.allSettled([
    invalidateRedisHomePublicEpisodes(options?.redisOverride, activeSource),
    invalidatePublicCatalogEpisodesCacheAsync(
      options?.redisOverride,
      options?.sourceScope,
    ),
    ...(options?.skipHeroAndTrending
      ? []
      : [
          import("@/lib/home-hero.server").then((m) =>
            m.invalidateHomeHeroCacheAsync(options?.redisOverride, {
              sourceScope: options?.sourceScope,
            }),
          ),
          import("@/lib/home-trending.server").then((m) =>
            m.invalidateHomeTrendingCacheAsync(options?.redisOverride, {
              skipHero: true,
              sourceScope: options?.sourceScope,
            }),
          ),
        ]),
  ]);

  const errors: string[] = [];
  for (const r of settled) {
    if (r.status === "rejected") {
      errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
    } else if (r.value && !r.value.ok) {
      errors.push(r.value.error || "Falha ao invalidar home_episodes");
    }
  }
  return errors.length > 0 ? { ok: false, error: errors.join("; ") } : { ok: true };
}

function filterHomeEpisodeRows(
  rows: ReadonlyArray<HomeEpisodeRow>,
  visCtx: VisibilityIndexContext,
): HomeEpisodeRow[] {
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

async function queryHomePublicEpisodesFromDb(
  limit: number,
  offset: number,
  options?: {
    visCtx?: VisibilityIndexContext;
    redisOverride?: RedisEvalClient | null;
    sqlOverride?: Sql;
  },
): Promise<HomeEpisodesResult> {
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

    const canonicalAnimeGroupExpr = `COALESCE(
      CASE WHEN a."anilistId" IS NOT NULL THEN 'anilist:' || a."anilistId"::text END,
      CASE WHEN alias_id."anilist_id" IS NOT NULL THEN 'anilist:' || alias_id."anilist_id"::text END,
      CASE WHEN a_alias."anilistId" IS NOT NULL THEN 'anilist:' || a_alias."anilistId"::text END,
      alias_id."current_id",
      CASE WHEN e."animeId" ~ '^[0-9]+$' THEN 'anilist:' || e."animeId" END,
      e."animeId"
    )`;
    const seasonExpr = `COALESCE(NULLIF(e."seasonNumber", 0), 1)`;
    const dubbedExpr = buildEpisodeDubbedSqlCondition("e", "s", "a");

    const runQuery = async (includeOriginCol: boolean) => {
      const params: unknown[] = [limit, offset];
      const visConds: string[] = [];
      if (includeOriginCol) {
        visConds.push(`COALESCE(UPPER(BTRIM(a."country_of_origin")), '') <> 'CN'`);
      }
      if (visCtx.blockedCatalogIds.size > 0) {
        params.push(Array.from(visCtx.blockedCatalogIds));
        visConds.push(`NOT (e."animeId" = ANY($${params.length}::text[]))`);
        visConds.push(
          `(alias_id."current_id" IS NULL OR NOT (alias_id."current_id" = ANY($${params.length}::text[])))`,
        );
      }
      if (visCtx.blockedAnilistIds.size > 0) {
        params.push(Array.from(visCtx.blockedAnilistIds));
        visConds.push(
          `(a."anilistId" IS NULL OR NOT (a."anilistId" = ANY($${params.length}::integer[])))`,
        );
        visConds.push(
          `(a_alias."anilistId" IS NULL OR NOT (a_alias."anilistId" = ANY($${params.length}::integer[])))`,
        );
      }
      if (visCtx.blockedMalIds.size > 0) {
        params.push(Array.from(visCtx.blockedMalIds));
        visConds.push(
          `(a."malId" IS NULL OR NOT (a."malId" = ANY($${params.length}::integer[])))`,
        );
      }
      if (visCtx.blockedKitsuIds.size > 0) {
        params.push(Array.from(visCtx.blockedKitsuIds));
        visConds.push(
          `(a."kitsuId" IS NULL OR NOT (a."kitsuId" = ANY($${params.length}::integer[])))`,
        );
      }
      const visSql = visConds.length > 0 ? `AND ${visConds.join(" AND ")}` : "";

      return sql.query<HomeEpisodeRow>(
        `WITH prepared_ranked AS (
           SELECT
             e."id",
             e."animeId",
             ${seasonExpr} AS "seasonNumber",
             e."number",
             e."title",
             e."thumbnail",
             e."duration",
             ${FIRST_PLAYABLE_VIDEO_URL_SQL} AS "videoUrl",
             e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
             e."audio",
             EXISTS (
               SELECT 1
               FROM "episode_sources" es
               WHERE es."episode_id" = e."id"
                 AND es."lang" = 'dub'
                 AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
             ) AS "hasValidDubSource",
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
             s."title" AS "seasonTitle",
             ${canonicalAnimeGroupExpr} AS "canonical_anime_group",
             ${dubbedExpr} AS "is_dubbed_group",
             ROW_NUMBER() OVER (
               PARTITION BY ${canonicalAnimeGroupExpr}, ${seasonExpr}, ${dubbedExpr}, e."number"
               ORDER BY COALESCE(e."publishedAt", e."createdAt") DESC NULLS LAST, e."publishedAt" DESC NULLS LAST, e."createdAt" DESC, e."id" ASC
             ) AS "rn_ep"
           FROM "catalog_episode" e
           LEFT JOIN "catalog_anime" a ON a."id" = e."animeId"
           LEFT JOIN "catalog_anime_id_alias" alias_id ON alias_id."old_id" = e."animeId"
           LEFT JOIN "catalog_anime" a_alias ON alias_id."current_id" IS NOT NULL AND a_alias."id" = alias_id."current_id"
           LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
           WHERE e."published" = true
             AND (a."id" IS NULL OR a."archived_at" IS NULL)
             AND ${PLAYABLE_EPISODE_SQL_CONDITION}
             ${visSql}
         ),
         deduped_ranked AS (
           SELECT * FROM prepared_ranked WHERE "rn_ep" = 1
         ),
         bounds AS (
           SELECT "canonical_anime_group", "seasonNumber", "is_dubbed_group", MIN("number") AS "min_num", MAX("number") AS "max_num"
           FROM deduped_ranked
           GROUP BY "canonical_anime_group", "seasonNumber", "is_dubbed_group"
         ),
         ranked_episodes AS (
           SELECT d.*,
                  CASE WHEN d."number" = b."min_num" OR d."number" = b."max_num" THEN 1 ELSE 0 END AS "is_first_or_last"
           FROM deduped_ranked d
           INNER JOIN bounds b ON d."canonical_anime_group" = b."canonical_anime_group"
                              AND d."seasonNumber" = b."seasonNumber"
                              AND d."is_dubbed_group" = b."is_dubbed_group"
         )
         SELECT
           "id",
           "animeId",
           "seasonNumber",
           "number",
           "title",
           "thumbnail",
           "duration",
           NULL AS "synopsis",
           "videoUrl",
           NULL AS "videoUrl2",
           NULL AS "videoUrl3",
           NULL AS "videoUrl4",
           NULL AS "videoUrl5",
           "hikariPlayerEpisodeId",
           "audio",
           "hasValidDubSource",
           "published",
           "publishedAt",
           "createdAt",
           "updatedAt",
           "badgeLancamento",
           "badgeNovo",
           "badgeFinal",
           "animeTitle",
           "animeTitleRomaji",
           "animeTitleEnglish",
           "animeTitleNative",
           "animeCover",
           "animeBanner",
           "animeStatus",
           "animeEpisodesCount",
           NULL AS "animeCreatedAt",
           NULL AS "animeUpdatedAt",
           "animeAnilistId",
           "animeMalId",
           "animeKitsuId",
           "animeCountryOfOrigin",
           "animeDuplicateOfId",
           "seasonTitle"
         FROM ranked_episodes
         WHERE "rn_ep" = 1 AND "is_first_or_last" = 1
         ORDER BY COALESCE("publishedAt", "createdAt") DESC NULLS LAST, "publishedAt" DESC NULLS LAST, "createdAt" DESC, "seasonNumber" DESC, "number" DESC, "id" ASC
         LIMIT $1 OFFSET $2;`,
        params,
      );
    };

    let rows: HomeEpisodeRow[];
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
      duration: typeof row.duration === "string" ? row.duration : null,
      audio: row.audio ?? null,
      animeCountryOfOrigin: normalizeCountryOfOrigin(row.animeCountryOfOrigin),
      animeDuplicateOfId: row.animeDuplicateOfId ?? null,
      hasValidDubSource: Boolean(row.hasValidDubSource),
      badgeLancamento: Boolean(row.badgeLancamento),
      badgeNovo: Boolean(row.badgeNovo),
      badgeFinal: Boolean(row.badgeFinal),
    }));

    const episodes = filterHomeEpisodeRows(mapped, visCtx);
    emitCacheDiagnostic({
      domain: "home_episodes",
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
      domain: "home_episodes",
      event: "neon_query_error",
      error: err?.message || String(err),
    });
    console.warn("[Hikari] Falha segura ao consultar episódios da Home no PostgreSQL:", err);
    return {
      status: "error",
      episodes: [],
      total: 0,
      error: err?.message || String(err),
    };
  }
}

export async function executeGetHomePublicEpisodes(options?: {
  limit?: number;
  offset?: number;
  redisOverride?: RedisEvalClient | null;
  sqlOverride?: Sql;
}): Promise<HomeEpisodesResult> {
  const limit =
    typeof options?.limit === "number" && options.limit > 0
      ? Math.floor(options.limit)
      : 10000;
  const offset =
    typeof options?.offset === "number" && options.offset >= 0
      ? Math.floor(options.offset)
      : 0;

  const activeSource: RedisCatalogReadSource = options?.sqlOverride
    ? "neon"
    : getActiveRedisCatalogSource();
  const cacheKey = `${activeSource}:${limit}:${offset}`;
  const redisOverride = options?.redisOverride;
  const currentVisEpoch = getSharedPublicVisibilityEpoch();

  const now = Date.now();
  const cached = clientHomeEpisodesCache.get(cacheKey);
  if (
    cached &&
    cached.visEpoch === currentVisEpoch &&
    now - cached.timestamp < HOME_PUBLIC_EPISODES_CACHE_TTL_MS
  ) {
    try {
      const redisRead = await getRedisHomePublicEpisodesWithFence(
        limit,
        offset,
        redisOverride,
        activeSource,
      );
      if (redisRead.status === "hit" && redisRead.data) {
        emitCacheDiagnostic({
          domain: "home_episodes",
          event: "l1_hit",
          key: cacheKey,
        });
        return cached.data;
      }
      if (redisRead.status === "miss") {
        clientHomeEpisodesCache.delete(cacheKey);
      } else {
        emitCacheDiagnostic({
          domain: "home_episodes",
          event: "l1_hit",
          key: cacheKey,
        });
        return cached.data;
      }
    } catch {
      emitCacheDiagnostic({
        domain: "home_episodes",
        event: "l1_hit",
        key: cacheKey,
      });
      return cached.data;
    }
  }

  const existingFlight = clientHomeEpisodesInFlight.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const requestEpoch = homePublicEpisodesCacheEpoch;
  let flightRef: Promise<HomeEpisodesResult> | null = null;
  const currentFlight = (async (): Promise<HomeEpisodesResult> => {
    const startMs = performance.now();
    try {
      const { getServerPublicVisibilityContext } = await import(
        "@/lib/public-visibility-server"
      );

      const redisRead = await getRedisHomePublicEpisodesWithFence(
        limit,
        offset,
        redisOverride,
        activeSource,
      );
      if (redisRead.status === "hit" && redisRead.data) {
        const visCtx = await getServerPublicVisibilityContext(undefined, { redisOverride });
        const visEpochAfterRead = getSharedPublicVisibilityEpoch();
        const filtered = filterHomeEpisodeRows(redisRead.data.episodes, visCtx);
        const normalizedHit: HomeEpisodesResult =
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
          requestEpoch === homePublicEpisodesCacheEpoch &&
          visEpochAfterRead === getSharedPublicVisibilityEpoch()
        ) {
          if (clientHomeEpisodesCache.size >= MAX_HOME_EPISODES_L1_ENTRIES) {
            const firstKey = clientHomeEpisodesCache.keys().next().value;
            if (firstKey !== undefined) clientHomeEpisodesCache.delete(firstKey);
          }
          clientHomeEpisodesCache.set(cacheKey, {
            data: normalizedHit,
            visEpoch: visEpochAfterRead,
            timestamp: Date.now(),
          });
        }
        emitCacheDiagnostic({
          domain: "home_episodes",
          event: "l2_hit",
          key: cacheKey,
          durationMs: performance.now() - startMs,
        });
        return normalizedHit;
      }

      emitCacheDiagnostic({
        domain: "home_episodes",
        event: "miss",
        key: cacheKey,
        status: resolveRedisReadDiagnosticStatus(redisRead),
      });

      const visCtx = await getServerPublicVisibilityContext(undefined, { redisOverride });
      const visEpochOnRebuild = getSharedPublicVisibilityEpoch();
      const fetchStartedAt = Date.now();
      let result: HomeEpisodesResult;
      let usedTursoSchemaFallback = false;
      if (!options?.sqlOverride && typeof window === "undefined" && activeSource === "turso") {
        const dbStart = performance.now();
        try {
          const { getTursoHomePublicEpisodes } = await loadTursoCatalogRead();
          result = await getTursoHomePublicEpisodes({ limit, offset }, { visCtx });
          if (result.status === "error") {
            emitCacheDiagnostic({
              domain: "home_episodes",
              event: "turso_query_error",
              key: cacheKey,
              durationMs: performance.now() - dbStart,
              error: result.error,
            });
            if (result.errorCode === "SCHEMA_NOT_READY") {
              usedTursoSchemaFallback = true;
              logTursoSchemaFallbackWarning("home_episodes", result.error);
              result = await queryHomePublicEpisodesFromDb(limit, offset, {
                visCtx,
                redisOverride,
              });
            }
          } else {
            if ((result.status === "success" || result.status === "empty") && Array.isArray(result.episodes)) {
              // 1. Enriquecimento de hikariPlayerEpisodeId (e thumbnail quando CORE 2 ativo) ausentes
              const useCore2Recent =
                !options?.sqlOverride && isCore2FeatureEnabled("recent_episodes");
              const missingIds = collectRecentEpisodeIdsNeedingHydration(
                result.episodes,
                { includeMissingThumbnail: useCore2Recent },
              );
              if (missingIds.length > 0) {
                try {
                  if (useCore2Recent) {
                    const core2Sql = await getCore2Sql();
                    const core2Map = await loadRecentEpisodePlayerIdsFromCore2(
                      core2Sql,
                      missingIds,
                    );
                    if (core2Map.size > 0) {
                      result = {
                        ...result,
                        episodes: applyCore2RecentEpisodeHydration(
                          result.episodes,
                          core2Map,
                        ),
                      };
                    }
                  } else {
                    const sql = options?.sqlOverride ?? (await getSql());
                    const neonRows = await sql.query<{ id: string; hikari_player_episode_id: string | null }>(
                      `SELECT "id", "hikari_player_episode_id"
                       FROM "catalog_episode"
                       WHERE "id" = ANY($1::text[]);`,
                      [missingIds],
                    );
                    const neonIdMap = new Map<string, string>();
                    for (const row of neonRows) {
                      if (row.hikari_player_episode_id) {
                        neonIdMap.set(row.id, row.hikari_player_episode_id);
                      }
                    }
                    if (neonIdMap.size > 0) {
                      result = {
                        ...result,
                        episodes: result.episodes.map((ep) => {
                          if (!ep.hikariPlayerEpisodeId || ep.hikariPlayerEpisodeId.trim() === "") {
                            const foundNeonId = neonIdMap.get(ep.id);
                            if (foundNeonId) {
                              return { ...ep, hikariPlayerEpisodeId: foundNeonId };
                            }
                          }
                          return ep;
                        }),
                      };
                    }
                  }
                } catch (enrichErr) {
                  console.warn("[Hikari] Falha não crítica ao enriquecer hikariPlayerEpisodeId do Neon:", enrichErr);
                }
              }

              // 2. Complementação de episódios publicados ausentes no Turso via leitura do Neon CORE em lote
              //    (ignorada em modo CORE 2 mínimo, onde não existe catalog_anime completo)
              if (!useCore2Recent) try {
                const resolveCanonicalGroup = (ep: HomeEpisodeRow): string => {
                  const canonicalFromAlias = visCtx.aliasToCanonicalId?.get(ep.animeId);
                  if (ep.animeAnilistId) return `anilist:${ep.animeAnilistId}`;
                  if (canonicalFromAlias) return canonicalFromAlias;
                  if (/^\d+$/.test(ep.animeId)) return `anilist:${ep.animeId}`;
                  return ep.animeId;
                };
                const resolveSlotKey = (ep: HomeEpisodeRow): string => {
                  const groupKey = resolveCanonicalGroup(ep);
                  const sNum = ep.seasonNumber || 1;
                  const audioKey = ep.audio === "dub" || (ep.hasValidDubSource && !ep.audio) ? "dub" : "sub";
                  return `${groupKey}::s${sNum}::${audioKey}`;
                };

                const tursoIds = new Set(result.episodes.map((ep) => ep.id));
                const tursoEpKeys = new Set(
                  result.episodes.map((ep) => `${resolveSlotKey(ep)}::e${ep.number}`)
                );

                const neonFullRes = await queryHomePublicEpisodesFromDb(Math.max(limit * 2, 50), 0, {
                  visCtx,
                  redisOverride,
                });

                if (neonFullRes.status === "success" && Array.isArray(neonFullRes.episodes) && neonFullRes.episodes.length > 0) {
                  const missingNeonEps = neonFullRes.episodes.filter((neonEp) => {
                    if (tursoIds.has(neonEp.id)) return false;
                    const epKey = `${resolveSlotKey(neonEp)}::e${neonEp.number}`;
                    if (tursoEpKeys.has(epKey)) return false;
                    return true;
                  });

                  if (missingNeonEps.length > 0) {
                    // Mescla Turso + Neon e garante que apenas o primeiro e último episódio por (grupo canônico, temporada, áudio) permaneçam
                    const mergedByEpSlot = new Map<string, HomeEpisodeRow>();
                    for (const ep of [...result.episodes, ...missingNeonEps]) {
                      const epKey = `${resolveSlotKey(ep)}::e${ep.number}`;
                      if (!mergedByEpSlot.has(epKey)) {
                        mergedByEpSlot.set(epKey, ep);
                      }
                    }

                    const byAnimeSeasonAudio = new Map<string, HomeEpisodeRow[]>();
                    for (const ep of mergedByEpSlot.values()) {
                      const groupSlot = resolveSlotKey(ep);
                      const arr = byAnimeSeasonAudio.get(groupSlot);
                      if (arr) {
                        arr.push(ep);
                      } else {
                        byAnimeSeasonAudio.set(groupSlot, [ep]);
                      }
                    }

                    const combined: HomeEpisodeRow[] = [];
                    for (const groupEps of byAnimeSeasonAudio.values()) {
                      let firstEp = groupEps[0]!;
                      let lastEp = groupEps[0]!;
                      for (let i = 1; i < groupEps.length; i += 1) {
                        const candidate = groupEps[i]!;
                        if (candidate.number < firstEp.number) firstEp = candidate;
                        if (candidate.number > lastEp.number) lastEp = candidate;
                      }
                      combined.push(firstEp);
                      if (lastEp.id !== firstEp.id && lastEp.number !== firstEp.number) {
                        combined.push(lastEp);
                      }
                    }

                    combined.sort((a, b) => {
                      const tA = a.publishedAt ? new Date(a.publishedAt).getTime() : new Date(a.createdAt || 0).getTime();
                      const tB = b.publishedAt ? new Date(b.publishedAt).getTime() : new Date(b.createdAt || 0).getTime();
                      if (tB !== tA) return tB - tA;
                      if ((b.seasonNumber || 1) !== (a.seasonNumber || 1)) return (b.seasonNumber || 1) - (a.seasonNumber || 1);
                      if (b.number !== a.number) return b.number - a.number;
                      return a.id.localeCompare(b.id);
                    });

                    const sliced = combined.slice(offset, offset + limit);
                    result = {
                      ...result,
                      episodes: sliced,
                      total: combined.length,
                      status: sliced.length > 0 ? "success" : "empty",
                    };
                  }
                }
              } catch (compErr) {
                console.warn("[Hikari] Falha não crítica ao complementar episódios do Neon:", compErr);
              }
            }

            emitCacheDiagnostic({
              domain: "home_episodes",
              event: "turso_query",
              key: cacheKey,
              count: result.total,
              durationMs: performance.now() - dbStart,
              meta: { limit, offset },
            });
          }
        } catch (tursoErr: unknown) {
          emitCacheDiagnostic({
            domain: "home_episodes",
            event: "turso_query_error",
            key: cacheKey,
            durationMs: performance.now() - dbStart,
            error: tursoErr instanceof Error ? tursoErr.message : String(tursoErr),
          });
          if (isTursoSchemaNotReadyError(tursoErr)) {
            usedTursoSchemaFallback = true;
            logTursoSchemaFallbackWarning("home_episodes", tursoErr);
            result = await queryHomePublicEpisodesFromDb(limit, offset, {
              visCtx,
              redisOverride,
            });
          } else {
            throw tursoErr;
          }
        }
      } else {
        result = await queryHomePublicEpisodesFromDb(limit, offset, {
          visCtx,
          redisOverride,
          sqlOverride: options?.sqlOverride,
        });
      }

      if (
        result.status !== "error" &&
        !usedTursoSchemaFallback &&
        requestEpoch === homePublicEpisodesCacheEpoch &&
        visEpochOnRebuild === getSharedPublicVisibilityEpoch()
      ) {
        if (clientHomeEpisodesCache.size >= MAX_HOME_EPISODES_L1_ENTRIES) {
          const firstKey = clientHomeEpisodesCache.keys().next().value;
          if (firstKey !== undefined) clientHomeEpisodesCache.delete(firstKey);
        }
        clientHomeEpisodesCache.set(cacheKey, {
          data: result,
          visEpoch: visEpochOnRebuild,
          timestamp: Date.now(),
        });
        if (redisRead.fence) {
          scheduleRedisBackgroundWrite(
            setRedisHomePublicEpisodes(
              result,
              redisRead.fence,
              fetchStartedAt,
              limit,
              offset,
              redisOverride,
              activeSource,
            ),
            "setRedisHomePublicEpisodes",
          );
        }
        emitCacheDiagnostic({
          domain: "home_episodes",
          event: "rebuild",
          key: cacheKey,
          count: result.total,
          durationMs: performance.now() - startMs,
        });
      }
      return result;
    } catch (err: unknown) {
      return {
        status: "error",
        episodes: [],
        total: 0,
        errorCode: isTursoSchemaNotReadyError(err) ? "SCHEMA_NOT_READY" : "TURSO_QUERY_ERROR",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (clientHomeEpisodesInFlight.get(cacheKey) === flightRef) {
        clientHomeEpisodesInFlight.delete(cacheKey);
      }
    }
  })();

  flightRef = currentFlight;
  clientHomeEpisodesInFlight.set(cacheKey, currentFlight);
  return currentFlight;
}

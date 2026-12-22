import { createServerOnlyFn } from "@tanstack/react-start";
import type { Sql } from "@/lib/db";
import { getEpisodeSql, isEpisodeDatabaseConfigured } from "@/lib/episode-db";
import {
  applyAuthoritativeEpisodeOverlay,
  getEpisodesMetadataByIdsFromEpisodeDb,
  type EpisodeDbMetadataRow,
} from "@/lib/episode-persistence.server";
import {
  getHikariAdminSql,
  HikariAdminDatabaseConfigurationError,
} from "@/lib/hikari-admin-db.server";
import { getCore2Sql, isCore2FeatureEnabled } from "@/lib/core2-db";
import {
  applyCore2RecentEpisodeHydration,
  collectRecentEpisodeIdsNeedingHydration,
  loadRecentEpisodePlayerIdsFromCore2,
} from "@/lib/core2-recent-episodes.server";
import {
  FIRST_PLAYABLE_VIDEO_URL_SQL,
  PLAYABLE_EPISODE_SQL_CONDITION,
  PLAYABLE_VIDEO_URL_SQL_CONDITION,
  invalidatePublicCatalogEpisodesCache,
  invalidatePublicCatalogEpisodesCacheAsync,
} from "@/lib/catalog-episodes.server";
import { validateHikariPlayerEpisodeId } from "@/lib/hikari-player";
import {
  buildEpisodeDubbedSqlCondition,
  isHikariPlayableUrl,
  isPublishedEpisodeDubbed,
} from "@/lib/published-episodes";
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
const clientHomeEpisodesInFlight = new Map<string, Promise<HomeEpisodesResult>>();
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
    for (const k of clientHomeEpisodesInFlight.keys()) {
      if (k.startsWith(prefix)) clientHomeEpisodesInFlight.delete(k);
    }
    return;
  }
  clientHomeEpisodesCache.clear();
  clientHomeEpisodesInFlight.clear();
}

export function invalidateHomePublicEpisodesCache(
  sourceScope?: RedisCatalogReadSource,
): void {
  const targetSources: RedisCatalogReadSource[] = sourceScope
    ? [sourceScope]
    : ["neon", "turso"];
  invalidateHomePublicEpisodesLocalCache(
    sourceScope ? { sourceScope } : undefined,
  );
  for (const src of targetSources) {
    void invalidateRedisHomePublicEpisodes(undefined, src).catch(() => {});
  }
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
  const targetSources: RedisCatalogReadSource[] = options?.sourceScope
    ? [options.sourceScope]
    : ["neon", "turso"];
  invalidateHomePublicEpisodesLocalCache(
    options?.sourceScope ? { sourceScope: options.sourceScope } : undefined,
  );

  const settled = await Promise.allSettled([
    ...targetSources.map((src) =>
      invalidateRedisHomePublicEpisodes(options?.redisOverride, src),
    ),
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

const HOME_RECENT_MERGE_FETCH_LIMIT = 10_000;
const HOME_RECENT_TURSO_BATCH_SIZE = 2_000;
const MAX_TURSO_RECENT_MERGE_BATCHES = 5_000;

function parseTimestampValueMs(value: unknown): number | null {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === "string" && value.trim()) {
    const t = new Date(value).getTime();
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function getHomeEpisodeEffectiveTimeMs(
  ep: Pick<HomeEpisodeRow, "publishedAt" | "createdAt">,
): number {
  return (
    parseTimestampValueMs(ep.publishedAt) ??
    parseTimestampValueMs(ep.createdAt) ??
    0
  );
}

function buildMergedHomeEpisodes(
  adminEpisodes: ReadonlyArray<HomeEpisodeRow>,
  tursoEpisodes: ReadonlyArray<HomeEpisodeRow>,
  visCtx: VisibilityIndexContext,
): {
  episodes: HomeEpisodeRow[];
  strictFirstEpIdsAboveOne: Set<string>;
} {
  const resolveCanonicalId = (animeId: string): string => {
    let cur = animeId;
    const visited = new Set<string>();
    for (let i = 0; i < 12; i += 1) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const next = visCtx.aliasToCanonicalId?.get(cur);
      if (!next || next === cur) break;
      cur = next;
    }
    return cur;
  };
  const canonicalAnilistId = new Map<string, number>();
  for (const ep of [...adminEpisodes, ...tursoEpisodes]) {
    if (typeof ep.animeAnilistId === "number" && ep.animeAnilistId > 0) {
      const canonId = resolveCanonicalId(ep.animeId);
      if (!canonicalAnilistId.has(canonId)) {
        canonicalAnilistId.set(canonId, ep.animeAnilistId);
      }
    }
  }
  const resolveCanonicalGroup = (ep: HomeEpisodeRow): string => {
    const canonId = resolveCanonicalId(ep.animeId);
    const aniId =
      (typeof ep.animeAnilistId === "number" && ep.animeAnilistId > 0
        ? ep.animeAnilistId
        : undefined) ?? canonicalAnilistId.get(canonId);
    if (aniId) return `anilist:${aniId}`;
    if (/^\d+$/.test(canonId)) return `anilist:${canonId}`;
    return canonId;
  };
  const resolveSlotKey = (ep: HomeEpisodeRow): string => {
    const groupKey = resolveCanonicalGroup(ep);
    const sNum = ep.seasonNumber || 1;
    const audioKey = isPublishedEpisodeDubbed({
      episodeTitle: ep.title?.trim() || `Episódio ${ep.number}`,
      seasonTitle: ep.seasonTitle?.trim() || `Temporada ${sNum}`,
      animeTitle:
        ep.animeTitle ||
        ep.animeTitleEnglish ||
        ep.animeTitleRomaji ||
        "",
      animeAltTitles: [
        ep.animeTitle,
        ep.animeTitleRomaji,
        ep.animeTitleEnglish,
        ep.animeTitleNative,
      ].filter(
        (t): t is string =>
          typeof t === "string" && Boolean(t.trim()),
      ),
      audio: ep.audio ?? undefined,
      hasValidDubSource: Boolean(ep.hasValidDubSource),
    })
      ? "dub"
      : "sub";
    return `${groupKey}::s${sNum}::${audioKey}`;
  };

  // HIKARI ADMIN + HIKARI EPISODE STORAGE têm prioridade sobre registros defasados do Turso
  const mergedByEpSlot = new Map<string, HomeEpisodeRow>();
  const seenEpIds = new Set<string>();
  for (const ep of [...adminEpisodes, ...tursoEpisodes]) {
    const epKey = `${resolveSlotKey(ep)}::e${ep.number}`;
    if (!mergedByEpSlot.has(epKey) && !seenEpIds.has(ep.id)) {
      mergedByEpSlot.set(epKey, ep);
      seenEpIds.add(ep.id);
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
  const strictFirstEpIdsAboveOne = new Set<string>();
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
    if (firstEp.number > 1) {
      strictFirstEpIdsAboveOne.add(firstEp.id);
    }
  }

  combined.sort((a, b) => {
    const tA = getHomeEpisodeEffectiveTimeMs(a);
    const tB = getHomeEpisodeEffectiveTimeMs(b);
    if (tB !== tA) return tB - tA;
    if ((b.seasonNumber || 1) !== (a.seasonNumber || 1)) return (b.seasonNumber || 1) - (a.seasonNumber || 1);
    if (b.number !== a.number) return b.number - a.number;
    return a.id.localeCompare(b.id);
  });

  return { episodes: combined, strictFirstEpIdsAboveOne };
}

function isHomeEpisodeRowPlayable(ep: HomeEpisodeRow): boolean {
  const playerValidation = validateHikariPlayerEpisodeId(ep.hikariPlayerEpisodeId);
  if (playerValidation.valid && Boolean(playerValidation.value)) {
    return true;
  }
  const candidateUrls = [
    ep.videoUrl,
    ep.videoUrl2,
    ep.videoUrl3,
    ep.videoUrl4,
    ep.videoUrl5,
  ];
  return candidateUrls.some((url) => isHikariPlayableUrl(url));
}

async function loadEpisodeMetadataRowsWithRequestCache(
  epSql: Sql,
  episodeIds: ReadonlyArray<string>,
  cache?: Map<string, EpisodeDbMetadataRow | null>,
): Promise<EpisodeDbMetadataRow[]> {
  const uniqueIds = Array.from(
    new Set(
      episodeIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    ),
  );
  if (uniqueIds.length === 0) return [];

  if (!cache) {
    return getEpisodesMetadataByIdsFromEpisodeDb(epSql, uniqueIds);
  }

  const missingIds: string[] = [];
  const cachedRows: EpisodeDbMetadataRow[] = [];
  for (const id of uniqueIds) {
    if (cache.has(id)) {
      const hit = cache.get(id);
      if (hit) cachedRows.push(hit);
    } else {
      missingIds.push(id);
    }
  }

  if (missingIds.length === 0) {
    return cachedRows;
  }

  const fetchedRows = await getEpisodesMetadataByIdsFromEpisodeDb(
    epSql,
    missingIds,
  );
  const fetchedById = new Map<string, EpisodeDbMetadataRow>();
  for (const row of fetchedRows) {
    fetchedById.set(row.id, row);
  }
  for (const id of missingIds) {
    cache.set(id, fetchedById.get(id) ?? null);
  }

  return [...cachedRows, ...fetchedRows];
}

async function queryHomePublicEpisodesFromDb(
  limit: number,
  offset: number,
  options?: {
    visCtx?: VisibilityIndexContext;
    redisOverride?: RedisEvalClient | null;
    sqlOverride?: Sql;
    episodeSqlOverride?: Sql;
    episodeAuthCache?: Map<string, EpisodeDbMetadataRow | null>;
  },
): Promise<HomeEpisodesResult> {
  try {
    const dbStart = performance.now();
    const shouldUseEpisodeDb =
      Boolean(options?.episodeSqlOverride) || !options?.sqlOverride;
    let epSql: Sql | null = null;
    if (shouldUseEpisodeDb) {
      if (!options?.episodeSqlOverride && !isEpisodeDatabaseConfigured()) {
        return {
          status: "error",
          episodes: [],
          total: 0,
          errorCode: "EPISODE_DB_UNCONFIGURED",
          error: "HIKARI_EPISODE_DATABASE_URL não está configurada.",
        };
      }
      try {
        epSql = options?.episodeSqlOverride ?? (await getEpisodeSql());
      } catch (epErr: unknown) {
        return {
          status: "error",
          episodes: [],
          total: 0,
          errorCode: "EPISODE_DB_RECENT_ERROR",
          error: epErr instanceof Error ? epErr.message : String(epErr),
        };
      }
    }

    const sql = options?.sqlOverride ?? (await getHikariAdminSql());
    let visCtx = options?.visCtx;
    if (!visCtx) {
      const { getServerPublicVisibilityContext } = await import(
        "@/lib/public-visibility-server"
      );
      visCtx = await getServerPublicVisibilityContext(undefined, {
        redisOverride: options?.redisOverride,
      });
    }

    const authOverlayCache =
      options?.episodeAuthCache ??
      (epSql !== null ? new Map<string, EpisodeDbMetadataRow | null>() : undefined);

    const buildVisibilitySqlState = (
      includeOriginCol: boolean,
      initialParams: unknown[] = [],
    ) => {
      const params: unknown[] = [...initialParams];
      const visConds: string[] = [];
      if (includeOriginCol) {
        visConds.push(`COALESCE(UPPER(BTRIM(a."country_of_origin")), '') <> 'CN'`);
        visConds.push(`COALESCE(UPPER(BTRIM(a_alias."country_of_origin")), '') <> 'CN'`);
        visConds.push(
          `(dup_a."id" IS NULL OR (dup_a."archived_at" IS NULL AND COALESCE(dup_a."hidden", false) = false AND COALESCE(UPPER(BTRIM(dup_a."country_of_origin")), '') <> 'CN'))`,
        );
      }
      if (visCtx.blockedCatalogIds.size > 0) {
        params.push(Array.from(visCtx.blockedCatalogIds));
        visConds.push(`NOT (e."animeId" = ANY($${params.length}::text[]))`);
        visConds.push(
          `(alias_id."current_id" IS NULL OR NOT (alias_id."current_id" = ANY($${params.length}::text[])))`,
        );
        if (includeOriginCol) {
          visConds.push(
            `(dup_a."id" IS NULL OR NOT (dup_a."id" = ANY($${params.length}::text[])))`,
          );
        }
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
        visConds.push(
          `(a_alias."malId" IS NULL OR NOT (a_alias."malId" = ANY($${params.length}::integer[])))`,
        );
      }
      if (visCtx.blockedKitsuIds.size > 0) {
        params.push(Array.from(visCtx.blockedKitsuIds));
        visConds.push(
          `(a."kitsuId" IS NULL OR NOT (a."kitsuId" = ANY($${params.length}::integer[])))`,
        );
        visConds.push(
          `(a_alias."kitsuId" IS NULL OR NOT (a_alias."kitsuId" = ANY($${params.length}::integer[])))`,
        );
      }
      return {
        params,
        visSql: visConds.length > 0 ? `AND ${visConds.join(" AND ")}` : "",
      };
    };

    const runWithSchemaFallback = async <T>(
      runner: (includeOriginCol: boolean, includeAliasArchivedCol: boolean) => Promise<T>,
    ): Promise<T> => {
      try {
        return await runner(true, true);
      } catch (err: unknown) {
        if ((err as { code?: string } | null)?.code !== "42703") {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const isMissingAliasArchived =
          /\balias_id\b/i.test(msg) && /\barchived_at\b/i.test(msg);
        const isMissingOriginOrDup =
          /\bcountry_of_origin\b|\bduplicate_of_id\b/i.test(msg);

        if (isMissingAliasArchived && !isMissingOriginOrDup) {
          try {
            return await runner(true, false);
          } catch (err2: unknown) {
            if ((err2 as { code?: string } | null)?.code === "42703") {
              return runner(false, false);
            }
            throw err2;
          }
        }
        return runner(false, false);
      }
    };

    let resolvedSchemaFlags: [boolean, boolean] = [true, true];
    let episodePlayableIds: string[] = [];
    if (epSql !== null) {
      const candidateRows = await runWithSchemaFallback(
        async (includeOriginCol, includeAliasArchivedCol) => {
          const { params, visSql } = buildVisibilitySqlState(includeOriginCol);
          const res = await sql.query<{ id: string; hasPlayableUrl: boolean }>(
            `SELECT
               e."id",
               (${PLAYABLE_VIDEO_URL_SQL_CONDITION}) AS "hasPlayableUrl"
             FROM "catalog_episode" e
             LEFT JOIN "catalog_anime" a ON a."id" = e."animeId"
             LEFT JOIN "catalog_anime_id_alias" alias_id ON alias_id."old_id" = e."animeId"
             LEFT JOIN "catalog_anime" a_alias ON alias_id."current_id" IS NOT NULL AND a_alias."id" = alias_id."current_id"
             ${
               includeOriginCol
                 ? `LEFT JOIN "catalog_anime" dup_a ON COALESCE(NULLIF(BTRIM(a."duplicate_of_id"), ''), NULLIF(BTRIM(a_alias."duplicate_of_id"), '')) IS NOT NULL AND dup_a."id" = COALESCE(NULLIF(BTRIM(a."duplicate_of_id"), ''), NULLIF(BTRIM(a_alias."duplicate_of_id"), ''))`
                 : ""
             }
             WHERE e."published" = true
               AND (a."id" IS NULL OR (a."archived_at" IS NULL AND COALESCE(a."hidden", false) = false))
               AND (a_alias."id" IS NULL OR (a_alias."archived_at" IS NULL AND COALESCE(a_alias."hidden", false) = false))
               AND ${
                 includeAliasArchivedCol
                   ? `(alias_id."old_id" IS NULL OR alias_id."current_id" IS NOT NULL OR alias_id."archived_at" IS NULL)`
                   : `(alias_id."old_id" IS NULL OR alias_id."current_id" IS NOT NULL)`
               }
               ${visSql};`,
            params,
          );
          resolvedSchemaFlags = [includeOriginCol, includeAliasArchivedCol];
          return Array.isArray(res) ? res : [];
        },
      );

      if (candidateRows.length === 0) {
        // Mantém fail-closed mesmo com HIKARI ADMIN vazio se o EPISODE STORAGE estiver indisponível
        await epSql.query(`SELECT 1;`).catch((epErr) => {
          throw new Error(
            `EPISODE_DB_ERROR:${epErr instanceof Error ? epErr.message : String(epErr)}`,
          );
        });
        emitCacheDiagnostic({
          domain: "home_episodes",
          event: "neon_query",
          count: 0,
          durationMs: performance.now() - dbStart,
          meta: { limit, offset },
        });
        return { status: "empty", episodes: [], total: 0 };
      }

      // Consulta única e fatiada por PK apenas para os IDs publicados/visíveis do ADMIN
      // (evita varredura completa da tabela no HIKARI EPISODE STORAGE e elimina segunda ida no overlay).
      const authRows = await loadEpisodeMetadataRowsWithRequestCache(
        epSql,
        candidateRows.map((row) => row.id),
        authOverlayCache,
      ).catch((epErr) => {
        throw new Error(
          `EPISODE_DB_ERROR:${epErr instanceof Error ? epErr.message : String(epErr)}`,
        );
      });

      const validPlayerIdSet = new Set<string>();
      for (const auth of authRows) {
        const validation = validateHikariPlayerEpisodeId(auth.hikariPlayerEpisodeId);
        if (validation.valid && Boolean(validation.value)) {
          validPlayerIdSet.add(auth.id);
        }
      }

      episodePlayableIds = candidateRows
        .filter((row) => !row.hasPlayableUrl && validPlayerIdSet.has(row.id))
        .map((row) => row.id);

      const hasAnyPlayable =
        episodePlayableIds.length > 0 ||
        candidateRows.some((row) => row.hasPlayableUrl);
      if (!hasAnyPlayable) {
        emitCacheDiagnostic({
          domain: "home_episodes",
          event: "neon_query",
          count: 0,
          durationMs: performance.now() - dbStart,
          meta: { limit, offset },
        });
        return { status: "empty", episodes: [], total: 0 };
      }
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

    const runQuery = async (
      includeOriginCol: boolean,
      includeAliasArchivedCol = includeOriginCol,
    ) => {
      const { params, visSql } = buildVisibilitySqlState(includeOriginCol, [
        limit,
        offset,
      ]);
      let playableConditionSql = PLAYABLE_EPISODE_SQL_CONDITION;
      if (epSql !== null) {
        if (episodePlayableIds.length > 0) {
          params.push(episodePlayableIds);
          playableConditionSql = `(${PLAYABLE_VIDEO_URL_SQL_CONDITION} OR e."id" = ANY($${params.length}::text[]))`;
        } else {
          playableConditionSql = PLAYABLE_VIDEO_URL_SQL_CONDITION;
        }
      }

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
           ${
             includeOriginCol
               ? `LEFT JOIN "catalog_anime" dup_a ON COALESCE(NULLIF(BTRIM(a."duplicate_of_id"), ''), NULLIF(BTRIM(a_alias."duplicate_of_id"), '')) IS NOT NULL AND dup_a."id" = COALESCE(NULLIF(BTRIM(a."duplicate_of_id"), ''), NULLIF(BTRIM(a_alias."duplicate_of_id"), ''))`
               : ""
           }
           LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
           WHERE e."published" = true
             AND (a."id" IS NULL OR (a."archived_at" IS NULL AND COALESCE(a."hidden", false) = false))
             AND (a_alias."id" IS NULL OR (a_alias."archived_at" IS NULL AND COALESCE(a_alias."hidden", false) = false))
             AND ${
               includeAliasArchivedCol
                 ? `(alias_id."old_id" IS NULL OR alias_id."current_id" IS NOT NULL OR alias_id."archived_at" IS NULL)`
                 : `(alias_id."old_id" IS NULL OR alias_id."current_id" IS NOT NULL)`
             }
             AND ${playableConditionSql}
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

    const rows =
      epSql !== null
        ? await runQuery(resolvedSchemaFlags[0], resolvedSchemaFlags[1])
        : await runWithSchemaFallback(runQuery);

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

    const filteredEpisodes = filterHomeEpisodeRows(mapped, visCtx);
    let episodes = filteredEpisodes;
    if (epSql && filteredEpisodes.length > 0) {
      const authRows = await loadEpisodeMetadataRowsWithRequestCache(
        epSql,
        filteredEpisodes.map((ep) => ep.id),
        authOverlayCache,
      );
      episodes = applyAuthoritativeEpisodeOverlay(
        filteredEpisodes,
        authRows,
      ).filter(isHomeEpisodeRowPlayable);
    }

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
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isEpDbErr = rawMsg.startsWith("EPISODE_DB_ERROR:");
    const errorMessage = isEpDbErr
      ? rawMsg.slice("EPISODE_DB_ERROR:".length)
      : rawMsg;
    const errorCode = isEpDbErr
      ? "EPISODE_DB_RECENT_ERROR"
      : err instanceof HikariAdminDatabaseConfigurationError
        ? "HIKARI_ADMIN_DB_UNCONFIGURED"
        : "HIKARI_ADMIN_QUERY_ERROR";

    emitCacheDiagnostic({
      domain: "home_episodes",
      event: "neon_query_error",
      error: errorMessage,
    });
    console.warn(
      "[Hikari] Falha segura ao consultar episódios da Home no HIKARI ADMIN / HIKARI EPISODE STORAGE:",
      err,
    );
    return {
      status: "error",
      episodes: [],
      total: 0,
      errorCode,
      error: errorMessage,
    };
  }
}

export async function executeGetHomePublicEpisodes(options?: {
  limit?: number;
  offset?: number;
  redisOverride?: RedisEvalClient | null;
  sqlOverride?: Sql;
  episodeSqlOverride?: Sql;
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
          const useCore2Recent =
            !options?.sqlOverride && isCore2FeatureEnabled("recent_episodes");
          const { getTursoHomePublicEpisodes } = await loadTursoCatalogRead();
          if (useCore2Recent) {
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
                  episodeSqlOverride: options?.episodeSqlOverride,
                });
              }
            } else {
              if ((result.status === "success" || result.status === "empty") && Array.isArray(result.episodes)) {
                // 1. Enriquecimento autoritativo de hikariPlayerEpisodeId, thumbnail e audio
                const missingIds = collectRecentEpisodeIdsNeedingHydration(
                  result.episodes,
                  { includeMissingThumbnail: true },
                );
                if (missingIds.length > 0) {
                  try {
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
                  } catch (enrichErr) {
                    console.warn("[Hikari] Falha não crítica ao enriquecer hikariPlayerEpisodeId do CORE 2:", enrichErr);
                  }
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
          } else {
            // No modo HIKARI ADMIN + HIKARI EPISODE STORAGE, paginamos os candidatos do Turso
            // em lotes determinísticos a partir do offset 0 para não truncar em 10.000 itens
            // antes da validação de visibilidade, overlay, mesclagem e recálculo de MIN/MAX.
            let epSql: Sql | null = null;
            const episodeAuthCache = new Map<string, EpisodeDbMetadataRow | null>();
            const seenCandidateTursoEpIds = new Set<string>();
            let adminFullRes: HomeEpisodesResult | null = null;
            let tursoOffset = 0;
            let tursoLastRawTailMs: number | null = null;
            const tursoOverlayedEpisodes: HomeEpisodeRow[] = [];
            const seenRawTursoEpIds = new Set<string>();
            let lastSuccessfulTursoRes: HomeEpisodesResult | null = null;
            let mergedEpisodes: HomeEpisodeRow[] = [];
            let batchErrorResult: HomeEpisodesResult | null = null;

            for (let batchIndex = 0; batchIndex < MAX_TURSO_RECENT_MERGE_BATCHES; batchIndex += 1) {
              let batchCursor: {
                nextOffset: number;
                hasMore: boolean;
                tailEffectiveTimeMs: number | null;
              } = {
                nextOffset: tursoOffset,
                hasMore: false,
                tailEffectiveTimeMs: null,
              };

              const batchRes = await getTursoHomePublicEpisodes(
                {
                  limit: HOME_RECENT_TURSO_BATCH_SIZE,
                  offset: tursoOffset,
                  includeAllCandidates: true,
                },
                {
                  visCtx,
                  onHomeEpisodesBatchCursor: (meta) => {
                    batchCursor = meta;
                  },
                },
              );

              if (batchRes.status === "error") {
                emitCacheDiagnostic({
                  domain: "home_episodes",
                  event: "turso_query_error",
                  key: cacheKey,
                  durationMs: performance.now() - dbStart,
                  error: batchRes.error,
                });
                if (batchIndex === 0 && batchRes.errorCode === "SCHEMA_NOT_READY") {
                  usedTursoSchemaFallback = true;
                  logTursoSchemaFallbackWarning("home_episodes", batchRes.error);
                  batchErrorResult = await queryHomePublicEpisodesFromDb(limit, offset, {
                    visCtx,
                    redisOverride,
                    episodeSqlOverride: options?.episodeSqlOverride,
                    episodeAuthCache,
                  });
                } else {
                  batchErrorResult = batchRes;
                }
                break;
              }

              lastSuccessfulTursoRes = batchRes;

              if (epSql === null) {
                if (!options?.episodeSqlOverride && !isEpisodeDatabaseConfigured()) {
                  return {
                    status: "error",
                    episodes: [],
                    total: 0,
                    errorCode: "EPISODE_DB_UNCONFIGURED",
                    error: "HIKARI_EPISODE_DATABASE_URL não está configurada.",
                  };
                }
                try {
                  epSql = options?.episodeSqlOverride ?? (await getEpisodeSql());
                } catch (epErr: unknown) {
                  return {
                    status: "error",
                    episodes: [],
                    total: 0,
                    errorCode: "EPISODE_DB_RECENT_ERROR",
                    error: epErr instanceof Error ? epErr.message : String(epErr),
                  };
                }
              }

              // 2. Deduplica IDs já avaliados neste request antes de consultar ADMIN e EPISODE STORAGE
              let batchVisibleEpisodes: HomeEpisodeRow[] = [];
              if (Array.isArray(batchRes.episodes)) {
                for (const ep of batchRes.episodes) {
                  if (!seenCandidateTursoEpIds.has(ep.id)) {
                    seenCandidateTursoEpIds.add(ep.id);
                    batchVisibleEpisodes.push(ep);
                  }
                }
              }
              if (batchVisibleEpisodes.length > 0) {
                try {
                  const { resolveAdminEpisodeVisibilityBlocks } = await import(
                    "@/lib/public-visibility-server"
                  );
                  const adminBlocks = await resolveAdminEpisodeVisibilityBlocks(
                    batchVisibleEpisodes,
                  );
                  if (
                    adminBlocks.blockedEpisodeIds.size > 0 ||
                    adminBlocks.blockedAnimeIds.size > 0
                  ) {
                    batchVisibleEpisodes = batchVisibleEpisodes.filter(
                      (ep) =>
                        !adminBlocks.blockedEpisodeIds.has(ep.id) &&
                        !adminBlocks.blockedAnimeIds.has(ep.animeId) &&
                        (!ep.animeDuplicateOfId ||
                          !adminBlocks.blockedAnimeIds.has(ep.animeDuplicateOfId)),
                    );
                  }
                } catch (adminVisErr: unknown) {
                  const errorCode =
                    adminVisErr instanceof HikariAdminDatabaseConfigurationError
                      ? "HIKARI_ADMIN_DB_UNCONFIGURED"
                      : "HIKARI_ADMIN_QUERY_ERROR";
                  return {
                    status: "error",
                    episodes: [],
                    total: 0,
                    errorCode,
                    error:
                      adminVisErr instanceof Error
                        ? adminVisErr.message
                        : String(adminVisErr),
                  };
                }
              }

              // 3. Overlay autoritativo do HIKARI EPISODE STORAGE aplicado incondicionalmente (reutilizando cache do request)
              if (batchVisibleEpisodes.length > 0) {
                try {
                  const authEpRows = await loadEpisodeMetadataRowsWithRequestCache(
                    epSql,
                    batchVisibleEpisodes.map((ep) => ep.id),
                    episodeAuthCache,
                  );
                  const overlayedBatch = applyAuthoritativeEpisodeOverlay(
                    batchVisibleEpisodes,
                    authEpRows,
                  ).filter(isHomeEpisodeRowPlayable);
                  for (const ep of overlayedBatch) {
                    if (!seenRawTursoEpIds.has(ep.id)) {
                      seenRawTursoEpIds.add(ep.id);
                      tursoOverlayedEpisodes.push(ep);
                    }
                  }
                } catch (epErr: unknown) {
                  return {
                    status: "error",
                    episodes: [],
                    total: 0,
                    errorCode: "EPISODE_DB_RECENT_ERROR",
                    error: epErr instanceof Error ? epErr.message : String(epErr),
                  };
                }
              }

              // 4. Complementação com HIKARI ADMIN + HIKARI EPISODE STORAGE (executada uma única vez, compartilhando episodeAuthCache)
              if (adminFullRes === null) {
                adminFullRes = await queryHomePublicEpisodesFromDb(
                  HOME_RECENT_MERGE_FETCH_LIMIT,
                  0,
                  {
                    visCtx,
                    redisOverride,
                    episodeSqlOverride: options?.episodeSqlOverride ?? epSql,
                    episodeAuthCache,
                  },
                );
                if (adminFullRes.status === "error") {
                  return adminFullRes;
                }
              }

              if (batchCursor.tailEffectiveTimeMs !== null) {
                tursoLastRawTailMs =
                  tursoLastRawTailMs === null
                    ? batchCursor.tailEffectiveTimeMs
                    : Math.min(tursoLastRawTailMs, batchCursor.tailEffectiveTimeMs);
              }
              const canContinueTurso =
                batchCursor.hasMore && batchCursor.nextOffset > tursoOffset;
              tursoOffset = batchCursor.nextOffset;

              const merged = buildMergedHomeEpisodes(
                adminFullRes.episodes,
                tursoOverlayedEpisodes,
                visCtx,
              );
              mergedEpisodes = merged.episodes;

              if (!canContinueTurso) {
                break;
              }

              const requiredEnd = offset + limit;
              const tailMs = tursoLastRawTailMs;
              const canStopEarly =
                tailMs !== null &&
                merged.episodes.length >= requiredEnd &&
                merged.episodes
                  .slice(0, requiredEnd)
                  .every(
                    (ep) =>
                      getHomeEpisodeEffectiveTimeMs(ep) > tailMs &&
                      !merged.strictFirstEpIdsAboveOne.has(ep.id),
                  );
              if (canStopEarly) {
                break;
              }
            }

            if (batchErrorResult !== null) {
              result = batchErrorResult;
            } else {
              const sliced = mergedEpisodes.slice(offset, offset + limit);
              result = {
                ...(lastSuccessfulTursoRes ?? {
                  status: "empty" as const,
                  episodes: [],
                  total: 0,
                }),
                episodes: sliced,
                total: mergedEpisodes.length,
                status: sliced.length > 0 ? "success" : "empty",
              };
              emitCacheDiagnostic({
                domain: "home_episodes",
                event: "turso_query",
                key: cacheKey,
                count: result.total,
                durationMs: performance.now() - dbStart,
                meta: { limit, offset },
              });
            }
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
              episodeSqlOverride: options?.episodeSqlOverride,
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
          episodeSqlOverride: options?.episodeSqlOverride,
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

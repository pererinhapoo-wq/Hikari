import type { Sql } from "@/lib/db";
import { getEpisodeSql, isEpisodeDatabaseConfigured } from "@/lib/episode-db";
import {
  getEpisodeIdsWithHikariPlayerFromEpisodeDb,
  getShowInRecentStateFromEpisodeDb,
  type ShowInRecentAuthoritativeState,
} from "@/lib/episode-persistence.server";
import {
  getHikariAdminSql,
  HikariAdminDatabaseConfigurationError,
  isHikariAdminDbActive,
} from "@/lib/hikari-admin-db.server";
import { PLAYABLE_EPISODE_SQL_CONDITION } from "@/lib/catalog-episodes.server";
import { stripCatalogImageVersion } from "@/lib/image-utils";
import { buildEpisodeDubbedSqlCondition } from "@/lib/published-episodes";
import {
  BLOCKED_ANILIST_IDS,
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  filterPublicAnimes,
  getSharedPublicVisibilityEpoch,
  normalizeCountryOfOrigin,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import { getServerPublicVisibilityContext } from "@/lib/public-visibility-server";
import {
  emitCacheDiagnostic,
  getRedisHomeRecentlyAddedWithFence,
  invalidateRedisHomeRecentlyAdded,
  resolveRedisReadDiagnosticStatus,
  scheduleRedisBackgroundWrite,
  setRedisHomeRecentlyAdded,
  type HomeRecentlyAddedCachePayload,
  type RedisEvalClient,
  type RedisInvalidationResult,
} from "@/lib/redis";
import {
  getConfiguredCatalogReadSource,
  isTursoSchemaNotReadyError,
  logTursoSchemaFallbackWarning,
  type CatalogReadSource,
} from "@/lib/turso-catalog-config";
import type { SlimAnime } from "@/lib/types";

export const MAX_HOME_RECENTLY_ADDED_ITEMS = 18;
export const HOME_RECENTLY_ADDED_CACHE_TTL_MS = 180 * 1000; // 180 segundos

export interface HomeRecentlyAddedDbRow {
  id: string;
  title: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  banner: string | null;
  synopsis: string | null;
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  year: number | null;
  season: string | null;
  genres: string[] | null;
  score: number | null;
  trailerId: string | null;
  countryOfOrigin: string | null;
  duplicateOfId: string | null;
  show_in_recent?: boolean | number | string | null;
  hasEpisode: boolean;
  hasDubbedEpisode: boolean;
  matchedEpisodeAnimeIds?: string[] | null;
  lastPublishedAt?: string | Date | null;
  createdAt: string | Date | null;
  updatedAt: string | Date | null;
}

export type HomeRecentlyAddedResult =
  | {
      status: "success" | "empty";
      items: SlimAnime[];
      total: number;
    }
  | {
      status: "error";
      items: [];
      total: 0;
      errorCode?: string;
      error?: string;
    };

const cachedHomeRecentlyAddedResultBySource = new Map<
  CatalogReadSource,
  {
    data: HomeRecentlyAddedResult;
    visEpoch: number;
    enabledIdsKey: string;
    timestamp: number;
  }
>();
const homeRecentlyAddedInFlightBySource = new Map<
  CatalogReadSource,
  Promise<HomeRecentlyAddedResult>
>();
let homeRecentlyAddedCacheEpoch = 0;

export function resetHomeRecentlyAddedTestState(): void {
  homeRecentlyAddedCacheEpoch += 1;
  cachedHomeRecentlyAddedResultBySource.clear();
  homeRecentlyAddedInFlightBySource.clear();
}

export function invalidateHomeRecentlyAddedLocalCache(options?: {
  sourceScope?: CatalogReadSource;
}): void {
  homeRecentlyAddedCacheEpoch += 1;
  if (options?.sourceScope) {
    cachedHomeRecentlyAddedResultBySource.delete(options.sourceScope);
    homeRecentlyAddedInFlightBySource.delete(options.sourceScope);
    return;
  }
  cachedHomeRecentlyAddedResultBySource.clear();
  homeRecentlyAddedInFlightBySource.clear();
}

export function invalidateHomeRecentlyAddedCache(options?: {
  redisOverride?: RedisEvalClient | null;
  sourceScope?: CatalogReadSource;
}): void {
  const targetSources: CatalogReadSource[] = options?.sourceScope
    ? [options.sourceScope]
    : ["neon", "turso"];
  invalidateHomeRecentlyAddedLocalCache(
    options?.sourceScope ? { sourceScope: options.sourceScope } : undefined,
  );
  for (const src of targetSources) {
    scheduleRedisBackgroundWrite(
      invalidateRedisHomeRecentlyAdded(options?.redisOverride, src),
      `invalidateRedisHomeRecentlyAdded:${src}`,
    );
  }
}

export async function invalidateHomeRecentlyAddedCacheAsync(options?: {
  redisOverride?: RedisEvalClient | null;
  sourceScope?: CatalogReadSource;
}): Promise<RedisInvalidationResult> {
  if (!options?.sourceScope) {
    return invalidateHomeRecentlyAddedAllScopesAsync(options?.redisOverride);
  }
  const activeSource = options.sourceScope;
  invalidateHomeRecentlyAddedLocalCache({ sourceScope: activeSource });
  return invalidateRedisHomeRecentlyAdded(options?.redisOverride, activeSource);
}

/**
 * Invalida cache em memória e Redis nos escopos `neon` e `turso`.
 */
export async function invalidateHomeRecentlyAddedAllScopesAsync(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  invalidateHomeRecentlyAddedLocalCache();
  const [neonRes, tursoRes] = await Promise.all([
    invalidateRedisHomeRecentlyAdded(redisOverride, "neon"),
    invalidateRedisHomeRecentlyAdded(redisOverride, "turso"),
  ]);
  if (neonRes.ok && tursoRes.ok) {
    return {
      ok: true,
      ...(neonRes.skipped && tursoRes.skipped ? { skipped: true } : {}),
    };
  }
  const errors = [
    !neonRes.ok ? `neon: ${neonRes.error || "failed"}` : "",
    !tursoRes.ok ? `turso: ${tursoRes.error || "failed"}` : "",
  ].filter(Boolean);
  return {
    ok: false,
    error: errors.join("; "),
  };
}

function toTimestampMs(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val;
  }
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  return 0;
}

export function mapRecentlyAddedDbRowToSlim(
  row: HomeRecentlyAddedDbRow,
): SlimAnime {
  const isStubTitle =
    !row.title ||
    row.title.trim() === row.id ||
    (typeof row.anilistId === "number" && row.title.trim() === String(row.anilistId));

  const romaji =
    row.titleRomaji?.trim() ||
    (!isStubTitle ? row.title.trim() : "") ||
    row.titleEnglish?.trim() ||
    row.titleNative?.trim() ||
    "Anime";

  const lastPublishedAtMs = toTimestampMs(row.lastPublishedAt);
  const updatedAtMs = toTimestampMs(row.updatedAt);
  const createdAtMs = toTimestampMs(row.createdAt);

  return {
    id: row.id,
    ...(typeof row.anilistId === "number" && row.anilistId > 0
      ? { anilistId: row.anilistId }
      : {}),
    ...(typeof row.malId === "number" && row.malId > 0
      ? { malId: row.malId }
      : {}),
    ...(typeof row.kitsuId === "number" && row.kitsuId > 0
      ? { kitsuId: row.kitsuId }
      : {}),
    titles: {
      romaji,
      english: row.titleEnglish?.trim() || "",
      native: row.titleNative?.trim() || "",
    },
    cover: stripCatalogImageVersion(row.cover),
    banner: stripCatalogImageVersion(row.banner),
    synopsis: row.synopsis?.trim() || "",
    score: row.score ?? null,
    genres: Array.isArray(row.genres) ? row.genres.filter(Boolean) : [],
    format: row.format?.trim() || "TV",
    status: row.status?.trim() || "FINISHED",
    episodesCount: row.episodesCount ?? null,
    season: row.season?.trim() || null,
    year: row.year ?? null,
    trailerId: row.trailerId?.trim() || null,
    source: "local",
    catalogUpdatedAt: lastPublishedAtMs || updatedAtMs || createdAtMs || undefined,
    serverCatalogId: row.id,
    hasEpisode: Boolean(row.hasEpisode),
    isDubbed: Boolean(row.hasDubbedEpisode),
    countryOfOrigin: normalizeCountryOfOrigin(row.countryOfOrigin),
    duplicateOfId: row.duplicateOfId?.trim() || null,
    ...(typeof row.show_in_recent === "boolean"
      ? { showInRecent: row.show_in_recent }
      : row.show_in_recent === 1 || row.show_in_recent === "1"
        ? { showInRecent: true }
        : row.show_in_recent === 0 || row.show_in_recent === "0"
          ? { showInRecent: false }
          : {}),
  };
}

function applyPublicVisibilityFilter(
  items: ReadonlyArray<SlimAnime>,
  visCtx: VisibilityIndexContext,
): SlimAnime[] {
  const seenIds = new Set<string>();
  const deduped: SlimAnime[] = [];
  for (const item of filterPublicAnimes(items, visCtx)) {
    if (!item?.id || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    deduped.push(item);
    if (deduped.length >= MAX_HOME_RECENTLY_ADDED_ITEMS) break;
  }
  return deduped;
}

async function resolveSafePublicVisibilityContext(
  sqlOverride?: Sql,
  redisOverride?: RedisEvalClient | null,
  activeSource: CatalogReadSource = "neon",
): Promise<VisibilityIndexContext> {
  try {
    return await getServerPublicVisibilityContext(sqlOverride, { redisOverride });
  } catch (err) {
    if (activeSource === "turso" || (!sqlOverride && isHikariAdminDbActive())) {
      throw err;
    }
    return EMPTY_PUBLIC_VISIBILITY_CONTEXT;
  }
}

async function resolveAuthoritativeShowInRecentState(
  episodeSqlOverride?: Sql,
): Promise<
  | { ok: true; state: ShowInRecentAuthoritativeState }
  | { ok: false; result: HomeRecentlyAddedResult }
> {
  if (!episodeSqlOverride && !isEpisodeDatabaseConfigured()) {
    return {
      ok: false,
      result: {
        status: "error",
        items: [],
        total: 0,
        errorCode: "EPISODE_DB_UNCONFIGURED",
        error: "HIKARI_EPISODE_DATABASE_URL não está configurada.",
      },
    };
  }
  try {
    const epSql = episodeSqlOverride ?? (await getEpisodeSql());
    const state = await getShowInRecentStateFromEpisodeDb(epSql);
    return { ok: true, state };
  } catch (epErr: unknown) {
    const msg = epErr instanceof Error ? epErr.message : String(epErr);
    emitCacheDiagnostic({
      domain: "home_recently_added",
      event: "episode_db_error",
      error: msg,
    });
    console.warn(
      "[home-recently-added] Falha ao consultar show_in_recent no novo Neon:",
      msg,
    );
    return {
      ok: false,
      result: {
        status: "error",
        items: [],
        total: 0,
        errorCode: "EPISODE_DB_RECENT_ERROR",
        error: msg,
      },
    };
  }
}

export async function queryHomeRecentlyAddedFromDb(
  sqlOverride?: Sql,
  visCtxOverride?: VisibilityIndexContext,
  redisOverride?: RedisEvalClient | null,
  episodeSqlOverride?: Sql,
  preloadedAuthState?: ShowInRecentAuthoritativeState,
): Promise<HomeRecentlyAddedResult> {
  try {
    const dbStart = performance.now();
    let authState = preloadedAuthState;
    if (!authState) {
      const authRes = await resolveAuthoritativeShowInRecentState(episodeSqlOverride);
      if (!authRes.ok) {
        return authRes.result;
      }
      authState = authRes.state;
    }

    if (authState.enabledIds.length === 0) {
      return {
        status: "empty",
        items: [],
        total: 0,
      };
    }

    let episodePlayableIds: string[] = [];
    if (episodeSqlOverride || !sqlOverride) {
      const epSql = episodeSqlOverride ?? (await getEpisodeSql());
      episodePlayableIds = await getEpisodeIdsWithHikariPlayerFromEpisodeDb(
        epSql,
        authState.enabledIds,
      ).catch((epErr) => {
        throw new Error(
          `EPISODE_DB_ERROR:${epErr instanceof Error ? epErr.message : String(epErr)}`,
        );
      });
    }

    const sql = sqlOverride ?? (await getHikariAdminSql());
    const visCtx =
      visCtxOverride ??
      (await resolveSafePublicVisibilityContext(sqlOverride, redisOverride));

    const sqlFetchLimit = MAX_HOME_RECENTLY_ADDED_ITEMS * 3;
    const dubbedCondition = buildEpisodeDubbedSqlCondition("e", "cs", "a");
    const effectiveBlockedAnilistIds = Array.from(
      new Set([...BLOCKED_ANILIST_IDS, ...visCtx.blockedAnilistIds]),
    );

    const runQuery = async (includeVisibilityCols: boolean) => {
      const params: unknown[] = [sqlFetchLimit, authState.enabledIds];
      const allowedIdsParam = "$2::text[]";
      let playableConditionSql = PLAYABLE_EPISODE_SQL_CONDITION;
      if (episodePlayableIds.length > 0) {
        params.push(episodePlayableIds);
        playableConditionSql = `(${PLAYABLE_EPISODE_SQL_CONDITION} OR e."id" = ANY($${params.length}::text[]))`;
      }
      const visConds: string[] = [];

      if (includeVisibilityCols) {
        visConds.push(
          `COALESCE(UPPER(BTRIM(a."country_of_origin")), '') <> 'CN'`,
        );
        visConds.push(
          `(dup_a."id" IS NULL OR (dup_a."archived_at" IS NULL AND COALESCE(dup_a."hidden", false) = false AND COALESCE(UPPER(BTRIM(dup_a."country_of_origin")), '') <> 'CN'))`,
        );
      }
      if (visCtx.blockedCatalogIds.size > 0) {
        params.push(Array.from(visCtx.blockedCatalogIds));
        const idx = params.length;
        visConds.push(`NOT (a."id" = ANY($${idx}::text[]))`);
        visConds.push(`NOT (e."animeId" = ANY($${idx}::text[]))`);
        if (includeVisibilityCols) {
          visConds.push(
            `(NULLIF(BTRIM(COALESCE(a."duplicate_of_id", '')), '') IS NULL OR NOT (BTRIM(a."duplicate_of_id") = ANY($${idx}::text[])))`,
          );
        }
      }
      if (effectiveBlockedAnilistIds.length > 0) {
        params.push(effectiveBlockedAnilistIds);
        const idx = params.length;
        visConds.push(
          `(a."anilistId" IS NULL OR NOT (a."anilistId" = ANY($${idx}::integer[])))`,
        );
        if (includeVisibilityCols) {
          visConds.push(
            `(dup_a."anilistId" IS NULL OR NOT (dup_a."anilistId" = ANY($${idx}::integer[])))`,
          );
        }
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

      return sql.query<HomeRecentlyAddedDbRow>(
        `WITH resolved_episodes AS (
           SELECT
             a."id" AS "animeRowId",
             e."animeId" AS "episodeAnimeId",
             COALESCE(e."publishedAt", e."createdAt") AS "effectivePublishedAt",
             ${dubbedCondition} AS "epIsDubbed"
           FROM "catalog_episode" e
           LEFT JOIN "catalog_anime" direct_a
             ON direct_a."id" = e."animeId"
           LEFT JOIN "catalog_anime_id_alias" alias_id
             ON alias_id."old_id" = e."animeId"
           LEFT JOIN "catalog_anime" alias_a
             ON alias_id."current_id" IS NOT NULL
            AND alias_a."id" = alias_id."current_id"
           INNER JOIN "catalog_anime" a
             ON a."id" = COALESCE(
               CASE WHEN direct_a."id" IS NOT NULL AND direct_a."archived_at" IS NULL THEN direct_a."id" END,
               CASE WHEN alias_a."id" IS NOT NULL AND alias_a."archived_at" IS NULL THEN alias_a."id" END
             )
           LEFT JOIN "catalog_season" cs
             ON cs."animeId" = e."animeId"
            AND cs."number" = e."seasonNumber"
           ${
             includeVisibilityCols
               ? `LEFT JOIN "catalog_anime" dup_a
                    ON NULLIF(BTRIM(COALESCE(a."duplicate_of_id", '')), '') IS NOT NULL
                   AND dup_a."id" = BTRIM(a."duplicate_of_id")`
               : ""
           }
           WHERE e."published" = true
             AND ${playableConditionSql}
             AND a."archived_at" IS NULL
             AND COALESCE(a."hidden", false) = false
             AND (a."id" = ANY(${allowedIdsParam}) OR e."animeId" = ANY(${allowedIdsParam}))
             ${visSql}
         ),
         grouped_by_anime AS (
           SELECT
             "animeRowId",
             MAX("effectivePublishedAt") AS "lastPublishedAt",
             BOOL_OR("epIsDubbed") AS "hasDubbedEpisode",
             ARRAY_AGG(DISTINCT "episodeAnimeId") AS "matchedEpisodeAnimeIds"
           FROM resolved_episodes
           GROUP BY "animeRowId"
         ),
         canonical_ranked AS (
           SELECT
             a."id",
             a."title",
             a."anilistId",
             a."malId",
             a."kitsuId",
             a."titleRomaji",
             a."titleEnglish",
             a."titleNative",
             a."cover",
             a."banner",
             a."synopsis",
             a."format",
             a."status",
             a."episodesCount",
             a."year",
             a."season",
             a."genres",
             a."score",
             a."trailerId",
             ${
               includeVisibilityCols
                 ? `a."country_of_origin" AS "countryOfOrigin",
             a."duplicate_of_id" AS "duplicateOfId",`
                 : `NULL::text AS "countryOfOrigin",
             NULL::text AS "duplicateOfId",`
             }
             true AS "show_in_recent",
             true AS "hasEpisode",
             g."hasDubbedEpisode",
             g."matchedEpisodeAnimeIds",
             g."lastPublishedAt",
             a."createdAt",
             a."updatedAt",
             ROW_NUMBER() OVER (
               PARTITION BY COALESCE(
                 CASE WHEN a."anilistId" IS NOT NULL THEN 'anilist:' || a."anilistId"::text END,
                 CASE WHEN a."malId" IS NOT NULL THEN 'mal:' || a."malId"::text END,
                 CASE WHEN a."kitsuId" IS NOT NULL THEN 'kitsu:' || a."kitsuId"::text END,
                 ${
                   includeVisibilityCols
                     ? `CASE WHEN dup_a."anilistId" IS NOT NULL THEN 'anilist:' || dup_a."anilistId"::text END,
                 CASE WHEN dup_a."malId" IS NOT NULL THEN 'mal:' || dup_a."malId"::text END,
                 CASE WHEN dup_a."kitsuId" IS NOT NULL THEN 'kitsu:' || dup_a."kitsuId"::text END,
                 NULLIF(BTRIM(COALESCE(a."duplicate_of_id", '')), ''),`
                     : ""
                 }
                 a."id"
               ), g."hasDubbedEpisode"
               ORDER BY g."lastPublishedAt" DESC NULLS LAST, a."updatedAt" DESC NULLS LAST, a."id" ASC
             ) AS "canonical_rn"
           FROM grouped_by_anime g
           INNER JOIN "catalog_anime" a
             ON a."id" = g."animeRowId"
           ${
             includeVisibilityCols
               ? `LEFT JOIN "catalog_anime" dup_a
                    ON NULLIF(BTRIM(COALESCE(a."duplicate_of_id", '')), '') IS NOT NULL
                   AND dup_a."id" = BTRIM(a."duplicate_of_id")`
               : ""
           }
         )
         SELECT
           "id",
           "title",
           "anilistId",
           "malId",
           "kitsuId",
           "titleRomaji",
           "titleEnglish",
           "titleNative",
           "cover",
           "banner",
           "synopsis",
           "format",
           "status",
           "episodesCount",
           "year",
           "season",
           "genres",
           "score",
           "trailerId",
           "countryOfOrigin",
           "duplicateOfId",
           "show_in_recent",
           "hasEpisode",
           "hasDubbedEpisode",
           "matchedEpisodeAnimeIds",
           "lastPublishedAt",
           "createdAt",
           "updatedAt"
         FROM canonical_ranked
         WHERE "canonical_rn" = 1
         ORDER BY "lastPublishedAt" DESC NULLS LAST, "updatedAt" DESC NULLS LAST, "id" ASC
         LIMIT $1;`,
        params,
      );
    };

    let rows: HomeRecentlyAddedDbRow[];
    try {
      rows = await runQuery(true);
    } catch (err: unknown) {
      if ((err as { code?: string } | null)?.code === "42703") {
        rows = await runQuery(false);
      } else {
        throw err;
      }
    }

    const filteredByAuthoritativeRecent = (Array.isArray(rows) ? rows : []).filter(
      (r) => {
        if (!r?.id) return false;
        if (authState.disabledSet.has(r.id)) return false;
        if (authState.enabledSet.has(r.id)) return true;
        if (
          Array.isArray(r.matchedEpisodeAnimeIds) &&
          r.matchedEpisodeAnimeIds.some((aid) => authState.enabledSet.has(aid))
        ) {
          return true;
        }
        return false;
      },
    );

    const mapped = filteredByAuthoritativeRecent.map((row) => ({
      ...mapRecentlyAddedDbRowToSlim(row),
      showInRecent: true,
    }));
    const items = applyPublicVisibilityFilter(mapped, visCtx);
    emitCacheDiagnostic({
      domain: "home_recently_added",
      event: "neon_query",
      count: items.length,
      durationMs: performance.now() - dbStart,
    });

    return {
      status: items.length > 0 ? "success" : "empty",
      items,
      total: items.length,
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
      domain: "home_recently_added",
      event: "neon_query_error",
      error: errorMessage,
    });
    console.warn(
      "[home-recently-added] Falha segura ao consultar Animes Recém-Adicionados no HIKARI ADMIN / HIKARI EPISODE STORAGE:",
      errorMessage,
    );
    return {
      status: "error",
      items: [],
      total: 0,
      errorCode,
      error: errorMessage,
    };
  }
}

function buildRecentlyAddedCanonicalKey(item: SlimAnime): string {
  const externalKey =
    (typeof item.anilistId === "number" && item.anilistId > 0
      ? `anilist:${item.anilistId}`
      : undefined) ||
    (typeof item.malId === "number" && item.malId > 0
      ? `mal:${item.malId}`
      : undefined) ||
    (typeof item.kitsuId === "number" && item.kitsuId > 0
      ? `kitsu:${item.kitsuId}`
      : undefined) ||
    (typeof item.duplicateOfId === "string" && item.duplicateOfId.trim()
      ? item.duplicateOfId.trim()
      : undefined) ||
    item.id;
  return `${externalKey}::${Boolean(item.isDubbed) ? "dub" : "sub"}`;
}

async function loadTursoAndAdminHomeRecentlyAdded(params: {
  visCtx?: VisibilityIndexContext;
  authState: ShowInRecentAuthoritativeState;
  redisOverride?: RedisEvalClient | null;
  episodeSqlOverride?: Sql;
  bypassCache?: boolean;
}): Promise<{ result: HomeRecentlyAddedResult; usedTursoSchemaFallback: boolean }> {
  const dbStart = performance.now();
  let usedTursoSchemaFallback = false;
  let tursoRes: HomeRecentlyAddedResult;
  try {
    const { getTursoHomeRecentlyAdded } = await import(
      "@/lib/turso-catalog-read.server"
    );
    tursoRes = await getTursoHomeRecentlyAdded({
      ...(params.bypassCache ? { bypassCache: true } : {}),
      ...(params.visCtx ? { visCtx: params.visCtx } : {}),
      allowedAnimeIds: params.authState.enabledIds,
    });
    emitCacheDiagnostic({
      domain: "home_recently_added",
      event: tursoRes.status === "error" ? "turso_query_error" : "turso_query",
      count: tursoRes.total,
      durationMs: performance.now() - dbStart,
      ...(tursoRes.status === "error" && tursoRes.error ? { error: tursoRes.error } : {}),
    });
    if (tursoRes.status === "error") {
      if (tursoRes.errorCode === "SCHEMA_NOT_READY") {
        usedTursoSchemaFallback = true;
        logTursoSchemaFallbackWarning("home_recently_added", tursoRes.error);
        const adminFallback = await queryHomeRecentlyAddedFromDb(
          undefined,
          params.visCtx,
          params.redisOverride,
          params.episodeSqlOverride,
          params.authState,
        );
        return { result: adminFallback, usedTursoSchemaFallback };
      }
      return { result: tursoRes, usedTursoSchemaFallback };
    }
  } catch (tursoErr: unknown) {
    emitCacheDiagnostic({
      domain: "home_recently_added",
      event: "turso_query_error",
      durationMs: performance.now() - dbStart,
      error: tursoErr instanceof Error ? tursoErr.message : String(tursoErr),
    });
    if (isTursoSchemaNotReadyError(tursoErr)) {
      usedTursoSchemaFallback = true;
      logTursoSchemaFallbackWarning("home_recently_added", tursoErr);
      const adminFallback = await queryHomeRecentlyAddedFromDb(
        undefined,
        params.visCtx,
        params.redisOverride,
        params.episodeSqlOverride,
        params.authState,
      );
      return { result: adminFallback, usedTursoSchemaFallback };
    }
    throw tursoErr;
  }

  // Complementa Turso com HIKARI ADMIN (animes novos/atualizados não sincronizados com o Turso)
  const effectiveVisCtx =
    params.visCtx ??
    (await resolveSafePublicVisibilityContext(
      undefined,
      params.redisOverride,
      "turso",
    ));
  const adminRes = await queryHomeRecentlyAddedFromDb(
    undefined,
    effectiveVisCtx,
    params.redisOverride,
    params.episodeSqlOverride,
    params.authState,
  );
  if (adminRes.status === "error") {
    return { result: adminRes, usedTursoSchemaFallback };
  }

  const adminIds = new Set(adminRes.items.map((item) => item.id));
  const tursoOnlyIds = tursoRes.items
    .map((item) => item.id)
    .filter((id) => Boolean(id) && !adminIds.has(id));

  let blockedByAdminSet = new Set<string>();
  if (tursoOnlyIds.length > 0) {
    try {
      const adminSql = await getHikariAdminSql();
      const hiddenOrArchivedRows = await adminSql.query<{ id: string }>(
        `SELECT "id"
         FROM "catalog_anime"
         WHERE "id" = ANY($1::text[])
           AND (
             "archived_at" IS NOT NULL
             OR COALESCE("hidden", false) = true
             OR COALESCE(UPPER(BTRIM("country_of_origin")), '') = 'CN'
           );`,
        [tursoOnlyIds],
      );
      blockedByAdminSet = new Set(
        hiddenOrArchivedRows.map((row) => row.id).filter(Boolean),
      );
    } catch (adminVisErr: unknown) {
      return {
        result: {
          status: "error",
          items: [],
          total: 0,
          errorCode:
            adminVisErr instanceof HikariAdminDatabaseConfigurationError
              ? "HIKARI_ADMIN_DB_UNCONFIGURED"
              : "HIKARI_ADMIN_QUERY_ERROR",
          error:
            adminVisErr instanceof Error
              ? adminVisErr.message
              : String(adminVisErr),
        },
        usedTursoSchemaFallback,
      };
    }
  }

  const dedupedByCanonical = new Map<string, SlimAnime>();
  const seenIds = new Set<string>();
  for (const item of [...adminRes.items, ...tursoRes.items]) {
    if (!item?.id || seenIds.has(item.id) || blockedByAdminSet.has(item.id)) {
      continue;
    }
    const canonicalKey = buildRecentlyAddedCanonicalKey(item);
    if (dedupedByCanonical.has(canonicalKey)) {
      continue;
    }
    seenIds.add(item.id);
    dedupedByCanonical.set(canonicalKey, item);
  }

  const sortedMerged = Array.from(dedupedByCanonical.values()).sort((a, b) => {
    const tA = typeof a.catalogUpdatedAt === "number" ? a.catalogUpdatedAt : 0;
    const tB = typeof b.catalogUpdatedAt === "number" ? b.catalogUpdatedAt : 0;
    if (tB !== tA) return tB - tA;
    return a.id.localeCompare(b.id);
  });

  const finalItems = applyPublicVisibilityFilter(sortedMerged, effectiveVisCtx);
  return {
    result: {
      status: finalItems.length > 0 ? "success" : "empty",
      items: finalItems,
      total: finalItems.length,
    },
    usedTursoSchemaFallback,
  };
}

export async function executeGetHomeRecentlyAdded(options?: {
  sqlOverride?: Sql;
  redisOverride?: RedisEvalClient | null;
  bypassCache?: boolean;
  episodeSqlOverride?: Sql;
  scheduleWrite?: (promise: Promise<unknown>, operation?: string) => void;
}): Promise<HomeRecentlyAddedResult> {
  // Passo 1 obrigatório: consultar sempre o estado autoritativo no novo Neon
  // antes de aceitar L1, L2/Redis, CORE antigo ou Turso.
  const authRes = await resolveAuthoritativeShowInRecentState(
    options?.episodeSqlOverride,
  );
  if (!authRes.ok) {
    return authRes.result;
  }
  const authState = authRes.state;
  if (authState.enabledIds.length === 0) {
    return {
      status: "empty",
      items: [],
      total: 0,
    };
  }

  const activeSource: CatalogReadSource = options?.sqlOverride
    ? "neon"
    : getConfiguredCatalogReadSource();

  if (options?.bypassCache) {
    if (activeSource === "turso") {
      const { result } = await loadTursoAndAdminHomeRecentlyAdded({
        authState,
        redisOverride: options.redisOverride,
        episodeSqlOverride: options.episodeSqlOverride,
        bypassCache: true,
      });
      return result;
    }
    return queryHomeRecentlyAddedFromDb(
      options.sqlOverride,
      undefined,
      options.redisOverride,
      options.episodeSqlOverride,
      authState,
    );
  }

  const now = Date.now();
  const currentVisEpoch = getSharedPublicVisibilityEpoch();
  const cachedEntry = cachedHomeRecentlyAddedResultBySource.get(activeSource);
  if (
    cachedEntry &&
    cachedEntry.visEpoch === currentVisEpoch &&
    cachedEntry.enabledIdsKey === authState.enabledIdsKey &&
    now - cachedEntry.timestamp < HOME_RECENTLY_ADDED_CACHE_TTL_MS
  ) {
    if (!options?.sqlOverride) {
      try {
        const redisRead = await getRedisHomeRecentlyAddedWithFence(
          options?.redisOverride,
          activeSource,
        );
        if (
          redisRead.status === "hit" &&
          redisRead.data &&
          redisRead.data.enabledIdsKey === authState.enabledIdsKey
        ) {
          emitCacheDiagnostic({
            domain: "home_recently_added",
            event: "l1_hit",
          });
          return cachedEntry.data;
        }
        if (
          redisRead.status === "miss" ||
          (redisRead.status === "hit" &&
            redisRead.data?.enabledIdsKey !== authState.enabledIdsKey)
        ) {
          cachedHomeRecentlyAddedResultBySource.delete(activeSource);
        } else {
          emitCacheDiagnostic({
            domain: "home_recently_added",
            event: "l1_hit",
          });
          return cachedEntry.data;
        }
      } catch {
        emitCacheDiagnostic({
          domain: "home_recently_added",
          event: "l1_hit",
        });
        return cachedEntry.data;
      }
    } else {
      const visCtx = await resolveSafePublicVisibilityContext(
        options.sqlOverride,
        options.redisOverride,
        activeSource,
      );
      const filtered = applyPublicVisibilityFilter(
        cachedEntry.data.items,
        visCtx,
      );
      if (filtered.length === cachedEntry.data.items.length) {
        return cachedEntry.data;
      }
      if (cachedEntry.data.status === "error") {
        return cachedEntry.data;
      }
      return {
        status: filtered.length > 0 ? "success" : "empty",
        items: filtered,
        total: filtered.length,
      };
    }
  } else if (
    cachedEntry &&
    cachedEntry.enabledIdsKey !== authState.enabledIdsKey
  ) {
    cachedHomeRecentlyAddedResultBySource.delete(activeSource);
  }

  const existingFlight = homeRecentlyAddedInFlightBySource.get(activeSource);
  if (existingFlight) {
    return existingFlight;
  }

  const requestEpoch = homeRecentlyAddedCacheEpoch;
  const scheduleWrite = options?.scheduleWrite ?? scheduleRedisBackgroundWrite;
  let flightRef: Promise<HomeRecentlyAddedResult> | null = null;

  const currentFlight = (async (): Promise<HomeRecentlyAddedResult> => {
    const startMs = performance.now();
    try {
      const redisRead = await getRedisHomeRecentlyAddedWithFence(
        options?.redisOverride,
        activeSource,
      );
      if (
        redisRead.status === "hit" &&
        redisRead.data &&
        redisRead.data.enabledIdsKey === authState.enabledIdsKey
      ) {
        const visCtx = await resolveSafePublicVisibilityContext(
          options?.sqlOverride,
          options?.redisOverride,
          activeSource,
        );
        const visEpochAfterRead = getSharedPublicVisibilityEpoch();
        const filtered = applyPublicVisibilityFilter(redisRead.data.items, visCtx);
        const normalizedHit: HomeRecentlyAddedResult =
          filtered.length === redisRead.data.items.length
            ? {
                status: redisRead.data.status,
                items: redisRead.data.items,
                total: redisRead.data.total,
              }
            : {
                status: filtered.length > 0 ? "success" : "empty",
                items: filtered,
                total: filtered.length,
              };
        if (
          requestEpoch === homeRecentlyAddedCacheEpoch &&
          visEpochAfterRead === getSharedPublicVisibilityEpoch()
        ) {
          cachedHomeRecentlyAddedResultBySource.set(activeSource, {
            data: normalizedHit,
            visEpoch: visEpochAfterRead,
            enabledIdsKey: authState.enabledIdsKey,
            timestamp: Date.now(),
          });
        }
        emitCacheDiagnostic({
          domain: "home_recently_added",
          event: "l2_hit",
          durationMs: performance.now() - startMs,
        });
        return normalizedHit;
      }

      emitCacheDiagnostic({
        domain: "home_recently_added",
        event: "miss",
        status:
          redisRead.status === "hit"
            ? "stale_enabled_ids"
            : resolveRedisReadDiagnosticStatus(redisRead),
      });

      const visCtx = await resolveSafePublicVisibilityContext(
        options?.sqlOverride,
        options?.redisOverride,
        activeSource,
      );
      const visEpochOnRebuild = getSharedPublicVisibilityEpoch();
      const fetchStartedAt = Date.now();
      let result: HomeRecentlyAddedResult;
      let usedTursoSchemaFallback = false;
      if (activeSource === "turso") {
        const loaded = await loadTursoAndAdminHomeRecentlyAdded({
          visCtx,
          authState,
          redisOverride: options?.redisOverride,
          episodeSqlOverride: options?.episodeSqlOverride,
        });
        result = loaded.result;
        usedTursoSchemaFallback = loaded.usedTursoSchemaFallback;
      } else {
        result = await queryHomeRecentlyAddedFromDb(
          options?.sqlOverride,
          visCtx,
          options?.redisOverride,
          options?.episodeSqlOverride,
          authState,
        );
      }

      if (
        result.status !== "error" &&
        !usedTursoSchemaFallback &&
        requestEpoch === homeRecentlyAddedCacheEpoch &&
        visEpochOnRebuild === getSharedPublicVisibilityEpoch()
      ) {
        cachedHomeRecentlyAddedResultBySource.set(activeSource, {
          data: result,
          visEpoch: visEpochOnRebuild,
          enabledIdsKey: authState.enabledIdsKey,
          timestamp: Date.now(),
        });
        if (redisRead.fence) {
          const cachePayload: HomeRecentlyAddedCachePayload = {
            status: result.status === "success" ? "success" : "empty",
            items: result.items,
            total: result.total,
            enabledIdsKey: authState.enabledIdsKey,
          };
          scheduleWrite(
            setRedisHomeRecentlyAdded(
              cachePayload,
              redisRead.fence,
              fetchStartedAt,
              options?.redisOverride,
              activeSource,
            ),
            "setRedisHomeRecentlyAdded",
          );
        }
        emitCacheDiagnostic({
          domain: "home_recently_added",
          event: "rebuild",
          count: result.total,
          durationMs: performance.now() - startMs,
        });
      }

      return result;
    } catch (err: unknown) {
      return {
        status: "error",
        items: [],
        total: 0,
        errorCode: "EXECUTE_ERROR",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (homeRecentlyAddedInFlightBySource.get(activeSource) === flightRef) {
        homeRecentlyAddedInFlightBySource.delete(activeSource);
      }
    }
  })();

  flightRef = currentFlight;
  homeRecentlyAddedInFlightBySource.set(activeSource, currentFlight);
  return currentFlight;
}

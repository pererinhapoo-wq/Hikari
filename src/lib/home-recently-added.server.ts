import { getSql, type Sql } from "@/lib/db";
import { getEpisodeSql, isEpisodeDatabaseConfigured } from "@/lib/episode-db";
import {
  applyAuthoritativeShowInRecent,
  getAnimesShowInRecentMapFromEpisodeDb,
} from "@/lib/episode-persistence.server";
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
  const activeSource = options?.sourceScope ?? "neon";
  invalidateHomeRecentlyAddedLocalCache(
    options?.sourceScope ? { sourceScope: options.sourceScope } : undefined,
  );
  scheduleRedisBackgroundWrite(
    invalidateRedisHomeRecentlyAdded(options?.redisOverride, activeSource),
    "invalidateRedisHomeRecentlyAdded",
  );
}

export async function invalidateHomeRecentlyAddedCacheAsync(options?: {
  redisOverride?: RedisEvalClient | null;
  sourceScope?: CatalogReadSource;
}): Promise<RedisInvalidationResult> {
  const activeSource = options?.sourceScope ?? "neon";
  invalidateHomeRecentlyAddedLocalCache(
    options?.sourceScope ? { sourceScope: options.sourceScope } : undefined,
  );
  return invalidateRedisHomeRecentlyAdded(options?.redisOverride, activeSource);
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
    if (activeSource === "turso") {
      throw err;
    }
    return EMPTY_PUBLIC_VISIBILITY_CONTEXT;
  }
}

export async function queryHomeRecentlyAddedFromDb(
  sqlOverride?: Sql,
  visCtxOverride?: VisibilityIndexContext,
  redisOverride?: RedisEvalClient | null,
  episodeSqlOverride?: Sql,
): Promise<HomeRecentlyAddedResult> {
  try {
    const dbStart = performance.now();
    const sql = sqlOverride ?? (await getSql());
    const visCtx =
      visCtxOverride ??
      (await resolveSafePublicVisibilityContext(sqlOverride, redisOverride));

    const sqlFetchLimit = MAX_HOME_RECENTLY_ADDED_ITEMS * 3;
    const dubbedCondition = buildEpisodeDubbedSqlCondition("e", "cs", "a");
    const effectiveBlockedAnilistIds = Array.from(
      new Set([...BLOCKED_ANILIST_IDS, ...visCtx.blockedAnilistIds]),
    );

    const runQuery = async (includeVisibilityCols: boolean, includeShowInRecent: boolean) => {
      const params: unknown[] = [sqlFetchLimit];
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
             AND ${PLAYABLE_EPISODE_SQL_CONDITION}
             AND a."archived_at" IS NULL
             AND COALESCE(a."hidden", false) = false
             ${includeShowInRecent ? 'AND COALESCE(a."show_in_recent", true) = true' : ''}
             ${visSql}
         ),
         grouped_by_anime AS (
           SELECT
             "animeRowId",
             MAX("effectivePublishedAt") AS "lastPublishedAt",
             BOOL_OR("epIsDubbed") AS "hasDubbedEpisode"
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
             ${
               includeShowInRecent
                 ? `a."show_in_recent" AS "show_in_recent",`
                 : `NULL::boolean AS "show_in_recent",`
             }
             true AS "hasEpisode",
             g."hasDubbedEpisode",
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

    const isMissingShowInRecentError = (err: unknown): boolean => {
      const code = (err as { code?: string } | null)?.code;
      const msg = err instanceof Error ? err.message.toLowerCase() : "";
      return code === "42703" && msg.includes("show_in_recent");
    };

    let rows: HomeRecentlyAddedDbRow[];
    try {
      rows = await runQuery(true, true);
    } catch (err: unknown) {
      if ((err as { code?: string } | null)?.code === "42703") {
        if (isMissingShowInRecentError(err)) {
          console.warn(
            "[home-recently-added] Coluna show_in_recent ausente; abortando consulta para não exibir animes desmarcados.",
          );
          return {
            status: "error",
            items: [],
            total: 0,
            errorCode: "SCHEMA_MISSING_SHOW_IN_RECENT",
            error: err instanceof Error ? err.message : String(err),
          };
        }
        try {
          // Mantém o filtro show_in_recent ativo mesmo quando country_of_origin/duplicate_of_id não existem
          rows = await runQuery(false, true);
        } catch (err2: unknown) {
          if (isMissingShowInRecentError(err2)) {
            console.warn(
              "[home-recently-added] Coluna show_in_recent ausente no fallback de compatibilidade; abortando consulta para não exibir animes desmarcados.",
            );
            return {
              status: "error",
              items: [],
              total: 0,
              errorCode: "SCHEMA_MISSING_SHOW_IN_RECENT",
              error: err2 instanceof Error ? err2.message : String(err2),
            };
          }
          throw err2;
        }
      } else {
        throw err;
      }
    }

    const safeRows = (Array.isArray(rows) ? rows : []).filter((r) => {
      const raw = r.show_in_recent;
      if (raw === false || raw === 0 || raw === "0") return false;
      if (typeof raw === "string") {
        const norm = raw.trim().toLowerCase();
        if (norm === "false" || norm === "f") return false;
      }
      return true;
    });

    let authoritativeShowInRecentMap = new Map<string, boolean>();
    if (
      (episodeSqlOverride || isEpisodeDatabaseConfigured()) &&
      safeRows.length > 0
    ) {
      try {
        const epSql = episodeSqlOverride ?? (await getEpisodeSql());
        authoritativeShowInRecentMap = await getAnimesShowInRecentMapFromEpisodeDb(
          epSql,
          safeRows.map((r) => r.id),
        );
      } catch (epErr) {
        console.warn(
          "[home-recently-added] Falha ao consultar show_in_recent no novo Neon:",
          epErr instanceof Error ? epErr.message : String(epErr),
        );
      }
    }

    const filteredByAuthoritativeRecent = safeRows.filter((r) => {
      if (authoritativeShowInRecentMap.has(r.id)) {
        return authoritativeShowInRecentMap.get(r.id) === true;
      }
      return true;
    });

    const mapped = filteredByAuthoritativeRecent.map((row) => {
      const slim = mapRecentlyAddedDbRowToSlim(row);
      const authVal = applyAuthoritativeShowInRecent(
        row.id,
        slim.showInRecent,
        authoritativeShowInRecentMap,
      );
      if (typeof authVal === "boolean") {
        return { ...slim, showInRecent: authVal };
      }
      return slim;
    });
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
    emitCacheDiagnostic({
      domain: "home_recently_added",
      event: "neon_query_error",
      error: err instanceof Error ? err.message : String(err),
    });
    console.warn(
      "[home-recently-added] Falha segura ao consultar Animes Recém-Adicionados no PostgreSQL:",
      err instanceof Error ? err.message : err,
    );
    return {
      status: "error",
      items: [],
      total: 0,
      errorCode: "DB_QUERY_ERROR",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function executeGetHomeRecentlyAdded(options?: {
  sqlOverride?: Sql;
  redisOverride?: RedisEvalClient | null;
  bypassCache?: boolean;
  episodeSqlOverride?: Sql;
  scheduleWrite?: (promise: Promise<unknown>, operation?: string) => void;
}): Promise<HomeRecentlyAddedResult> {
  const applyAuthoritativeFilterToResult = async (
    res: HomeRecentlyAddedResult,
  ): Promise<HomeRecentlyAddedResult> => {
    if (res.status !== "success" || res.items.length === 0) return res;
    if (!options?.episodeSqlOverride && !isEpisodeDatabaseConfigured()) return res;
    try {
      const epSql = options?.episodeSqlOverride ?? (await getEpisodeSql());
      const authMap = await getAnimesShowInRecentMapFromEpisodeDb(
        epSql,
        res.items.map((item) => item.id),
      );
      if (authMap.size === 0) return res;
      const filtered = res.items
        .filter((item) => (authMap.has(item.id) ? authMap.get(item.id) === true : true))
        .map((item) => {
          const authVal = applyAuthoritativeShowInRecent(
            item.id,
            item.showInRecent,
            authMap,
          );
          return typeof authVal === "boolean" ? { ...item, showInRecent: authVal } : item;
        });
      return {
        status: filtered.length > 0 ? "success" : "empty",
        items: filtered,
        total: filtered.length,
      };
    } catch (epErr) {
      console.warn(
        "[home-recently-added] Falha ao aplicar show_in_recent do novo Neon sobre resultado Turso:",
        epErr instanceof Error ? epErr.message : String(epErr),
      );
      return res;
    }
  };

  const activeSource: CatalogReadSource = options?.sqlOverride
    ? "neon"
    : getConfiguredCatalogReadSource();

  if (options?.bypassCache) {
    if (activeSource === "turso") {
      const dbStart = performance.now();
      try {
        const { getTursoHomeRecentlyAdded } = await import(
          "@/lib/turso-catalog-read.server"
        );
        const res = await getTursoHomeRecentlyAdded({ bypassCache: true });
        emitCacheDiagnostic({
          domain: "home_recently_added",
          event: res.status === "error" ? "turso_query_error" : "turso_query",
          count: res.total,
          durationMs: performance.now() - dbStart,
          ...(res.status === "error" && res.error ? { error: res.error } : {}),
        });
        if (res.status === "error" && res.errorCode === "SCHEMA_NOT_READY") {
          logTursoSchemaFallbackWarning("home_recently_added", res.error);
          return queryHomeRecentlyAddedFromDb(
            options.sqlOverride,
            undefined,
            options.redisOverride,
            options.episodeSqlOverride,
          );
        }
        return applyAuthoritativeFilterToResult(res);
      } catch (tursoErr: unknown) {
        emitCacheDiagnostic({
          domain: "home_recently_added",
          event: "turso_query_error",
          durationMs: performance.now() - dbStart,
          error: tursoErr instanceof Error ? tursoErr.message : String(tursoErr),
        });
        if (isTursoSchemaNotReadyError(tursoErr)) {
          logTursoSchemaFallbackWarning("home_recently_added", tursoErr);
          return queryHomeRecentlyAddedFromDb(
            options.sqlOverride,
            undefined,
            options.redisOverride,
            options.episodeSqlOverride,
          );
        }
        throw tursoErr;
      }
    }
    return queryHomeRecentlyAddedFromDb(
      options.sqlOverride,
      undefined,
      options.redisOverride,
      options.episodeSqlOverride,
    );
  }

  const now = Date.now();
  const currentVisEpoch = getSharedPublicVisibilityEpoch();
  const cachedEntry = cachedHomeRecentlyAddedResultBySource.get(activeSource);
  if (
    cachedEntry &&
    cachedEntry.visEpoch === currentVisEpoch &&
    now - cachedEntry.timestamp < HOME_RECENTLY_ADDED_CACHE_TTL_MS
  ) {
    if (!options?.sqlOverride) {
      try {
        const redisRead = await getRedisHomeRecentlyAddedWithFence(
          options?.redisOverride,
          activeSource,
        );
        if (redisRead.status === "hit" && redisRead.data) {
          emitCacheDiagnostic({
            domain: "home_recently_added",
            event: "l1_hit",
          });
          return cachedEntry.data;
        }
        if (redisRead.status === "miss") {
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
      if (redisRead.status === "hit" && redisRead.data) {
        const visCtx = await resolveSafePublicVisibilityContext(
          options?.sqlOverride,
          options?.redisOverride,
          activeSource,
        );
        const visEpochAfterRead = getSharedPublicVisibilityEpoch();
        const filtered = applyPublicVisibilityFilter(redisRead.data.items, visCtx);
        const normalizedHit: HomeRecentlyAddedResult =
          filtered.length === redisRead.data.items.length
            ? redisRead.data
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
        status: resolveRedisReadDiagnosticStatus(redisRead),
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
        const dbStart = performance.now();
        try {
          const { getTursoHomeRecentlyAdded } = await import(
            "@/lib/turso-catalog-read.server"
          );
          result = await getTursoHomeRecentlyAdded({ visCtx });
          emitCacheDiagnostic({
            domain: "home_recently_added",
            event: result.status === "error" ? "turso_query_error" : "turso_query",
            count: result.total,
            durationMs: performance.now() - dbStart,
            ...(result.status === "error" && result.error ? { error: result.error } : {}),
          });
          if (result.status === "error" && result.errorCode === "SCHEMA_NOT_READY") {
            usedTursoSchemaFallback = true;
            logTursoSchemaFallbackWarning("home_recently_added", result.error);
            result = await queryHomeRecentlyAddedFromDb(
              options?.sqlOverride,
              visCtx,
              options?.redisOverride,
            );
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
            result = await queryHomeRecentlyAddedFromDb(
              options?.sqlOverride,
              visCtx,
              options?.redisOverride,
            );
          } else {
            throw tursoErr;
          }
        }
      } else {
        result = await queryHomeRecentlyAddedFromDb(
          options?.sqlOverride,
          visCtx,
          options?.redisOverride,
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
          timestamp: Date.now(),
        });
        if (redisRead.fence) {
          const cachePayload: HomeRecentlyAddedCachePayload = {
            status: result.status === "success" ? "success" : "empty",
            items: result.items,
            total: result.total,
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

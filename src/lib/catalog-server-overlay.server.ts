import { RequestScopedPromiseCache } from "@/lib/request-scoped-promise-cache.server";
import { getHikariAdminSql, isHikariAdminDatabaseEnabled } from "@/lib/hikari-admin-db.server";
import type { Sql } from "@/lib/db";
import { getEpisodeSql, isEpisodeDatabaseConfigured } from "@/lib/episode-db";
import {
  applyAuthoritativeEpisodeOverlay,
  getAnimeShowInRecentFromEpisodeDb,
  getAnimesShowInRecentMapFromEpisodeDb,
  getEpisodesMetadataForAnimeFromEpisodeDb,
} from "@/lib/episode-persistence.server";
import {
  emitCacheDiagnostic,
  getRedisCatalogIndexWithFence,
  resolveRedisReadDiagnosticStatus,
  setRedisCatalogIndexWithFence,
  invalidateRedisCatalogIndex,
  getRedisCatalogSearchWithFence,
  setRedisCatalogSearchWithFence,
  invalidateRedisCatalogSearch,
  normalizeCatalogSearchQuery,
  scheduleRedisBackgroundWrite,
  type ConventionalRedisReadResult,
  type RedisEvalClient,
  type RedisInvalidationResult,
} from "@/lib/redis";
import { getAliasesForCanonicalFromVisibility } from "@/lib/public-visibility-server";
import {
  isCustomImageUrl,
  normalizeAnimeRecentBadges,
  normalizeEpisodeAudio,
  normalizeImageUrl,
  type Anime,
  type HomeCatalog,
  type Season,
  type SlimAnime,
} from "@/lib/types";
import { stripCatalogImageVersion } from "@/lib/image-utils";
import {
  currentAnimeSeason,
  matchesAnimeSeasonYear,
  type OfficialAnimeSeason,
} from "@/lib/utils";
import {
  countDistinctTitlesWithEpisode,
  selectHomeSectionItems,
  sortByHasEpisodeFirst,
} from "@/lib/anime-search-ranking";
import {
  findCanonicalCatalogAnime,
  inferIsDubbedFromTitles,
  resolveAnimeCandidateIdsFromDb,
  resolveAnimeRelatedEntitiesFromDb,
  getAllAliasIdsForCanonical,
  extractIdentityFromSnapshot,
  parsePositiveIntId,
  rowIsDubbed,
} from "@/lib/anime-identity";
import { isDubbedAnimeRecord } from "@/lib/episode-id";
import {
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  filterPublicAnimes,
  getSharedPublicVisibilityEpoch,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
  normalizeCountryOfOrigin,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import {
  filterServerPublicAnimes,
  getServerPublicVisibilityContext,
} from "@/lib/public-visibility-server";
import { resolveDuplicateOfInheritance } from "@/lib/duplicate-metadata-inheritance";
import type { Client } from "@libsql/client/web";
import {
  getConfiguredCatalogReadSource,
  getConfiguredTursoSearchMode,
  isTursoSchemaNotReadyError,
  logTursoSchemaFallbackWarning,
  resolveTursoConnectionProfile,
  type CatalogReadSource,
  type TursoConnectionProfile,
  type TursoSearchMode,
} from "@/lib/turso-catalog-config";

export interface DbCatalogAnimeRow {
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
  trailerId: string | null;
  hidden: boolean;
  showInRecent?: boolean;
  show_in_recent?: boolean | number | string | null;
  score: number | null;
  updatedAt: string | Date | null;
  countryOfOrigin?: string | null;
  duplicateOfId?: string | null;
  country_of_origin?: string | null;
  duplicate_of_id?: string | null;
  hasEpisode?: boolean;
  hasDubbedEpisode?: boolean;
  is_dubbed?: boolean;
}

export function parseOptionalBoolean(val: unknown): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (val === 1 || val === "1") return true;
  if (val === 0 || val === "0") return false;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (normalized === "true" || normalized === "t") return true;
    if (normalized === "false" || normalized === "f") return false;
  }
  return undefined;
}

export function toTimestampMs(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

function isDubbedCatalogRow(row: {
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
}): boolean {
  return /\b(dub|dublado|dublada)\b/i.test(
    `${row.title ?? ""} ${row.titleRomaji ?? ""} ${row.titleEnglish ?? ""} ${row.titleNative ?? ""}`,
  );
}

export interface CatalogIndex {
  byId: Map<string, DbCatalogAnimeRow>;
  byAnilistId: Map<number, DbCatalogAnimeRow>;
  byMalId: Map<number, DbCatalogAnimeRow>;
  byKitsuId: Map<number, DbCatalogAnimeRow>;
}


let cachedCatalogIndex: {
  data: CatalogIndex;
  timestamp: number;
  visEpoch: number;
  source: CatalogReadSource;
  gens: string[] | null;
  redisCachedAt: number | null;
} | null = null;
const catalogIndexInFlightBySource = new RequestScopedPromiseCache<CatalogIndex | null>();
let catalogIndexCacheEpoch = 0;
const CATALOG_INDEX_TTL_MS = 3 * 60 * 1000; // 3 minutos

function catalogIndexGensMatch(
  a: string[] | null | undefined,
  b: string[] | null | undefined,
): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return false;
  }
  return a.every((gen, idx) => gen === b[idx]);
}

function isValidCatalogIndexRedisPayload(
  rows: unknown,
): rows is DbCatalogAnimeRow[] {
  return (
    Array.isArray(rows) &&
    rows.length > 0 &&
    rows.every(
      (r) =>
        Boolean(r) &&
        typeof r === "object" &&
        typeof (r as DbCatalogAnimeRow).hasEpisode === "boolean" &&
        "countryOfOrigin" in (r as Record<string, unknown>),
    )
  );
}

function buildCatalogIndexFromRows(rows: DbCatalogAnimeRow[]): CatalogIndex {
  const byId = new Map<string, DbCatalogAnimeRow>();
  const byAnilistId = new Map<number, DbCatalogAnimeRow>();
  const byMalId = new Map<number, DbCatalogAnimeRow>();
  const byKitsuId = new Map<number, DbCatalogAnimeRow>();

  for (const row of rows) {
    if (row.hidden) {
      continue;
    }
    if (!byId.has(row.id)) {
      byId.set(row.id, row);
    }

    if (isDubbedCatalogRow(row)) {
      continue;
    }

    if (typeof row.anilistId === "number" && row.anilistId > 0 && !byAnilistId.has(row.anilistId)) {
      byAnilistId.set(row.anilistId, row);
    }
    if (typeof row.malId === "number" && row.malId > 0 && !byMalId.has(row.malId)) {
      byMalId.set(row.malId, row);
    }
    if (typeof row.kitsuId === "number" && row.kitsuId > 0 && !byKitsuId.has(row.kitsuId)) {
      byKitsuId.set(row.kitsuId, row);
    }
  }

  return { byId, byAnilistId, byMalId, byKitsuId };
}

export function invalidateCatalogIndex(options?: {
  sourceScope?: CatalogReadSource;
}): void {
  const activeSource = options?.sourceScope ?? getConfiguredCatalogReadSource();
  catalogIndexCacheEpoch += 1;
  if (!options?.sourceScope || cachedCatalogIndex?.source === options.sourceScope) {
    cachedCatalogIndex = null;
  }
  if (options?.sourceScope) {
    catalogIndexInFlightBySource.delete(options.sourceScope);
  } else {
    catalogIndexInFlightBySource.clear();
  }
  void invalidateRedisCatalogIndex(undefined, activeSource).catch(() => {});
  if (!options?.sourceScope || getConfiguredCatalogReadSource() === options.sourceScope) {
    invalidateLocalCatalogSearchCache();
  }
}

export async function invalidateCatalogIndexAsync(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: CatalogReadSource,
): Promise<RedisInvalidationResult> {
  const activeSource = sourceScope ?? getConfiguredCatalogReadSource();
  catalogIndexCacheEpoch += 1;
  if (!sourceScope || cachedCatalogIndex?.source === sourceScope) {
    cachedCatalogIndex = null;
  }
  if (sourceScope) {
    catalogIndexInFlightBySource.delete(sourceScope);
  } else {
    catalogIndexInFlightBySource.clear();
  }
  if (!sourceScope || getConfiguredCatalogReadSource() === sourceScope) {
    invalidateLocalCatalogSearchCache();
  }
  return invalidateRedisCatalogIndex(redisOverride, activeSource);
}

export async function loadCatalogIndex(options?: {
  redisOverride?: RedisEvalClient | null;
  sourceOverride?: CatalogReadSource;
  sqlOverride?: Sql;
}): Promise<CatalogIndex | null> {
  const sqlOverride = options?.sqlOverride;
  const activeSource = sqlOverride
    ? "neon"
    : options?.sourceOverride ?? getConfiguredCatalogReadSource();
  const now = Date.now();
  const currentVisEpoch = getSharedPublicVisibilityEpoch();
  const redisOverride = options?.redisOverride;
  const l1Snapshot = !sqlOverride &&
    cachedCatalogIndex &&
    cachedCatalogIndex.source === activeSource &&
    cachedCatalogIndex.visEpoch === currentVisEpoch &&
    now - cachedCatalogIndex.timestamp < CATALOG_INDEX_TTL_MS
      ? cachedCatalogIndex
      : null;
  if (!sqlOverride && activeSource === "neon" && l1Snapshot) {
    emitCacheDiagnostic({
      domain: "catalog_index",
      event: "l1_hit",
      count: l1Snapshot.data.byId.size,
    });
    return l1Snapshot.data;
  }
  const l1RequestEpoch = catalogIndexCacheEpoch;
  const l1VisEpoch = currentVisEpoch;
  let prefetchedRedisMiss: Extract<
    ConventionalRedisReadResult<DbCatalogAnimeRow[]>,
    { status: "miss" }
  > | null = null;

  if (!sqlOverride && l1Snapshot) {
    const l1StartMs = performance.now();
    try {
      const redisRead = await getRedisCatalogIndexWithFence({
        redisOverride,
        sourceScope: activeSource,
      });
      const localEpochValid =
        l1RequestEpoch === catalogIndexCacheEpoch &&
        l1VisEpoch === getSharedPublicVisibilityEpoch();

      if (localEpochValid) {
        if (
          redisRead.status === "hit" &&
          isValidCatalogIndexRedisPayload(redisRead.data)
        ) {
          const sameGen = catalogIndexGensMatch(l1Snapshot.gens, redisRead.gens);
          const sameEnvelope =
            l1Snapshot.redisCachedAt !== null
              ? l1Snapshot.redisCachedAt === redisRead.cachedAt
              : redisRead.cachedAt <= l1Snapshot.timestamp;

          if (sameGen && sameEnvelope) {
            if (l1Snapshot.redisCachedAt === null && cachedCatalogIndex === l1Snapshot) {
              l1Snapshot.redisCachedAt = redisRead.cachedAt;
            }
            emitCacheDiagnostic({
              domain: "catalog_index",
              event: "l1_hit",
              count: l1Snapshot.data.byId.size,
            });
            return l1Snapshot.data;
          }

          const refreshedIndex = buildCatalogIndexFromRows(redisRead.data);
          if (
            l1RequestEpoch === catalogIndexCacheEpoch &&
            l1VisEpoch === getSharedPublicVisibilityEpoch()
          ) {
            cachedCatalogIndex = {
              data: refreshedIndex,
              timestamp: Date.now(),
              visEpoch: l1VisEpoch,
              source: activeSource,
              gens: [...redisRead.gens],
              redisCachedAt: redisRead.cachedAt,
            };
          }
          emitCacheDiagnostic({
            domain: "catalog_index",
            event: "l2_hit",
            count: refreshedIndex.byId.size,
            durationMs: performance.now() - l1StartMs,
          });
          return refreshedIndex;
        }
        if (redisRead.status === "hit") {
          if (cachedCatalogIndex === l1Snapshot) {
            cachedCatalogIndex = null;
          }
        } else if (redisRead.status === "miss") {
          if (cachedCatalogIndex === l1Snapshot) {
            cachedCatalogIndex = null;
          }
          prefetchedRedisMiss = redisRead;
        } else {
          emitCacheDiagnostic({
            domain: "catalog_index",
            event: "l1_hit",
            count: l1Snapshot.data.byId.size,
          });
          return l1Snapshot.data;
        }
      }
    } catch {
      if (
        l1RequestEpoch === catalogIndexCacheEpoch &&
        l1VisEpoch === getSharedPublicVisibilityEpoch()
      ) {
        emitCacheDiagnostic({
          domain: "catalog_index",
          event: "l1_hit",
          count: l1Snapshot.data.byId.size,
        });
        return l1Snapshot.data;
      }
    }
  }

  const existingFlight = sqlOverride
    ? undefined
    : catalogIndexInFlightBySource.get(activeSource);
  if (existingFlight) {
    return existingFlight;
  }

  const requestEpoch = catalogIndexCacheEpoch;
  const visEpochBeforeRead = getSharedPublicVisibilityEpoch();
  let flightRef: Promise<CatalogIndex | null> | null = null;

  const currentFlight = (async (): Promise<CatalogIndex | null> => {
    const startMs = performance.now();
    try {
      const redisRead = sqlOverride || activeSource === "neon"
        ? null
        : prefetchedRedisMiss ??
          (await getRedisCatalogIndexWithFence({
            redisOverride,
            sourceScope: activeSource,
          }));
      if (
        redisRead?.status === "hit" &&
        isValidCatalogIndexRedisPayload(redisRead.data)
      ) {
        const index = buildCatalogIndexFromRows(redisRead.data);
        if (
          requestEpoch === catalogIndexCacheEpoch &&
          visEpochBeforeRead === getSharedPublicVisibilityEpoch()
        ) {
          cachedCatalogIndex = {
            data: index,
            timestamp: Date.now(),
            visEpoch: visEpochBeforeRead,
            source: activeSource,
            gens: [...redisRead.gens],
            redisCachedAt: redisRead.cachedAt,
          };
        }
        emitCacheDiagnostic({
          domain: "catalog_index",
          event: "l2_hit",
          count: index.byId.size,
          durationMs: performance.now() - startMs,
        });
        return index;
      }

      if (redisRead) {
        emitCacheDiagnostic({
          domain: "catalog_index",
          event: "miss",
          status: resolveRedisReadDiagnosticStatus(redisRead),
        });
      }

      const dbStart = performance.now();
      let rows: DbCatalogAnimeRow[];
      let usedTursoSchemaFallback = false;

      const queryNeonCatalogIndexRows = async () => {
        if (!sqlOverride && !isHikariAdminDatabaseEnabled()) {
          return [];
        }
        const sql = sqlOverride ?? (await getHikariAdminSql());
        const buildCatalogIndexQuery = (
          includeOriginCols: boolean,
          includeShowInRecent: boolean,
        ) => `SELECT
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
             a."trailerId",
             a."hidden",
             ${
               includeShowInRecent
                 ? `a."show_in_recent" AS "showInRecent",`
                 : `NULL::boolean AS "showInRecent",`
             }
             a."score",
             a."updatedAt",
             ${
               includeOriginCols
                 ? `a."country_of_origin" AS "countryOfOrigin",
             a."duplicate_of_id" AS "duplicateOfId",`
                 : `NULL::text AS "countryOfOrigin",
             NULL::text AS "duplicateOfId",`
             }
              false AS "hasEpisode",
              false AS "hasDubbedEpisode"
            FROM "catalog_anime" a
            WHERE a."archived_at" IS NULL
            ORDER BY a."updatedAt" DESC;`;

        try {
          return await sql.query<DbCatalogAnimeRow>(buildCatalogIndexQuery(true, true));
        } catch (err: unknown) {
          if ((err as { code?: string } | null)?.code === "42703") {
            const msg = err instanceof Error ? err.message.toLowerCase() : "";
            try {
              return await sql.query<DbCatalogAnimeRow>(
                msg.includes("show_in_recent")
                  ? buildCatalogIndexQuery(true, false)
                  : buildCatalogIndexQuery(false, true),
              );
            } catch (err2: unknown) {
              if ((err2 as { code?: string } | null)?.code === "42703") {
                return await sql.query<DbCatalogAnimeRow>(
                  buildCatalogIndexQuery(false, false),
                );
              }
              throw err2;
            }
          }
          throw err;
        }
      };

      if (activeSource === "turso") {
        try {
          const { loadTursoCatalogIndexRows } = await import(
            "@/lib/turso-catalog-read.server"
          );
          rows = await loadTursoCatalogIndexRows();
        } catch (tursoErr) {
          if (!isTursoSchemaNotReadyError(tursoErr)) {
            throw tursoErr;
          }
          usedTursoSchemaFallback = true;
          logTursoSchemaFallbackWarning("catalog_index", tursoErr);
          rows = await queryNeonCatalogIndexRows();
        }
      } else {
        rows = await queryNeonCatalogIndexRows();
        // Disparar Shadow Read não bloqueante (fire-and-forget) se habilitado
        if (!sqlOverride) void (async () => {
          try {
            const { isTursoCatalogShadowReadEnabled, runTursoShadowReadComparison } = await import(
              "@/lib/turso-shadow.server"
            );
            if (isTursoCatalogShadowReadEnabled()) {
              const { loadTursoCatalogIndexRows } = await import(
                "@/lib/turso-catalog-read.server"
              );
              await runTursoShadowReadComparison({
                entity: "catalog_index",
                neonReader: async () => rows,
                tursoReader: async () => loadTursoCatalogIndexRows(),
              });
            }
          } catch (shadowErr) {
            console.warn("[turso-shadow] catalog_index error ignored:", shadowErr);
          }
        })();
      }

      // O índice público deve continuar disponível mesmo sem o banco Turso
      // opcional de flags de episódios. As flags já vêm como false na consulta
      // Neon; não bloquear a listagem de animes por uma leitura secundária.
      emitCacheDiagnostic({
        domain: "catalog_index",
        event:
          activeSource === "turso" && !usedTursoSchemaFallback
            ? "turso_query"
            : "neon_query",
        count: Array.isArray(rows) ? rows.length : 0,
        durationMs: performance.now() - dbStart,
      });

      if (!rows || rows.length === 0) {
        return null;
      }

      if (isEpisodeDatabaseConfigured()) {
        const epSql = await getEpisodeSql();
        const authMap = await getAnimesShowInRecentMapFromEpisodeDb(
          epSql,
          rows.map((r) => r.id),
        );
        rows = rows.map((r) => {
          const next = { ...r };
          if (authMap.has(r.id)) {
            const authVal = authMap.get(r.id) as boolean;
            next.showInRecent = authVal;
            next.show_in_recent = authVal;
          } else {
            delete next.showInRecent;
            delete next.show_in_recent;
          }
          return next;
        });
      }

      if (!sqlOverride && !usedTursoSchemaFallback && redisRead?.status === "miss" && redisRead.gens) {
        scheduleRedisBackgroundWrite(
          setRedisCatalogIndexWithFence(rows, redisRead.gens, {
            redisOverride,
            sourceScope: activeSource,
          }),
          "setRedisCatalogIndexWithFence",
        );
      }

      const index = buildCatalogIndexFromRows(rows);
      if (
        !sqlOverride &&
        !usedTursoSchemaFallback &&
        requestEpoch === catalogIndexCacheEpoch &&
        visEpochBeforeRead === getSharedPublicVisibilityEpoch()
      ) {
        cachedCatalogIndex = {
          data: index,
          timestamp: Date.now(),
          visEpoch: visEpochBeforeRead,
          source: activeSource,
          gens: redisRead?.status === "miss" ? [...redisRead.gens] : null,
          redisCachedAt: null,
        };
      }
      emitCacheDiagnostic({
        domain: "catalog_index",
        event: "rebuild",
        count: index.byId.size,
        durationMs: performance.now() - startMs,
      });
      return index;
    } catch (err) {
      emitCacheDiagnostic({
        domain: "catalog_index",
        event: activeSource === "turso" ? "turso_query_error" : "neon_query_error",
        error: err instanceof Error ? err.message : String(err),
      });
      if (activeSource === "turso") {
        throw err;
      }
      if (sqlOverride) {
        throw err;
      }
      console.warn("[catalog-server-overlay] Falha ao consultar catalog_anime:", err);
      return !sqlOverride && cachedCatalogIndex &&
        cachedCatalogIndex.source === activeSource &&
        cachedCatalogIndex.visEpoch === getSharedPublicVisibilityEpoch()
        ? cachedCatalogIndex.data
        : null;
    } finally {
      if (!sqlOverride && catalogIndexInFlightBySource.get(activeSource) === flightRef) {
        catalogIndexInFlightBySource.delete(activeSource);
      }
    }
  })();

  flightRef = currentFlight;
  if (!sqlOverride) {
    catalogIndexInFlightBySource.set(activeSource, currentFlight);
  }
  return currentFlight;
}

function findMatchingRow(
  index: CatalogIndex,
  item: Pick<SlimAnime, "id" | "anilistId" | "malId" | "kitsuId">,
  requestedId?: string,
): DbCatalogAnimeRow | undefined {
  if (requestedId) {
    const byReq = index.byId.get(requestedId);
    if (byReq) return byReq;
    if (requestedId.startsWith("anilist-")) {
      const strippedReq = requestedId.slice(8).trim();
      if (strippedReq) {
        const byStripped = index.byId.get(strippedReq);
        if (byStripped) return byStripped;
        const aniNum = Number(strippedReq);
        if (Number.isFinite(aniNum) && aniNum > 0) {
          const byAni = index.byAnilistId.get(aniNum);
          if (byAni) return byAni;
        }
      }
    }
  }

  const direct = index.byId.get(item.id);
  if (direct) return direct;

  if (typeof item.anilistId === "number" && item.anilistId > 0) {
    const byAni = index.byAnilistId.get(item.anilistId);
    if (byAni) return byAni;
  }

  if (/^\d+$/.test(item.id)) {
    const numId = Number(item.id);
    if (numId > 0) {
      const byNumAni = index.byAnilistId.get(numId);
      if (byNumAni) return byNumAni;
    }
  }

  if (item.id.startsWith("anilist-")) {
    const aniNum = Number(item.id.slice(8));
    if (Number.isFinite(aniNum) && aniNum > 0) {
      const byAni = index.byAnilistId.get(aniNum);
      if (byAni) return byAni;
    }
  }

  if (typeof item.malId === "number" && item.malId > 0) {
    const byMal = index.byMalId.get(item.malId);
    if (byMal) return byMal;
  }

  if (item.id.startsWith("mal-")) {
    const malNum = Number(item.id.slice(4));
    if (Number.isFinite(malNum) && malNum > 0) {
      const byMal = index.byMalId.get(malNum);
      if (byMal) return byMal;
    }
  }

  if (typeof item.kitsuId === "number" && item.kitsuId > 0) {
    const byKitsu = index.byKitsuId.get(item.kitsuId);
    if (byKitsu) return byKitsu;
  }

  if (item.id.startsWith("kitsu-")) {
    const kitsuNum = Number(item.id.slice(6));
    if (Number.isFinite(kitsuNum) && kitsuNum > 0) {
      const byKitsu = index.byKitsuId.get(kitsuNum);
      if (byKitsu) return byKitsu;
    }
  }

  return undefined;
}

export async function resolveCatalogDetailAliasesForId(
  requestedId: string,
  options?: {
    visCtx?: VisibilityIndexContext;
    catalogIndex?: CatalogIndex | null;
    skipCatalogIndex?: boolean;
    redisOverride?: RedisEvalClient | null;
  },
): Promise<string[]> {
  const cleanId = requestedId?.trim();
  if (!cleanId) return [];

  const lookupCleanId = cleanId.startsWith("anilist-")
    ? cleanId.slice(8).trim() || cleanId
    : cleanId;
  const activeSource = getConfiguredCatalogReadSource();
  const aliases = new Set<string>([cleanId]);
  if (lookupCleanId !== cleanId) {
    aliases.add(lookupCleanId);
  }

  const addMatchAliases = (
    match: Pick<DbCatalogAnimeRow, "id" | "anilistId" | "malId" | "kitsuId">,
    visCtx: VisibilityIndexContext,
  ) => {
    if (match.id?.trim()) {
      aliases.add(match.id.trim());
      for (const visAlias of getAliasesForCanonicalFromVisibility(visCtx, match.id)) {
        if (visAlias) aliases.add(visAlias);
      }
    }
    if (typeof match.anilistId === "number" && match.anilistId > 0) {
      aliases.add(String(match.anilistId));
      aliases.add(`anilist-${match.anilistId}`);
    }
    if (typeof match.malId === "number" && match.malId > 0) {
      aliases.add(`mal-${match.malId}`);
    }
    if (typeof match.kitsuId === "number" && match.kitsuId > 0) {
      aliases.add(`kitsu-${match.kitsuId}`);
    }
  };

  try {
    const [visCtx, index] = await Promise.all([
      options?.visCtx
        ? Promise.resolve(options.visCtx)
        : activeSource === "turso"
          ? getServerPublicVisibilityContext(undefined, {
              redisOverride: options?.redisOverride,
              sourceOverride: activeSource,
            })
          : getServerPublicVisibilityContext(undefined, {
              redisOverride: options?.redisOverride,
            }).catch(() => EMPTY_PUBLIC_VISIBILITY_CONTEXT),
      options?.skipCatalogIndex
        ? Promise.resolve(null)
        : options?.catalogIndex !== undefined
          ? Promise.resolve(options.catalogIndex)
          : activeSource === "turso"
            ? loadCatalogIndex({
                redisOverride: options?.redisOverride,
                sourceOverride: activeSource,
              })
            : loadCatalogIndex({ redisOverride: options?.redisOverride }).catch(
                () => null,
              ),
    ]);

    const mappedCanonical =
      visCtx.aliasToCanonicalId?.get(cleanId) ??
      visCtx.aliasToCanonicalId?.get(lookupCleanId);
    if (mappedCanonical) {
      aliases.add(mappedCanonical);
    }

    const candidateCanonical = mappedCanonical || lookupCleanId;
    for (const visAlias of getAliasesForCanonicalFromVisibility(visCtx, candidateCanonical)) {
      if (visAlias) aliases.add(visAlias);
    }

    if (index) {
      const match =
        findMatchingRow(index, { id: candidateCanonical }, candidateCanonical) ||
        findMatchingRow(index, { id: lookupCleanId }, lookupCleanId) ||
        findMatchingRow(index, { id: cleanId }, cleanId);
      if (match) {
        addMatchAliases(match, visCtx);
        return Array.from(aliases);
      }
      // Se índice A1.1 e índice de catálogo estão aquecidos e completos, evita query redundante ao banco
      if (index.byId.size > 0) {
        return Array.from(aliases);
      }
    }

    let candidateInfo: {
      canonicalId: string;
      candidateIds: string[];
      row: DbCatalogAnimeRow | { id: string; anilistId: number | null; malId: number | null; kitsuId: number | null } | null;
    };
    if (activeSource === "turso") {
      try {
        const { resolveTursoAnimeCandidateIds } = await import(
          "@/lib/turso-catalog-read.server"
        );
        const tursoInfo = await resolveTursoAnimeCandidateIds(lookupCleanId);
        candidateInfo = {
          canonicalId: tursoInfo.canonicalId,
          candidateIds: tursoInfo.candidateIds,
          row: null,
        };
      } catch (tursoErr) {
        if (!isTursoSchemaNotReadyError(tursoErr)) {
          throw tursoErr;
        }
        logTursoSchemaFallbackWarning("catalog_detail_aliases", tursoErr);
        if (!isCoreCatalogDatabaseConfigured()) {
          candidateInfo = {
            canonicalId: lookupCleanId,
            candidateIds: [lookupCleanId],
            row: null,
          };
        } else {
          const sql = await getCoreCatalogSql();
          candidateInfo = await resolveAnimeCandidateIdsFromDb(sql, lookupCleanId, { includeUserSnapshotFallback: false });
        }
      }
    } else if (!isCoreCatalogDatabaseConfigured()) {
      candidateInfo = {
        canonicalId: lookupCleanId,
        candidateIds: [lookupCleanId],
        row: null,
      };
    } else {
      const sql = await getCoreCatalogSql();
      candidateInfo = await resolveAnimeCandidateIdsFromDb(sql, lookupCleanId, { includeUserSnapshotFallback: false });
      if (!candidateInfo.row) {
        const refIds = extractOverlayExternalIds(lookupCleanId, null);
        if (
          refIds.strippedRequestedId !== refIds.cleanRequestedId ||
          refIds.requestedMalId !== null ||
          refIds.requestedKitsuId !== null
        ) {
          const extFallback = await findCanonicalCatalogAnime(sql, {
            id: refIds.strippedRequestedId || lookupCleanId,
            anilistId: refIds.requestedAnilistId,
            malId: refIds.requestedMalId,
            kitsuId: refIds.requestedKitsuId,
            isDubbed: refIds.expectedDubbed,
          });
          if (extFallback.canonicalId && extFallback.row) {
            const safeIds = new Set<string>([
              cleanId,
              lookupCleanId,
              extFallback.canonicalId,
              ...extFallback.aliasIds,
            ]);
            if (!rowIsDubbed(extFallback.row)) {
              if (extFallback.row.anilistId) {
                safeIds.add(String(extFallback.row.anilistId));
                safeIds.add(`anilist-${extFallback.row.anilistId}`);
              }
              if (extFallback.row.malId) safeIds.add(`mal-${extFallback.row.malId}`);
              if (extFallback.row.kitsuId) safeIds.add(`kitsu-${extFallback.row.kitsuId}`);
            }
            candidateInfo = {
              canonicalId: extFallback.canonicalId,
              candidateIds: Array.from(safeIds),
              row: extFallback.row,
            };
          }
        }
      }
    }

    if (candidateInfo.row) {
      const row = candidateInfo.row;
      const bareMalStr =
        row.malId && row.malId !== row.anilistId && String(row.malId) !== row.id
          ? String(row.malId)
          : null;
      const bareKitsuStr =
        row.kitsuId && row.kitsuId !== row.anilistId && String(row.kitsuId) !== row.id
          ? String(row.kitsuId)
          : null;
      for (const c of candidateInfo.candidateIds) {
        if (!c) continue;
        if (c === bareMalStr || c === bareKitsuStr) continue;
        aliases.add(c);
      }
      addMatchAliases(row, visCtx);
    } else {
      for (const c of candidateInfo.candidateIds) {
        if (c) aliases.add(c);
      }
    }

    if (index) {
      const targetId = candidateInfo.canonicalId || lookupCleanId;
      const match =
        findMatchingRow(index, { id: targetId }, lookupCleanId) ||
        findMatchingRow(index, { id: targetId }, cleanId);
      if (match) {
        addMatchAliases(match, visCtx);
      }
    }
  } catch (err) {
    if (activeSource === "turso") {
      throw err;
    }
    // Fail-open apenas em Neon: retorna ao menos o próprio ID solicitado
  }

  return Array.from(aliases);
}

export function resolveCatalogRowIsDubbed(row: DbCatalogAnimeRow): boolean {
  if (!row.hasEpisode) {
    return false;
  }
  if (typeof row.hasDubbedEpisode === "boolean") {
    return row.hasDubbedEpisode;
  }
  if (typeof row.is_dubbed === "boolean") {
    return row.is_dubbed;
  }
  return rowIsDubbed(row);
}

export function mergeRowIntoSlim(item: SlimAnime, row: DbCatalogAnimeRow): SlimAnime {
  const cleanCover = row.cover !== undefined && row.cover !== null ? stripCatalogImageVersion(row.cover) : item.cover;
  const cleanBanner = row.banner !== undefined && row.banner !== null ? stripCatalogImageVersion(row.banner) : item.banner;
  const updatedAtMs = toTimestampMs(row.updatedAt);
  const isStubTitle =
    !row.title ||
    row.title.trim() === row.id ||
    (typeof row.anilistId === "number" && row.title.trim() === String(row.anilistId));

  const nextRomaji =
    row.titleRomaji !== undefined && row.titleRomaji !== null
      ? row.titleRomaji.trim()
      : !isStubTitle && row.title
        ? row.title.trim()
        : item.titles.romaji;
  const nextEnglish =
    row.titleEnglish !== undefined && row.titleEnglish !== null
      ? row.titleEnglish.trim()
      : item.titles.english;
  const nextNative =
    row.titleNative !== undefined && row.titleNative !== null
      ? row.titleNative.trim()
      : item.titles.native;

  const hasGenres = Array.isArray(row.genres);
  const hasEpisode = Boolean(row.hasEpisode);

  const resolvedOrigin =
    row.countryOfOrigin !== undefined || row.country_of_origin !== undefined
      ? normalizeCountryOfOrigin(row.countryOfOrigin ?? row.country_of_origin)
      : item.countryOfOrigin;
  const resolvedDuplicateOfId =
    row.duplicateOfId !== undefined || row.duplicate_of_id !== undefined
      ? (row.duplicateOfId ?? row.duplicate_of_id ?? null)
      : item.duplicateOfId;
  const resolvedShowInRecent =
    parseOptionalBoolean(row.showInRecent ?? row.show_in_recent) ??
    (typeof item.showInRecent === "boolean" ? item.showInRecent : undefined);

  return {
    ...item,
    cover: cleanCover,
    banner: cleanBanner,
    titles: {
      romaji: nextRomaji,
      english: nextEnglish,
      native: nextNative,
    },
    synopsis: row.synopsis !== undefined && row.synopsis !== null ? row.synopsis.trim() : item.synopsis,
    genres: hasGenres ? (row.genres as string[]) : item.genres,
    format: row.format !== undefined && row.format !== null ? row.format.trim() : item.format,
    status: row.status !== undefined && row.status !== null ? row.status.trim() : item.status,
    episodesCount: row.episodesCount !== undefined ? row.episodesCount : item.episodesCount,
    season: row.season !== undefined && row.season !== null ? row.season.trim() : item.season,
    year: row.year !== undefined ? row.year : item.year,
    trailerId: row.trailerId !== undefined && row.trailerId !== null ? row.trailerId.trim() : item.trailerId,
    score: row.score !== undefined ? row.score : item.score,
    countryOfOrigin: resolvedOrigin,
    duplicateOfId: resolvedDuplicateOfId,
    ...(typeof resolvedShowInRecent === "boolean"
      ? { showInRecent: resolvedShowInRecent }
      : {}),
    catalogUpdatedAt: updatedAtMs || item.catalogUpdatedAt,
    serverCatalogId: row.id,
    hasEpisode,
    isDubbed: resolveCatalogRowIsDubbed(row),
  };
}

export function dbCatalogRowToSlim(row: DbCatalogAnimeRow): SlimAnime {
  const isStubTitle =
    !row.title ||
    row.title.trim() === row.id ||
    (typeof row.anilistId === "number" && row.title.trim() === String(row.anilistId));
  const romaji =
    row.titleRomaji?.trim() ||
    (!isStubTitle ? row.title.trim() : "") ||
    row.titleEnglish?.trim() ||
    row.titleNative?.trim() ||
    "";
  const resolvedShowInRecent = parseOptionalBoolean(
    row.showInRecent ?? row.show_in_recent,
  );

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
    format: row.format?.trim() || "TV",
    status: row.status?.trim() || "FINISHED",
    episodesCount: row.episodesCount ?? null,
    season: row.season?.trim() || null,
    year: row.year ?? null,
    genres: Array.isArray(row.genres) ? row.genres.filter(Boolean) : [],
    score: row.score ?? null,
    trailerId: row.trailerId?.trim() || null,
    countryOfOrigin: normalizeCountryOfOrigin(
      row.countryOfOrigin ?? row.country_of_origin,
    ),
    duplicateOfId: row.duplicateOfId ?? row.duplicate_of_id ?? null,
    ...(typeof resolvedShowInRecent === "boolean"
      ? { showInRecent: resolvedShowInRecent }
      : {}),
    catalogUpdatedAt: toTimestampMs(row.updatedAt) || undefined,
    serverCatalogId: row.id,
    hasEpisode: Boolean(row.hasEpisode),
    isDubbed: resolveCatalogRowIsDubbed(row),
    source: "local",
  };
}

export function mergeCurrentSeasonDbItems(
  items: SlimAnime[],
  seasonCode: OfficialAnimeSeason | string | null | undefined,
  seasonYear: number,
  options?: {
    index?: CatalogIndex | null;
    visCtx?: VisibilityIndexContext | null;
    includeBlocked?: boolean;
  },
): SlimAnime[] {
  const isDubbedSeasonItem = (item: SlimAnime): boolean =>
    isDubbedAnimeRecord({
      id: item.id,
      titleRomaji: item.titles?.romaji,
      titleEnglish: item.titles?.english,
      titleNative: item.titles?.native,
      duplicateOfId: item.duplicateOfId,
    });

  const scoped = items.filter(
    (item) =>
      matchesAnimeSeasonYear(item, seasonCode, seasonYear) &&
      !isDubbedSeasonItem(item),
  );
  const index = options?.index;
  if (!index || index.byId.size === 0 || !seasonCode) {
    return scoped;
  }

  const seenIds = new Set<string>();
  const seenAnilistIds = new Set<number>();
  const seenMalIds = new Set<number>();
  const seenKitsuIds = new Set<number>();

  for (const item of scoped) {
    if (item.id) seenIds.add(item.id);
    if (item.serverCatalogId) seenIds.add(item.serverCatalogId);
    if (typeof item.anilistId === "number" && item.anilistId > 0) {
      seenAnilistIds.add(item.anilistId);
    }
    if (typeof item.malId === "number" && item.malId > 0) {
      seenMalIds.add(item.malId);
    }
    if (typeof item.kitsuId === "number" && item.kitsuId > 0) {
      seenKitsuIds.add(item.kitsuId);
    }
  }

  const rawExtras: SlimAnime[] = [];
  for (const row of index.byId.values()) {
    if (row.hidden) continue;
    if (!matchesAnimeSeasonYear(row, seasonCode, seasonYear)) continue;
    if (isDubbedAnimeRecord(row)) continue;
    if (seenIds.has(row.id)) continue;

    if (typeof row.anilistId === "number" && row.anilistId > 0 && seenAnilistIds.has(row.anilistId)) {
      continue;
    }
    if (typeof row.malId === "number" && row.malId > 0 && seenMalIds.has(row.malId)) {
      continue;
    }
    if (typeof row.kitsuId === "number" && row.kitsuId > 0 && seenKitsuIds.has(row.kitsuId)) {
      continue;
    }

    const slim = dbCatalogRowToSlim(row);
    if (!matchesAnimeSeasonYear(slim, seasonCode, seasonYear)) continue;

    seenIds.add(row.id);
    if (typeof slim.anilistId === "number" && slim.anilistId > 0) {
      seenAnilistIds.add(slim.anilistId);
    }
    if (typeof slim.malId === "number" && slim.malId > 0) {
      seenMalIds.add(slim.malId);
    }
    if (typeof slim.kitsuId === "number" && slim.kitsuId > 0) {
      seenKitsuIds.add(slim.kitsuId);
    }
    rawExtras.push(slim);
  }

  const filteredExtras = (
    options?.includeBlocked || !options?.visCtx
      ? rawExtras
      : filterPublicAnimes(rawExtras, options.visCtx)
  ).sort(
    (a, b) => (b.catalogUpdatedAt ?? 0) - (a.catalogUpdatedAt ?? 0),
  );

  return [...scoped, ...filteredExtras];
}

export async function appendCurrentSeasonDbItems(
  items: SlimAnime[],
  seasonCode: OfficialAnimeSeason | string | null | undefined,
  seasonYear: number,
  options?: {
    includeBlocked?: boolean;
    visCtx?: VisibilityIndexContext;
    catalogIndex?: CatalogIndex | null;
    redisOverride?: RedisEvalClient | null;
  },
): Promise<SlimAnime[]> {
  const includeBlocked = Boolean(options?.includeBlocked);
  const [index, visCtx] = await Promise.all([
    options?.catalogIndex !== undefined
      ? Promise.resolve(options.catalogIndex)
      : loadCatalogIndex({ redisOverride: options?.redisOverride }),
    includeBlocked
      ? Promise.resolve(null)
      : options?.visCtx
        ? Promise.resolve(options.visCtx)
        : getServerPublicVisibilityContext(undefined, {
            redisOverride: options?.redisOverride,
          }),
  ]);
  return mergeCurrentSeasonDbItems(items, seasonCode, seasonYear, {
    index,
    visCtx,
    includeBlocked,
  });
}

export async function applyDbCatalogOverlayToSlimList(
  items: SlimAnime[],
  options?: {
    includeBlocked?: boolean;
    includeUnmatched?: boolean;
    excludeMatched?: boolean;
    visCtx?: VisibilityIndexContext;
    catalogIndex?: CatalogIndex | null;
    redisOverride?: RedisEvalClient | null;
    sqlOverride?: Sql;
  },
): Promise<SlimAnime[]> {
  if (!Array.isArray(items) || items.length === 0) {
    return items;
  }
  const includeBlocked = Boolean(options?.includeBlocked);
  const includeUnmatched = Boolean(options?.includeUnmatched);
  const excludeMatched = Boolean(options?.excludeMatched);
  const [index, visCtx] = await Promise.all([
    options?.catalogIndex !== undefined
      ? Promise.resolve(options.catalogIndex)
      : loadCatalogIndex(
          options?.sqlOverride
            ? { sqlOverride: options.sqlOverride, sourceOverride: "neon" }
            : { redisOverride: options?.redisOverride },
        ),
    includeBlocked
      ? Promise.resolve(null)
      : options?.visCtx
        ? Promise.resolve(options.visCtx)
        : getServerPublicVisibilityContext(undefined, {
            redisOverride: options?.redisOverride,
          }),
  ]);
  // Por padrão, o catálogo local continua sendo uma allowlist.
  // Fluxos explicitamente integrados ao Kitsu Global podem manter resultados
  // externos não cadastrados, sempre respeitando o contexto de visibilidade.
  if (!index) {
    if (excludeMatched) return [];
    if (includeBlocked) {
      return items.map((item) => ({
        ...item,
        hasEpisode: false,
        isDubbed: false,
      }));
    }
    // Sem o índice do Admin não é possível provar que um título é novo.
    // Kitsu Global falha fechado para nunca exibir animes já cadastrados.
    return excludeMatched ? [] : includeUnmatched ? filterPublicAnimes(items, visCtx) : [];
  }

  const next = items.flatMap((item) => {
    const match = findMatchingRow(index, item);
    if (match) {
      return excludeMatched ? [] : [mergeRowIntoSlim(item, match)];
    }
    return includeUnmatched ? [item] : [];
  });

  return visCtx ? filterPublicAnimes(next, visCtx) : next;
}

export async function applyDbCatalogOverlayToHome(
  catalog: HomeCatalog,
  options?: {
    includeUnmatched?: boolean;
    excludeMatched?: boolean;
    visCtx?: VisibilityIndexContext;
    catalogIndex?: CatalogIndex | null;
    redisOverride?: RedisEvalClient | null;
  },
): Promise<HomeCatalog> {
  const [index, visCtx] = await Promise.all([
    options?.catalogIndex !== undefined
      ? Promise.resolve(options.catalogIndex)
      : loadCatalogIndex({ redisOverride: options?.redisOverride }),
    options?.visCtx
      ? Promise.resolve(options.visCtx)
      : getServerPublicVisibilityContext(undefined, {
          redisOverride: options?.redisOverride,
        }),
  ]);

  const includeUnmatched = Boolean(options?.includeUnmatched);
  const excludeMatched = Boolean(options?.excludeMatched);
  const enrichList = (
    list: SlimAnime[],
    excludeRegistered = excludeMatched,
  ): SlimAnime[] => {
    if (!index) {
      // Sem índice autoritativo, não exibir listas Kitsu que podem conter
      // títulos já cadastrados no HIKARI ADMIN.
      return excludeRegistered ? [] : includeUnmatched ? filterPublicAnimes(list, visCtx) : [];
    }
    return filterPublicAnimes(
      list.flatMap((item) => {
        const match = findMatchingRow(index, item);
        if (match) {
          return excludeRegistered ? [] : [mergeRowIntoSlim(item, match)];
        }
        return includeUnmatched ? [item] : [];
      }),
      visCtx,
    );
  };

  // A agenda é local do Hikari; não é uma lista importada do Kitsu.
  const todaySchedule = enrichList(catalog.todaySchedule, false);
  const trending = enrichList(catalog.trending);
  const popular = enrichList(catalog.popular);
  const top = enrichList(catalog.top);
  const resolvedSeasonCode = catalog.seasonCode ?? currentAnimeSeason().season;
  const season = mergeCurrentSeasonDbItems(
    enrichList(catalog.season, false),
    resolvedSeasonCode,
    catalog.seasonYear,
    { index, visCtx },
  );
  const releases = enrichList(catalog.releases);

  const primaryEmAlta =
    trending.some((item) => item.hasEpisode === true) ||
    !popular.some((item) => item.hasEpisode === true)
      ? trending
      : popular;

  const homeWithEpisodeCount = countDistinctTitlesWithEpisode([
    todaySchedule,
    primaryEmAlta,
    season,
  ]);

  return {
    ...catalog,
    todaySchedule: sortByHasEpisodeFirst(todaySchedule),
    trending: selectHomeSectionItems(trending, homeWithEpisodeCount),
    popular: selectHomeSectionItems(popular, homeWithEpisodeCount),
    top: selectHomeSectionItems(top, homeWithEpisodeCount),
    season: season.slice(0, 18),
    releases: selectHomeSectionItems(releases, homeWithEpisodeCount),
  };
}

export async function resolveAdminLocalAnimeCandidateFromCore(
  coreSql: Sql,
  localAnimeId: string,
): Promise<Awaited<ReturnType<typeof resolveAnimeCandidateIdsFromDb>> | null> {
  if (!localAnimeId.startsWith("local-")) return null;

  try {
    // O Admin permanece como fonte de escrita. Esta consulta é somente leitura:
    // usa a identidade externa publicada para localizar o registro correspondente no CORE,
    // sem copiar nem modificar dados entre bancos.
    const adminSql = await getHikariAdminSql();
    const adminRows = await adminSql.query<{
      id: string;
      title: string;
      titleRomaji: string | null;
      titleEnglish: string | null;
      titleNative: string | null;
      anilistId: number | null;
      malId: number | null;
      kitsuId: number | null;
      format: string | null;
      year: number | null;
      hidden: boolean;
      duplicate_of_id: string | null;
    }>(
      `SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative",
              "anilistId", "malId", "kitsuId", "format", "year",
              "hidden", "duplicate_of_id"
       FROM "catalog_anime"
       WHERE "id" = $1 AND "archived_at" IS NULL
       LIMIT 1;`,
      [localAnimeId],
    );
    const adminAnime = adminRows[0];
    if (!adminAnime || adminAnime.hidden) return null;

    const hasExternalIdentity = Boolean(
      adminAnime.anilistId || adminAnime.malId || adminAnime.kitsuId,
    );
    if (!hasExternalIdentity) return null;

    const identity = {
      id: localAnimeId,
      title: adminAnime.title,
      titleRomaji: adminAnime.titleRomaji,
      titleEnglish: adminAnime.titleEnglish,
      titleNative: adminAnime.titleNative,
      anilistId: adminAnime.anilistId,
      malId: adminAnime.malId,
      kitsuId: adminAnime.kitsuId,
      format: adminAnime.format,
      year: adminAnime.year,
      duplicateOfId: adminAnime.duplicate_of_id,
      isDubbed: inferIsDubbedFromTitles({
        id: localAnimeId,
        title: adminAnime.title,
        titleRomaji: adminAnime.titleRomaji,
        titleEnglish: adminAnime.titleEnglish,
        titleNative: adminAnime.titleNative,
        duplicateOfId: adminAnime.duplicate_of_id,
      }),
    };

    const preferredIds = [
      adminAnime.anilistId ? `anilist-${adminAnime.anilistId}` : null,
      adminAnime.malId ? `mal-${adminAnime.malId}` : null,
      adminAnime.kitsuId ? `kitsu-${adminAnime.kitsuId}` : null,
    ].filter((value): value is string => Boolean(value));

    for (const preferredId of preferredIds) {
      const match = await findCanonicalCatalogAnime(
        coreSql,
        { ...identity, id: preferredId },
        { includeUserSnapshotFallback: false },
      );
      if (!match.canonicalId || !match.row || match.ambiguous) continue;

      return {
        canonicalId: match.canonicalId,
        candidateIds: Array.from(
          new Set([
            localAnimeId,
            match.canonicalId,
            ...match.aliasIds,
            ...preferredIds,
          ]),
        ),
        resolvedFromAliasId: localAnimeId,
        row: match.row,
      };
    }
  } catch (error) {
    console.warn(
      "[catalog-overlay] Não foi possível resolver ID local pelo PostgreSQL Admin:",
      error instanceof Error ? error.message : error,
    );
  }

  return null;
}

async function buildLocalAnimeFromDb(
  animeId: string,
  options?: {
    includeBlocked?: boolean;
    visCtx?: VisibilityIndexContext;
    redisOverride?: RedisEvalClient | null;
    visitedDuplicateIds?: Set<string>;
    resolveExternalSource?: ((externalId: string) => Promise<Anime | null>) | null;
    sqlOverride?: Sql;
  },
): Promise<Anime | null> {
  const trimmedRequestedId = animeId?.trim();
  if (!trimmedRequestedId) return null;
  if (options?.visitedDuplicateIds?.has(trimmedRequestedId)) {
    return null;
  }

  const activeSource = options?.sqlOverride
    ? "neon"
    : getConfiguredCatalogReadSource();
  let usedTursoSchemaFallback = false;
  if (activeSource === "turso") {
    try {
      const visCtx = options?.includeBlocked
        ? undefined
        : options?.visCtx ??
          (await getServerPublicVisibilityContext(undefined, {
            redisOverride: options?.redisOverride,
            sourceOverride: activeSource,
          }));
      const { buildTursoLocalAnimeById } = await import(
        "@/lib/turso-catalog-read.server"
      );
      const tursoAnime = await buildTursoLocalAnimeById(animeId, {
        includeBlocked: options?.includeBlocked,
        ...(visCtx ? { visCtx } : {}),
        ...(options?.visitedDuplicateIds
          ? { visitedDuplicateIds: options.visitedDuplicateIds }
          : {}),
        ...(options?.resolveExternalSource !== undefined
          ? { resolveExternalSource: options.resolveExternalSource }
          : {}),
      });
      // Turso pode estar sem um registro publicado recentemente ou sem o alias local.
      // Nesse caso, continua para o fallback PostgreSQL CORE + identidade do Admin.
      if (tursoAnime) return tursoAnime;
    } catch (tursoErr) {
      if (!isTursoSchemaNotReadyError(tursoErr)) {
        throw tursoErr;
      }
      usedTursoSchemaFallback = true;
      logTursoSchemaFallbackWarning("anime_detail", tursoErr);
    }
  }

  try {
    const includeBlocked = Boolean(options?.includeBlocked);
    const visCtx = includeBlocked
      ? null
      : options?.visCtx ??
        (await getServerPublicVisibilityContext(undefined, {
          redisOverride: options?.redisOverride,
        }).catch(() => EMPTY_PUBLIC_VISIBILITY_CONTEXT));

    if (visCtx && isPubliclyBlockedId(animeId, visCtx)) {
      return null;
    }

    if (!options?.sqlOverride && !isCoreCatalogDatabaseConfigured()) {
      return null;
    }
    const sql = options?.sqlOverride ?? (await getCoreCatalogSql());
    let candidateLookup = await resolveAnimeCandidateIdsFromDb(sql, animeId, { includeUserSnapshotFallback: false });
    if (!candidateLookup.row && animeId.startsWith("local-")) {
      const adminIdentityMatch = await resolveAdminLocalAnimeCandidateFromCore(
        sql,
        animeId,
      );
      if (adminIdentityMatch) {
        candidateLookup = adminIdentityMatch;
      }
    }
    if (!candidateLookup.row) {
      const refIds = extractOverlayExternalIds(animeId, null);
      if (
        refIds.strippedRequestedId !== refIds.cleanRequestedId ||
        refIds.requestedMalId !== null ||
        refIds.requestedKitsuId !== null
      ) {
        const extFallback = await findCanonicalCatalogAnime(
          sql,
          {
            id: refIds.strippedRequestedId || animeId,
            anilistId: refIds.requestedAnilistId,
            malId: refIds.requestedMalId,
            kitsuId: refIds.requestedKitsuId,
            isDubbed: refIds.expectedDubbed,
          },
          { includeUserSnapshotFallback: !options?.sqlOverride },
        );
        if (extFallback.canonicalId && extFallback.row) {
          const fallbackIds = new Set<string>([
            animeId,
            extFallback.canonicalId,
            ...extFallback.aliasIds,
          ]);
          if (!rowIsDubbed(extFallback.row)) {
            if (extFallback.row.anilistId) fallbackIds.add(String(extFallback.row.anilistId));
            if (extFallback.row.malId) fallbackIds.add(String(extFallback.row.malId));
            if (extFallback.row.kitsuId) fallbackIds.add(String(extFallback.row.kitsuId));
          }
          candidateLookup = {
            canonicalId: extFallback.canonicalId,
            candidateIds: Array.from(fallbackIds),
            resolvedFromAliasId:
              extFallback.canonicalId !== animeId ? animeId : undefined,
            row: extFallback.row,
          };
        }
      }
    }
    let resolvedCanonicalId = candidateLookup.canonicalId || animeId;
    let resolvedFromAliasId = candidateLookup.resolvedFromAliasId;
    let knownAliasIds = candidateLookup.candidateIds;

    let row = candidateLookup.row as DbCatalogAnimeRow | null;
    if (!row || row.score === undefined || row.genres === undefined) {
      const targetRowId = row?.id || resolvedCanonicalId;
      const buildRowQuery = (
        includeOriginCols: boolean,
        includeShowInRecent: boolean,
      ) => `SELECT
           "id", "title", "anilistId", "malId", "kitsuId",
           "titleRomaji", "titleEnglish", "titleNative",
           "cover", "banner", "synopsis", "format", "status",
           "episodesCount", "year", "season", "genres", "trailerId",
           "hidden", ${includeShowInRecent ? `"show_in_recent" AS "showInRecent",` : `NULL::boolean AS "showInRecent",`} "score",
           ${
             includeOriginCols
               ? `"country_of_origin" AS "countryOfOrigin", "duplicate_of_id" AS "duplicateOfId",`
               : `NULL::text AS "countryOfOrigin", NULL::text AS "duplicateOfId",`
           }
           "updatedAt"
         FROM "catalog_anime"
         WHERE "id" = $1 AND "archived_at" IS NULL
         LIMIT 1;`;
      let rows: DbCatalogAnimeRow[];
      try {
        rows = await sql.query<DbCatalogAnimeRow>(buildRowQuery(true, true), [targetRowId]);
      } catch (err: unknown) {
        if ((err as { code?: string } | null)?.code === "42703") {
          const msg = err instanceof Error ? err.message.toLowerCase() : "";
          try {
            rows = await sql.query<DbCatalogAnimeRow>(
              msg.includes("show_in_recent")
                ? buildRowQuery(true, false)
                : buildRowQuery(false, true),
              [targetRowId],
            );
          } catch (err2: unknown) {
            if ((err2 as { code?: string } | null)?.code === "42703") {
              rows = await sql.query<DbCatalogAnimeRow>(
                buildRowQuery(false, false),
                [targetRowId],
              );
            } else {
              throw err2;
            }
          }
        } else {
          throw err;
        }
      }
      row = rows[0] ?? row;
    }

    if (row && isEpisodeDatabaseConfigured()) {
      const epSql = await getEpisodeSql();
      const authShowInRecent = await getAnimeShowInRecentFromEpisodeDb(epSql, row.id);
      const nextRow: DbCatalogAnimeRow = { ...row };
      if (typeof authShowInRecent === "boolean") {
        nextRow.showInRecent = authShowInRecent;
        nextRow.show_in_recent = authShowInRecent;
      } else {
        delete nextRow.showInRecent;
        delete nextRow.show_in_recent;
      }
      row = nextRow;
    }

    if (!row && !options?.sqlOverride) {
      try {
        const snapRows = await sql.query<{ animeSnapshot: unknown }>(
          `SELECT "animeSnapshot" FROM (
             SELECT "animeSnapshot", "updatedAt" AS ts FROM "user_anime_tracking" WHERE "animeId" = $1 AND "animeSnapshot" IS NOT NULL
             UNION ALL
             SELECT "animeSnapshot", "addedAt" AS ts FROM "user_custom_list_item" WHERE "animeId" = $1 AND "animeSnapshot" IS NOT NULL
             UNION ALL
             SELECT "animeSnapshot", "createdAt" AS ts FROM "user_favorite" WHERE "targetType" = 'anime' AND "animeId" = $1 AND "animeSnapshot" IS NOT NULL
           ) refs
           ORDER BY ts DESC
           LIMIT 1`,
          [animeId],
        );
        const snapRaw = snapRows[0]?.animeSnapshot;
        if (snapRaw) {
          const identityInput = extractIdentityFromSnapshot(snapRaw, animeId);
          const canonicalLookup = await findCanonicalCatalogAnime(sql, identityInput);
          if (canonicalLookup.row) {
            row = canonicalLookup.row as DbCatalogAnimeRow;
            resolvedCanonicalId = canonicalLookup.canonicalId || canonicalLookup.row.id;
            resolvedFromAliasId = animeId;
            const extraAliases = await getAllAliasIdsForCanonical(sql, resolvedCanonicalId);
            knownAliasIds = Array.from(new Set([...knownAliasIds, resolvedCanonicalId, animeId, ...extraAliases]));
          }
        }
      } catch {
        // Ignora falhas de recuperação de snapshot
      }
    }

    if (!row) return null;

    if (!includeBlocked && row.hidden) {
      return null;
    }

    if (
      visCtx &&
      isPubliclyBlockedAnime(
        {
          id: row.id,
          resolvedFromAliasId: resolvedFromAliasId ?? animeId,
          resolvedAliasIds: knownAliasIds,
          anilistId: row.anilistId,
          malId: row.malId,
          kitsuId: row.kitsuId,
          countryOfOrigin: row.countryOfOrigin ?? row.country_of_origin,
          duplicateOfId: row.duplicateOfId ?? row.duplicate_of_id,
        },
        visCtx,
      )
    ) {
      return null;
    }

    // Episódios Turso são opcionais: uma falha nessa leitura não pode
    // impedir a abertura dos detalhes do anime carregados pelo Neon CORE.
    const episodeData = await (async () => {
      if (options?.sqlOverride) {
        // Quando o detalhe foi resolvido pelo PostgreSQL Admin, temporadas e
        // episódios também devem vir do Admin. Não consultar Turso/CORE nesse fluxo.
        const [adminSeasons, adminEpisodes] = await Promise.all([
          options.sqlOverride.query<{
            number: number;
            title: string | null;
          }>(
            `SELECT "number", "title"
             FROM "catalog_season"
             WHERE "animeId" = $1
             ORDER BY "number" ASC;`,
            [row.id],
          ),
          options.sqlOverride.query<{
            id: string;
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
            hikariPlayerEpisodeId: string | null;
            audio: string | null;
            published: boolean;
            publishedAt: Date | string | null;
            createdAt: Date | string | null;
            badgeLancamento: boolean;
            badgeNovo: boolean;
            badgeFinal: boolean;
          }>(
            `SELECT
               "id", "seasonNumber", "number", "title", "thumbnail",
               "duration", "synopsis", "videoUrl", "videoUrl2", "videoUrl3",
               "videoUrl4", "videoUrl5",
               "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
               "audio", "published", "publishedAt", "createdAt",
               "badge_lancamento" AS "badgeLancamento",
               "badge_novo" AS "badgeNovo",
               "badge_final" AS "badgeFinal"
             FROM "catalog_episode"
             WHERE "animeId" = $1 AND "published" = TRUE
             ORDER BY "seasonNumber" ASC, "number" ASC, "createdAt" ASC;`,
            [row.id],
          ),
        ]);
        return {
          seasons: adminSeasons,
          episodes: adminEpisodes.map((episode) => ({
            ...episode,
            hasValidDubSource:
              episode.audio === "dub" &&
              Boolean(
                episode.videoUrl ||
                  episode.videoUrl2 ||
                  episode.videoUrl3 ||
                  episode.videoUrl4 ||
                  episode.videoUrl5,
              ),
          })),
        };
      }

      try {
        const { getTursoPublishedEpisodesByCanonicalAnimeId } = await import(
          "@/lib/turso-catalog-read.server"
        );
        return await getTursoPublishedEpisodesByCanonicalAnimeId(row.id);
      } catch (episodeErr) {
        console.warn(
          "[catalog-server-overlay] Falha opcional ao carregar episódios Turso:",
          episodeErr,
        );
        return { seasons: [], episodes: [] };
      }
    })();
    const seasonRows = episodeData.seasons;
    const episodeRows = episodeData.episodes;

    const seasonMap = new Map<number, Season>();
    for (const s of seasonRows) {
      seasonMap.set(s.number, {
        id: `s-${row.id}-${s.number}`,
        number: s.number,
        title: s.title?.trim() || `Temporada ${s.number}`,
        episodes: [],
      });
    }

    const resolvedEpisodeRows = episodeRows;
    for (const ep of resolvedEpisodeRows) {
      let targetSeason = seasonMap.get(ep.seasonNumber);
      if (!targetSeason) {
        targetSeason = {
          id: `s-${row.id}-${ep.seasonNumber}`,
          number: ep.seasonNumber,
          title: `Temporada ${ep.seasonNumber}`,
          episodes: [],
        };
        seasonMap.set(ep.seasonNumber, targetSeason);
      }
      const normalizedPublishedAt =
        ep.publishedAt instanceof Date
          ? ep.publishedAt.toISOString()
          : ep.publishedAt ?? null;
      const normalizedCreatedAt =
        ep.createdAt instanceof Date
          ? ep.createdAt.toISOString()
          : ep.createdAt ?? null;
      targetSeason.episodes.push({
        id: ep.id,
        number: ep.number,
        title: ep.title?.trim() || `Episódio ${ep.number}`,
        thumbnail: ep.thumbnail || undefined,
        duration: ep.duration || undefined,
        synopsis: ep.synopsis || undefined,
        videoUrl: ep.videoUrl || undefined,
        videoUrl2: ep.videoUrl2 || undefined,
        videoUrl3: ep.videoUrl3 || undefined,
        videoUrl4: ep.videoUrl4 || undefined,
        videoUrl5: ep.videoUrl5 || undefined,
        hikariPlayerEpisodeId: ep.hikariPlayerEpisodeId?.trim() || undefined,
        audio: normalizeEpisodeAudio(ep.audio) ?? undefined,
        ...(ep.hasValidDubSource ? { hasValidDubSource: true } : {}),
        published: ep.published,
        publishedAt: ep.published ? normalizedPublishedAt : null,
        createdAt: normalizedCreatedAt,
        recentBadges: normalizeAnimeRecentBadges({
          lancamento: ep.badgeLancamento,
          novo: ep.badgeNovo,
          final: ep.badgeFinal,
        }),
        aired: ep.publishedAt
          ? new Date(ep.publishedAt).toLocaleDateString("pt-BR")
          : undefined,
      });
    }

    const seasons = Array.from(seasonMap.values()).sort((a, b) => a.number - b.number);
    const updatedAtMs = toTimestampMs(row.updatedAt);

    const toNumericEntityId = (rawId: string): number => {
      const direct = parsePositiveIntId(rawId);
      if (direct !== null) return direct;
      const tailMatch = /(\d+)$/.exec(rawId);
      if (tailMatch) {
        const tailNum = parsePositiveIntId(tailMatch[1]);
        if (tailNum !== null) return tailNum;
      }
      let hash = 0;
      for (let i = 0; i < rawId.length; i += 1) {
        hash = ((hash * 31) + rawId.charCodeAt(i)) | 0;
      }
      return Math.abs(hash) || 1;
    };

    const relatedEntities = await resolveAnimeRelatedEntitiesFromDb(sql, row.id, {
      includeArchived: Boolean(options?.includeBlocked),
      isDubbed: rowIsDubbed(row),
    }).catch(() => null);

    const studiosList = relatedEntities
      ? relatedEntities.studios.map((s) => s.name)
      : [];
    const producersList = relatedEntities
      ? relatedEntities.companies
          .filter((c) => c.role === "producer" || c.role === "distributor")
          .map((c) => c.name)
      : [];
    const licensorsList = relatedEntities
      ? relatedEntities.companies
          .filter((c) => c.role === "licensor")
          .map((c) => c.name)
      : [];
    const charactersList = relatedEntities
      ? relatedEntities.characters.map((c) => ({
          id: toNumericEntityId(c.characterId),
          name: {
            full: c.name,
            ...(c.nativeName ? { native: c.nativeName } : {}),
          },
          ...(c.imageUrl ? { image: c.imageUrl } : {}),
          role:
            c.role === "main"
              ? "MAIN"
              : c.role === "background"
                ? "BACKGROUND"
                : "SUPPORTING",
          voiceActors: c.voiceActors.map((va) => ({
            id: toNumericEntityId(va.personId),
            name: {
              full: va.name,
              ...(va.nativeName ? { native: va.nativeName } : {}),
            },
            ...(va.imageUrl ? { image: va.imageUrl } : {}),
            language: va.language,
          })),
        }))
      : [];
    const staffList = relatedEntities
      ? relatedEntities.staff.map((sf) => ({
          id: toNumericEntityId(sf.personId),
          name: sf.name,
          role: sf.role,
          ...(sf.imageUrl ? { image: sf.imageUrl } : {}),
        }))
      : [];

    const cleanLocalCover = stripCatalogImageVersion(row.cover);
    const cleanLocalBanner = stripCatalogImageVersion(row.banner);

    const rawAnimeResult: Anime = {
      id: row.id,
      anilistId: row.anilistId ?? undefined,
      malId: row.malId ?? undefined,
      kitsuId: row.kitsuId ?? undefined,
      titles: {
        romaji: row.titleRomaji?.trim() || row.title?.trim() || "",
        english: row.titleEnglish?.trim() || "",
        native: row.titleNative?.trim() || "",
      },
      cover: cleanLocalCover,
      banner: cleanLocalBanner,
      synopsis: row.synopsis?.trim() || "",
      score: row.score ?? null,
      genres: Array.isArray(row.genres) ? row.genres : [],
      format: row.format?.trim() || "",
      status: row.status?.trim() || "",
      episodesCount: row.episodesCount ?? null,
      season: row.season?.trim() || null,
      year: row.year ?? null,
      trailerId: row.trailerId?.trim() || null,
      countryOfOrigin: normalizeCountryOfOrigin(
        row.countryOfOrigin ?? row.country_of_origin,
      ),
      duplicateOfId: row.duplicateOfId ?? row.duplicate_of_id ?? null,
      source: "local",
      studios: studiosList,
      ...(producersList.length > 0 ? { producers: producersList } : {}),
      ...(licensorsList.length > 0 ? { licensors: licensorsList } : {}),
      streamingEpisodes: [],
      seasons: seasons.length > 0 ? seasons : [{ id: `s-${row.id}-1`, number: 1, title: "Temporada 1", episodes: [] }],
      recommendations: [],
      characters: charactersList,
      staff: staffList,
      catalogUpdatedAt: updatedAtMs || undefined,
      serverCatalogId: row.id,
      resolvedFromAliasId: resolvedFromAliasId ?? (animeId !== row.id ? animeId : undefined),
      resolvedAliasIds: knownAliasIds,
      hasEpisode: episodeRows.length > 0,
      ...(includeBlocked ? { hidden: Boolean(row.hidden) } : {}),
      ...(() => {
        const parsedShowInRecent = parseOptionalBoolean(
          row.showInRecent ?? row.show_in_recent,
        );
        return typeof parsedShowInRecent === "boolean"
          ? { showInRecent: parsedShowInRecent }
          : {};
      })(),
      ...(cleanLocalBanner
        ? {
            resolvedMobileBanner: {
              url: cleanLocalBanner,
              isAlternative: false,
              source: "admin",
              initialObjectPosition: "50% 24%",
            },
          }
        : {}),
    };

    const resolvedAnime = rawAnimeResult.duplicateOfId?.trim()
      ? await resolveDuplicateOfInheritance(rawAnimeResult, {
          visitedDuplicateIds: options?.visitedDuplicateIds,
          readLocalById: (dupId, nextVisited) =>
            buildLocalAnimeFromDb(dupId, {
              includeBlocked: options?.includeBlocked,
              visCtx: options?.visCtx,
              redisOverride: options?.redisOverride,
              visitedDuplicateIds: nextVisited,
              resolveExternalSource: options?.resolveExternalSource,
              sqlOverride: options?.sqlOverride,
            }),
          resolveExternalById:
            options?.resolveExternalSource !== undefined
              ? options.resolveExternalSource
              : async (externalId) => {
                  const { executeFetchAnimeDetail } = await import("@/lib/api");
                  return await executeFetchAnimeDetail(externalId, {
                    allowBlocked: Boolean(options?.includeBlocked),
                    redisOverride: options?.redisOverride,
                    skipLocalDbFallback: true,
                    ...(options?.sqlOverride
                      ? { catalogSqlOverride: options.sqlOverride }
                      : {}),
                  });
                },
        })
      : rawAnimeResult;

    const animeResult: Anime = {
      ...resolvedAnime,
      format: resolvedAnime.format?.trim() || "TV",
      status: resolvedAnime.status?.trim() || "FINISHED",
    };

    // Disparar Shadow Read não bloqueante (fire-and-forget) se habilitado e não for fallback Turso ativo
    if (activeSource !== "turso") {
      void (async () => {
        try {
          const { isTursoCatalogShadowReadEnabled, runTursoShadowReadComparison } = await import(
            "@/lib/turso-shadow.server"
          );
          if (isTursoCatalogShadowReadEnabled()) {
            const { buildTursoLocalAnimeById } = await import(
              "@/lib/turso-catalog-read.server"
            );
            await runTursoShadowReadComparison({
              entity: "catalog_anime_details",
              neonReader: async () => animeResult,
              tursoReader: async () =>
                buildTursoLocalAnimeById(animeId, {
                  includeBlocked: options?.includeBlocked,
                  ...(options?.visitedDuplicateIds
                    ? { visitedDuplicateIds: options.visitedDuplicateIds }
                    : {}),
                  ...(options?.resolveExternalSource !== undefined
                    ? { resolveExternalSource: options.resolveExternalSource }
                    : {}),
                }),
            });
          }
        } catch (shadowErr) {
          console.warn("[turso-shadow] catalog_anime_details error ignored:", shadowErr);
        }
      })();
    }

    return animeResult;
  } catch (err) {
    emitCacheDiagnostic({
      domain: "anime_detail",
      event: "neon_query_error",
      error: err instanceof Error ? err.message : String(err),
    });
    if (usedTursoSchemaFallback) {
      throw err;
    }
    if (options?.sqlOverride) {
      throw err;
    }
    console.warn("[catalog-server-overlay] Falha ao montar anime local do banco:", err);
    return null;
  }
}

type OverlayExternalIdRefs = {
  cleanRequestedId: string;
  strippedRequestedId: string;
  requestedAnilistId: number | null;
  requestedMalId: number | null;
  requestedKitsuId: number | null;
  detailAnilistId: number | null;
  detailMalId: number | null;
  detailKitsuId: number | null;
  expectedDubbed: boolean | null;
};

function toNullableOverlayInt(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
  }
  return null;
}

function toNullableOverlayString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toOverlayBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const norm = value.trim().toLowerCase();
    return norm === "1" || norm === "true" || norm === "t";
  }
  return false;
}

function parseOverlayGenres(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return [];
}

function extractOverlayExternalIds(
  requestedId: string,
  detail?: Anime | null,
): OverlayExternalIdRefs {
  const cleanRequestedId = requestedId?.trim() ?? "";
  const strippedRequestedId = cleanRequestedId.startsWith("anilist-")
    ? cleanRequestedId.slice(8).trim()
    : cleanRequestedId;

  const requestedAnilistId = parsePositiveIntId(strippedRequestedId);
  const requestedMalId = cleanRequestedId.startsWith("mal-")
    ? parsePositiveIntId(cleanRequestedId.slice(4))
    : null;
  const requestedKitsuId = cleanRequestedId.startsWith("kitsu-")
    ? parsePositiveIntId(cleanRequestedId.slice(6))
    : null;

  const detailId = detail?.id?.trim() ?? "";
  const strippedDetailId = detailId.startsWith("anilist-")
    ? detailId.slice(8).trim()
    : detailId;
  const detailAnilistId =
    parsePositiveIntId(detail?.anilistId) ?? parsePositiveIntId(strippedDetailId);
  const detailMalId =
    parsePositiveIntId(detail?.malId) ??
    (detailId.startsWith("mal-") ? parsePositiveIntId(detailId.slice(4)) : null);
  const detailKitsuId =
    parsePositiveIntId(detail?.kitsuId) ??
    (detailId.startsWith("kitsu-") ? parsePositiveIntId(detailId.slice(6)) : null);

  const expectedDubbed: boolean | null = detail
    ? Boolean(
        detail.isDubbed ||
          isDubbedAnimeRecord({
            id: detail.serverCatalogId || detail.id || cleanRequestedId,
            titleRomaji: detail.titles?.romaji,
            titleEnglish: detail.titles?.english,
            titleNative: detail.titles?.native,
            duplicateOfId: detail.duplicateOfId,
          }),
      )
    : inferIsDubbedFromTitles({
        id: cleanRequestedId,
        requestedId: cleanRequestedId,
      });

  return {
    cleanRequestedId,
    strippedRequestedId,
    requestedAnilistId,
    requestedMalId,
    requestedKitsuId,
    detailAnilistId,
    detailMalId,
    detailKitsuId,
    expectedDubbed,
  };
}

function isCompatibleOverlayRow(
  row: {
    id: string;
    title?: string | null;
    titleRomaji?: string | null;
    titleEnglish?: string | null;
    titleNative?: string | null;
    duplicate_of_id?: string | null;
    duplicateOfId?: string | null;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
  },
  ref: OverlayExternalIdRefs,
  matchedBy: "id" | "alias" | "external_id",
): boolean {
  if (matchedBy === "id" || matchedBy === "alias") {
    return true;
  }

  if (
    ref.expectedDubbed !== null &&
    rowIsDubbed({
      id: row.id,
      title: row.title ?? "",
      titleRomaji: row.titleRomaji ?? null,
      titleEnglish: row.titleEnglish ?? null,
      titleNative: row.titleNative ?? null,
      duplicate_of_id: row.duplicate_of_id ?? row.duplicateOfId ?? null,
    }) !== ref.expectedDubbed
  ) {
    return false;
  }

  const rowAni = parsePositiveIntId(row.anilistId);
  const rowMal = parsePositiveIntId(row.malId);
  const rowKitsu = parsePositiveIntId(row.kitsuId);

  if (
    ref.requestedAnilistId !== null &&
    rowAni !== null &&
    rowAni !== ref.requestedAnilistId
  ) {
    return false;
  }
  if (
    ref.requestedMalId !== null &&
    rowMal !== null &&
    rowMal !== ref.requestedMalId
  ) {
    return false;
  }
  if (
    ref.requestedKitsuId !== null &&
    rowKitsu !== null &&
    rowKitsu !== ref.requestedKitsuId
  ) {
    return false;
  }

  if (ref.detailAnilistId !== null && rowAni !== null && rowAni !== ref.detailAnilistId) {
    return false;
  }
  if (ref.detailMalId !== null && rowMal !== null && rowMal !== ref.detailMalId) {
    return false;
  }
  if (ref.detailKitsuId !== null && rowKitsu !== null && rowKitsu !== ref.detailKitsuId) {
    return false;
  }

  return true;
}

async function fetchNeonCatalogAnimeRowById(
  sql: Awaited<ReturnType<typeof getSql>>,
  canonicalId: string,
): Promise<DbCatalogAnimeRow | null> {
  const buildSingleRowQuery = (
    includeOriginCols: boolean,
    includeShowInRecent: boolean,
  ) => `SELECT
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
       a."trailerId",
       a."hidden",
       ${
         includeShowInRecent
           ? `a."show_in_recent" AS "showInRecent",`
           : `NULL::boolean AS "showInRecent",`
       }
       a."score",
       a."updatedAt",
       ${
         includeOriginCols
           ? `a."country_of_origin" AS "countryOfOrigin",
       a."duplicate_of_id" AS "duplicateOfId",`
           : `NULL::text AS "countryOfOrigin",
       NULL::text AS "duplicateOfId",`
       }
       false AS "hasEpisode",
        false AS "hasDubbedEpisode"
     FROM "catalog_anime" a
     WHERE a."id" = $1
       AND a."archived_at" IS NULL
     LIMIT 1;`;

  let rows: DbCatalogAnimeRow[];
  try {
    rows = await sql.query<DbCatalogAnimeRow>(buildSingleRowQuery(true, true), [canonicalId]);
  } catch (err: unknown) {
    if ((err as { code?: string } | null)?.code === "42703") {
      const msg = err instanceof Error ? err.message.toLowerCase() : "";
      try {
        rows = await sql.query<DbCatalogAnimeRow>(
          msg.includes("show_in_recent")
            ? buildSingleRowQuery(true, false)
            : buildSingleRowQuery(false, true),
          [canonicalId],
        );
      } catch (err2: unknown) {
        if ((err2 as { code?: string } | null)?.code === "42703") {
          rows = await sql.query<DbCatalogAnimeRow>(
            buildSingleRowQuery(false, false),
            [canonicalId],
          );
        } else {
          throw err2;
        }
      }
    } else {
      throw err;
    }
  }
  const row = rows[0] ?? null;
  if (!row) return null;
  const { getTursoEpisodeFlagsByAnime } = await import(
    "@/lib/turso-catalog-read.server"
  );
  const flags = (await getTursoEpisodeFlagsByAnime([row])).get(row.id);
  return {
    ...row,
    hasEpisode: flags?.hasEpisode ?? false,
    hasDubbedEpisode: flags?.hasDubbedEpisode ?? false,
  };
}

async function resolveNeonRowForDetailOverlay(
  sql: Awaited<ReturnType<typeof getSql>>,
  requestedId: string,
  detail: Anime,
  includeUserSnapshotFallback = true,
): Promise<{ row: DbCatalogAnimeRow | null; aliasIds: string[] }> {
  const ref = extractOverlayExternalIds(requestedId, detail);
  const idCandidates = Array.from(
    new Set([ref.cleanRequestedId, ref.strippedRequestedId].filter(Boolean)),
  );
  if (idCandidates.length === 0 && detail.id?.trim()) {
    idCandidates.push(detail.id.trim());
  }

  const attemptPlans: Array<{
    lookupId: string;
    serverCatalogId?: string | null;
    anilistId: number | null;
    malId: number | null;
    kitsuId: number | null;
  }> = [];

  for (const lookupId of idCandidates) {
    attemptPlans.push({
      lookupId,
      serverCatalogId: detail.serverCatalogId,
      anilistId: ref.requestedAnilistId,
      malId: ref.requestedMalId,
      kitsuId: ref.requestedKitsuId,
    });
  }

  const hasSecondaryExt =
    (ref.detailAnilistId !== null && ref.detailAnilistId !== ref.requestedAnilistId) ||
    (ref.detailMalId !== null && ref.detailMalId !== ref.requestedMalId) ||
    (ref.detailKitsuId !== null && ref.detailKitsuId !== ref.requestedKitsuId);

  if (hasSecondaryExt) {
    attemptPlans.push({
      lookupId: idCandidates[0] ?? "",
      serverCatalogId: detail.serverCatalogId,
      anilistId: ref.requestedAnilistId ?? ref.detailAnilistId,
      malId: ref.requestedMalId ?? ref.detailMalId,
      kitsuId: ref.requestedKitsuId ?? ref.detailKitsuId,
    });
  }

  for (const plan of attemptPlans) {
    const candidate = await findCanonicalCatalogAnime(
      sql,
      {
        id: plan.lookupId,
        serverCatalogId: plan.serverCatalogId,
        anilistId: plan.anilistId,
        malId: plan.malId,
        kitsuId: plan.kitsuId,
        isDubbed: ref.expectedDubbed,
      },
      { includeUserSnapshotFallback },
    );
    if (!candidate.canonicalId || !candidate.row || candidate.matchedBy === "title") {
      continue;
    }
    const matchedKind: "id" | "alias" | "external_id" =
      candidate.matchedBy === "id"
        ? "id"
        : candidate.matchedBy === "alias"
          ? "alias"
          : "external_id";
    if (!isCompatibleOverlayRow(candidate.row, ref, matchedKind)) {
      continue;
    }
    const fullRow = await fetchNeonCatalogAnimeRowById(sql, candidate.canonicalId);
    if (fullRow) {
      return {
        row: fullRow,
        aliasIds: candidate.aliasIds.filter((cid) => cid !== candidate.canonicalId),
      };
    }
  }

  return { row: null, aliasIds: [] };
}

async function resolveTursoRowForDetailOverlay(
  requestedId: string,
  detail: Anime,
): Promise<{ row: DbCatalogAnimeRow | null; aliasIds: string[] }> {
  const ref = extractOverlayExternalIds(requestedId, detail);
  const { resolveTursoAnimeCandidateIds, buildTursoLocalAnimeById } = await import(
    "@/lib/turso-catalog-read.server"
  );

  const lookupAttempts: Array<{ lookupId: string; allowAliasWithoutExtMatch: boolean }> = [];
  const seenLookup = new Set<string>();
  const pushAttempt = (idVal: string | null | undefined, allowAliasWithoutExtMatch: boolean) => {
    const clean = idVal?.trim();
    if (!clean || seenLookup.has(clean)) return;
    seenLookup.add(clean);
    lookupAttempts.push({ lookupId: clean, allowAliasWithoutExtMatch });
  };

  pushAttempt(ref.cleanRequestedId, !ref.requestedAnilistId && !ref.requestedMalId && !ref.requestedKitsuId);
  if (ref.strippedRequestedId !== ref.cleanRequestedId) {
    pushAttempt(ref.strippedRequestedId, false);
  }
  pushAttempt(detail.serverCatalogId, true);
  pushAttempt(ref.detailAnilistId ? String(ref.detailAnilistId) : null, false);
  pushAttempt(ref.detailMalId ? `mal-${ref.detailMalId}` : null, false);
  pushAttempt(ref.detailKitsuId ? `kitsu-${ref.detailKitsuId}` : null, false);

  for (const attempt of lookupAttempts) {
    const candidateInfo = await resolveTursoAnimeCandidateIds(attempt.lookupId);
    const rawRow = candidateInfo.row;
    if (!rawRow || !candidateInfo.canonicalId) {
      continue;
    }

    const rawId = typeof rawRow.id === "string" ? rawRow.id.trim() : String(rawRow.id ?? "").trim();
    const matchedKind: "id" | "alias" | "external_id" =
      rawId === attempt.lookupId
        ? "id"
        : attempt.allowAliasWithoutExtMatch && candidateInfo.resolvedFromAliasId
          ? "alias"
          : "external_id";

    const normalizedIdentity = {
      id: rawId,
      title: typeof rawRow.title === "string" ? rawRow.title : "",
      titleRomaji: toNullableOverlayString(rawRow.titleRomaji),
      titleEnglish: toNullableOverlayString(rawRow.titleEnglish),
      titleNative: toNullableOverlayString(rawRow.titleNative),
      duplicateOfId: toNullableOverlayString(rawRow.duplicate_of_id),
      duplicate_of_id: toNullableOverlayString(rawRow.duplicate_of_id),
      anilistId: toNullableOverlayInt(rawRow.anilistId),
      malId: toNullableOverlayInt(rawRow.malId),
      kitsuId: toNullableOverlayInt(rawRow.kitsuId),
    };

    if (!isCompatibleOverlayRow(normalizedIdentity, ref, matchedKind)) {
      continue;
    }

    const tursoLocal = await buildTursoLocalAnimeById(candidateInfo.canonicalId, {
      includeBlocked: true,
    });
    const origin = normalizeCountryOfOrigin(toNullableOverlayString(rawRow.country_of_origin));
    const duplicate = toNullableOverlayString(rawRow.duplicate_of_id);

    const dbRow: DbCatalogAnimeRow = {
      id: rawId,
      title: typeof rawRow.title === "string" ? rawRow.title : "",
      anilistId: normalizedIdentity.anilistId,
      malId: normalizedIdentity.malId,
      kitsuId: normalizedIdentity.kitsuId,
      titleRomaji: normalizedIdentity.titleRomaji,
      titleEnglish: normalizedIdentity.titleEnglish,
      titleNative: normalizedIdentity.titleNative,
      cover: toNullableOverlayString(rawRow.cover),
      banner: toNullableOverlayString(rawRow.banner),
      synopsis: toNullableOverlayString(rawRow.synopsis),
      format: toNullableOverlayString(rawRow.format),
      status: toNullableOverlayString(rawRow.status),
      episodesCount: toNullableOverlayInt(rawRow.episodesCount),
      year: toNullableOverlayInt(rawRow.year),
      season: toNullableOverlayString(rawRow.season),
      genres: parseOverlayGenres(rawRow.genres),
      trailerId: toNullableOverlayString(rawRow.trailerId),
      hidden: toOverlayBoolean(rawRow.hidden),
      ...(await (async () => {
        if (isEpisodeDatabaseConfigured()) {
          const epSql = await getEpisodeSql();
          const authShowInRecent = await getAnimeShowInRecentFromEpisodeDb(epSql, rawId);
          return typeof authShowInRecent === "boolean"
            ? { showInRecent: authShowInRecent, show_in_recent: authShowInRecent }
            : {};
        }
        return {};
      })()),
      score: toNullableOverlayInt(rawRow.score),
      updatedAt:
        typeof rawRow.updatedAt === "string" || rawRow.updatedAt instanceof Date
          ? rawRow.updatedAt
          : null,
      countryOfOrigin: origin,
      duplicateOfId: duplicate,
      country_of_origin: origin,
      duplicate_of_id: duplicate,
      hasEpisode: Boolean(tursoLocal?.hasEpisode),
      hasDubbedEpisode: Boolean(tursoLocal?.isDubbed),
    };

    return {
      row: dbRow,
      aliasIds: candidateInfo.candidateIds.filter((cid) => cid !== candidateInfo.canonicalId),
    };
  }

  return { row: null, aliasIds: [] };
}

export async function applyDbCatalogOverlayToDetail(
  detail: Anime | null,
  requestedId: string,
  options?: {
    includeBlocked?: boolean;
    visCtx?: VisibilityIndexContext;
    catalogIndex?: CatalogIndex | null;
    redisOverride?: RedisEvalClient | null;
    episodeSqlOverride?: Awaited<ReturnType<typeof getEpisodeSql>>;
    sqlOverride?: Sql;
  },
): Promise<Anime | null> {
  const includeBlocked = Boolean(options?.includeBlocked);
  const visCtx = includeBlocked
    ? null
    : options?.visCtx ??
      (await getServerPublicVisibilityContext(undefined, {
        redisOverride: options?.redisOverride,
      }));
  if (visCtx && isPubliclyBlockedId(requestedId, visCtx)) {
    return null;
  }

  if (!detail) {
    return buildLocalAnimeFromDb(requestedId, {
      ...options,
      ...(visCtx ? { visCtx } : {}),
    });
  }

  if (visCtx && isPubliclyBlockedAnime(detail, visCtx)) {
    return null;
  }

  const index =
    options?.catalogIndex !== undefined
      ? options.catalogIndex
      : await loadCatalogIndex(
          options?.sqlOverride
            ? { sqlOverride: options.sqlOverride, sourceOverride: "neon" }
            : { redisOverride: options?.redisOverride },
        );
  let match = index ? findMatchingRow(index, detail, requestedId) : undefined;
  if (!includeBlocked && match?.hidden) {
    match = undefined;
  }
  let resolvedAliasIds: string[] = [];

  if (!match && includeBlocked) {
    const activeSource = options?.sqlOverride
      ? "neon"
      : getConfiguredCatalogReadSource();
    if (activeSource === "turso") {
      try {
        const resolved = await resolveTursoRowForDetailOverlay(requestedId, detail);
        if (resolved.row) {
          match = resolved.row;
          resolvedAliasIds = resolved.aliasIds;
        }
      } catch (tursoErr) {
        if (!isTursoSchemaNotReadyError(tursoErr)) {
          throw tursoErr;
        }
        logTursoSchemaFallbackWarning("catalog_detail_overlay", tursoErr);
        if (options?.sqlOverride || !!isCoreCatalogDatabaseConfigured()) {
          const sql = options?.sqlOverride ?? (await getCoreCatalogSql());
          const resolved = await resolveNeonRowForDetailOverlay(
            sql,
            requestedId,
            detail,
            !options?.sqlOverride,
          );
          if (resolved.row) {
            match = resolved.row;
            resolvedAliasIds = resolved.aliasIds;
          }
        }
      }
    } else if (options?.sqlOverride || !!isCoreCatalogDatabaseConfigured()) {
      try {
        const sql = options?.sqlOverride ?? (await getCoreCatalogSql());
        const resolved = await resolveNeonRowForDetailOverlay(
          sql,
          requestedId,
          detail,
          !options?.sqlOverride,
        );
        if (resolved.row) {
          match = resolved.row;
          resolvedAliasIds = resolved.aliasIds;
        }
      } catch {
        // fail-open
      }
    }
  } else if (!match && requestedId) {
    const mappedCanonical = visCtx?.aliasToCanonicalId?.get(requestedId);
    if (mappedCanonical) {
      match = index?.byId.get(mappedCanonical);
      resolvedAliasIds = visCtx
        ? getAliasesForCanonicalFromVisibility(visCtx, mappedCanonical)
        : [requestedId];
    }
    if (!match) {
      const activeSource = options?.sqlOverride
        ? "neon"
        : getConfiguredCatalogReadSource();
      if (activeSource === "turso") {
        try {
          const { resolveTursoAnimeCandidateIds } = await import(
            "@/lib/turso-catalog-read.server"
          );
          const candidateInfo = await resolveTursoAnimeCandidateIds(requestedId, {
            ...(visCtx ? { visCtx } : {}),
          });
          resolvedAliasIds = candidateInfo.candidateIds.filter(
            (cid) => cid !== candidateInfo.canonicalId,
          );
          if (candidateInfo.canonicalId) {
            match = index?.byId.get(candidateInfo.canonicalId);
          }
        } catch (tursoErr) {
          if (!isTursoSchemaNotReadyError(tursoErr)) {
            throw tursoErr;
          }
          logTursoSchemaFallbackWarning("catalog_detail_overlay", tursoErr);
          if (options?.sqlOverride || !!isCoreCatalogDatabaseConfigured()) {
            const sql = options?.sqlOverride ?? (await getCoreCatalogSql());
            const candidateInfo = await resolveAnimeCandidateIdsFromDb(sql, requestedId);
            resolvedAliasIds = candidateInfo.candidateIds.filter(
              (cid) => cid !== candidateInfo.canonicalId,
            );
            if (candidateInfo.canonicalId) {
              match = index?.byId.get(candidateInfo.canonicalId);
            }
          }
        }
      } else if (options?.sqlOverride || !!isCoreCatalogDatabaseConfigured()) {
        try {
          const sql = options?.sqlOverride ?? (await getCoreCatalogSql());
          const candidateInfo = await resolveAnimeCandidateIdsFromDb(sql, requestedId);
          resolvedAliasIds = candidateInfo.candidateIds.filter(
            (cid) => cid !== candidateInfo.canonicalId,
          );
          if (candidateInfo.canonicalId) {
            match = index?.byId.get(candidateInfo.canonicalId);
          }
        } catch {
          // fail-open
        }
      }
    }
    if (!includeBlocked && match?.hidden) {
      match = undefined;
    }
  } else if (match) {
    if (visCtx) {
      resolvedAliasIds = getAliasesForCanonicalFromVisibility(visCtx, match.id);
    } else if (
      options?.sqlOverride ||
      (getConfiguredCatalogReadSource() !== "turso" && !!isCoreCatalogDatabaseConfigured())
    ) {
      try {
        const sql = options?.sqlOverride ?? (await getCoreCatalogSql());
        resolvedAliasIds = await getAllAliasIdsForCanonical(sql, match.id);
      } catch {
        // fail-open
      }
    }
  }

  const effectiveCandidate = {
    id: match?.id ?? detail.id,
    serverCatalogId: match?.id ?? detail.serverCatalogId,
    anilistId: match?.anilistId ?? detail.anilistId,
    malId: match?.malId ?? detail.malId,
    kitsuId: match?.kitsuId ?? detail.kitsuId,
    countryOfOrigin:
      match?.countryOfOrigin ?? match?.country_of_origin ?? detail.countryOfOrigin,
    duplicateOfId:
      match?.duplicateOfId ?? match?.duplicate_of_id ?? detail.duplicateOfId,
    resolvedFromAliasId: requestedId || detail.resolvedFromAliasId,
    resolvedAliasIds:
      resolvedAliasIds.length > 0 ? resolvedAliasIds : detail.resolvedAliasIds,
  };
  if (visCtx && isPubliclyBlockedAnime(effectiveCandidate, visCtx)) {
    return null;
  }

  const mappedRecommendationsRaw = Array.isArray(detail.recommendations)
    ? sortByHasEpisodeFirst(
        detail.recommendations.map((rec) => {
          const rawRecMatch = index ? findMatchingRow(index, rec) : undefined;
          const recMatch =
            rawRecMatch && (includeBlocked || !rawRecMatch.hidden)
              ? rawRecMatch
              : undefined;
          return recMatch
            ? mergeRowIntoSlim(rec, recMatch)
            : { ...rec, hasEpisode: false, isDubbed: false };
        }),
      )
    : [];
  const mappedRecommendations = visCtx
    ? filterPublicAnimes(mappedRecommendationsRaw, visCtx)
    : mappedRecommendationsRaw;

  if (!match) {
    return {
      ...detail,
      hasEpisode: false,
      isDubbed: false,
      resolvedAliasIds:
        resolvedAliasIds.length > 0 ? resolvedAliasIds : detail.resolvedAliasIds,
      recommendations: mappedRecommendations,
    };
  }

  const mergedSlim = mergeRowIntoSlim(detail, match);
  let authoritativeShowInRecent: boolean | undefined;
  let checkedEpisodeDbForShowInRecent = false;
  if (options?.episodeSqlOverride || isEpisodeDatabaseConfigured()) {
    checkedEpisodeDbForShowInRecent = true;
    const epSql = options?.episodeSqlOverride ?? (await getEpisodeSql());
    authoritativeShowInRecent = await getAnimeShowInRecentFromEpisodeDb(
      epSql,
      match.id,
    );
  }
  const cleanDbBanner = stripCatalogImageVersion(match.banner);
  const bannerWasCustomized = Boolean(
    cleanDbBanner &&
      (isCustomImageUrl(cleanDbBanner, detail.banner) ||
        !detail.banner?.trim() ||
        normalizeImageUrl(cleanDbBanner) !== normalizeImageUrl(detail.banner)),
  );

  const resultAnime: Anime = {
    ...detail,
    ...mergedSlim,
    ...(includeBlocked ? { hidden: Boolean(match.hidden) } : {}),
    serverCatalogId: match.id,
    resolvedFromAliasId:
      requestedId && requestedId !== match.id ? requestedId : undefined,
    resolvedAliasIds:
      resolvedAliasIds.length > 0 ? resolvedAliasIds : detail.resolvedAliasIds,
    recommendations: mappedRecommendations,
    resolvedMobileBanner: bannerWasCustomized
      ? {
          url: cleanDbBanner,
          isAlternative: false,
          source: "admin",
          initialObjectPosition: "50% 24%",
        }
      : detail.resolvedMobileBanner,
  };
  if (checkedEpisodeDbForShowInRecent) {
    if (typeof authoritativeShowInRecent === "boolean") {
      resultAnime.showInRecent = authoritativeShowInRecent;
    } else {
      delete resultAnime.showInRecent;
    }
  }
  return resultAnime;
}

interface LocalSearchCacheEntry {
  data: SlimAnime[];
  timestamp: number;
  visEpoch: number;
}
const LOCAL_SEARCH_CACHE_TTL_MS = 60 * 1000; // 60 segundos
const MAX_LOCAL_SEARCH_ENTRIES = 200;

const localSearchCache = new Map<string, LocalSearchCacheEntry>();
const localSearchInFlightPromises = new RequestScopedPromiseCache<SlimAnime[]>();
let localSearchCacheEpoch = 0;

function pruneLocalSearchCache(): void {
  if (localSearchCache.size > MAX_LOCAL_SEARCH_ENTRIES) {
    const firstKey = localSearchCache.keys().next().value;
    if (firstKey !== undefined) {
      localSearchCache.delete(firstKey);
    }
  }
}

export function invalidateLocalCatalogSearchCache(query?: string): void {
  const activeSource = getConfiguredCatalogReadSource();
  localSearchCacheEpoch += 1;
  if (query) {
    const clean = normalizeCatalogSearchQuery(query);
    for (const key of localSearchCache.keys()) {
      if (key.includes(`:${clean}:`) || key.startsWith(`${clean}:`)) {
        localSearchCache.delete(key);
      }
    }
  } else {
    localSearchCache.clear();
  }
  localSearchInFlightPromises.clear();
  void invalidateRedisCatalogSearch(query, undefined, activeSource).catch(() => {});
}

export async function searchLocalCatalogAnime(
  query: string,
  limit = 12,
  options?: {
    includeBlocked?: boolean;
    bypassCache?: boolean;
    redisOverride?: RedisEvalClient | null;
    visCtx?: VisibilityIndexContext;
    searchModeOverride?: TursoSearchMode;
    clientOverride?: Client | null;
    connectionProfile?: TursoConnectionProfile;
    sqlOverride?: Sql;
  },
): Promise<SlimAnime[]> {
  const clean = normalizeCatalogSearchQuery(query);
  if (!clean || Array.from(clean).length < 2) return [];

  const connectionProfile = resolveTursoConnectionProfile(
    options?.connectionProfile,
  );
  const isStagingProfile = connectionProfile === "staging";
  const activeSource: CatalogReadSource = options?.sqlOverride
    ? "neon"
    : isStagingProfile
    ? "turso"
    : getConfiguredCatalogReadSource();
  const searchMode =
    activeSource === "turso"
      ? (options?.searchModeOverride ?? getConfiguredTursoSearchMode())
      : undefined;
  const includeBlocked = Boolean(options?.includeBlocked);
  const bypassCache = Boolean(options?.bypassCache) || isStagingProfile;
  const skipCaches = includeBlocked || bypassCache || Boolean(options?.sqlOverride);
  const safeLimit = Math.min(Math.max(1, Math.floor(limit) || 12), 50);
  const cacheKey =
    activeSource === "turso"
      ? `${activeSource}:${searchMode}:${clean}:${safeLimit}`
      : `${activeSource}:${clean}:${safeLimit}`;
  const now = Date.now();
  const currentVisEpoch = getSharedPublicVisibilityEpoch();

  if (!skipCaches) {
    // 1. Consulta primeiro a memória local (cache hit com epoch de visibilidade e origem válidos)
    const localEntry = localSearchCache.get(cacheKey);
    if (
      localEntry &&
      localEntry.visEpoch === currentVisEpoch &&
      now - localEntry.timestamp < LOCAL_SEARCH_CACHE_TTL_MS
    ) {
      emitCacheDiagnostic({
        domain: "catalog_search",
        event: "l1_hit",
        count: localEntry.data.length,
        meta: { limit: safeLimit },
      });
      return localEntry.data;
    }

    // 2. Proteção contra chamadas simultâneas duplicadas (singleflight)
    const inFlight = localSearchInFlightPromises.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }
  }

  const requestEpoch = localSearchCacheEpoch;
  const visEpochBeforeRead = currentVisEpoch;
  const redisOverride = options?.redisOverride;
  let flightPromiseRef: Promise<SlimAnime[]> | null = null;

  const flightPromise = (async (): Promise<SlimAnime[]> => {
    const startMs = performance.now();
    try {
      const visCtx = includeBlocked
        ? null
        : options?.visCtx ??
          (isStagingProfile
            ? await (async () => {
                const { getTursoPublicVisibilityContext } = await import(
                  "@/lib/turso-catalog-read.server"
                );
                return getTursoPublicVisibilityContext({
                  connectionProfile: "staging",
                  bypassCache: true,
                  ...(options?.clientOverride !== undefined
                    ? { clientOverride: options.clientOverride }
                    : {}),
                });
              })()
            : activeSource === "turso"
              ? await getServerPublicVisibilityContext(undefined, {
                  redisOverride,
                  sourceOverride: activeSource,
                  ...(bypassCache ? { bypassCache: true } : {}),
                })
              : await getServerPublicVisibilityContext(undefined, {
                  redisOverride,
                  ...(bypassCache ? { bypassCache: true } : {}),
                }).catch(() => EMPTY_PUBLIC_VISIBILITY_CONTEXT));

      // 3. Consulta no Upstash Redis (com fencing multi-geração isolado por origem e modo) apenas quando cache ativo
      let redisRead: Awaited<ReturnType<typeof getRedisCatalogSearchWithFence>> | null = null;
      if (!skipCaches) {
        redisRead = await getRedisCatalogSearchWithFence(clean, safeLimit, {
          redisOverride,
          sourceScope: activeSource,
          ...(searchMode ? { searchMode } : {}),
        });
        if (
          redisRead.status === "hit" &&
          Array.isArray(redisRead.data) &&
          redisRead.data.every((r) => typeof r.hasEpisode === "boolean")
        ) {
          const filteredRedis = visCtx
            ? filterPublicAnimes(redisRead.data, visCtx)
            : await filterServerPublicAnimes(redisRead.data);
          if (
            requestEpoch === localSearchCacheEpoch &&
            visEpochBeforeRead === getSharedPublicVisibilityEpoch()
          ) {
            localSearchCache.set(cacheKey, {
              data: filteredRedis,
              timestamp: Date.now(),
              visEpoch: visEpochBeforeRead,
            });
            pruneLocalSearchCache();
          }
          emitCacheDiagnostic({
            domain: "catalog_search",
            event: "l2_hit",
            count: filteredRedis.length,
            durationMs: performance.now() - startMs,
            meta: { limit: safeLimit },
          });
          return filteredRedis;
        }
        emitCacheDiagnostic({
          domain: "catalog_search",
          event: "miss",
          status: resolveRedisReadDiagnosticStatus(redisRead),
          meta: { limit: safeLimit },
        });
      }

      // 4. Consulta no banco configurado (Turso quando ativo, Neon por padrão)
      const dbStart = performance.now();
      let results: SlimAnime[] = [];
      let usedTursoSchemaFallback = false;

      const queryNeonSearch = async (): Promise<SlimAnime[]> => {
        if (!options?.sqlOverride && !isCoreCatalogDatabaseConfigured()) {
          return [];
        }
        const sql = options?.sqlOverride ?? (await getCoreCatalogSql());
        const escaped = clean.replace(/[\\%_]/g, "\\$&");
        const pattern = `%${escaped}%`;

        const rows = await sql.query<DbCatalogAnimeRow>(
          `SELECT DISTINCT
             c.*,
             false AS "hasEpisode",
              false AS "hasDubbedEpisode"
           FROM "catalog_anime" c
           LEFT JOIN "anime_alias" a ON a."anime_id" = c."id"
           WHERE ${includeBlocked ? "" : 'c."hidden" = false AND '}c."archived_at" IS NULL
             AND (
               c."search_blob" ILIKE $1 ESCAPE '\\'
               OR c."title_norm" ILIKE $1 ESCAPE '\\'
               OR a."alias_norm" ILIKE $1 ESCAPE '\\'
             )
           ORDER BY c."updatedAt" DESC
           LIMIT $2;`,
          [pattern, safeLimit],
        );

        emitCacheDiagnostic({
          domain: "catalog_search",
          event: "neon_query",
          count: Array.isArray(rows) ? rows.length : 0,
          durationMs: performance.now() - dbStart,
          meta: { limit: safeLimit },
        });

        // A pesquisa pública no Neon CORE não depende do Turso opcional.
        const mappedResults: SlimAnime[] =
          !rows || rows.length === 0
            ? []
            : rows.map((row) => {
                return ({
                id: row.id,
                anilistId: row.anilistId ?? undefined,
                malId: row.malId ?? undefined,
                kitsuId: row.kitsuId ?? undefined,
                titles: {
                  romaji: row.titleRomaji?.trim() || row.title?.trim() || "",
                  english: row.titleEnglish?.trim() || "",
                  native: row.titleNative?.trim() || "",
                },
                cover: stripCatalogImageVersion(row.cover),
                banner: stripCatalogImageVersion(row.banner),
                synopsis: row.synopsis?.trim() || "",
                format: row.format?.trim() || "TV",
                status: row.status?.trim() || "FINISHED",
                episodesCount: row.episodesCount ?? null,
                season: row.season?.trim() || null,
                year: row.year ?? null,
                genres: Array.isArray(row.genres) ? row.genres : [],
                score: row.score ?? null,
                trailerId: row.trailerId?.trim() || null,
                countryOfOrigin: normalizeCountryOfOrigin(
                  row.countryOfOrigin ?? row.country_of_origin,
                ),
                duplicateOfId: row.duplicateOfId ?? row.duplicate_of_id ?? null,
                catalogUpdatedAt: toTimestampMs(row.updatedAt),
                serverCatalogId: row.id,
                hasEpisode: false,
                isDubbed: false,
                source: "local" as const,
                });
              });

        if (includeBlocked) {
          return mappedResults;
        }

        return visCtx
          ? filterPublicAnimes(mappedResults, visCtx)
          : await filterServerPublicAnimes(mappedResults);
      };

      if (activeSource === "turso") {
        try {
          const { searchTursoCatalogAnimes } = await import(
            "@/lib/turso-catalog-read.server"
          );
          results = await searchTursoCatalogAnimes(clean, safeLimit, {
            includeBlocked,
            ...(bypassCache ? { bypassCache: true } : {}),
            ...(isStagingProfile ? { connectionProfile: "staging" } : {}),
            ...(visCtx ? { visCtx } : {}),
            ...(searchMode ? { searchModeOverride: searchMode } : {}),
            ...(options?.clientOverride !== undefined
              ? { clientOverride: options.clientOverride }
              : {}),
          });
          emitCacheDiagnostic({
            domain: "catalog_search",
            event: "turso_query",
            count: results.length,
            durationMs: performance.now() - dbStart,
            meta: { limit: safeLimit },
          });
        } catch (tursoErr) {
          if (
            isStagingProfile ||
            searchMode === "fts5_hybrid" ||
            !isTursoSchemaNotReadyError(tursoErr)
          ) {
            throw tursoErr;
          }
          usedTursoSchemaFallback = true;
          logTursoSchemaFallbackWarning("catalog_search", tursoErr);
          results = await queryNeonSearch();
        }
        if (skipCaches) {
          return results;
        }
      } else {
        results = await queryNeonSearch();
        if (skipCaches) {
          return results;
        }
      }

      // 5. Salva no Redis com fencing (inclui [] como negative cache) e na memória local
      if (
        !skipCaches &&
        !usedTursoSchemaFallback &&
        requestEpoch === localSearchCacheEpoch &&
        visEpochBeforeRead === getSharedPublicVisibilityEpoch()
      ) {
        if (redisRead && redisRead.status === "miss" && redisRead.gens) {
          scheduleRedisBackgroundWrite(
            setRedisCatalogSearchWithFence(clean, safeLimit, results, redisRead.gens, {
              redisOverride,
              sourceScope: activeSource,
              ...(searchMode ? { searchMode } : {}),
            }),
            "setRedisCatalogSearchWithFence",
          );
        }
        localSearchCache.set(cacheKey, {
          data: results,
          timestamp: Date.now(),
          visEpoch: visEpochBeforeRead,
        });
        pruneLocalSearchCache();
      }

      return results;
    } catch (err) {
      emitCacheDiagnostic({
        domain: "catalog_search",
        event: activeSource === "turso" ? "turso_query_error" : "neon_query_error",
        error: err instanceof Error ? err.message : String(err),
      });
      if (activeSource === "turso") {
        throw err;
      }
      if (options?.sqlOverride) {
        throw err;
      }
      console.warn("[catalog-server-overlay] Erro na busca local otimizada de catalog_anime:", err);
      if (skipCaches) return [];
      const fallback = localSearchCache.get(cacheKey);
      if (fallback && fallback.visEpoch === getSharedPublicVisibilityEpoch()) {
        return fallback.data;
      }
      return [];
    } finally {
      if (!skipCaches && localSearchInFlightPromises.get(cacheKey) === flightPromiseRef) {
        localSearchInFlightPromises.delete(cacheKey);
      }
    }
  })();

  if (!skipCaches) {
    flightPromiseRef = flightPromise;
    localSearchInFlightPromises.set(cacheKey, flightPromise);
  }
  return flightPromise;
}


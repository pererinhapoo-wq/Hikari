import { createServerOnlyFn } from "@tanstack/react-start";
import { getSql, isLegacyCoreDisabled, type Sql } from "@/lib/db";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import { getCoreCatalogSql, isCoreCatalogDatabaseConfigured } from "@/lib/catalog-db";
import { getEpisodeSql, isEpisodeDatabaseConfigured } from "@/lib/episode-db";
import {
  applyAuthoritativeEpisodeOverlay,
  getEpisodesMetadataForAnimeFromEpisodeDb,
} from "@/lib/episode-persistence.server";
import { normalizeEpisodeAudio } from "@/lib/types";
import {
  normalizeCountryOfOrigin,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  getSharedPublicVisibilityEpoch,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import {
  CATALOG_EPISODES_GLOBAL_GEN_KEY,
  CATALOG_EPISODES_ID_GEN_PREFIX,
  PUBLIC_VISIBILITY_GEN_KEY,
  catalogEpisodesRedisCooldownState,
  emitCacheDiagnostic,
  getActiveRedisCatalogSource,
  getRedisCatalogEpisodesWithFence,
  getRedisConventionalEnvelopeWithFence,
  setRedisCatalogEpisodesWithFence,
  setRedisConventionalEnvelopeWithFence,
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
  resolveCatalogScopedRedisKey,
  resolveRedisReadDiagnosticStatus,
  scheduleRedisBackgroundWrite,
  type RedisCatalogReadSource,
  type RedisEvalClient,
  type RedisInvalidationResult,
} from "@/lib/redis";
import { isHikariPlayableUrl } from "@/lib/published-episodes";
import { buildHikariPlayerEpisodeUrl } from "@/lib/hikari-player";
import { resolveAnimeCandidateIdsFromDb } from "@/lib/anime-identity";
import {
  isTursoSchemaNotReadyError,
  logTursoSchemaFallbackWarning,
} from "@/lib/turso-errors";
import {
  invalidateCatalogEpisodesLocalCache,
  invalidateCatalogEpisodesLocalCacheForScope,
  invalidatePublicCatalogEpisodesLocalCache,
  invalidatePublicCatalogEpisodesLocalCacheForScope,
  parsePublicEpisodeSearchQuery,
  registerServerCatalogEpisodesInvalidators,
  buildResolvedSeasons,
  catalogItemToEpisode,
  mergeAdminEpisodesWithServer,
  getCachedCatalogEpisodes,
  getCachedResolvedSeasons,
  primeCatalogEpisodesCache,
  type CatalogEpisodeItem,
  type CatalogSeasonItem,
  type CatalogEpisodesResult,
  type PublicEpisodeRow,
  type PublicEpisodesFetchStatus,
  type PublicEpisodesResult,
  type PaginatedPublicEpisodesInput,
  type PaginatedPublicEpisodesResult,
  type PublicCatalogAnimeOption,
  type ParsedEpisodeSearchQuery,
  type MergeAdminEpisodesInput,
  type MergeAdminEpisodesResult,
} from "@/lib/catalog-episodes";

export {
  invalidateCatalogEpisodesLocalCache,
  invalidatePublicCatalogEpisodesLocalCache,
  parsePublicEpisodeSearchQuery,
  buildResolvedSeasons,
  catalogItemToEpisode,
  mergeAdminEpisodesWithServer,
  getCachedCatalogEpisodes,
  getCachedResolvedSeasons,
  primeCatalogEpisodesCache,
  type CatalogEpisodeItem,
  type CatalogSeasonItem,
  type CatalogEpisodesResult,
  type PublicEpisodeRow,
  type PublicEpisodesFetchStatus,
  type PublicEpisodesResult,
  type PaginatedPublicEpisodesInput,
  type PaginatedPublicEpisodesResult,
  type PublicCatalogAnimeOption,
  type ParsedEpisodeSearchQuery,
  type MergeAdminEpisodesInput,
  type MergeAdminEpisodesResult,
};

const loadTursoCatalogRead = createServerOnlyFn(() =>
  import("@/lib/turso-catalog-read.server"),
);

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

const WATCH_CATALOG_EPISODES_L1_TTL_MS = 60 * 1000; // 60s por instância (somente público sanitizado)
const WATCH_CATALOG_EPISODES_L1_MAX_ENTRIES = 300;
const WATCH_CATALOG_EPISODES_REDIS_KEY_PREFIX = "hikari:watch:episodes:public:v2:";
const WATCH_CATALOG_EPISODES_REDIS_TTL_SEC = 120; // 120s compatível com as invalidações existentes
const serverWatchCatalogEpisodesCache = new Map<
  string,
  {
    timestamp: number;
    visEpoch: number;
    animeId: string;
    data: CatalogEpisodesResult;
    candidateIds: string[];
  }
>();
const serverWatchCatalogEpisodesInFlight = new Map<string, Promise<CatalogEpisodesResult>>();
let serverWatchCatalogEpisodesCacheEpoch = 0;

function sanitizePublicWatchCatalogEpisodesResult(
  result: CatalogEpisodesResult,
): CatalogEpisodesResult {
  return {
    animeId: result.animeId,
    seasons: result.seasons,
    episodes: result.episodes.map((ep) =>
      ep.published === true
        ? ep
        : {
            ...ep,
            videoUrl: null,
            videoUrl2: null,
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            hikariPlayerEpisodeId: null,
            published: false,
            publishedAt: null,
          },
    ),
  };
}

function isValidPublicWatchEpisodesData(
  value: unknown,
): value is CatalogEpisodesResult {
  if (!value || typeof value !== "object") return false;
  const res = value as Partial<CatalogEpisodesResult>;
  if (
    typeof res.animeId !== "string" ||
    !Array.isArray(res.seasons) ||
    !Array.isArray(res.episodes)
  ) {
    return false;
  }
  for (const ep of res.episodes) {
    if (!ep || typeof ep !== "object") return false;
    if (ep.published !== true) {
      if (
        ep.published !== false ||
        ep.publishedAt !== null ||
        ep.videoUrl !== null ||
        ep.videoUrl2 !== null ||
        ep.videoUrl3 !== null ||
        ep.videoUrl4 !== null ||
        ep.videoUrl5 !== null ||
        ep.hikariPlayerEpisodeId !== null
      ) {
        return false;
      }
    }
  }
  return true;
}

function buildWatchCatalogEpisodesGenKeys(
  animeId: string,
  aliasIds?: string[],
): string[] {
  const cleanIds = Array.from(
    new Set(
      [animeId, ...(aliasIds ?? [])]
        .map((id) => id?.trim())
        .filter((id): id is string => Boolean(id)),
    ),
  );
  return [
    resolveCatalogScopedRedisKey(CATALOG_EPISODES_GLOBAL_GEN_KEY, "neon"),
    resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, "neon"),
    ...cleanIds.map((cid) =>
      resolveCatalogScopedRedisKey(`${CATALOG_EPISODES_ID_GEN_PREFIX}${cid}`, "neon"),
    ),
  ];
}

function setServerWatchCatalogEpisodesRamCache(
  key: string,
  animeId: string,
  data: CatalogEpisodesResult,
  candidateIds: string[],
  visEpoch: number,
): void {
  if (!isValidPublicWatchEpisodesData(data)) {
    return;
  }
  if (
    !serverWatchCatalogEpisodesCache.has(key) &&
    serverWatchCatalogEpisodesCache.size >= WATCH_CATALOG_EPISODES_L1_MAX_ENTRIES
  ) {
    const oldestKey = serverWatchCatalogEpisodesCache.keys().next().value;
    if (oldestKey !== undefined) {
      serverWatchCatalogEpisodesCache.delete(oldestKey);
    }
  }
  serverWatchCatalogEpisodesCache.set(key, {
    timestamp: Date.now(),
    visEpoch,
    animeId,
    data,
    candidateIds,
  });
}

function invalidateServerCatalogEpisodesRam(
  ids: string[],
  sourceScope?: RedisCatalogReadSource,
): void {
  serverCatalogEpisodesCacheEpoch += 1;
  const shouldInvalidateWatchNeon = !sourceScope || sourceScope === "neon";
  if (shouldInvalidateWatchNeon) {
    serverWatchCatalogEpisodesCacheEpoch += 1;
  }
  if (ids.length === 0) {
    if (shouldInvalidateWatchNeon) {
      serverWatchCatalogEpisodesCache.clear();
      serverWatchCatalogEpisodesInFlight.clear();
    }
    if (sourceScope) {
      for (const [entryKey, entry] of serverCatalogEpisodesCache.entries()) {
        if (entry.source === sourceScope) {
          serverCatalogEpisodesCache.delete(entryKey);
        }
      }
      const prefix = `${sourceScope}:`;
      for (const flightKey of serverCatalogEpisodesInFlight.keys()) {
        if (flightKey.startsWith(prefix)) {
          serverCatalogEpisodesInFlight.delete(flightKey);
        }
      }
      return;
    }
    serverCatalogEpisodesCache.clear();
    serverCatalogEpisodesInFlight.clear();
    notifyJikanEpisodesRamInvalidation([]);
    return;
  }
  const targetSet = new Set(ids);
  if (shouldInvalidateWatchNeon) {
    for (const [entryKey, entry] of serverWatchCatalogEpisodesCache.entries()) {
      const rawEntryKeyId = entryKey.replace(/^public:/, "");
      if (
        targetSet.has(entryKey) ||
        targetSet.has(rawEntryKeyId) ||
        targetSet.has(entry.animeId) ||
        entry.candidateIds.some((cid) => targetSet.has(cid))
      ) {
        serverWatchCatalogEpisodesCache.delete(entryKey);
      }
    }
    for (const flightKey of serverWatchCatalogEpisodesInFlight.keys()) {
      const rawFlightId = flightKey.replace(/^(?:public|admin):/, "");
      if (targetSet.has(flightKey) || targetSet.has(rawFlightId)) {
        serverWatchCatalogEpisodesInFlight.delete(flightKey);
      }
    }
  }
  const scopePrefix = sourceScope ? `${sourceScope}:` : null;
  for (const [entryKey, entry] of serverCatalogEpisodesCache.entries()) {
    if (sourceScope && entry.source !== sourceScope) {
      continue;
    }
    const rawEntryKeyId = entryKey.replace(/^(?:neon|turso):/, "");
    if (
      targetSet.has(entryKey) ||
      targetSet.has(rawEntryKeyId) ||
      targetSet.has(entry.animeId) ||
      entry.candidateIds.some((cid) => targetSet.has(cid))
    ) {
      serverCatalogEpisodesCache.delete(entryKey);
    }
  }
  for (const flightKey of serverCatalogEpisodesInFlight.keys()) {
    if (scopePrefix && !flightKey.startsWith(scopePrefix)) {
      continue;
    }
    const rawId = flightKey.replace(/^(?:neon|turso):/, "");
    if (targetSet.has(flightKey) || targetSet.has(rawId)) {
      serverCatalogEpisodesInFlight.delete(flightKey);
    }
  }
  if (!sourceScope) {
    notifyJikanEpisodesRamInvalidation(ids);
  }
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

const MAX_PAGINATED_EPISODES_L1_ENTRIES = 40;
const serverPaginatedEpisodesCache = new Map<
  string,
  { timestamp: number; visEpoch: number; data: PaginatedPublicEpisodesResult }
>();
const serverPaginatedEpisodesInFlight = new Map<
  string,
  Promise<PaginatedPublicEpisodesResult>
>();
const PAGINATED_EPISODES_L1_TTL_MS = 60 * 1000;
let paginatedEpisodesCacheEpoch = 0;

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

function invalidateServerPublicCatalogEpisodesRam(
  sourceScope?: RedisCatalogReadSource,
): void {
  publicCatalogEpisodesCacheEpoch += 1;
  paginatedEpisodesCacheEpoch += 1;
  publicCatalogAnimeOptionsCacheEpoch += 1;

  if (sourceScope) {
    const prefix = `${sourceScope}:`;
    for (const k of publicCatalogEpisodesCache.keys()) {
      if (k.startsWith(prefix)) publicCatalogEpisodesCache.delete(k);
    }
    for (const k of publicCatalogEpisodesInFlight.keys()) {
      if (k.startsWith(prefix)) publicCatalogEpisodesInFlight.delete(k);
    }
    for (const k of serverPaginatedEpisodesCache.keys()) {
      if (k.startsWith(prefix)) serverPaginatedEpisodesCache.delete(k);
    }
    for (const k of serverPaginatedEpisodesInFlight.keys()) {
      if (k.startsWith(prefix)) serverPaginatedEpisodesInFlight.delete(k);
    }
    cachedPublicCatalogAnimeOptionsBySource.delete(sourceScope);
    publicCatalogAnimeOptionsInFlightBySource.delete(sourceScope);
    return;
  }

  publicCatalogEpisodesCache.clear();
  publicCatalogEpisodesInFlight.clear();
  serverPaginatedEpisodesCache.clear();
  serverPaginatedEpisodesInFlight.clear();
  cachedPublicCatalogAnimeOptionsBySource.clear();
  publicCatalogAnimeOptionsInFlightBySource.clear();
}

registerServerCatalogEpisodesInvalidators({
  onCatalogLocalInvalidate: invalidateServerCatalogEpisodesRam,
  onPublicLocalInvalidate: invalidateServerPublicCatalogEpisodesRam,
});

export function invalidateCatalogEpisodesCache(...animeIds: (string | undefined)[]): void {
  const ids = Array.from(
    new Set(
      animeIds
        .filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
        .map((id) => id.trim()),
    ),
  );
  invalidateCatalogEpisodesLocalCache(...ids);
  if (ids.length > 0) {
    for (const id of ids) {
      void invalidateRedisCatalogEpisodes(id, undefined, "neon").catch(() => {});
      void invalidateRedisCatalogEpisodes(id, undefined, "turso").catch(() => {});
    }
    void invalidateRedisAnimeJikanEpisodes(ids[0], { extraIds: ids.slice(1) }).catch(() => {});
  } else {
    void invalidateRedisCatalogEpisodes(undefined, undefined, "neon").catch(() => {});
    void invalidateRedisCatalogEpisodes(undefined, undefined, "turso").catch(() => {});
    void invalidateRedisAnimeJikanEpisodes().catch(() => {});
  }
}

export async function invalidateCatalogEpisodesCacheScopedAsync(options: {
  animeIds?: Array<string | undefined | null>;
  sourceScope?: RedisCatalogReadSource;
  redisOverride?: RedisEvalClient | null;
  skipJikan?: boolean;
}): Promise<RedisInvalidationResult> {
  const ids = Array.from(
    new Set(
      (options.animeIds ?? [])
        .filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
        .map((id) => id.trim()),
    ),
  );
  const targetSources: RedisCatalogReadSource[] = options.sourceScope
    ? [options.sourceScope]
    : ["neon", "turso"];

  invalidateCatalogEpisodesLocalCacheForScope(options.sourceScope, ...ids);

  const ops: Promise<unknown>[] = [];
  if (ids.length > 0) {
    for (const id of ids) {
      for (const src of targetSources) {
        ops.push(invalidateRedisCatalogEpisodes(id, options.redisOverride, src));
      }
    }
    if (!options.skipJikan && !options.sourceScope) {
      ops.push(
        invalidateRedisAnimeJikanEpisodes(ids[0], { extraIds: ids.slice(1) }, options.redisOverride),
      );
    }
  } else {
    for (const src of targetSources) {
      ops.push(invalidateRedisCatalogEpisodes(undefined, options.redisOverride, src));
    }
    if (!options.skipJikan && !options.sourceScope) {
      ops.push(invalidateRedisAnimeJikanEpisodes(undefined, undefined, options.redisOverride));
    }
  }

  const results = await Promise.allSettled(ops);
  const errors: string[] = [];
  for (const res of results) {
    if (res.status === "rejected") {
      errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
    } else if (
      res.value &&
      typeof res.value === "object" &&
      "ok" in res.value &&
      !(res.value as { ok: boolean }).ok
    ) {
      errors.push(
        (res.value as { error?: string }).error || "Falha na invalidação Redis de episódios",
      );
    }
  }
  if (errors.length > 0) {
    return { ok: false, error: errors.join("; ") };
  }
  return { ok: true };
}

export async function invalidateCatalogEpisodesCacheAsync(
  ...animeIds: (string | undefined)[]
): Promise<RedisInvalidationResult> {
  return invalidateCatalogEpisodesCacheScopedAsync({ animeIds });
}

export function invalidatePublicCatalogEpisodesCache(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): void {
  const targetSources: RedisCatalogReadSource[] = sourceScope
    ? [sourceScope]
    : ["neon", "turso"];
  invalidatePublicCatalogEpisodesLocalCacheForScope(sourceScope);
  for (const src of targetSources) {
    void invalidateRedisPublicCatalogEpisodes(redisOverride, src).catch(() => {});
    void invalidateRedisPublicPaginatedEpisodes(redisOverride, src).catch(() => {});
    void invalidateRedisPublicCatalogAnimeOptions(redisOverride, src).catch(() => {});
  }
}

export async function invalidatePublicCatalogEpisodesCacheAsync(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const targetSources: RedisCatalogReadSource[] = sourceScope
    ? [sourceScope]
    : ["neon", "turso"];
  invalidatePublicCatalogEpisodesLocalCacheForScope(sourceScope);
  const ops: Promise<RedisInvalidationResult>[] = [];
  for (const src of targetSources) {
    ops.push(
      invalidateRedisPublicCatalogEpisodes(redisOverride, src),
      invalidateRedisPublicPaginatedEpisodes(redisOverride, src),
      invalidateRedisPublicCatalogAnimeOptions(redisOverride, src),
    );
  }
  const results = await Promise.allSettled(ops);
  const failed = results.filter(
    (r) => r.status === "rejected" || (r.status === "fulfilled" && !r.value.ok),
  );
  if (failed.length > 0) {
    return { ok: false, error: `${failed.length} invalidation domain(s) failed` };
  }
  return { ok: true };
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
    episodeSqlOverride?: Sql;
    /** Test seam for observing the optional Core enrichment query without opening a real connection. */
    coreSqlOverride?: () => Promise<Sql>;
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
          const tursoResult = await getTursoPublishedEpisodes(cleanId, {
            visCtx: visCtx !== EMPTY_PUBLIC_VISIBILITY_CONTEXT ? visCtx : undefined,
          });

          let result = tursoResult;
          if (options?.coreSqlOverride || isCoreCatalogDatabaseConfigured()) try {
            const sql = options?.coreSqlOverride
              ? await options.coreSqlOverride()
              : await getCoreCatalogSql();
            const candidateIdsForComp = Array.from(
              new Set([cleanId, ...knownAliasIds, ...tursoResult.episodes.map((ep) => ep.animeId)])
            );
            const neonRes = await sql.query<CatalogEpisodeItem>(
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
              [candidateIdsForComp]
            );

            const neonRows = Array.isArray(neonRes) ? neonRes : (neonRes as { rows?: CatalogEpisodeItem[] })?.rows ?? [];
            if (neonRows.length > 0) {
              const neonById = new Map(neonRows.map((ep) => [ep.id, ep]));
              const neonByKey = new Map(
                neonRows.map((ep) => [
                  `${ep.seasonNumber || 1}::${ep.number}::${normalizeEpisodeAudio(ep.audio) ?? ""}`,
                  ep,
                ]),
              );
              const enrichedTursoEpisodes = tursoResult.episodes.map((ep) => {
                const key = `${ep.seasonNumber || 1}::${ep.number}::${normalizeEpisodeAudio(ep.audio) ?? ""}`;
                const neonMatch = neonById.get(ep.id) ?? neonByKey.get(key);
                if (!neonMatch) return ep;
                return {
                  ...ep,
                  hikariPlayerEpisodeId:
                    neonMatch.hikariPlayerEpisodeId || ep.hikariPlayerEpisodeId || null,
                  thumbnail: neonMatch.thumbnail || ep.thumbnail || null,
                };
              });

              const tursoEpisodeIds = new Set(enrichedTursoEpisodes.map((ep) => ep.id));
              const tursoEpisodeKeys = new Set(
                enrichedTursoEpisodes.map(
                  (ep) =>
                    `${ep.seasonNumber || 1}::${ep.number}::${normalizeEpisodeAudio(ep.audio) ?? ""}`,
                ),
              );

              const missingNeonEps = neonRows.filter((neonEp) => {
                if (tursoEpisodeIds.has(neonEp.id)) return false;
                const key = `${neonEp.seasonNumber || 1}::${neonEp.number}::${normalizeEpisodeAudio(neonEp.audio) ?? ""}`;
                if (tursoEpisodeKeys.has(key)) return false;
                return true;
              });

              const allEpisodes = [...enrichedTursoEpisodes, ...missingNeonEps];
              allEpisodes.sort((a, b) => {
                if ((a.seasonNumber || 1) !== (b.seasonNumber || 1)) {
                  return (a.seasonNumber || 1) - (b.seasonNumber || 1);
                }
                return a.number - b.number;
              });
              result = {
                ...tursoResult,
                episodes: allEpisodes,
              };
            }
          } catch (compErr) {
            console.warn("[Hikari] Falha não crítica ao complementar episódios do anime no Neon:", compErr);
          }

          if (options?.episodeSqlOverride || isEpisodeDatabaseConfigured()) {
            try {
              const epSql = options?.episodeSqlOverride ?? (await getEpisodeSql());
              const epIds = Array.from(
                new Set([cleanId, ...knownAliasIds, ...result.episodes.map((ep) => ep.animeId)]),
              );
              const authRows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, epIds);
              if (authRows.length > 0) {
                result = {
                  ...result,
                  episodes: applyAuthoritativeEpisodeOverlay(result.episodes, authRows),
                };
              }
            } catch (epOverlayErr) {
              console.warn(
                "[Hikari] Falha ao aplicar overlay autoritativo do novo Neon (Turso):",
                epOverlayErr instanceof Error ? epOverlayErr.message : String(epOverlayErr),
              );
            }
          }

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
      if (!options?.sqlOverride && !isCoreCatalogDatabaseConfigured()) {
        return { animeId: cleanId, seasons: [], episodes: [] };
      }
      const sql = options?.sqlOverride ?? (await getCoreCatalogSql());

      const candidateIds = [...knownAliasIds];
      try {
        const candidateInfo = await resolveAnimeCandidateIdsFromDb(sql, cleanId, { includeUserSnapshotFallback: false });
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

      let mergedEpisodeRows = episodeRows;
      if (options?.episodeSqlOverride || isEpisodeDatabaseConfigured()) {
        try {
          const epSql = options?.episodeSqlOverride ?? (await getEpisodeSql());
          const authRows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, candidateIds);
          if (authRows.length > 0) {
            mergedEpisodeRows = applyAuthoritativeEpisodeOverlay(episodeRows, authRows);
          }
        } catch (epOverlayErr) {
          if (wantUnpublished) {
            throw epOverlayErr;
          }
          console.warn(
            "[Hikari] Falha ao aplicar overlay autoritativo do novo Neon:",
            epOverlayErr instanceof Error ? epOverlayErr.message : String(epOverlayErr),
          );
        }
      }

      const result: CatalogEpisodesResult = {
        animeId: cleanId,
        seasons: seasonRows,
        episodes: mergedEpisodeRows,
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
      if (wantUnpublished) {
        // No modo administrativo, nunca mascarar indisponibilidade do banco como lista vazia.
        throw err;
      }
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
 * Consulta segura de metadados/episódios para a página `/watch/$id/$ep`:
 * - Resolve identidade, temporadas e episódios pelo PostgreSQL administrativo, fonte autoritativa
 *   das publicações feitas no Admin.
 * - O banco separado de episódios complementa somente ID do Hikari Player, áudio e thumbnail.
 * - Para visitantes não administradores, remove fontes e IDs de reprodução de episódios não publicados.
 * - Usa cache L1 (RAM) e L2 (Redis com fence) + singleflight para resultados públicos sanitizados,
 *   sem depender de replicação do Admin para o CORE 1.
 */
export async function executeGetWatchCatalogEpisodes(
  animeId: string,
  options?: {
    isAdmin?: boolean;
    redisOverride?: RedisEvalClient | null;
    sqlOverride?: Sql;
    episodeSqlOverride?: Sql;
  },
): Promise<CatalogEpisodesResult> {
  const cleanId = animeId?.trim();
  if (!cleanId) {
    return { animeId: "", seasons: [], episodes: [] };
  }

  const isAdmin = Boolean(options?.isAdmin);
  const redisOverride = options?.redisOverride;
  const publicRamKey = `public:${cleanId}`;
  const flightKey = isAdmin ? `admin:${cleanId}` : publicRamKey;
  const currentVisEpoch = getSharedPublicVisibilityEpoch();

  if (!isAdmin) {
    // 1. RAM L1 primeiro apenas para escopo público sanitizado (0 consultas Neon/Redis)
    const cachedRam = serverWatchCatalogEpisodesCache.get(publicRamKey);
    if (
      cachedRam &&
      cachedRam.visEpoch === currentVisEpoch &&
      Date.now() - cachedRam.timestamp < WATCH_CATALOG_EPISODES_L1_TTL_MS &&
      isValidPublicWatchEpisodesData(cachedRam.data)
    ) {
      emitCacheDiagnostic({
        domain: "watch_catalog_episodes",
        event: "l1_hit",
        key: publicRamKey,
      });
      return cachedRam.data;
    }
  }

  const existingFlight = serverWatchCatalogEpisodesInFlight.get(flightKey);
  if (existingFlight) {
    return existingFlight;
  }

  const requestWatchEpoch = serverWatchCatalogEpisodesCacheEpoch;

  const runFetch = async (): Promise<CatalogEpisodesResult> => {
    const startMs = performance.now();
    let visCtx: VisibilityIndexContext = EMPTY_PUBLIC_VISIBILITY_CONTEXT;
    let resolvedVisEpoch = currentVisEpoch;
    let knownAliasIds: string[] = [cleanId];
    let redisValueKey: string | null = null;
    let redisGenKeys: string[] = [];
    let redisRead: Awaited<
      ReturnType<typeof getRedisConventionalEnvelopeWithFence<CatalogEpisodesResult>>
    > | null = null;
    let sql: Sql | null = null;

    try {
      sql = options?.sqlOverride ?? (await getHikariAdminSql());
      const {
        getServerPublicVisibilityContext,
        getAliasesForCanonicalFromVisibility,
      } = await import("@/lib/public-visibility-server");
      visCtx = await getServerPublicVisibilityContext(sql, { redisOverride });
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

      if (!isAdmin) {
        // 2. Tentar Redis L2 com fence somente para visitantes públicos
        redisValueKey = resolveCatalogScopedRedisKey(
          `${WATCH_CATALOG_EPISODES_REDIS_KEY_PREFIX}${cleanId}`,
          "neon",
        );
        redisGenKeys = buildWatchCatalogEpisodesGenKeys(cleanId, knownAliasIds);
        redisRead = await getRedisConventionalEnvelopeWithFence<CatalogEpisodesResult>(
          redisValueKey,
          redisGenKeys,
          isValidPublicWatchEpisodesData,
          {
            cooldownState: catalogEpisodesRedisCooldownState,
            redisOverride,
            sourceScope: "neon",
          },
        );
        if (redisRead.status === "hit" && redisRead.data) {
          if (
            isPubliclyBlockedId(redisRead.data.animeId, visCtx) ||
            redisRead.data.episodes.some((ep) => isPubliclyBlockedId(ep.animeId, visCtx))
          ) {
            return { animeId: cleanId, seasons: [], episodes: [] };
          }
          const sanitizedHit = sanitizePublicWatchCatalogEpisodesResult(redisRead.data);
          if (
            requestWatchEpoch === serverWatchCatalogEpisodesCacheEpoch &&
            resolvedVisEpoch === getSharedPublicVisibilityEpoch()
          ) {
            const hitCandidateIds = Array.from(
              new Set([
                cleanId,
                sanitizedHit.animeId,
                ...knownAliasIds,
                ...sanitizedHit.episodes.map((ep) => ep.animeId),
              ]),
            );
            setServerWatchCatalogEpisodesRamCache(
              publicRamKey,
              sanitizedHit.animeId || cleanId,
              sanitizedHit,
              hitCandidateIds,
              resolvedVisEpoch,
            );
          }
          emitCacheDiagnostic({
            domain: "watch_catalog_episodes",
            event: "l2_hit",
            key: publicRamKey,
            durationMs: performance.now() - startMs,
          });
          return sanitizedHit;
        }
        emitCacheDiagnostic({
          domain: "watch_catalog_episodes",
          event: "miss",
          key: publicRamKey,
          status: resolveRedisReadDiagnosticStatus(redisRead),
        });
      }
    } catch {
      // fail-open para consulta direta no Neon CORE sem expor dados administrativos
    }

    try {
      const dbStart = performance.now();
      // O feed e a publicação usam o PostgreSQL do Admin; ler CORE 1 aqui
      // deixava o episódio visível no início, mas inexistente para o /watch.
      const adminSql = sql ?? options?.sqlOverride ?? (await getHikariAdminSql());
      const candidateIds = [...knownAliasIds];
      let canonicalAnimeId = cleanId;

      try {
        const candidateInfo = await resolveAnimeCandidateIdsFromDb(adminSql, cleanId);
        if (candidateInfo.canonicalId) {
          canonicalAnimeId = candidateInfo.canonicalId;
        }
        for (const c of candidateInfo.candidateIds) {
          if (c && !candidateIds.includes(c)) {
            candidateIds.push(c);
          }
        }
      } catch {
        // ignore e prossegue com knownAliasIds
      }

      if (candidateIds.some((cid) => isPubliclyBlockedId(cid, visCtx))) {
        return { animeId: cleanId, seasons: [], episodes: [] };
      }

      const [episodeRows, seasonRows] = await Promise.all([
        adminSql.query<CatalogEpisodeItem>(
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
             AND (a."id" IS NULL OR a."archived_at" IS NULL)
           ORDER BY e."seasonNumber" ASC, e."number" ASC;`,
          [candidateIds],
        ),
        adminSql.query<CatalogSeasonItem>(
          `SELECT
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

      emitCacheDiagnostic({
        domain: "watch_catalog_episodes",
        event: "neon_query",
        key: flightKey,
        count: episodeRows.length,
        durationMs: performance.now() - dbStart,
      });

      let watchEpisodeRows = episodeRows;
      if (options?.episodeSqlOverride || isEpisodeDatabaseConfigured()) {
        try {
          const epSql = options?.episodeSqlOverride ?? (await getEpisodeSql());
          const authRows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, candidateIds);
          if (authRows.length > 0) {
            watchEpisodeRows = applyAuthoritativeEpisodeOverlay(episodeRows, authRows);
          }
        } catch (epOverlayErr) {
          if (isAdmin) {
            throw epOverlayErr;
          }
          console.warn(
            "[Hikari] Falha ao aplicar overlay autoritativo do novo Neon (watch):",
            epOverlayErr instanceof Error ? epOverlayErr.message : String(epOverlayErr),
          );
        }
      }

      if (isAdmin) {
        return {
          animeId: canonicalAnimeId,
          seasons: seasonRows,
          episodes: watchEpisodeRows,
        };
      }

      const sanitizedResult = sanitizePublicWatchCatalogEpisodesResult({
        animeId: canonicalAnimeId,
        seasons: seasonRows,
        episodes: watchEpisodeRows,
      });

      if (
        requestWatchEpoch === serverWatchCatalogEpisodesCacheEpoch &&
        resolvedVisEpoch === getSharedPublicVisibilityEpoch()
      ) {
        const cacheCandidateIds = Array.from(
          new Set([
            cleanId,
            canonicalAnimeId,
            ...candidateIds,
            ...sanitizedResult.episodes.map((ep) => ep.animeId),
          ]),
        );
        setServerWatchCatalogEpisodesRamCache(
          publicRamKey,
          canonicalAnimeId,
          sanitizedResult,
          cacheCandidateIds,
          resolvedVisEpoch,
        );
        if (
          redisValueKey &&
          redisGenKeys.length > 0 &&
          redisRead &&
          redisRead.status === "miss" &&
          redisRead.gens
        ) {
          scheduleRedisBackgroundWrite(
            setRedisConventionalEnvelopeWithFence(
              redisValueKey,
              redisGenKeys,
              sanitizedResult,
              WATCH_CATALOG_EPISODES_REDIS_TTL_SEC,
              redisRead.gens,
              isValidPublicWatchEpisodesData,
              {
                cooldownState: catalogEpisodesRedisCooldownState,
                redisOverride,
                sourceScope: "neon",
              },
            ),
            "setRedisWatchCatalogEpisodesWithFence",
          );
        }
        emitCacheDiagnostic({
          domain: "watch_catalog_episodes",
          event: "rebuild",
          key: publicRamKey,
          count: sanitizedResult.episodes.length,
          durationMs: performance.now() - startMs,
        });
      }

      return sanitizedResult;
    } catch (err) {
      emitCacheDiagnostic({
        domain: "watch_catalog_episodes",
        event: "neon_query_error",
        key: flightKey,
        error: err instanceof Error ? err.message : String(err),
      });
      if (isAdmin) {
        throw err;
      }
      console.warn("[Hikari] Falha segura ao consultar watch catalog_episode:", err);
      return {
        animeId: cleanId,
        seasons: [],
        episodes: [],
      };
    }
  };

  let flightRef: Promise<CatalogEpisodesResult> | null = null;
  const currentFlight = runFetch().finally(() => {
    if (serverWatchCatalogEpisodesInFlight.get(flightKey) === flightRef) {
      serverWatchCatalogEpisodesInFlight.delete(flightKey);
    }
  });
  flightRef = currentFlight;
  serverWatchCatalogEpisodesInFlight.set(flightKey, currentFlight);
  return currentFlight;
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
    if (!options?.sqlOverride && isLegacyCoreDisabled()) {
      return { status: "empty", episodes: [], total: 0 };
    }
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

const DEFAULT_PUBLIC_EPISODES_PAGE_SIZE = 24;
const MAX_PUBLIC_EPISODES_PAGE_SIZE = 100;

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
  const cached = serverPaginatedEpisodesCache.get(cacheKey);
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

  const existingFlight = serverPaginatedEpisodesInFlight.get(cacheKey);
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
          if (serverPaginatedEpisodesCache.size >= MAX_PAGINATED_EPISODES_L1_ENTRIES) {
            const firstKey = serverPaginatedEpisodesCache.keys().next().value;
            if (firstKey !== undefined) serverPaginatedEpisodesCache.delete(firstKey);
          }
          serverPaginatedEpisodesCache.set(cacheKey, {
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
              if (serverPaginatedEpisodesCache.size >= MAX_PAGINATED_EPISODES_L1_ENTRIES) {
                const firstKey = serverPaginatedEpisodesCache.keys().next().value;
                if (firstKey !== undefined) serverPaginatedEpisodesCache.delete(firstKey);
              }
              serverPaginatedEpisodesCache.set(cacheKey, {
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

      if (!options?.sqlOverride && isLegacyCoreDisabled()) {
        return {
          status: "empty",
          episodes: [],
          totalCount: 0,
          page,
          pageSize,
          totalPages: 0,
        };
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
        if (serverPaginatedEpisodesCache.size >= MAX_PAGINATED_EPISODES_L1_ENTRIES) {
          const firstKey = serverPaginatedEpisodesCache.keys().next().value;
          if (firstKey !== undefined) serverPaginatedEpisodesCache.delete(firstKey);
        }
        serverPaginatedEpisodesCache.set(cacheKey, {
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
      serverPaginatedEpisodesInFlight.delete(cacheKey);
    }
  })();

  serverPaginatedEpisodesInFlight.set(cacheKey, flight);
  return flight;
}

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
        if (!options?.sqlOverride && isLegacyCoreDisabled()) {
          return [];
        }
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

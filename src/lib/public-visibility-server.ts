import { RequestScopedPromiseCache } from "@/lib/request-scoped-promise-cache.server";
import { createServerOnlyFn } from "@tanstack/react-start";
import type { Sql } from "@/lib/db";
import { getCoreCatalogSql, isCoreCatalogDatabaseConfigured } from "@/lib/catalog-db";
import {
  buildServerVisibilityContextFromRows,
  bumpSharedPublicVisibilityEpoch,
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  filterPublicAnimes,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
  type VisibilityAnimeCandidate,
  type VisibilityDbAliasRow,
  type VisibilityDbCatalogRow,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";

export {
  buildServerVisibilityContextFromRows,
  type VisibilityDbAliasRow,
  type VisibilityDbCatalogRow,
} from "@/lib/public-visibility";

import {
  acquirePublicVisibilityLock,
  emitCacheDiagnostic,
  getPublicVisibilityL1TtlMs,
  getRedisPublicVisibilityWithFence,
  invalidateRedisPublicVisibility,
  releasePublicVisibilityLock,
  resolveRedisReadDiagnosticStatus,
  setRedisPublicVisibilityWithFence,
  type RedisEvalClient,
  type RedisInvalidationResult,
  type SerializedPublicVisibilityContext,
} from "@/lib/redis";
import {
  getConfiguredCatalogReadSource,
  isTursoSchemaNotReadyError,
  logTursoSchemaFallbackWarning,
  type CatalogReadSource,
} from "@/lib/turso-errors";

const loadTursoCatalogRead = createServerOnlyFn(() =>
  import("@/lib/turso-catalog-read.server"),
);

let cachedVisibilityContext: {
  ctx: VisibilityIndexContext;
  timestamp: number;
  source: CatalogReadSource;
} | null = null;
const inFlightVisibilityBySource = new RequestScopedPromiseCache<VisibilityIndexContext>();
let visibilityCacheEpoch = 0;
const reverseAliasCache = new WeakMap<VisibilityIndexContext, Map<string, string[]>>();

export function invalidatePublicVisibilityCache(options?: {
  sourceScope?: CatalogReadSource;
}): void {
  visibilityCacheEpoch += 1;
  if (!options?.sourceScope) {
    bumpSharedPublicVisibilityEpoch();
    cachedVisibilityContext = null;
    inFlightVisibilityBySource.clear();
  } else {
    if (getConfiguredCatalogReadSource() === options.sourceScope) {
      bumpSharedPublicVisibilityEpoch();
    }
    if (cachedVisibilityContext?.source === options.sourceScope) {
      cachedVisibilityContext = null;
    }
    inFlightVisibilityBySource.delete(options.sourceScope);
  }
  emitCacheDiagnostic({
    domain: "visibility",
    event: "invalidation",
    status: "local_cleared",
  });
}

export async function invalidatePublicVisibilityCacheAsync(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: CatalogReadSource,
): Promise<RedisInvalidationResult> {
  invalidatePublicVisibilityCache(sourceScope ? { sourceScope } : undefined);
  const activeSource = sourceScope ?? getConfiguredCatalogReadSource();
  return invalidateRedisPublicVisibility(redisOverride, activeSource);
}

export function getPublicVisibilityEpoch(): number {
  return visibilityCacheEpoch;
}

export function serializeVisibilityContext(
  ctx: VisibilityIndexContext,
): SerializedPublicVisibilityContext {
  return {
    blockedCatalogIds: Array.from(ctx.blockedCatalogIds),
    blockedAnilistIds: Array.from(ctx.blockedAnilistIds),
    blockedMalIds: Array.from(ctx.blockedMalIds),
    blockedKitsuIds: Array.from(ctx.blockedKitsuIds),
    countryByCatalogId: ctx.countryByCatalogId
      ? Array.from(ctx.countryByCatalogId.entries())
      : [],
    countryByAnilistId: ctx.countryByAnilistId
      ? Array.from(ctx.countryByAnilistId.entries())
      : [],
    aliasToCanonicalId: ctx.aliasToCanonicalId
      ? Array.from(ctx.aliasToCanonicalId.entries())
      : [],
  };
}

export function deserializeVisibilityContext(
  raw: SerializedPublicVisibilityContext,
): VisibilityIndexContext {
  return {
    blockedCatalogIds: new Set(raw.blockedCatalogIds),
    blockedAnilistIds: new Set(raw.blockedAnilistIds),
    blockedMalIds: new Set(raw.blockedMalIds),
    blockedKitsuIds: new Set(raw.blockedKitsuIds),
    countryByCatalogId: new Map(raw.countryByCatalogId),
    countryByAnilistId: new Map(raw.countryByAnilistId),
    aliasToCanonicalId: new Map(raw.aliasToCanonicalId),
  };
}

function getOrBuildReverseAliasMap(
  ctx: VisibilityIndexContext,
): Map<string, string[]> {
  const existing = reverseAliasCache.get(ctx);
  if (existing) return existing;

  const reverse = new Map<string, string[]>();
  const forward = ctx.aliasToCanonicalId;
  if (forward && forward.size > 0) {
    const resolveRoot = (id: string): string => {
      let cur = id;
      const visited = new Set<string>([cur]);
      for (let i = 0; i < 12; i += 1) {
        const next = forward.get(cur);
        if (!next || visited.has(next)) break;
        visited.add(next);
        cur = next;
      }
      return cur;
    };

    for (const [oldId, targetId] of forward.entries()) {
      const root = resolveRoot(targetId);
      const targets = new Set<string>([targetId, root]);
      for (const target of targets) {
        const list = reverse.get(target) ?? [];
        if (!list.includes(oldId)) {
          list.push(oldId);
          reverse.set(target, list);
        }
      }
    }
  }

  reverseAliasCache.set(ctx, reverse);
  return reverse;
}

export function getAliasesForCanonicalFromVisibility(
  ctx: VisibilityIndexContext,
  canonicalId: string,
): string[] {
  const clean = canonicalId.trim();
  if (!clean) return [];
  const reverse = getOrBuildReverseAliasMap(ctx);
  const aliases = reverse.get(clean) ?? [];
  const set = new Set<string>([clean, ...aliases]);
  const forwardTarget = ctx.aliasToCanonicalId?.get(clean);
  if (forwardTarget) {
    set.add(forwardTarget);
    for (const sibling of reverse.get(forwardTarget) ?? []) {
      set.add(sibling);
    }
  }
  return Array.from(set);
}

async function queryVisibilityRowsFromSql(sql: Sql): Promise<{
  catalogRows: VisibilityDbCatalogRow[];
  aliasRows: VisibilityDbAliasRow[];
}> {
  let catalogRows: VisibilityDbCatalogRow[];
  try {
    catalogRows = await sql.query<VisibilityDbCatalogRow>(
      `SELECT
         "id",
         "anilistId",
         "malId",
         "kitsuId",
         "country_of_origin" AS "countryOfOrigin",
         "duplicate_of_id" AS "duplicateOfId"
       FROM "catalog_anime";`,
    );
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "42703") {
      // Compatibilidade pré-migration 0052
      catalogRows = await sql.query<VisibilityDbCatalogRow>(
        `SELECT
           "id",
           "anilistId",
           "malId",
           "kitsuId",
           NULL::text AS "countryOfOrigin",
           NULL::text AS "duplicateOfId"
         FROM "catalog_anime";`,
      );
    } else {
      throw err;
    }
  }

  let aliasRows: VisibilityDbAliasRow[];
  try {
    aliasRows = await sql.query<VisibilityDbAliasRow>(
      `SELECT
         "old_id" AS "oldId",
         "current_id" AS "currentId",
         "anilist_id" AS "anilistId",
         "mal_id" AS "malId",
         "kitsu_id" AS "kitsuId"
       FROM "catalog_anime_id_alias";`,
    );
  } catch {
    aliasRows = [];
  }

  return {
    catalogRows: Array.isArray(catalogRows) ? catalogRows : [],
    aliasRows: Array.isArray(aliasRows) ? aliasRows : [],
  };
}

export interface PublicVisibilityServerOptions {
  redisOverride?: RedisEvalClient | null;
  sourceOverride?: CatalogReadSource;
  bypassCache?: boolean;
  allowNeonFallback?: boolean;
  queryRows?: () => Promise<{
    catalogRows: VisibilityDbCatalogRow[];
    aliasRows: VisibilityDbAliasRow[];
  }>;
}

function createLockOwnerToken(): string {
  return `vis-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function waitShortJitter(ms = 40): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function getServerPublicVisibilityContext(
  sqlOverride?: Sql,
  options?: PublicVisibilityServerOptions,
): Promise<VisibilityIndexContext> {
  if (sqlOverride) {
    try {
      const { catalogRows, aliasRows } = await queryVisibilityRowsFromSql(
        sqlOverride,
      );
      return buildServerVisibilityContextFromRows(catalogRows, aliasRows);
    } catch {
      return EMPTY_PUBLIC_VISIBILITY_CONTEXT;
    }
  }

  const activeSource = options?.sourceOverride ?? getConfiguredCatalogReadSource();
  const bypassCache = Boolean(options?.bypassCache);
  const now = Date.now();
  const l1TtlMs = getPublicVisibilityL1TtlMs();
  if (
    !bypassCache &&
    cachedVisibilityContext &&
    cachedVisibilityContext.source === activeSource &&
    now - cachedVisibilityContext.timestamp < l1TtlMs
  ) {
    emitCacheDiagnostic({
      domain: "visibility",
      event: "l1_hit",
    });
    return cachedVisibilityContext.ctx;
  }

  const existingInFlight = !bypassCache
    ? inFlightVisibilityBySource.get(activeSource)
    : undefined;
  if (existingInFlight) {
    return existingInFlight;
  }

  const requestEpoch = visibilityCacheEpoch;
  const redisOverride = options?.redisOverride;
  let flightRef: Promise<VisibilityIndexContext> | null = null;
  const flight = (async (): Promise<VisibilityIndexContext> => {
    const startMs = performance.now();
    try {
      // 1. Tenta Redis L2 compartilhado (isolado por origem) antes de consultar o banco
      const l2Read = bypassCache
        ? null
        : await getRedisPublicVisibilityWithFence({
            redisOverride,
            sourceScope: activeSource,
          });
      if (l2Read && l2Read.status === "hit" && l2Read.data) {
        const ctx = deserializeVisibilityContext(l2Read.data);
        if (requestEpoch === visibilityCacheEpoch) {
          cachedVisibilityContext = {
            ctx,
            timestamp: Date.now(),
            source: activeSource,
          };
        }
        emitCacheDiagnostic({
          domain: "visibility",
          event: "l2_hit",
          durationMs: performance.now() - startMs,
        });
        return ctx;
      }

      emitCacheDiagnostic({
        domain: "visibility",
        event: "miss",
        status: l2Read ? resolveRedisReadDiagnosticStatus(l2Read) : "bypass",
      });

      let usedTursoSchemaFallback = false;
      const loadFromDb = async (): Promise<VisibilityIndexContext> => {
        const dbStart = performance.now();
        let catalogRows: VisibilityDbCatalogRow[];
        let aliasRows: VisibilityDbAliasRow[];
        let effectiveSource: CatalogReadSource = activeSource;
        try {
          if (options?.queryRows) {
            const customRows = await options.queryRows();
            catalogRows = customRows.catalogRows;
            aliasRows = customRows.aliasRows;
          } else if (activeSource === "turso") {
            try {
              const { queryTursoPublicVisibilityRows } = await loadTursoCatalogRead();
              const tursoRows = await queryTursoPublicVisibilityRows();
              catalogRows = tursoRows.catalogRows;
              aliasRows = tursoRows.aliasRows;
            } catch (tursoErr) {
              if (!isTursoSchemaNotReadyError(tursoErr) || options?.allowNeonFallback === false) {
                throw tursoErr;
              }
              usedTursoSchemaFallback = true;
              effectiveSource = "neon";
              logTursoSchemaFallbackWarning("public_visibility", tursoErr);
              if (isCoreCatalogDatabaseConfigured()) {
                const adminRows = await queryVisibilityRowsFromSql(await getCoreCatalogSql());
                catalogRows = adminRows.catalogRows;
                aliasRows = adminRows.aliasRows;
              } else {
                catalogRows = [];
                aliasRows = [];
              }
            }
          } else {
            if (isCoreCatalogDatabaseConfigured()) {
              const adminRows = await queryVisibilityRowsFromSql(await getCoreCatalogSql());
              catalogRows = adminRows.catalogRows;
              aliasRows = adminRows.aliasRows;
            } else {
              catalogRows = [];
              aliasRows = [];
            }
          }
          emitCacheDiagnostic({
            domain: "visibility",
            event: effectiveSource === "turso" ? "turso_query" : "neon_query",
            count: catalogRows.length + aliasRows.length,
            durationMs: performance.now() - dbStart,
          });
          return buildServerVisibilityContextFromRows(catalogRows, aliasRows);
        } catch (dbErr) {
          emitCacheDiagnostic({
            domain: "visibility",
            event: effectiveSource === "turso" ? "turso_query_error" : "neon_query_error",
            durationMs: performance.now() - dbStart,
            error: dbErr instanceof Error ? dbErr.message : String(dbErr),
          });
          throw dbErr;
        }
      };

      // 2. Proteção distribuída contra stampede em miss de Redis (apenas quando cache ativo)
      if (bypassCache) {
        return await loadFromDb();
      }
      const ownerToken = createLockOwnerToken();
      const lock = await acquirePublicVisibilityLock(ownerToken, {
        redisOverride,
        sourceScope: activeSource,
      });

      if (lock.acquired) {
        try {
          const doubleCheck = await getRedisPublicVisibilityWithFence({
            redisOverride,
            sourceScope: activeSource,
          });
          if (doubleCheck.status === "hit" && doubleCheck.data) {
            const ctx = deserializeVisibilityContext(doubleCheck.data);
            if (requestEpoch === visibilityCacheEpoch) {
              cachedVisibilityContext = {
                ctx,
                timestamp: Date.now(),
                source: activeSource,
              };
            }
            emitCacheDiagnostic({
              domain: "visibility",
              event: "l2_hit",
              status: "double_check",
            });
            return ctx;
          }

          const expectedGens =
            doubleCheck.status === "miss" ? doubleCheck.gens : lock.generations;
          const ctx = await loadFromDb();
          if (!usedTursoSchemaFallback && requestEpoch === visibilityCacheEpoch) {
            cachedVisibilityContext = {
              ctx,
              timestamp: Date.now(),
              source: activeSource,
            };
            await setRedisPublicVisibilityWithFence(
              serializeVisibilityContext(ctx),
              expectedGens,
              { redisOverride, sourceScope: activeSource },
            );
            emitCacheDiagnostic({
              domain: "visibility",
              event: "rebuild",
              durationMs: performance.now() - startMs,
            });
          }
          return ctx;
        } finally {
          await releasePublicVisibilityLock(ownerToken, {
            redisOverride,
            sourceScope: activeSource,
          });
        }
      }

      if (lock.status === "busy") {
        await waitShortJitter(40);
        const retryRead = await getRedisPublicVisibilityWithFence({
          redisOverride,
          sourceScope: activeSource,
        });
        if (retryRead.status === "hit" && retryRead.data) {
          const ctx = deserializeVisibilityContext(retryRead.data);
          if (requestEpoch === visibilityCacheEpoch) {
            cachedVisibilityContext = {
              ctx,
              timestamp: Date.now(),
              source: activeSource,
            };
          }
          emitCacheDiagnostic({
            domain: "visibility",
            event: "l2_hit",
            status: "after_lock_wait",
          });
          return ctx;
        }
      }

      const ctx = await loadFromDb();
      if (!bypassCache && !usedTursoSchemaFallback && requestEpoch === visibilityCacheEpoch) {
        cachedVisibilityContext = {
          ctx,
          timestamp: Date.now(),
          source: activeSource,
        };
        if (l2Read && l2Read.status === "miss" && l2Read.gens) {
          await setRedisPublicVisibilityWithFence(
            serializeVisibilityContext(ctx),
            l2Read.gens,
            { redisOverride, sourceScope: activeSource },
          );
        }
      }
      return ctx;
    } catch (err) {
      emitCacheDiagnostic({
        domain: "visibility",
        event: "rebuild_failure",
        error: err instanceof Error ? err.message : String(err),
        ...(activeSource !== "turso" ? { meta: { usedFallback: true } } : {}),
      });
      if (activeSource === "turso") {
        throw err;
      }
      console.warn(
        "[public-visibility] Falha ao carregar índice de visibilidade (mantendo bloqueio mínimo de IDs e CN):",
        err instanceof Error ? err.message : err,
      );
      return EMPTY_PUBLIC_VISIBILITY_CONTEXT;
    } finally {
      if (!bypassCache && inFlightVisibilityBySource.get(activeSource) === flightRef) {
        inFlightVisibilityBySource.delete(activeSource);
      }
    }
  })();

  if (!bypassCache) {
    flightRef = flight;
    inFlightVisibilityBySource.set(activeSource, flight);
  }
  return flight;
}

export async function isServerPubliclyBlockedId(
  id: string | number | null | undefined,
  sqlOverride?: Sql,
): Promise<boolean> {
  const ctx = await getServerPublicVisibilityContext(sqlOverride);
  return isPubliclyBlockedId(id, ctx);
}

export async function isServerPubliclyBlockedAnime(
  candidate: VisibilityAnimeCandidate | null | undefined,
  sqlOverride?: Sql,
): Promise<boolean> {
  if (!candidate) return false;
  if (isPubliclyBlockedAnime(candidate, EMPTY_PUBLIC_VISIBILITY_CONTEXT)) {
    return true;
  }
  const ctx = await getServerPublicVisibilityContext(sqlOverride);
  return isPubliclyBlockedAnime(candidate, ctx);
}

export async function filterServerPublicAnimes<
  T extends VisibilityAnimeCandidate,
>(
  items: ReadonlyArray<T> | null | undefined,
  sqlOverride?: Sql,
): Promise<T[]> {
  if (!Array.isArray(items) || items.length === 0) return [];
  const ctx = await getServerPublicVisibilityContext(sqlOverride);
  return filterPublicAnimes(items, ctx);
}

import { createServerOnlyFn } from "@tanstack/react-start";
import { getSql, type Sql } from "@/lib/db";
import {
  getHikariAdminSql,
  isHikariAdminDbActive,
} from "@/lib/hikari-admin-db.server";
import {
  buildServerVisibilityContextFromRows,
  bumpSharedPublicVisibilityEpoch,
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  filterPublicAnimes,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
  normalizeCountryOfOrigin,
  type VisibilityAnimeCandidate,
  type VisibilityDbAliasRow,
  type VisibilityDbCatalogRow,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import { parseEpisodeHistoryArray } from "@/lib/anime-identity";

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
const inFlightVisibilityBySource = new Map<
  CatalogReadSource,
  Promise<VisibilityIndexContext>
>();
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
  if (sourceScope) {
    return invalidateRedisPublicVisibility(redisOverride, sourceScope);
  }
  const [neonRes, tursoRes] = await Promise.all([
    invalidateRedisPublicVisibility(redisOverride, "neon"),
    invalidateRedisPublicVisibility(redisOverride, "turso"),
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
  return { ok: false, error: errors.join("; ") };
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

async function queryVisibilityRowsFromSql(
  sql: Sql,
  options?: { strictAliasErrors?: boolean },
): Promise<{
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
         "duplicate_of_id" AS "duplicateOfId",
         COALESCE("hidden", false) AS "hidden",
         "archived_at" AS "archivedAt"
       FROM "catalog_anime";`,
    );
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "42703") {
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
      } catch (err2: unknown) {
        if ((err2 as { code?: string } | null)?.code === "42703") {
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
          throw err2;
        }
      }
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
         "kitsu_id" AS "kitsuId",
         "archived_at" AS "archivedAt"
       FROM "catalog_anime_id_alias";`,
    );
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "42703") {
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
      } catch (err2: unknown) {
        const code2 = (err2 as { code?: string } | null)?.code;
        if (options?.strictAliasErrors && code2 !== "42P01") {
          throw err2;
        }
        aliasRows = [];
      }
    } else if (options?.strictAliasErrors && code !== "42P01") {
      throw err;
    } else {
      aliasRows = [];
    }
  }

  return {
    catalogRows: Array.isArray(catalogRows) ? catalogRows : [],
    aliasRows: Array.isArray(aliasRows) ? aliasRows : [],
  };
}

function mergeVisibilityRowsWithAdminPrecedence(
  tursoRows: {
    catalogRows: ReadonlyArray<VisibilityDbCatalogRow>;
    aliasRows: ReadonlyArray<VisibilityDbAliasRow>;
  },
  adminRows: {
    catalogRows: ReadonlyArray<VisibilityDbCatalogRow>;
    aliasRows: ReadonlyArray<VisibilityDbAliasRow>;
  },
): {
  catalogRows: VisibilityDbCatalogRow[];
  aliasRows: VisibilityDbAliasRow[];
} {
  const catalogById = new Map<string, VisibilityDbCatalogRow>();
  for (const row of tursoRows.catalogRows) {
    const id = row.id?.trim();
    if (id) catalogById.set(id, row);
  }
  for (const row of adminRows.catalogRows) {
    const id = row.id?.trim();
    if (id) catalogById.set(id, row);
  }

  const aliasByOldId = new Map<string, VisibilityDbAliasRow>();
  for (const row of tursoRows.aliasRows) {
    const oldId = row.oldId?.trim();
    if (oldId) aliasByOldId.set(oldId, row);
  }
  for (const row of adminRows.aliasRows) {
    const oldId = row.oldId?.trim();
    if (oldId) aliasByOldId.set(oldId, row);
  }

  return {
    catalogRows: Array.from(catalogById.values()),
    aliasRows: Array.from(aliasByOldId.values()),
  };
}

export interface PublicVisibilityServerOptions {
  redisOverride?: RedisEvalClient | null;
  sourceOverride?: CatalogReadSource;
  bypassCache?: boolean;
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
      let adminMergeFailed = false;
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
              if (isHikariAdminDbActive()) {
                try {
                  const adminSql = await getHikariAdminSql();
                  const adminRows = await queryVisibilityRowsFromSql(adminSql, {
                    strictAliasErrors: true,
                  });
                  const merged = mergeVisibilityRowsWithAdminPrecedence(
                    { catalogRows, aliasRows },
                    adminRows,
                  );
                  catalogRows = merged.catalogRows;
                  aliasRows = merged.aliasRows;
                } catch (adminErr) {
                  // Evita envenenar L1/L2 com visCtx parcial sem aliases do ADMIN;
                  // executeGetHomePublicEpisodes seguirá falhando fechado via HIKARI_ADMIN_QUERY_ERROR.
                  adminMergeFailed = true;
                  console.warn(
                    "[public-visibility] Falha ao mesclar aliases/visibilidade do HIKARI ADMIN (ignorando cache desta leitura):",
                    adminErr instanceof Error ? adminErr.message : adminErr,
                  );
                }
              }
            } catch (tursoErr) {
              if (!isTursoSchemaNotReadyError(tursoErr)) {
                throw tursoErr;
              }
              usedTursoSchemaFallback = true;
              effectiveSource = "neon";
              logTursoSchemaFallbackWarning("public_visibility", tursoErr);
              const pgSql = isHikariAdminDbActive()
                ? await getHikariAdminSql()
                : await getSql();
              const neonRows = await queryVisibilityRowsFromSql(pgSql);
              catalogRows = neonRows.catalogRows;
              aliasRows = neonRows.aliasRows;
            }
          } else {
            const pgSql = isHikariAdminDbActive()
              ? await getHikariAdminSql()
              : await getSql();
            const neonRows = await queryVisibilityRowsFromSql(pgSql);
            catalogRows = neonRows.catalogRows;
            aliasRows = neonRows.aliasRows;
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
          if (!usedTursoSchemaFallback && !adminMergeFailed && requestEpoch === visibilityCacheEpoch) {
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
      if (!bypassCache && !usedTursoSchemaFallback && !adminMergeFailed && requestEpoch === visibilityCacheEpoch) {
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

export interface AdminEpisodeVisibilityCheckInput {
  id: string;
  animeId: string;
  animeDuplicateOfId?: string | null;
}

export interface AdminEpisodeVisibilityResult {
  blockedEpisodeIds: Set<string>;
  blockedAnimeIds: Set<string>;
}

const MAX_ADMIN_VISIBILITY_HOPS = 6;

/**
 * Valida episódios vindos do Turso contra o estado atual somente-leitura do HIKARI ADMIN.
 * Bloqueia:
 * - episódios existentes no ADMIN com `published = false`;
 * - episódios ausentes em `catalog_episode` no ADMIN que constam explicitamente no histórico
 *   de exclusão (`episode_history` em `catalog_anime` ou `catalog_anime_id_alias`);
 * - animes (diretos, atribuídos ao episódio no ADMIN, ou resolvidos via `catalog_anime_id_alias`
 *   e `duplicate_of_id` em cadeia) com `hidden = true`, `archived_at IS NOT NULL`, `country_of_origin = 'CN'`
 *   ou alias tombstone arquivado (`current_id IS NULL AND archived_at IS NOT NULL`).
 * Não bloqueia um episódio apenas por estar ausente em `catalog_episode` no ADMIN sem evidência de exclusão.
 */
export async function resolveAdminEpisodeVisibilityBlocks(
  episodes: ReadonlyArray<AdminEpisodeVisibilityCheckInput>,
  options?: { sqlOverride?: Sql },
): Promise<AdminEpisodeVisibilityResult> {
  const blockedEpisodeIds = new Set<string>();
  const blockedAnimeIds = new Set<string>();
  if (episodes.length === 0) {
    return { blockedEpisodeIds, blockedAnimeIds };
  }

  const sql = options?.sqlOverride ?? (await getHikariAdminSql());
  const episodeIds = Array.from(
    new Set(
      episodes
        .map((ep) => (typeof ep.id === "string" ? ep.id.trim() : ""))
        .filter(Boolean),
    ),
  );
  const initialAnimeIds = new Set<string>();
  const epToAnimeIds = new Map<string, Set<string>>();
  const existingAdminEpisodeIds = new Set<string>();

  for (const ep of episodes) {
    const epId = typeof ep.id === "string" ? ep.id.trim() : "";
    const animeId = typeof ep.animeId === "string" ? ep.animeId.trim() : "";
    const dupId =
      typeof ep.animeDuplicateOfId === "string"
        ? ep.animeDuplicateOfId.trim()
        : "";
    if (epId && !epToAnimeIds.has(epId)) {
      epToAnimeIds.set(epId, new Set<string>());
    }
    if (animeId) {
      initialAnimeIds.add(animeId);
      if (epId) epToAnimeIds.get(epId)!.add(animeId);
    }
    if (dupId) {
      initialAnimeIds.add(dupId);
      if (epId) epToAnimeIds.get(epId)!.add(dupId);
    }
  }

  if (episodeIds.length > 0) {
    const adminEpRows = await sql.query<{
      id: string;
      animeId: string | null;
      published: boolean;
    }>(
      `SELECT "id", "animeId", COALESCE("published", false) AS "published"
       FROM "catalog_episode"
       WHERE "id" = ANY($1::text[]);`,
      [episodeIds],
    );
    for (const row of Array.isArray(adminEpRows) ? adminEpRows : []) {
      const epId = typeof row.id === "string" ? row.id.trim() : "";
      if (!epId) continue;
      existingAdminEpisodeIds.add(epId);
      if (!row.published) {
        blockedEpisodeIds.add(epId);
      }
      const adminAnimeId =
        typeof row.animeId === "string" ? row.animeId.trim() : "";
      if (adminAnimeId) {
        initialAnimeIds.add(adminAnimeId);
        if (!epToAnimeIds.has(epId)) {
          epToAnimeIds.set(epId, new Set<string>());
        }
        epToAnimeIds.get(epId)!.add(adminAnimeId);
      }
    }
  }

  const aliasMap = new Map<
    string,
    { currentId: string | null; archivedAt: unknown }
  >();
  const animeMap = new Map<
    string,
    {
      hidden: boolean;
      archivedAt: unknown;
      countryOfOrigin: string | null;
      duplicateOfId: string | null;
    }
  >();
  const deletedEpisodeIdsByAnimeId = new Map<string, Set<string>>();
  const recordHistoryForAnime = (
    targetAnimeId: string | null | undefined,
    rawHistory: unknown,
  ) => {
    const cleanTarget =
      typeof targetAnimeId === "string" ? targetAnimeId.trim() : "";
    if (!cleanTarget || rawHistory == null) return;
    const entries = parseEpisodeHistoryArray(rawHistory);
    if (entries.length === 0) return;
    let set = deletedEpisodeIdsByAnimeId.get(cleanTarget);
    if (!set) {
      set = new Set<string>();
      deletedEpisodeIdsByAnimeId.set(cleanTarget, set);
    }
    for (const entry of entries) {
      if (entry.episodeId) {
        set.add(entry.episodeId);
      }
    }
  };

  const inspectedIds = new Set<string>();
  let frontier = new Set<string>(initialAnimeIds);
  let supportsExtendedCols = true;
  let supportsAnimeHistoryFallbackCol = true;
  let supportsAliasHistoryCol = true;

  for (let hop = 0; hop < MAX_ADMIN_VISIBILITY_HOPS && frontier.size > 0; hop += 1) {
    const batch = Array.from(frontier).filter((id) => !inspectedIds.has(id));
    if (batch.length === 0) break;
    const batchSet = new Set<string>(batch);
    for (const id of batch) inspectedIds.add(id);
    frontier = new Set<string>();

    const [aliasRows, animeRows] = await Promise.all([
      (async () => {
        if (supportsAliasHistoryCol) {
          try {
            return await sql.query<{
              old_id: string;
              current_id: string | null;
              archived_at: unknown;
              episode_history?: unknown;
            }>(
              `SELECT "old_id", "current_id", "archived_at", "episode_history"
               FROM "catalog_anime_id_alias"
               WHERE "old_id" = ANY($1::text[])
                  OR "current_id" = ANY($1::text[]);`,
              [batch],
            );
          } catch (err: unknown) {
            if ((err as { code?: string } | null)?.code === "42703") {
              supportsAliasHistoryCol = false;
            } else {
              throw err;
            }
          }
        }
        return sql.query<{
          old_id: string;
          current_id: string | null;
          archived_at: unknown;
          episode_history?: unknown;
        }>(
          `SELECT "old_id", "current_id", "archived_at"
           FROM "catalog_anime_id_alias"
           WHERE "old_id" = ANY($1::text[]);`,
          [batch],
        );
      })(),
      (async () => {
        if (supportsExtendedCols) {
          try {
            return await sql.query<{
              id: string;
              hidden: boolean;
              archived_at: unknown;
              country_of_origin?: string | null;
              duplicate_of_id?: string | null;
              episode_history?: unknown;
            }>(
              `SELECT "id",
                      COALESCE("hidden", false) AS "hidden",
                      "archived_at",
                      "country_of_origin",
                      "duplicate_of_id",
                      "episode_history"
               FROM "catalog_anime"
               WHERE "id" = ANY($1::text[]);`,
              [batch],
            );
          } catch (err: unknown) {
            if ((err as { code?: string } | null)?.code === "42703") {
              supportsExtendedCols = false;
            } else {
              throw err;
            }
          }
        }
        if (supportsAnimeHistoryFallbackCol) {
          try {
            return await sql.query<{
              id: string;
              hidden: boolean;
              archived_at: unknown;
              country_of_origin?: string | null;
              duplicate_of_id?: string | null;
              episode_history?: unknown;
            }>(
              `SELECT "id",
                      COALESCE("hidden", false) AS "hidden",
                      "archived_at",
                      "episode_history"
               FROM "catalog_anime"
               WHERE "id" = ANY($1::text[]);`,
              [batch],
            );
          } catch (err: unknown) {
            if ((err as { code?: string } | null)?.code === "42703") {
              supportsAnimeHistoryFallbackCol = false;
            } else {
              throw err;
            }
          }
        }
        return sql.query<{
          id: string;
          hidden: boolean;
          archived_at: unknown;
          country_of_origin?: string | null;
          duplicate_of_id?: string | null;
          episode_history?: unknown;
        }>(
          `SELECT "id",
                  COALESCE("hidden", false) AS "hidden",
                  "archived_at"
           FROM "catalog_anime"
           WHERE "id" = ANY($1::text[]);`,
          [batch],
        );
      })(),
    ]);

    for (const row of Array.isArray(aliasRows) ? aliasRows : []) {
      const oldId = typeof row.old_id === "string" ? row.old_id.trim() : "";
      if (!oldId) continue;
      const currentId =
        typeof row.current_id === "string" && row.current_id.trim()
          ? row.current_id.trim()
          : null;
      if (batchSet.has(oldId)) {
        aliasMap.set(oldId, { currentId, archivedAt: row.archived_at ?? null });
        if (currentId && !inspectedIds.has(currentId)) {
          frontier.add(currentId);
        }
        recordHistoryForAnime(oldId, row.episode_history);
      }
      if (currentId && batchSet.has(currentId)) {
        recordHistoryForAnime(currentId, row.episode_history);
      }
    }

    for (const row of Array.isArray(animeRows) ? animeRows : []) {
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!id) continue;
      const dupId =
        typeof row.duplicate_of_id === "string" && row.duplicate_of_id.trim()
          ? row.duplicate_of_id.trim()
          : null;
      animeMap.set(id, {
        hidden: Boolean(row.hidden),
        archivedAt: row.archived_at ?? null,
        countryOfOrigin: normalizeCountryOfOrigin(row.country_of_origin),
        duplicateOfId: dupId,
      });
      recordHistoryForAnime(id, row.episode_history);
      if (dupId && !inspectedIds.has(dupId)) {
        frontier.add(dupId);
      }
    }
  }

  const isAnimeChainBlocked = (startId: string): boolean => {
    const visited = new Set<string>();
    const stack = [startId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (!cur || visited.has(cur)) continue;
      visited.add(cur);

      const alias = aliasMap.get(cur);
      if (alias) {
        if (alias.currentId === null && alias.archivedAt != null) {
          return true;
        }
        if (alias.currentId) {
          stack.push(alias.currentId);
        }
      }

      const anime = animeMap.get(cur);
      if (anime) {
        if (anime.hidden || anime.archivedAt != null) {
          return true;
        }
        if (anime.countryOfOrigin === "CN") {
          return true;
        }
        if (anime.duplicateOfId) {
          stack.push(anime.duplicateOfId);
        }
      }
    }
    return false;
  };

  const isEpisodeExplicitlyDeletedInChain = (
    epId: string,
    startId: string,
  ): boolean => {
    const visited = new Set<string>();
    const stack = [startId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (!cur || visited.has(cur)) continue;
      visited.add(cur);

      if (deletedEpisodeIdsByAnimeId.get(cur)?.has(epId)) {
        return true;
      }

      const alias = aliasMap.get(cur);
      if (alias?.currentId) {
        stack.push(alias.currentId);
      }
      const anime = animeMap.get(cur);
      if (anime?.duplicateOfId) {
        stack.push(anime.duplicateOfId);
      }
    }
    return false;
  };

  for (const animeId of initialAnimeIds) {
    if (isAnimeChainBlocked(animeId)) {
      blockedAnimeIds.add(animeId);
    }
  }

  for (const [epId, linkedAnimeIds] of epToAnimeIds.entries()) {
    const isAbsentFromAdminCatalog = !existingAdminEpisodeIds.has(epId);
    for (const animeId of linkedAnimeIds) {
      if (
        blockedAnimeIds.has(animeId) ||
        (isAbsentFromAdminCatalog &&
          isEpisodeExplicitlyDeletedInChain(epId, animeId))
      ) {
        blockedEpisodeIds.add(epId);
        break;
      }
    }
  }

  return { blockedEpisodeIds, blockedAnimeIds };
}

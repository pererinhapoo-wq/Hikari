import {
  resolveAnimeCandidateIdsFromDb,
  resolveEquivalentEpisodeIdsFromDb,
} from "@/lib/anime-identity";
import { getCore2Sql, isCore2Configured } from "@/lib/core2-db";
import type { Sql } from "@/lib/db";
import { getConfiguredCatalogReadSource } from "@/lib/turso-catalog-config";

export interface ResolvedCommentAnimeCandidates {
  canonicalId: string;
  candidateIds: string[];
  resolvedFromAliasId?: string;
}

export interface ResolvedCommentEpisodeCandidates {
  canonicalEpisodeId: string;
  candidateEpisodeIds: string[];
}

export interface ResolveCommentIdentityDeps {
  ensureCoreSql: () => Promise<Sql>;
  /** Explicit override used by tests or callers controlling anime identity resolution. */
  resolveAnimeCandidates?: (
    animeId: string,
  ) => Promise<ResolvedCommentAnimeCandidates>;
  /** Explicit override used by tests or callers controlling episode identity resolution. */
  resolveEquivalentEpisodeIds?: (
    candidateAnimeIds: string[],
    episodeId: string,
  ) => Promise<ResolvedCommentEpisodeCandidates>;
  /** Forces the catalog read source when testing without mutating process.env. */
  catalogReadSourceOverride?: "neon" | "turso";
}

function resolveCatalogSource(override?: "neon" | "turso"): "neon" | "turso" {
  if (override) return override;
  return getConfiguredCatalogReadSource();
}

/**
 * Resolves canonical anime ID and alias candidate IDs for comment rooms
 * without touching legacy CORE when HIKARI_CATALOG_READ_SOURCE=turso.
 *
 * Strictly deterministic: never silently falls back between Turso and CORE.
 */
export async function resolveCommentAnimeCandidateIds(
  animeId: string,
  deps: ResolveCommentIdentityDeps,
): Promise<ResolvedCommentAnimeCandidates> {
  const cleanId = animeId.trim();
  if (!cleanId) {
    return { canonicalId: "", candidateIds: [] };
  }

  if (deps.resolveAnimeCandidates) {
    return deps.resolveAnimeCandidates(cleanId);
  }

  const activeSource = resolveCatalogSource(deps.catalogReadSourceOverride);
  if (activeSource === "turso") {
    const { resolveTursoAnimeCandidateIds } = await import(
      "@/lib/turso-catalog-read.server"
    );
    const tursoInfo = await resolveTursoAnimeCandidateIds(cleanId);
    const candidateIds =
      tursoInfo.candidateIds.length > 0 ? tursoInfo.candidateIds : [cleanId];
    return {
      canonicalId: tursoInfo.canonicalId || cleanId,
      candidateIds,
      resolvedFromAliasId: tursoInfo.resolvedFromAliasId,
    };
  }

  try {
    const coreSql = await deps.ensureCoreSql();
    const dbInfo = await resolveAnimeCandidateIdsFromDb(coreSql, cleanId);
    return {
      canonicalId: dbInfo.canonicalId || cleanId,
      candidateIds:
        dbInfo.candidateIds.length > 0 ? dbInfo.candidateIds : [cleanId],
      resolvedFromAliasId: dbInfo.resolvedFromAliasId,
    };
  } catch (err) {
    console.warn(
      "[comments-identity] Catálogo CORE indisponível no modo neon; usando animeId direto:",
      err instanceof Error ? err.message : err,
    );
    return { canonicalId: cleanId, candidateIds: [cleanId] };
  }
}

/**
 * Resolves equivalent episode IDs matching (seasonNumber, number) for comment rooms
 * without touching legacy CORE when HIKARI_CATALOG_READ_SOURCE=turso.
 *
 * Strictly deterministic: never silently falls back between Turso and CORE.
 */
export async function resolveCommentEquivalentEpisodeIds(
  canonicalAnimeId: string,
  candidateAnimeIds: string[],
  episodeId: string,
  deps: ResolveCommentIdentityDeps,
): Promise<ResolvedCommentEpisodeCandidates> {
  const cleanEpId = episodeId.trim();
  if (!cleanEpId) {
    return { canonicalEpisodeId: "", candidateEpisodeIds: [] };
  }
  if (cleanEpId === "anime") {
    return { canonicalEpisodeId: "anime", candidateEpisodeIds: ["anime"] };
  }

  if (deps.resolveEquivalentEpisodeIds) {
    return deps.resolveEquivalentEpisodeIds(candidateAnimeIds, cleanEpId);
  }

  const activeSource = resolveCatalogSource(deps.catalogReadSourceOverride);
  if (activeSource === "turso") {
    const lookupAnimeId = canonicalAnimeId.trim() || candidateAnimeIds[0]?.trim() || "";
    if (!lookupAnimeId) {
      return { canonicalEpisodeId: cleanEpId, candidateEpisodeIds: [cleanEpId] };
    }

    const { getTursoPublishedEpisodes } = await import(
      "@/lib/turso-catalog-read.server"
    );
    const epData = await getTursoPublishedEpisodes(lookupAnimeId, {
      includeBlocked: true,
    });
    const matched = epData.episodes.find((ep) => ep.id === cleanEpId);
    if (!matched) {
      return { canonicalEpisodeId: cleanEpId, candidateEpisodeIds: [cleanEpId] };
    }

    const targetSeason = Math.trunc(Number(matched.seasonNumber ?? 1));
    const targetNumber = Math.trunc(Number(matched.number));
    const equivalents = epData.episodes.filter(
      (ep) =>
        Math.trunc(Number(ep.seasonNumber ?? 1)) === targetSeason &&
        Math.trunc(Number(ep.number)) === targetNumber,
    );

    const candidateSet = new Set<string>([cleanEpId]);
    for (const eq of equivalents) {
      if (eq.id) candidateSet.add(eq.id);
    }

    const canonicalEp =
      equivalents.find((ep) => ep.animeId === lookupAnimeId) ?? matched;

    return {
      canonicalEpisodeId: canonicalEp.id || cleanEpId,
      candidateEpisodeIds: Array.from(candidateSet),
    };
  }

  try {
    const coreSql = await deps.ensureCoreSql();
    return await resolveEquivalentEpisodeIdsFromDb(
      coreSql,
      candidateAnimeIds,
      cleanEpId,
    );
  } catch (err) {
    console.warn(
      "[comments-identity] Catálogo CORE indisponível no modo neon; usando episodeId direto:",
      err instanceof Error ? err.message : err,
    );
    return { canonicalEpisodeId: cleanEpId, candidateEpisodeIds: [cleanEpId] };
  }
}

/**
 * Selects the SQL client used to hydrate `"user"` rows (`id`, `name`, `image`)
 * for comment authors:
 * - Explicit `getAuthSql` override wins.
 * - Explicit `getSql` override (used by unit tests with PGLite CORE) is respected.
 * - Otherwise, when HIKARI CORE 2 (`DATABASE_URL_CORE_2`) is configured, reads
 *   exclusively from CORE 2 (the authoritative Better Auth user store).
 * - Falls back to `ensureCoreSql()` only when CORE 2 is not configured.
 */
export async function resolveCommentAuthUserSql(deps: {
  getAuthSql?: () => Promise<Sql>;
  hasExplicitCoreSqlOverride: boolean;
  ensureCoreSql: () => Promise<Sql>;
}): Promise<Sql> {
  if (deps.getAuthSql) {
    return deps.getAuthSql();
  }
  if (!deps.hasExplicitCoreSqlOverride && isCore2Configured()) {
    return getCore2Sql();
  }
  return deps.ensureCoreSql();
}

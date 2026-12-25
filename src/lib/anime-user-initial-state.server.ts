import type { Sql } from "@/lib/db";
import {
  lookupCatalogRowForTracking,
} from "@/lib/tracking-canonical";
import {
  extractIdentityFromSnapshot,
  inferIsDubbedFromTitles,
  isTitleFallbackCompatible,
  resolveAnimeCandidateIdsFromDb,
  rowIsDubbed,
} from "@/lib/anime-identity";
import type {
  AnimeUserInitialState,
  TrackingStatus,
} from "@/types/profile-tracking";

export interface FetchAnimeUserInitialStateInput {
  animeId: string;
  candidateIds?: string[];
  titles?: string[];
}

export interface AnimeUserInitialStateDeps {
  getSql: () => Promise<Sql>;
  currentRequestHasPotentialCredentials: () => boolean;
  markCurrentSsrResponsePrivate: () => void;
  resolveAnimeCandidateIdsFromDb?: typeof resolveAnimeCandidateIdsFromDb;
  lookupCatalogRowForTracking?: typeof lookupCatalogRowForTracking;
}

/**
 * Implementação real de servidor para `fetchAnimeUserInitialState`.
 * Separada para permitir execução direta do handler em testes integrados
 * com mocks controlados de SQL e cache/autenticação SSR.
 */
export async function executeFetchAnimeUserInitialState(
  params: {
    userId: string | null;
    data: FetchAnimeUserInitialStateInput;
  },
  depsOverride?: Partial<AnimeUserInitialStateDeps>,
): Promise<AnimeUserInitialState | null> {
  const resolveCredentials =
    depsOverride?.currentRequestHasPotentialCredentials ??
    (await import("@/lib/ssr-cache-headers.server"))
      .currentRequestHasPotentialCredentials;
  const markPrivate =
    depsOverride?.markCurrentSsrResponsePrivate ??
    (await import("@/lib/ssr-cache-headers.server"))
      .markCurrentSsrResponsePrivate;

  const { userId, data } = params;
  if (userId || resolveCredentials()) {
    markPrivate();
  }

  if (!userId) {
    return null;
  }

  const dbMod = await import("@/lib/db");
  if (!depsOverride?.getSql && dbMod.isLegacyCoreDisabled()) {
    return null;
  }
  const getSqlFn = depsOverride?.getSql ?? dbMod.getSql;
  const resolveCandidateIdsFn =
    depsOverride?.resolveAnimeCandidateIdsFromDb ??
    resolveAnimeCandidateIdsFromDb;
  const lookupCatalogRowFn =
    depsOverride?.lookupCatalogRowForTracking ?? lookupCatalogRowForTracking;

  try {
    const sql = await getSqlFn();
    const rawCandidateIds = [data.animeId, ...(data.candidateIds ?? [])]
      .map((id) => (typeof id === "string" ? id.trim() : ""))
      .filter(Boolean);

    let catalogRow: Awaited<ReturnType<typeof lookupCatalogRowForTracking>> =
      null;
    try {
      const [dbResolution, resolvedCatalog] = await Promise.all([
        resolveCandidateIdsFn(sql, data.animeId),
        lookupCatalogRowFn(sql, data.animeId),
      ]);
      rawCandidateIds.push(...dbResolution.candidateIds);
      catalogRow = resolvedCatalog;
      if (catalogRow) {
        rawCandidateIds.push(catalogRow.id);
        if (!rowIsDubbed(catalogRow)) {
          if (catalogRow.anilistId && catalogRow.anilistId > 0) {
            rawCandidateIds.push(String(catalogRow.anilistId));
          }
          if (catalogRow.malId && catalogRow.malId > 0) {
            rawCandidateIds.push(`mal-${catalogRow.malId}`);
            rawCandidateIds.push(String(catalogRow.malId));
          }
          if (catalogRow.kitsuId && catalogRow.kitsuId > 0) {
            rawCandidateIds.push(`kitsu-${catalogRow.kitsuId}`);
            rawCandidateIds.push(String(catalogRow.kitsuId));
          }
        }
      }
    } catch {
      // Ignora erro se registro do anime ainda não existe
    }

    const candidateIds = Array.from(new Set(rawCandidateIds));
    if (candidateIds.length === 0) {
      return null;
    }

    const titlesList = [
      catalogRow?.title,
      catalogRow?.titleRomaji,
      catalogRow?.titleEnglish,
      catalogRow?.titleNative,
      ...(data.titles ?? []),
    ]
      .map((t) => (typeof t === "string" ? t.toLowerCase().trim() : ""))
      .filter(Boolean);
    const normalizedTitles = new Set(titlesList);
    const targetIsDubbed = inferIsDubbedFromTitles({
      title: catalogRow?.title ?? data.titles?.[0] ?? null,
      titleRomaji: catalogRow?.titleRomaji ?? data.titles?.[1] ?? null,
      titleEnglish: catalogRow?.titleEnglish ?? data.titles?.[2] ?? null,
      titleNative: catalogRow?.titleNative ?? data.titles?.[3] ?? null,
    });
    const targetTitleNorms = Array.from(normalizedTitles);

    // Executa todas as 4 consultas independentes em paralelo para reduzir latência de round-trips
    const [trackingRows, favoriteRows, progressRows, watchedRows] =
      await Promise.all([
        sql.query<{
          userId: string;
          animeId: string;
          status: TrackingStatus;
          score: string | number | null;
          episodesWatched: number;
          animeSnapshot: unknown;
          createdAt: string;
          updatedAt: string;
        }>(
          `SELECT
             uat."userId",
             uat."animeId",
             uat."status",
             uat."score",
             uat."episodesWatched",
             uat."animeSnapshot",
             uat."createdAt",
             uat."updatedAt"
           FROM "user_anime_tracking" uat
           WHERE uat."userId" = $1
             AND (
               uat."animeId" = ANY($2::text[])
               OR ($3::text[] IS NOT NULL AND array_length($3::text[], 1) > 0 AND LOWER(TRIM(COALESCE(uat."animeSnapshot"->>'title', uat."animeSnapshot"->>'titleRomaji', uat."animeSnapshot"->>'titleEnglish', ''))) = ANY($3::text[]))
             )
           ORDER BY uat."updatedAt" DESC;`,
          [userId, candidateIds, titlesList.length > 0 ? titlesList : null],
        ),
        sql.query<{
          id: string;
          targetType: "anime" | "character" | "studio" | "company" | "person";
          targetId: string;
          title: string | null;
          nativeTitle: string | null;
          animeFormat: string | null;
          animeYear: number | null;
          animeAnilistId: number | null;
          animeMalId: number | null;
          animeKitsuId: number | null;
          animeSnapshot: unknown;
        }>(
          `SELECT
             uf."id",
             uf."targetType",
             COALESCE(uf."animeId", uf."characterId", uf."studioId", uf."companyId", uf."personId") AS "targetId",
             COALESCE(ca."title", cc."name", cs."name", cco."name", cp."name") AS "title",
             COALESCE(ca."titleNative", cc."nativeName", cp."nativeName") AS "nativeTitle",
             ca."format" AS "animeFormat",
             ca."year" AS "animeYear",
             ca."anilistId" AS "animeAnilistId",
             ca."malId" AS "animeMalId",
             ca."kitsuId" AS "animeKitsuId",
             uf."animeSnapshot"
           FROM "user_favorite" uf
           LEFT JOIN "catalog_anime" ca ON uf."targetType" = 'anime' AND uf."animeId" = ca."id" AND ca."archived_at" IS NULL
           LEFT JOIN "catalog_character" cc ON uf."targetType" = 'character' AND uf."characterId" = cc."id"
           LEFT JOIN "catalog_studio" cs ON uf."targetType" = 'studio' AND uf."studioId" = cs."id"
           LEFT JOIN "catalog_company" cco ON uf."targetType" = 'company' AND uf."companyId" = cco."id"
           LEFT JOIN "catalog_person" cp ON uf."targetType" = 'person' AND uf."personId" = cp."id"
           WHERE uf."userId" = $1;`,
          [userId],
        ),
        sql.query<{
          episodeId: string;
          episodeNumber: number;
          currentTime: number;
          duration: number | null;
          updatedAt: string;
        }>(
          `SELECT "episodeId", "episodeNumber", "currentTime", "duration", "updatedAt"
           FROM "user_episode_progress"
           WHERE "userId" = $1 AND "animeId" = ANY($2::text[])
           ORDER BY "updatedAt" DESC
           LIMIT 1;`,
          [userId, candidateIds],
        ),
        sql.query<{
          episodeId: string;
          episodeNumber: number;
          watchedAt: string;
        }>(
          `SELECT "episodeId", "episodeNumber", "watchedAt"
           FROM "user_watched_episode"
           WHERE "userId" = $1 AND "animeId" = ANY($2::text[])
           ORDER BY "watchedAt" DESC;`,
          [userId, candidateIds],
        ),
      ]);

    const idsSet = new Set(candidateIds);
    const trackingRow =
      trackingRows.find((r) => idsSet.has(r.animeId)) ??
      trackingRows.find((r) => {
        const snap = extractIdentityFromSnapshot(r.animeSnapshot, r.animeId);
        const snapDubbed = inferIsDubbedFromTitles(snap);
        if (
          targetIsDubbed !== null &&
          snapDubbed !== null &&
          snapDubbed !== targetIsDubbed
        ) {
          return false;
        }
        return isTitleFallbackCompatible(
          {
            titleNorms: targetTitleNorms,
            format: catalogRow?.format,
            year: catalogRow?.year,
            anilistId: catalogRow?.anilistId,
            malId: catalogRow?.malId,
            kitsuId: catalogRow?.kitsuId,
          },
          {
            format: snap.format,
            year: snap.year,
            anilistId: snap.anilistId,
            malId: snap.malId,
            kitsuId: snap.kitsuId,
          },
        );
      }) ??
      null;

    const favMatch = favoriteRows.find((row) => {
      if (row.targetType !== "anime") return false;
      if (idsSet.has(row.targetId)) return true;
      const snap = extractIdentityFromSnapshot(row.animeSnapshot, row.targetId);
      const rowDubbed = inferIsDubbedFromTitles({
        title: row.title ?? snap.title,
        titleNative: row.nativeTitle ?? snap.titleNative,
        titleRomaji: snap.titleRomaji,
        titleEnglish: snap.titleEnglish,
      });
      if (
        targetIsDubbed !== null &&
        rowDubbed !== null &&
        rowDubbed !== targetIsDubbed
      ) {
        return false;
      }
      const t = (row.title || snap.title || "").toLowerCase().trim();
      const nt = (row.nativeTitle || snap.titleNative || "")
        .toLowerCase()
        .trim();
      const titleHit = Boolean(
        (t && normalizedTitles.has(t)) || (nt && normalizedTitles.has(nt)),
      );
      if (!titleHit) return false;
      return isTitleFallbackCompatible(
        {
          titleNorms: targetTitleNorms,
          format: catalogRow?.format,
          year: catalogRow?.year,
          anilistId: catalogRow?.anilistId,
          malId: catalogRow?.malId,
          kitsuId: catalogRow?.kitsuId,
        },
        {
          format: row.animeFormat ?? snap.format,
          year: row.animeYear ?? snap.year,
          anilistId: row.animeAnilistId ?? snap.anilistId,
          malId: row.animeMalId ?? snap.malId,
          kitsuId: row.animeKitsuId ?? snap.kitsuId,
        },
      );
    });

    const isFavorite = Boolean(favMatch);
    const favFavoriteId = favMatch?.id ?? null;

    let continueEpisode: { id: string; number: number } | null = null;
    if (progressRows.length > 0) {
      continueEpisode = {
        id: progressRows[0].episodeId,
        number: progressRows[0].episodeNumber,
      };
    } else if (watchedRows.length > 0) {
      continueEpisode = {
        id: watchedRows[0].episodeId,
        number: watchedRows[0].episodeNumber,
      };
    }

    return {
      userId,
      tracking: trackingRow
        ? {
            status: trackingRow.status,
            score:
              trackingRow.score !== null && trackingRow.score !== undefined
                ? Number(trackingRow.score)
                : null,
            episodesWatched: Number(trackingRow.episodesWatched) || 0,
            animeId: trackingRow.animeId,
            createdAt: String(trackingRow.createdAt),
            updatedAt: String(trackingRow.updatedAt),
          }
        : null,
      isFavorite,
      favFavoriteId,
      favoriteEntities: favoriteRows.map((r) => ({
        id: r.id,
        targetType: r.targetType,
        targetId: r.targetId,
        title: r.title,
        nativeTitle: r.nativeTitle,
      })),
      continueEpisode,
      watchedEpisodeIds: watchedRows.map((r) => r.episodeId),
    };
  } catch (err) {
    markPrivate();
    throw err;
  }
}

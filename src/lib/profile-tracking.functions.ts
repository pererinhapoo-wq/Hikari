import { createServerFn } from "@tanstack/react-start";
import { authMiddleware, optionalAuthMiddleware } from "@/lib/auth/middleware";
import { getLegacyCoreSql, type Sql } from "@/lib/db";
import { getProfileSql } from "@/lib/profile-db";
import { getCatalogSql } from "@/lib/catalog-db";
import { getEpisodeSql } from "@/lib/episode-db";
import type { EvaluatedPrivacy } from "@/lib/profile.functions";
import {
  upsertAnimeTrackingSchema,
  getMyAnimeTrackingSchema,
  getMyAnimeTrackingPaginatedSchema,
  getPublicAnimeTrackingSchema,
  getPublicAnimeTrackingPaginatedSchema,
  getAnimeTrackingByStatusSchema,
  removeAnimeTrackingSchema,
  getMyWatchedEpisodesSchema,
  markEpisodeWatchedSchema,
  unmarkEpisodeWatchedSchema,
  type UserAnimeTrackingRecord,
  type UserAnimeTrackingItem,
  type PaginatedAnimeTrackingResponse,
  type WatchedEpisodesResponse,
  type WatchedEpisodeItem,
  type AnimeSnapshot,
  type TrackingStatus,
  type AnimeTrackingStatsSummary,
  createEmptyTrackingStatsSummary,
  getAnimeUserInitialStateSchema,
  type AnimeUserInitialState,
} from "@/types/profile-tracking";
import {
  STATUS_PRIORITY,
  resolveAndConsolidateTrackingTarget,
} from "@/lib/tracking-canonical";
import {
  inferIsDubbedFromTitles,
  resolveAnimeCandidateIdsFromDb,
  resolveCatalogMetadataMap,
  resolveEquivalentEpisodeIdsFromDb,
  type ResolvedCatalogMetadata,
} from "@/lib/anime-identity";
import {
  buildReadSnapshotMap,
  groupConvergentEntriesByIdentity,
  mergeReadSnapshots,
  parseReadSnapshot,
  pickCanonicalNumberField,
  pickCanonicalTextField,
} from "@/lib/canonical-read-resolver";

async function getTrackingDatabases(): Promise<{
  profileSql: Sql;
  catalogSql: Sql;
}> {
  const [profileSql, catalogSql] = await Promise.all([
    getProfileSql(),
    getCatalogSql(),
  ]);
  return { profileSql, catalogSql };
}

async function getTrackingEpisodeDatabases(): Promise<{
  profileSql: Sql;
  catalogSql: Sql;
  episodesSql: Sql;
}> {
  const [profileSql, catalogSql, episodesSql] = await Promise.all([
    getProfileSql(),
    getCatalogSql(),
    getEpisodeSql(),
  ]);
  return { profileSql, catalogSql, episodesSql };
}

async function getTrackingPrivacySql(
  profileSql: Sql,
  viewerId: string | null,
  ownerId: string,
): Promise<Sql> {
  // Dependência provisória e isolada: user_block ainda pertence ao CORE.
  // Tracking e metadados são lidos/gravados somente nos bancos proprietários.
  return viewerId && viewerId !== ownerId
    ? getLegacyCoreSql("Verificação de bloqueio do perfil")
    : profileSql;
}

/**
 * 1. upsertAnimeTracking — Criar ou atualizar acompanhamento de anime.
 * Operação privada vinculada exclusivamente ao context.userId.
 * Permite nota entre 0 e 10 (numeric(3,1)), episódios assistidos >= 0 e status válidos.
 */
export const upsertAnimeTracking = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(upsertAnimeTrackingSchema)
  .handler(async ({ context, data }): Promise<UserAnimeTrackingRecord> => {
    const userId = context.userId;
    const { animeId, status = "planning", score, episodesWatched, animeSnapshot, startedAt, completedAt } = data;

    const { profileSql, catalogSql, episodesSql } = await getTrackingEpisodeDatabases();

    const resolved = await resolveAndConsolidateTrackingTarget(
      profileSql,
      userId,
      animeId,
      animeSnapshot,
      catalogSql,
    );
    const targetAnimeId = resolved.canonicalAnimeId;
    const cleanSnapshot = resolved.mergedSnapshot;

    const hasScore = score !== undefined;
    const hasEpisodesWatched = episodesWatched !== undefined && episodesWatched !== null;

    // Consulta registro anterior para detectar se o progresso de episódios foi alterado
    const existingTrackingRows = await profileSql.query<{
      episodesWatched: number;
    }>(
      `SELECT "episodesWatched" FROM "user_anime_tracking" WHERE "userId" = $1 AND "animeId" = $2 LIMIT 1`,
      [userId, targetAnimeId],
    );
    const prevEpWatched = existingTrackingRows[0]?.episodesWatched ?? resolved.existingEpisodesWatched;

    // Tratamento coerente de datas
    let startedParam: string | null = startedAt ?? null;
    let completedParam: string | null = completedAt ?? null;

    if (status === "watching" && !startedParam) {
      startedParam = new Date().toISOString();
    } else if (status === "completed") {
      if (!completedParam) completedParam = new Date().toISOString();
      if (!startedParam) startedParam = new Date().toISOString();
    }

    const query = `
      INSERT INTO "user_anime_tracking" (
        "userId", "animeId", "status", "score", "episodesWatched", "animeSnapshot",
        "startedAt", "completedAt", "createdAt", "updatedAt"
      )
      VALUES (
        $1, $2, $3, $4, COALESCE($5, 0), $6::jsonb,
        $7::timestamptz, $8::timestamptz, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
      ON CONFLICT ("userId", "animeId") DO UPDATE
      SET
        "status" = EXCLUDED."status",
        "score" = CASE WHEN $9::boolean = true THEN EXCLUDED."score" ELSE "user_anime_tracking"."score" END,
        "episodesWatched" = CASE WHEN $10::boolean = true THEN EXCLUDED."episodesWatched" ELSE "user_anime_tracking"."episodesWatched" END,
        "animeSnapshot" = COALESCE(EXCLUDED."animeSnapshot", "user_anime_tracking"."animeSnapshot"),
        "startedAt" = COALESCE("user_anime_tracking"."startedAt", EXCLUDED."startedAt"),
        "completedAt" = CASE
          WHEN EXCLUDED."status" = 'completed' THEN COALESCE(EXCLUDED."completedAt", "user_anime_tracking"."completedAt", CURRENT_TIMESTAMP)
          ELSE EXCLUDED."completedAt"
        END,
        "updatedAt" = CURRENT_TIMESTAMP
      RETURNING "userId", "animeId", "status", "score", "episodesWatched", "animeSnapshot", "startedAt", "completedAt", "createdAt", "updatedAt";
    `;

    const rows = await profileSql.query<{
      userId: string;
      animeId: string;
      status: TrackingStatus;
      score: string | number | null;
      episodesWatched: number;
      animeSnapshot: unknown;
      startedAt: string | null;
      completedAt: string | null;
      createdAt: string;
      updatedAt: string;
    }>(query, [
      userId,
      targetAnimeId,
      status,
      score ?? null,
      episodesWatched ?? null,
      JSON.stringify(cleanSnapshot),
      startedParam,
      completedParam,
      hasScore,
      hasEpisodesWatched,
    ]);

    const record = rows[0];
    if (!record) {
      throw new Error("Não foi possível salvar o acompanhamento do anime.");
    }

    // Se o progresso de episódios foi atualizado ou marcado com valor positivo, registra na tabela user_watched_episode
    const finalWatched = Number(record.episodesWatched) || 0;
    if (hasEpisodesWatched && finalWatched > 0 && (prevEpWatched === null || prevEpWatched !== finalWatched)) {
      try {
        const epRows = await episodesSql.query<{ id: string; seasonNumber: number | null }>(
          `SELECT "id", "seasonNumber"
           FROM "catalog_episode"
           WHERE "animeId" = $1 AND "number" = $2
           ORDER BY "seasonNumber" ASC
           LIMIT 2`,
          [targetAnimeId, finalWatched],
        );
        const resolvedEpId =
          epRows.length === 1 && (Number(epRows[0].seasonNumber ?? 1) === 1 || epRows[0].seasonNumber !== null)
            ? epRows[0].id
            : `${targetAnimeId}-ep-${finalWatched}`;

        await profileSql.query(
          `INSERT INTO "user_watched_episode" (
            "userId", "animeId", "episodeId", "episodeNumber", "origin", "watchedAt"
          )
          VALUES ($1, $2, $3, $4, 'manual', CURRENT_TIMESTAMP)
          ON CONFLICT ("userId", "animeId", "episodeId") DO UPDATE
          SET "watchedAt" = CURRENT_TIMESTAMP, "episodeNumber" = EXCLUDED."episodeNumber", "origin" = 'manual'`,
          [userId, targetAnimeId, resolvedEpId, finalWatched],
        );
      } catch (err) {
        console.warn("Erro ao registrar episódio assistido na tabela user_watched_episode:", err);
      }
    }

    return {
      userId: record.userId,
      animeId: record.animeId,
      status: record.status,
      score: record.score !== null && record.score !== undefined ? Number(record.score) : null,
      episodesWatched: Number(record.episodesWatched) || 0,
      animeSnapshot: cleanSnapshot,
      startedAt: record.startedAt ? String(record.startedAt) : null,
      completedAt: record.completedAt ? String(record.completedAt) : null,
      createdAt: String(record.createdAt),
      updatedAt: String(record.updatedAt),
    };
  });

interface RawTrackingCatalogJoinRow {
  userId: string;
  animeId: string;
  status: TrackingStatus;
  score: string | number | null;
  episodesWatched: number;
  animeSnapshot: unknown;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  catalogId: string | null;
  catalogArchivedAt: string | null;
  catalogTitle: string | null;
  catalogAnilistId: number | null;
  catalogMalId: number | null;
  catalogKitsuId: number | null;
  catalogTitleRomaji: string | null;
  catalogTitleEnglish: string | null;
  catalogTitleNative: string | null;
  catalogCover: string | null;
  catalogBanner: string | null;
  catalogFormat: string | null;
  catalogYear: number | null;
  catalogEpisodesCount: number | null;
  catalogStatus: string | null;
  catalogDuplicateOfId: string | null;
}

interface CanonicalTrackingEntry {
  item: UserAnimeTrackingItem;
  sourceAnimeIds: Set<string>;
  canonicalId: string | null;
  isActive: boolean;
  isDubbed: boolean;
}

function pickEarliestTrackingTimestamp(
  values: ReadonlyArray<string | null | undefined>,
): string | null {
  const nonEmpty = values.filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  if (nonEmpty.length === 0) return null;
  if (nonEmpty.length === 1) return String(nonEmpty[0]);
  let bestStr: string | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const val of nonEmpty) {
    const ms = Date.parse(String(val));
    if (Number.isFinite(ms) && ms < bestMs) {
      bestMs = ms;
      bestStr = String(val);
    }
  }
  return bestStr;
}

function pickLatestTrackingTimestamp(
  values: ReadonlyArray<string | null | undefined>,
): string {
  let bestStr = String(values[0] ?? "");
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const val of values) {
    if (!val) continue;
    const ms = Date.parse(String(val));
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestStr = String(val);
    }
  }
  return bestStr;
}

function toMinimalTrackingItem(
  item: UserAnimeTrackingItem,
): UserAnimeTrackingItem {
  return {
    userId: item.userId,
    animeId: item.animeId,
    status: item.status,
    score: item.score,
    episodesWatched: item.episodesWatched,
    title: "",
    titleRomaji: null,
    titleEnglish: null,
    titleNative: null,
    cover: null,
    banner: null,
    format: null,
    year: null,
    episodesCount: null,
    animeStatus: null,
    startedAt: item.startedAt,
    completedAt: item.completedAt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    animeSnapshot: null,
  };
}

/**
 * Resolve, canonicaliza e deduplica em modo estritamente somente-leitura
 * todos os acompanhamentos de um usuário, respeitando isolamento Sub/Dub,
 * prioridade catálogo ativo -> snapshot -> catálogo arquivado e preservação
 * de registros históricos/arquivados.
 */
async function resolveCanonicalUserTrackingEntries(
  profileSql: Sql,
  catalogSql: Sql,
  userId: string,
): Promise<CanonicalTrackingEntry[]> {
  const trackingRows = await profileSql.query<{
    userId: string;
    animeId: string;
    status: TrackingStatus;
    score: string | number | null;
    episodesWatched: number;
    animeSnapshot: unknown;
    startedAt: string | null;
    completedAt: string | null;
    createdAt: string;
    updatedAt: string;
  }>(
    `SELECT
       "userId", "animeId", "status", "score", "episodesWatched",
       "animeSnapshot", "startedAt", "completedAt", "createdAt", "updatedAt"
     FROM "user_anime_tracking"
     WHERE "userId" = $1
     ORDER BY "updatedAt" DESC, "createdAt" DESC;`,
    [userId],
  );
  if (trackingRows.length === 0) return [];

  const snapshotsById = buildReadSnapshotMap(
    trackingRows,
    (row) => row.animeId,
    (row) => row.animeSnapshot,
  );
  const metaMap = await resolveCatalogMetadataMap(
    catalogSql,
    trackingRows.map((row) => row.animeId),
    snapshotsById,
  );
  const rows: RawTrackingCatalogJoinRow[] = trackingRows.map((row) => {
    const meta = metaMap.get(row.animeId);
    return {
      ...row,
      catalogId: meta?.isActive ? meta.canonicalId : null,
      catalogArchivedAt: meta?.isActive ? null : meta ? "archived" : null,
      catalogTitle: meta?.title ?? null,
      catalogAnilistId: meta?.anilistId ?? null,
      catalogMalId: meta?.malId ?? null,
      catalogKitsuId: meta?.kitsuId ?? null,
      catalogTitleRomaji: meta?.titleRomaji ?? null,
      catalogTitleEnglish: meta?.titleEnglish ?? null,
      catalogTitleNative: meta?.titleNative ?? null,
      catalogCover: meta?.cover ?? null,
      catalogBanner: meta?.banner ?? null,
      catalogFormat: meta?.format ?? null,
      catalogYear: meta?.year ?? null,
      catalogEpisodesCount: meta?.episodesCount ?? null,
      catalogStatus: meta?.status ?? null,
      catalogDuplicateOfId: null,
    };
  });

  const groups = groupConvergentEntriesByIdentity(rows, {
    getAnimeId: (r) => r.animeId,
    getSnapshot: (r) => r.animeSnapshot,
    metaMap,
  });

  const resolvedEntries: CanonicalTrackingEntry[] = [];

  for (const group of groups) {
    const preferredCanonicalId =
      group.isActive && group.canonicalId ? group.canonicalId : null;

    const sorted = [...group.entries].sort((a, b) => {
      if (preferredCanonicalId) {
        if (
          a.animeId === preferredCanonicalId &&
          b.animeId !== preferredCanonicalId
        ) {
          return -1;
        }
        if (
          b.animeId === preferredCanonicalId &&
          a.animeId !== preferredCanonicalId
        ) {
          return 1;
        }
      }
      const epDiff =
        (Number(b.episodesWatched) || 0) - (Number(a.episodesWatched) || 0);
      if (epDiff !== 0) return epDiff;
      const stDiff =
        (STATUS_PRIORITY[b.status] ?? 0) - (STATUS_PRIORITY[a.status] ?? 0);
      if (stDiff !== 0) return stDiff;
      const aHasScore =
        a.score !== null &&
        a.score !== undefined &&
        String(a.score).trim() !== ""
          ? 1
          : 0;
      const bHasScore =
        b.score !== null &&
        b.score !== undefined &&
        String(b.score).trim() !== ""
          ? 1
          : 0;
      if (bHasScore !== aHasScore) return bHasScore - aHasScore;
      return (
        (Date.parse(String(b.updatedAt)) || 0) -
        (Date.parse(String(a.updatedAt)) || 0)
      );
    });

    const winner = sorted[0];
    const maxEpisodesWatched = Math.max(
      ...group.entries.map((r) => Math.max(0, Number(r.episodesWatched) || 0)),
    );

    let bestStatus: TrackingStatus = winner.status;
    let bestStatusPr = STATUS_PRIORITY[winner.status] ?? 0;
    let bestStatusUpdated = Date.parse(String(winner.updatedAt)) || 0;
    for (const r of group.entries) {
      const pr = STATUS_PRIORITY[r.status] ?? 0;
      const upd = Date.parse(String(r.updatedAt)) || 0;
      if (
        pr > bestStatusPr ||
        (pr === bestStatusPr && upd > bestStatusUpdated)
      ) {
        bestStatusPr = pr;
        bestStatus = r.status;
        bestStatusUpdated = upd;
      }
    }

    let resolvedScore: number | null =
      winner.score !== null &&
      winner.score !== undefined &&
      String(winner.score).trim() !== ""
        ? Number(winner.score)
        : null;
    if (resolvedScore === null) {
      const byRecent = [...group.entries].sort(
        (a, b) =>
          (Date.parse(String(b.updatedAt)) || 0) -
          (Date.parse(String(a.updatedAt)) || 0),
      );
      for (const r of byRecent) {
        if (
          r.score !== null &&
          r.score !== undefined &&
          String(r.score).trim() !== ""
        ) {
          resolvedScore = Number(r.score);
          break;
        }
      }
    }

    const startedAt = pickEarliestTrackingTimestamp(
      group.entries.map((r) => r.startedAt),
    );
    const completedAt =
      bestStatus === "completed"
        ? pickEarliestTrackingTimestamp(group.entries.map((r) => r.completedAt))
        : null;
    const createdAt =
      pickEarliestTrackingTimestamp(group.entries.map((r) => r.createdAt)) ??
      String(winner.createdAt);
    const updatedAt = pickLatestTrackingTimestamp(
      group.entries.map((r) => r.updatedAt),
    );

    const mergedSnap = mergeReadSnapshots([
      parseReadSnapshot(winner.animeSnapshot),
      ...sorted.map((r) => parseReadSnapshot(r.animeSnapshot)),
    ]) as AnimeSnapshot | null;

    const meta = group.meta;
    const isActive = group.isActive && Boolean(meta?.isActive);
    const finalAnimeId = isActive && meta ? meta.canonicalId : winner.animeId;

    const title =
      pickCanonicalTextField({
        isActive,
        activeValue: meta?.title,
        snapshotValue: mergedSnap?.title,
        archivedValue: meta?.title,
      }) ?? "Sem título";
    const titleRomaji = pickCanonicalTextField({
      isActive,
      activeValue: meta?.titleRomaji,
      snapshotValue: mergedSnap?.titleRomaji,
      archivedValue: meta?.titleRomaji,
    });
    const titleEnglish = pickCanonicalTextField({
      isActive,
      activeValue: meta?.titleEnglish,
      snapshotValue: mergedSnap?.titleEnglish,
      archivedValue: meta?.titleEnglish,
    });
    const titleNative = pickCanonicalTextField({
      isActive,
      activeValue: meta?.titleNative,
      snapshotValue: mergedSnap?.titleNative,
      archivedValue: meta?.titleNative,
    });
    const cover = pickCanonicalTextField({
      isActive,
      activeValue: meta?.cover,
      snapshotValue: mergedSnap?.cover,
      archivedValue: meta?.cover,
    });
    const banner = pickCanonicalTextField({
      isActive,
      activeValue: meta?.banner,
      snapshotValue: mergedSnap?.banner,
      archivedValue: meta?.banner,
    });
    const format = pickCanonicalTextField({
      isActive,
      activeValue: meta?.format,
      snapshotValue: mergedSnap?.format,
      archivedValue: meta?.format,
    });
    const year = pickCanonicalNumberField({
      isActive,
      activeValue: meta?.year,
      snapshotValue: mergedSnap?.year,
      archivedValue: meta?.year,
    });
    const episodesCount = pickCanonicalNumberField({
      isActive,
      activeValue: meta?.episodesCount,
      snapshotValue: mergedSnap?.episodesCount,
      archivedValue: meta?.episodesCount,
    });
    const animeStatus = pickCanonicalTextField({
      isActive,
      activeValue: meta?.status,
      snapshotValue: mergedSnap?.status,
      archivedValue: meta?.status,
    });

    const sourceAnimeIds = new Set<string>(
      group.entries.map((r) => r.animeId),
    );
    sourceAnimeIds.add(finalAnimeId);
    if (group.canonicalId) {
      sourceAnimeIds.add(group.canonicalId);
    }

    resolvedEntries.push({
      item: {
        userId: winner.userId,
        animeId: finalAnimeId,
        status: bestStatus,
        score: resolvedScore,
        episodesWatched: maxEpisodesWatched,
        title,
        titleRomaji,
        titleEnglish,
        titleNative,
        cover,
        banner,
        format,
        year,
        episodesCount,
        animeStatus,
        startedAt: startedAt ? String(startedAt) : null,
        completedAt: completedAt ? String(completedAt) : null,
        createdAt: String(createdAt),
        updatedAt: String(updatedAt),
        animeSnapshot: mergedSnap,
      },
      sourceAnimeIds,
      canonicalId: group.canonicalId,
      isActive,
      isDubbed: group.isDubbed,
    });
  }

  resolvedEntries.sort((a, b) => {
    const updDiff =
      (Date.parse(String(b.item.updatedAt)) || 0) -
      (Date.parse(String(a.item.updatedAt)) || 0);
    if (updDiff !== 0) return updDiff;
    return (
      (Date.parse(String(b.item.createdAt)) || 0) -
      (Date.parse(String(a.item.createdAt)) || 0)
    );
  });

  return resolvedEntries;
}

async function filterCanonicalTrackingEntries(
  catalogSql: Sql,
  entries: CanonicalTrackingEntry[],
  options?: {
    status?: TrackingStatus;
    animeId?: string;
    animeIds?: string[];
    animeSnapshot?: AnimeSnapshot | null;
  },
): Promise<CanonicalTrackingEntry[]> {
  let filtered = entries;
  if (options?.status) {
    filtered = filtered.filter((e) => e.item.status === options.status);
  }

  const animeIdFilter = options?.animeId ? options.animeId.trim() : null;
  const requestedIds = Array.from(
    new Set([
      ...(animeIdFilter ? [animeIdFilter] : []),
      ...(options?.animeIds ?? []).map((id) => id.trim()).filter(Boolean),
    ]),
  );

  if (requestedIds.length === 0 || filtered.length === 0) {
    return filtered;
  }

  const filterSnapMap = new Map<string, unknown>();
  if (animeIdFilter && options?.animeSnapshot) {
    filterSnapMap.set(animeIdFilter, options.animeSnapshot);
  }

  const [filterMetaMap, candResults] = await Promise.all([
    resolveCatalogMetadataMap(catalogSql, requestedIds, filterSnapMap),
    Promise.all(requestedIds.map((id) => resolveAnimeCandidateIdsFromDb(catalogSql, id))),
  ]);

  const matchers = requestedIds.map((reqId, idx) => {
    const reqMeta = filterMetaMap.get(reqId);
    const reqCand = candResults[idx];
    const reqCandSet = new Set<string>([reqId, ...reqCand.candidateIds]);
    const reqCanonicalId =
      reqMeta?.canonicalId ?? (reqCand.row ? reqCand.canonicalId : null);
    const reqDubbed: boolean | null = reqMeta
      ? reqMeta.isDubbed
      : reqCand.row
        ? Boolean(inferIsDubbedFromTitles(reqCand.row))
        : reqId === animeIdFilter && options?.animeSnapshot
          ? inferIsDubbedFromTitles(options.animeSnapshot)
          : null;
    return {
      reqId,
      reqMeta,
      reqCandSet,
      reqCanonicalId,
      reqDubbed,
      reqSnapshot:
        reqId === animeIdFilter ? options?.animeSnapshot ?? null : null,
    };
  });

  return filtered.filter((entry) =>
    matchers.some((m) => {
      if (entry.sourceAnimeIds.has(m.reqId)) {
        return true;
      }
      if (m.reqDubbed !== null && entry.isDubbed !== m.reqDubbed) {
        return false;
      }
      for (const candId of m.reqCandSet) {
        if (entry.sourceAnimeIds.has(candId)) {
          return true;
        }
      }
      if (m.reqCanonicalId && entry.canonicalId === m.reqCanonicalId) {
        return true;
      }
      if (m.reqSnapshot && !m.reqMeta?.isActive && !entry.isActive) {
        const pairMetaMap = new Map<string, ResolvedCatalogMetadata>();
        if (m.reqMeta) pairMetaMap.set(m.reqId, m.reqMeta);
        const pairGroups = groupConvergentEntriesByIdentity(
          [
            { animeId: m.reqId, snapshot: m.reqSnapshot },
            {
              animeId: entry.item.animeId,
              snapshot: entry.item.animeSnapshot,
            },
          ],
          {
            getAnimeId: (x) => x.animeId,
            getSnapshot: (x) => x.snapshot,
            metaMap: pairMetaMap,
          },
        );
        return pairGroups.length === 1;
      }
      return false;
    }),
  );
}

function buildTrackingStatsSummaryFromCanonicalEntries(
  entries: ReadonlyArray<CanonicalTrackingEntry>,
): AnimeTrackingStatsSummary {
  const summary = createEmptyTrackingStatsSummary();
  let totalEntries = 0;
  let totalEpisodes = 0;
  let totalScoredCount = 0;
  let totalScoreSum = 0;

  for (const { item } of entries) {
    if (item.status in summary.counts && (item.status as string) !== "all") {
      summary.counts[item.status] += 1;
    }
    totalEntries += 1;
    totalEpisodes += Math.max(0, Number(item.episodesWatched) || 0);
    if (
      typeof item.score === "number" &&
      Number.isFinite(item.score) &&
      item.score > 0
    ) {
      totalScoredCount += 1;
      totalScoreSum += item.score;
    }
  }

  summary.counts.all = totalEntries;
  summary.totalEntries = totalEntries;
  summary.episodesWatched = totalEpisodes;
  summary.scoredCount = totalScoredCount;
  summary.scoreSum =
    totalScoredCount > 0 ? Math.round(totalScoreSum * 100) / 100 : 0;
  summary.meanScore =
    totalScoredCount > 0
      ? (summary.scoreSum / totalScoredCount).toFixed(1)
      : null;

  return summary;
}

function buildPaginatedTrackingFromCanonicalEntries(
  entries: ReadonlyArray<CanonicalTrackingEntry>,
  options?: {
    status?: TrackingStatus;
    page?: number;
    limit?: number;
  },
): PaginatedAnimeTrackingResponse {
  const statusFilter =
    options?.status && options.status !== ("all" as unknown)
      ? options.status
      : null;
  const page = Math.max(1, options?.page ?? 1);
  const limit = Math.min(100, Math.max(1, options?.limit ?? 24));
  const offset = (page - 1) * limit;

  const counts: Record<"all" | TrackingStatus, number> = {
    all: 0,
    watching: 0,
    completed: 0,
    on_hold: 0,
    dropped: 0,
    planning: 0,
  };

  for (const { item } of entries) {
    if (item.status in counts && (item.status as string) !== "all") {
      counts[item.status] += 1;
    }
    counts.all += 1;
  }

  const filtered = statusFilter
    ? entries.filter((e) => e.item.status === statusFilter)
    : entries;

  const currentTotal = filtered.length;
  const totalPages = Math.ceil(currentTotal / limit) || 1;
  const items = filtered.slice(offset, offset + limit).map((e) => e.item);
  const hasMore = offset + items.length < currentTotal;

  return {
    items,
    total: currentTotal,
    page,
    limit,
    totalPages,
    hasMore,
    counts,
  };
}

export async function executeGetMyAnimeTracking(
  profileSql: Sql,
  userId: string,
  options?: {
    status?: TrackingStatus;
    animeId?: string;
    animeIds?: string[];
    animeSnapshot?: AnimeSnapshot | null;
    minimal?: boolean;
  },
  catalogSql: Sql = profileSql,
): Promise<UserAnimeTrackingItem[]> {
  const canonicalEntries = await resolveCanonicalUserTrackingEntries(profileSql, catalogSql, userId);
  const filtered = await filterCanonicalTrackingEntries(
    catalogSql,
    canonicalEntries,
    options,
  );
  return options?.minimal
    ? filtered.map((e) => toMinimalTrackingItem(e.item))
    : filtered.map((e) => e.item);
}

/**
 * 2. getMyAnimeTracking — Consultar acompanhamentos do usuário autenticado.
 * Retorna lista enriquecida com dados canônicos do catálogo ou snapshot.
 */
export const getMyAnimeTracking = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator(getMyAnimeTrackingSchema)
  .handler(async ({ context, data }): Promise<UserAnimeTrackingItem[]> => {
    const { profileSql, catalogSql } = await getTrackingDatabases();
    return executeGetMyAnimeTracking(profileSql, context.userId, {
      status: data?.status,
      animeId: data?.animeId,
      animeIds: data?.animeIds,
      animeSnapshot: data?.animeSnapshot,
      minimal: data?.minimal,
    }, catalogSql);
  });

/**
 * 2a-pub. executeGetPublicAnimeTracking & getPublicAnimeTracking — Consultar acompanhamentos
 * reais de outro perfil respeitando visibilidade da conta (pública / privada + seguidores aprovados),
 * privacidade de listas (canViewLists) e bloqueios mútuos.
 */
export async function executeGetPublicAnimeTracking(
  sql: Sql,
  targetUserId: string,
  viewerId: string | null,
  options?: {
    status?: TrackingStatus;
    animeId?: string;
    minimal?: boolean;
    privacy?: EvaluatedPrivacy;
    profileSql?: Sql;
    catalogSql?: Sql;
    privacySql?: Sql;
  },
): Promise<UserAnimeTrackingItem[]> {
  const cleanTargetUserId = (targetUserId || "").trim();
  if (!cleanTargetUserId) {
    throw new Error("Usuário não informado.");
  }

  let privacy = options?.privacy;
  if (!privacy) {
    const { evaluateUserPrivacy } = await import("@/lib/profile.functions");
    privacy = await evaluateUserPrivacy(
      options?.privacySql ?? sql,
      cleanTargetUserId,
      viewerId,
      undefined,
      undefined,
      options?.profileSql,
    );
  }

  if (!privacy.canViewAccount) {
    throw new Error("As estatísticas deste perfil são privadas.");
  }

  if (privacy.isBlocked) {
    throw new Error("Não foi possível acessar as estatísticas deste perfil.");
  }

  if (!privacy.canViewLists) {
    throw new Error("As listas e estatísticas de animes deste perfil são privadas.");
  }

  const catalogSql = options?.catalogSql ?? sql;
  const canonicalEntries = await resolveCanonicalUserTrackingEntries(
    sql,
    catalogSql,
    cleanTargetUserId,
  );
  const filtered = await filterCanonicalTrackingEntries(
    catalogSql,
    canonicalEntries,
    {
      status: options?.status,
      animeId: options?.animeId,
    },
  );

  return options?.minimal
    ? filtered.map((e) => toMinimalTrackingItem(e.item))
    : filtered.map((e) => e.item);
}

export const getPublicAnimeTracking = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator(getPublicAnimeTrackingSchema)
  .handler(async ({ context, data }): Promise<UserAnimeTrackingItem[]> => {
    const viewerId = context?.userId ?? null;
    const { profileSql, catalogSql } = await getTrackingDatabases();
    const privacySql = await getTrackingPrivacySql(profileSql, viewerId, data.userId);
    return executeGetPublicAnimeTracking(profileSql, data.userId, viewerId, {
      status: data.status,
      animeId: data.animeId,
      minimal: data.minimal,
      catalogSql,
      privacySql,
      profileSql,
    });
  });

interface TrackingStatsAggRow {
  status: string;
  entryCount: number | string;
  episodesSum: number | string;
  scoredCount: number | string;
  scoreSum: number | string;
}

export function buildTrackingStatsSummaryFromRows(
  rows: ReadonlyArray<TrackingStatsAggRow>,
): AnimeTrackingStatsSummary {
  const summary = createEmptyTrackingStatsSummary();
  let totalEntries = 0;
  let totalEpisodes = 0;
  let totalScoredCount = 0;
  let totalScoreSum = 0;

  for (const row of rows) {
    const count = Math.max(0, Number(row.entryCount) || 0);
    if (row.status in summary.counts && row.status !== "all") {
      summary.counts[row.status as TrackingStatus] = count;
    }
    totalEntries += count;
    totalEpisodes += Math.max(0, Number(row.episodesSum) || 0);
    totalScoredCount += Math.max(0, Number(row.scoredCount) || 0);
    const rowScoreSum = Number(row.scoreSum);
    if (Number.isFinite(rowScoreSum) && rowScoreSum > 0) {
      totalScoreSum += rowScoreSum;
    }
  }

  summary.counts.all = totalEntries;
  summary.totalEntries = totalEntries;
  summary.episodesWatched = totalEpisodes;
  summary.scoredCount = totalScoredCount;
  summary.scoreSum =
    totalScoredCount > 0 ? Math.round(totalScoreSum * 100) / 100 : 0;
  summary.meanScore =
    totalScoredCount > 0
      ? (summary.scoreSum / totalScoredCount).toFixed(1)
      : null;

  return summary;
}

/**
 * 2a-stats. executeGetMyTrackingStatsSummary & getMyTrackingStatsSummary —
 * Calcula estatísticas agregadas após canonicalização e deduplicação somente-leitura,
 * evitando dupla contagem de duplicatas históricas.
 */
export async function executeGetMyTrackingStatsSummary(
  profileSql: Sql,
  userId: string,
  catalogSql: Sql = profileSql,
): Promise<AnimeTrackingStatsSummary> {
  const cleanUserId = (userId || "").trim();
  if (!cleanUserId) {
    throw new Error("Usuário não autenticado.");
  }

  const canonicalEntries = await resolveCanonicalUserTrackingEntries(
    profileSql,
    catalogSql,
    cleanUserId,
  );
  return buildTrackingStatsSummaryFromCanonicalEntries(canonicalEntries);
}

export const getMyTrackingStatsSummary = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<AnimeTrackingStatsSummary> => {
    const { profileSql, catalogSql } = await getTrackingDatabases();
    return executeGetMyTrackingStatsSummary(profileSql, context.userId, catalogSql);
  });

/**
 * 2b-stats. executeGetPublicTrackingStatsSummary —
 * Calcula estatísticas agregadas após canonicalização e deduplicação somente-leitura
 * para perfis públicos, respeitando privacidade da conta e bloqueios mútuos avaliados no servidor.
 */
export async function executeGetPublicTrackingStatsSummary(
  sql: Sql,
  targetUserId: string,
  viewerId: string | null,
  options?: {
    privacy?: EvaluatedPrivacy;
    profileSql?: Sql;
    catalogSql?: Sql;
    privacySql?: Sql;
  },
): Promise<AnimeTrackingStatsSummary> {
  const cleanTargetUserId = (targetUserId || "").trim();
  if (!cleanTargetUserId) {
    throw new Error("Usuário não informado.");
  }

  let privacy = options?.privacy;
  if (!privacy) {
    const { evaluateUserPrivacy } = await import("@/lib/profile.functions");
    privacy = await evaluateUserPrivacy(
      options?.privacySql ?? sql,
      cleanTargetUserId,
      viewerId,
      undefined,
      undefined,
      options?.profileSql,
    );
  }

  if (!privacy.canViewAccount) {
    throw new Error("As estatísticas de animes deste perfil são privadas.");
  }

  if (privacy.isBlocked) {
    throw new Error("Não foi possível acessar as estatísticas deste perfil.");
  }

  if (!privacy.canViewLists) {
    throw new Error("As listas e estatísticas de animes deste perfil são privadas.");
  }

  const canonicalEntries = await resolveCanonicalUserTrackingEntries(
    sql,
    options?.catalogSql ?? sql,
    cleanTargetUserId,
  );
  return buildTrackingStatsSummaryFromCanonicalEntries(canonicalEntries);
}

export async function executeGetMyAnimeTrackingPaginated(
  profileSql: Sql,
  userId: string,
  options?: {
    status?: TrackingStatus;
    page?: number;
    limit?: number;
  },
  catalogSql: Sql = profileSql,
): Promise<PaginatedAnimeTrackingResponse> {
  const canonicalEntries = await resolveCanonicalUserTrackingEntries(profileSql, catalogSql, userId);
  return buildPaginatedTrackingFromCanonicalEntries(canonicalEntries, options);
}

/**
 * 2b. getMyAnimeTrackingPaginated — Consultar acompanhamentos com paginação consistente
 * após canonicalização e deduplicação somente-leitura (lotes configuráveis, padrão 24).
 */
export const getMyAnimeTrackingPaginated = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator(getMyAnimeTrackingPaginatedSchema)
  .handler(async ({ context, data }): Promise<PaginatedAnimeTrackingResponse> => {
    const { profileSql, catalogSql } = await getTrackingDatabases();
    return executeGetMyAnimeTrackingPaginated(profileSql, context.userId, {
      status: data?.status,
      page: data?.page,
      limit: data?.limit,
    }, catalogSql);
  });

/**
 * 2c-pub. executeGetPublicAnimeTrackingPaginated & getPublicAnimeTrackingPaginated —
 * Consulta paginada para listas públicas de acompanhamento de outro perfil,
 * canonicalizando e deduplicando antes de contar/paginar e respeitando privacidade e bloqueios.
 */
export async function executeGetPublicAnimeTrackingPaginated(
  sql: Sql,
  targetUserId: string,
  viewerId: string | null,
  options?: {
    status?: TrackingStatus;
    page?: number;
    limit?: number;
    privacy?: EvaluatedPrivacy;
    profileSql?: Sql;
    catalogSql?: Sql;
    privacySql?: Sql;
  },
): Promise<PaginatedAnimeTrackingResponse> {
  const cleanTargetUserId = (targetUserId || "").trim();
  if (!cleanTargetUserId) {
    throw new Error("Usuário não informado.");
  }

  let privacy = options?.privacy;
  if (!privacy) {
    const { evaluateUserPrivacy } = await import("@/lib/profile.functions");
    privacy = await evaluateUserPrivacy(
      options?.privacySql ?? sql,
      cleanTargetUserId,
      viewerId,
      undefined,
      undefined,
      options?.profileSql,
    );
  }

  if (!privacy.canViewAccount) {
    throw new Error("As listas de animes deste perfil são privadas.");
  }

  if (privacy.isBlocked) {
    throw new Error("Não foi possível acessar as listas de animes deste perfil.");
  }

  if (!privacy.canViewLists) {
    throw new Error("As listas de animes deste perfil são privadas.");
  }

  const canonicalEntries = await resolveCanonicalUserTrackingEntries(
    sql,
    options?.catalogSql ?? sql,
    cleanTargetUserId,
  );
  return buildPaginatedTrackingFromCanonicalEntries(canonicalEntries, options);
}

export const getPublicAnimeTrackingPaginated = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator(getPublicAnimeTrackingPaginatedSchema)
  .handler(async ({ context, data }): Promise<PaginatedAnimeTrackingResponse> => {
    const viewerId = context?.userId ?? null;
    const { profileSql, catalogSql } = await getTrackingDatabases();
    const privacySql = await getTrackingPrivacySql(profileSql, viewerId, data.userId);
    return executeGetPublicAnimeTrackingPaginated(profileSql, data.userId, viewerId, {
      status: data.status,
      page: data.page,
      limit: data.limit,
      catalogSql,
      privacySql,
      profileSql,
    });
  });

export async function executeGetAnimeTrackingByStatus(
  profileSql: Sql,
  userId: string,
  status: TrackingStatus,
  catalogSql: Sql = profileSql,
): Promise<UserAnimeTrackingItem[]> {
  const canonicalEntries = await resolveCanonicalUserTrackingEntries(profileSql, catalogSql, userId);
  return canonicalEntries
    .filter((e) => e.item.status === status)
    .map((e) => e.item);
}

/**
 * 3. getAnimeTrackingByStatus — Consultar acompanhamentos filtrados por status
 * em modo estritamente somente-leitura após canonicalização e deduplicação.
 */
export const getAnimeTrackingByStatus = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator(getAnimeTrackingByStatusSchema)
  .handler(async ({ context, data }): Promise<UserAnimeTrackingItem[]> => {
    const { profileSql, catalogSql } = await getTrackingDatabases();
    return executeGetAnimeTrackingByStatus(profileSql, context.userId, data.status, catalogSql);
  });

/**
 * 4. removeAnimeTracking — Remover acompanhamento de anime do usuário autenticado.
 */
export const removeAnimeTracking = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(removeAnimeTrackingSchema)
  .handler(async ({ context, data }): Promise<{ success: boolean; removedAnimeId: string }> => {
    const userId = context.userId;
    const { animeId } = data;

    const { profileSql, catalogSql } = await getTrackingDatabases();
    const resolved = await resolveAndConsolidateTrackingTarget(profileSql, userId, animeId, undefined, catalogSql);

    const query = `
      DELETE FROM "user_anime_tracking"
      WHERE "userId" = $1 AND "animeId" = ANY($2::text[])
      RETURNING "animeId";
    `;

    const rows = await profileSql.query<{ animeId: string }>(query, [userId, resolved.candidateIds]);

    if (rows.length === 0) {
      throw new Error("Acompanhamento não encontrado.");
    }

    return {
      success: true,
      removedAnimeId: rows[0].animeId,
    };
  });

/**
 * 5. getMyWatchedEpisodes — Consultar histórico paginado de episódios assistidos do usuário.
 */
export const getMyWatchedEpisodes = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator(getMyWatchedEpisodesSchema)
  .handler(async ({ context, data }): Promise<WatchedEpisodesResponse> => {
    const userId = context.userId;
    const animeId = data?.animeId ? data.animeId.trim() : null;
    const page = data?.page ?? 1;
    const limit = data?.limit ?? 15;
    const offset = (page - 1) * limit;

    const { profileSql, catalogSql } = await getTrackingDatabases();
    const candidateAnimeIds = animeId
      ? (await resolveAnimeCandidateIdsFromDb(catalogSql, animeId)).candidateIds
      : null;

    const countQuery = `
      SELECT count(*)::int AS total
      FROM "user_watched_episode"
      WHERE "userId" = $1
        AND ($2::text[] IS NULL OR "animeId" = ANY($2::text[]));
    `;

    const countRows = await profileSql.query<{ total: number }>(countQuery, [userId, candidateAnimeIds]);
    const total = Number(countRows[0]?.total) || 0;
    const totalPages = Math.ceil(total / limit) || 1;

    const itemsQuery = `
      SELECT
        uwe."userId",
        uwe."animeId",
        uwe."episodeId",
        uwe."episodeNumber",
        uwe."origin",
        uwe."watchedAt",
        (uat."animeSnapshot"->>'title') AS "snapTitle",
        (uat."animeSnapshot"->>'cover') AS "snapCover",
        uat."animeSnapshot" AS "animeSnapshot"
      FROM "user_watched_episode" uwe
      LEFT JOIN "user_anime_tracking" uat
        ON uat."userId" = uwe."userId" AND uat."animeId" = uwe."animeId"
      WHERE uwe."userId" = $1
        AND ($2::text[] IS NULL OR uwe."animeId" = ANY($2::text[]))
      ORDER BY uwe."watchedAt" DESC
      LIMIT $3 OFFSET $4;
    `;

    const rows = await profileSql.query<{
      userId: string;
      animeId: string;
      episodeId: string;
      episodeNumber: number;
      origin: "playback" | "manual";
      watchedAt: string;
      snapTitle: string | null;
      snapCover: string | null;
      animeSnapshot: unknown;
    }>(itemsQuery, [userId, candidateAnimeIds, limit, offset]);

    const snapshotsById = buildReadSnapshotMap(rows, (row) => row.animeId, (row) => row.animeSnapshot);
    const metaMap = await resolveCatalogMetadataMap(catalogSql, rows.map((row) => row.animeId), snapshotsById);

    const items: WatchedEpisodeItem[] = rows.map((r) => {
      const resolvedMeta = metaMap.get(r.animeId);
      return {
        userId: r.userId,
        animeId: resolvedMeta?.isActive ? resolvedMeta.canonicalId : r.animeId,
        episodeId: r.episodeId,
        episodeNumber: Number(r.episodeNumber),
        origin: r.origin,
        watchedAt: String(r.watchedAt),
        animeTitle: resolvedMeta?.title || r.snapTitle || "Sem título",
        animeCover: resolvedMeta?.cover || r.snapCover || null,
      };
    });

    return {
      items,
      total,
      page,
      limit,
      totalPages,
    };
  });

/**
 * Consultar histórico de episódios assistidos público respeitando privacidade.
 */
export const getPublicWatchedEpisodes = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator((d: { userId: string; page?: number; limit?: number; animeId?: string }) => d)
  .handler(async ({ context, data }): Promise<WatchedEpisodesResponse> => {
    const viewerId = context?.userId ?? null;
    const targetUserId = (data?.userId || "").trim();
    if (!targetUserId) throw new Error("Usuário não informado.");

    const { profileSql, catalogSql } = await getTrackingDatabases();
    const privacySql = await getTrackingPrivacySql(profileSql, viewerId, targetUserId);
    const { evaluateUserPrivacy } = await import("@/lib/profile.functions");
    const privacy = await evaluateUserPrivacy(privacySql, targetUserId, viewerId, undefined, undefined, profileSql);
    if (!privacy.canViewHistory) {
      throw new Error("O histórico de episódios deste perfil é privado.");
    }

    const animeId = data?.animeId ? data.animeId.trim() : null;
    const page = data?.page ?? 1;
    const limit = data?.limit ?? 15;
    const offset = (page - 1) * limit;

    const candidateAnimeIds = animeId
      ? (await resolveAnimeCandidateIdsFromDb(catalogSql, animeId)).candidateIds
      : null;

    const countQuery = `
      SELECT count(*)::int AS total
      FROM "user_watched_episode"
      WHERE "userId" = $1
        AND ($2::text[] IS NULL OR "animeId" = ANY($2::text[]));
    `;

    const countRows = await profileSql.query<{ total: number }>(countQuery, [
      targetUserId,
      candidateAnimeIds,
    ]);
    const total = Number(countRows[0]?.total) || 0;
    const totalPages = Math.ceil(total / limit) || 1;

    const itemsQuery = `
      SELECT
        uwe."userId",
        uwe."animeId",
        uwe."episodeId",
        uwe."episodeNumber",
        uwe."origin",
        uwe."watchedAt",
        (uat."animeSnapshot"->>'title') AS "snapTitle",
        (uat."animeSnapshot"->>'cover') AS "snapCover",
        uat."animeSnapshot" AS "animeSnapshot"
      FROM "user_watched_episode" uwe
      LEFT JOIN "user_anime_tracking" uat
        ON uat."userId" = uwe."userId" AND uat."animeId" = uwe."animeId"
      WHERE uwe."userId" = $1
        AND ($2::text[] IS NULL OR uwe."animeId" = ANY($2::text[]))
      ORDER BY uwe."watchedAt" DESC
      LIMIT $3 OFFSET $4;
    `;

    const rows = await profileSql.query<{
      userId: string;
      animeId: string;
      episodeId: string;
      episodeNumber: number;
      origin: "playback" | "manual";
      watchedAt: string;
      snapTitle: string | null;
      snapCover: string | null;
      animeSnapshot: unknown;
    }>(itemsQuery, [targetUserId, candidateAnimeIds, limit, offset]);

    const snapshotsById = buildReadSnapshotMap(rows, (row) => row.animeId, (row) => row.animeSnapshot);
    const metaMap = await resolveCatalogMetadataMap(catalogSql, rows.map((row) => row.animeId), snapshotsById);

    const items: WatchedEpisodeItem[] = rows.map((r) => {
      const resolvedMeta = metaMap.get(r.animeId);
      return {
        userId: r.userId,
        animeId: resolvedMeta?.isActive ? resolvedMeta.canonicalId : r.animeId,
        episodeId: r.episodeId,
        episodeNumber: Number(r.episodeNumber),
        origin: r.origin,
        watchedAt: String(r.watchedAt),
        animeTitle: resolvedMeta?.title || r.snapTitle || "Sem título",
        animeCover: resolvedMeta?.cover || r.snapCover || null,
      };
    });

    return {
      items,
      total,
      page,
      limit,
      totalPages,
    };
  });

/**
 * 6. markEpisodeWatched — Marcar manualmente um episódio como assistido.
 * Respeita a ordem global de bloqueios:
 * 1. user_anime_tracking (FOR UPDATE)
 * 2. user_episode_progress (dispensado pois não é utilizado)
 * 3. user_watched_episode (inserção com origin = 'manual')
 * 4. Atualização atômica do contador episodesWatched e status no acompanhamento.
 */
export const markEpisodeWatched = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(markEpisodeWatchedSchema)
  .handler(
    async ({
      context,
      data,
    }): Promise<{
      success: boolean;
      animeId: string;
      episodeId: string;
      episodeNumber: number;
      episodesWatched: number;
    }> => {
      const userId = context.userId;
      const { animeId, episodeId, episodeNumber, animeSnapshot } = data;

      const { profileSql, catalogSql, episodesSql } = await getTrackingEpisodeDatabases();
      const resolved = await resolveAndConsolidateTrackingTarget(
        profileSql,
        userId,
        animeId,
        animeSnapshot,
        catalogSql,
      );
      const targetAnimeId = resolved.canonicalAnimeId;
      const cleanSnapshot = resolved.mergedSnapshot;
      const { canonicalEpisodeId, candidateEpisodeIds } =
        await resolveEquivalentEpisodeIdsFromDb(catalogSql, resolved.candidateIds, episodeId, episodesSql);
      const effectiveEpisodeId = canonicalEpisodeId || episodeId;
      const effectiveCandidateEpIds =
        candidateEpisodeIds.length > 0 ? candidateEpisodeIds : [effectiveEpisodeId];

      // Garante atomicamente que a linha de acompanhamento exista
      await profileSql.query(
        `INSERT INTO "user_anime_tracking" (
          "userId", "animeId", "status", "episodesWatched", "animeSnapshot", "startedAt", "createdAt", "updatedAt"
        )
        VALUES (
          $1, $2, 'watching', 0, $3::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        )
        ON CONFLICT ("userId", "animeId") DO UPDATE
        SET
          "animeSnapshot" = COALESCE(EXCLUDED."animeSnapshot", "user_anime_tracking"."animeSnapshot"),
          "updatedAt" = CURRENT_TIMESTAMP
        RETURNING "userId", "animeId";`,
        [userId, targetAnimeId, JSON.stringify(cleanSnapshot)],
      );

      // Ordem rigorosa de bloqueios:
      // 1. user_anime_tracking FOR UPDATE
      // 2. Verifica estado pré-existente do episódio (evita regressão de contagem manual)
      // 3. user_watched_episode INSERT
      // 4. user_anime_tracking UPDATE do contador e status
      const atomicMarkQuery = `
        WITH tracking_lock AS (
          SELECT "userId", "animeId", "episodesWatched"
          FROM "user_anime_tracking"
          WHERE "userId" = $1 AND "animeId" = $2
          FOR UPDATE
        ),
        existing_ep AS (
          SELECT exists (
            SELECT 1 FROM "user_watched_episode"
            WHERE "userId" = $1 AND "animeId" = $2 AND "episodeId" = ANY($5::text[])
          ) AS "wasWatched"
        ),
        watched_insert AS (
          INSERT INTO "user_watched_episode" (
            "userId", "animeId", "episodeId", "episodeNumber", "origin", "watchedAt"
          )
          SELECT tl."userId", tl."animeId", $3, $4, 'manual', CURRENT_TIMESTAMP
          FROM tracking_lock tl
          ON CONFLICT ("userId", "animeId", "episodeId") DO UPDATE
          SET "watchedAt" = CURRENT_TIMESTAMP
          RETURNING "episodeId"
        ),
        ep_count AS (
          SELECT (count(*)::int + 1) AS total
          FROM "user_watched_episode"
          WHERE "userId" = $1 AND "animeId" = $2 AND NOT ("episodeId" = ANY($5::text[]))
        ),
        tracking_update AS (
          UPDATE "user_anime_tracking" uat
          SET
            "episodesWatched" = GREATEST(
              ec.total,
              CASE
                WHEN ee."wasWatched" = false AND ($4::int <= 0 OR $4::int > tl."episodesWatched")
                  THEN tl."episodesWatched" + 1
                ELSE tl."episodesWatched"
              END
            ),
            "status" = CASE WHEN uat."status" = 'planning' THEN 'watching' ELSE uat."status" END,
            "startedAt" = COALESCE(uat."startedAt", CURRENT_TIMESTAMP),
            "updatedAt" = CURRENT_TIMESTAMP
          FROM ep_count ec, tracking_lock tl, existing_ep ee
          WHERE uat."userId" = tl."userId" AND uat."animeId" = tl."animeId"
          RETURNING uat."episodesWatched", uat."status"
        )
        SELECT
          tl."userId",
          tl."animeId",
          $3 AS "episodeId",
          $4::int AS "episodeNumber",
          tu."episodesWatched"
        FROM tracking_lock tl
        CROSS JOIN tracking_update tu;
      `;

      const results = await profileSql.query<{
        userId: string;
        animeId: string;
        episodeId: string;
        episodeNumber: number;
        episodesWatched: number;
      }>(atomicMarkQuery, [
        userId,
        targetAnimeId,
        effectiveEpisodeId,
        episodeNumber,
        effectiveCandidateEpIds,
      ]);

      const res = results[0];
      if (!res) {
        throw new Error("Falha ao registrar episódio como assistido.");
      }

      return {
        success: true,
        animeId: res.animeId,
        episodeId: res.episodeId,
        episodeNumber: Number(res.episodeNumber),
        episodesWatched: Number(res.episodesWatched),
      };
    },
  );

/**
 * 7. unmarkEpisodeWatched — Desmarcar manualmente um episódio do histórico.
 * Respeita a ordem global de bloqueios:
 * 1. user_anime_tracking (FOR UPDATE)
 * 2. user_episode_progress (dispensado)
 * 3. user_watched_episode (DELETE)
 * 4. Atualização atômica do contador episodesWatched no acompanhamento.
 */
export const unmarkEpisodeWatched = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(unmarkEpisodeWatchedSchema)
  .handler(
    async ({
      context,
      data,
    }): Promise<{
      success: boolean;
      animeId: string;
      episodeId: string;
      episodesWatched: number;
    }> => {
      const userId = context.userId;
      const { animeId, episodeId } = data;

      const { profileSql, catalogSql, episodesSql } = await getTrackingEpisodeDatabases();
      const resolved = await resolveAndConsolidateTrackingTarget(
        profileSql, userId, animeId, undefined, catalogSql,
      );
      const targetAnimeId = resolved.canonicalAnimeId;
      const { candidateEpisodeIds } = await resolveEquivalentEpisodeIdsFromDb(
        catalogSql,
        resolved.candidateIds,
        episodeId,
        episodesSql,
      );
      const effectiveCandidateEpIds =
        candidateEpisodeIds.length > 0 ? candidateEpisodeIds : [episodeId];

      // Ordem rigorosa de bloqueios:
      // 1. user_anime_tracking FOR UPDATE
      // 3. user_watched_episode DELETE
      // 4. user_anime_tracking UPDATE do contador
      const atomicUnmarkQuery = `
        WITH tracking_lock AS (
          SELECT "userId", "animeId", "episodesWatched"
          FROM "user_anime_tracking"
          WHERE "userId" = $1 AND "animeId" = $2
          FOR UPDATE
        ),
        deleted_ep AS (
          DELETE FROM "user_watched_episode" uwe
          USING tracking_lock tl
          WHERE uwe."userId" = tl."userId"
            AND uwe."animeId" = tl."animeId"
            AND uwe."episodeId" = ANY($3::text[])
          RETURNING uwe."episodeId"
        ),
        ep_count AS (
          SELECT count(*)::int AS total
          FROM "user_watched_episode"
          WHERE "userId" = $1 AND "animeId" = $2 AND NOT ("episodeId" = ANY($3::text[]))
        ),
        tracking_update AS (
          UPDATE "user_anime_tracking" uat
          SET
            "episodesWatched" = GREATEST(
              ec.total,
              GREATEST(0, tl."episodesWatched" - 1)
            ),
            "updatedAt" = CURRENT_TIMESTAMP
          FROM ep_count ec, tracking_lock tl, deleted_ep de
          WHERE uat."userId" = tl."userId" AND uat."animeId" = tl."animeId"
          RETURNING uat."episodesWatched"
        )
        SELECT
          tl."userId",
          tl."animeId",
          (SELECT count(*)::int FROM deleted_ep) AS "deletedCount",
          COALESCE(
            (SELECT "episodesWatched" FROM tracking_update),
            (SELECT "episodesWatched" FROM "user_anime_tracking" WHERE "userId" = $1 AND "animeId" = $2)
          ) AS "episodesWatched"
        FROM tracking_lock tl;
      `;

      const results = await profileSql.query<{
        userId: string;
        animeId: string;
        deletedCount: number;
        episodesWatched: number;
      }>(atomicUnmarkQuery, [userId, targetAnimeId, effectiveCandidateEpIds]);

      const res = results[0];
      if (!res || res.deletedCount === 0) {
        throw new Error("Episódio não encontrado no histórico de assistidos.");
      }

      return {
        success: true,
        animeId: res.animeId,
        episodeId,
        episodesWatched: Number(res.episodesWatched) || 0,
      };
    },
  );

/**
 * 11. fetchAnimeUserInitialState — Carrega o estado inicial do usuário para a página de detalhes
 * (acompanhamento, favoritos e continuar assistindo) em uma única chamada no loader para eliminar flash.
 */
export const fetchAnimeUserInitialState = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator(getAnimeUserInitialStateSchema)
  .handler(async ({ context, data }): Promise<AnimeUserInitialState | null> => {
    const { executeFetchAnimeUserInitialState } = await import(
      "@/lib/anime-user-initial-state.server"
    );
    return executeFetchAnimeUserInitialState({
      userId: context.userId,
      data,
    });
  });


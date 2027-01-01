import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import { sanitizePlayableVideoUrl } from "@/lib/published-episodes";
import { withHikariAdminTransaction } from "@/lib/hikari-admin-db.server";
import { invalidateCatalogEpisodesCacheAsync } from "@/lib/catalog-episodes.server";
import { invalidateHomePublicEpisodesCacheAsync } from "@/lib/home-episodes";
import { invalidateHomeRecentlyAddedCacheAsync } from "@/lib/home-recently-added.server";
import {
  invalidateServerCatalogCachesAsync,
  mergeCacheInvalidationReports,
} from "@/lib/api";
import { syncCatalogEpisodeSlotsToSources } from "@/lib/sources";
import { validateHikariPlayerEpisodeId } from "@/lib/hikari-player";
import { parseAnitube22PlayerUrl } from "@/lib/anitube22";
import { SOURCE_SYNC_CONCURRENCY, runWithConcurrency } from "@/lib/concurrency";
import { resolveEpisodeAudioPatch, resolveEpisodeBadgesPatch } from "@/lib/episode-writer";
import {
  CatalogAnimeIdentityConflictError,
  inferCatalogExternalIdentityIds,
} from "@/lib/catalog-admin-ops.server";
import { normalizeCountryOfOrigin } from "@/lib/public-visibility";
import { invalidatePublicVisibilityCache } from "@/lib/public-visibility-server";
import { normalizeEpisodeAudio, type EpisodeAudio } from "@/lib/types";
import {
  findMatchingTombstoneAliases,
  getAllAliasIdsForCanonical,
  inferIsDubbedFromTitles,
  normalizeIdentityTitle,
  parseEpisodeHistoryArray,
  mergeEpisodeHistory,
  resolveReregistrationTargetId,
  rowIsDubbed,
  upsertAliasMapping,
  type CatalogAnimeIdentityRow,
  type EpisodeHistoryEntry,
} from "@/lib/anime-identity";

function sanitizeVideoUrl(url?: string | null): string | null {
  return sanitizePlayableVideoUrl(url);
}

const episodeImportSchema = z.object({
  id: z.string().trim().min(1, "id do episódio é obrigatório").max(128),
  number: z.number().int().min(0),
  title: z.string().max(255).optional().nullable(),
  thumbnail: z.string().max(2048).optional().nullable(),
  duration: z.string().max(64).optional().nullable(),
  synopsis: z.string().max(10000).optional().nullable(),
  videoUrl: z.string().max(2048).optional().nullable(),
  videoUrl2: z.string().max(2048).optional().nullable(),
  videoUrl3: z.string().max(2048).optional().nullable(),
  videoUrl4: z.string().max(2048).optional().nullable(),
  videoUrl5: z.string().max(2048).optional().nullable(),
  hikariPlayerEpisodeId: z.string().max(255).optional().nullable(),
  audio: z
    .preprocess((val) => {
      if (val === undefined) return undefined;
      if (val === null) return null;
      if (typeof val === "string" && val.trim() === "") return null;
      return normalizeEpisodeAudio(val) ?? val;
    }, z.enum(["sub", "dub"]).nullable())
    .optional(),
  recentBadges: z
    .object({
      lancamento: z.boolean().optional(),
      novo: z.boolean().optional(),
      final: z.boolean().optional(),
    })
    .optional()
    .nullable(),
  published: z.boolean().optional(),
});

const seasonImportSchema = z.object({
  id: z.string().optional().nullable(),
  number: z.number().int().min(1),
  title: z.string().max(255).optional().nullable(),
  position: z.number().int().min(0).optional().nullable(),
  episodes: z.array(episodeImportSchema).default([]),
});

const animeImportSchema = z.object({
  id: z.string().trim().min(1, "id do anime é obrigatório").max(128),
  titleRomaji: z.string().max(255).optional().nullable(),
  titleEnglish: z.string().max(255).optional().nullable(),
  titleNative: z.string().max(255).optional().nullable(),
  cover: z.string().max(2048).optional().nullable(),
  banner: z.string().max(2048).optional().nullable(),
  synopsis: z.string().max(15000).optional().nullable(),
  score: z.number().min(0).max(100).optional().nullable(),
  genres: z.array(z.string().max(64)).default([]),
  format: z.string().max(32).optional().nullable(),
  status: z.string().max(32).optional().nullable(),
  episodesCount: z.number().int().optional().nullable(),
  season: z.string().max(32).optional().nullable(),
  year: z.number().int().optional().nullable(),
  trailerId: z.string().max(255).optional().nullable(),
  anilistId: z.number().int().optional().nullable(),
  malId: z.number().int().optional().nullable(),
  kitsuId: z.number().int().optional().nullable(),
  hidden: z.boolean().optional().nullable(),
  countryOfOrigin: z.string().max(16).optional().nullable(),
  duplicateOfId: z.string().max(128).optional().nullable(),
  seasons: z.array(seasonImportSchema).default([]),
});

const batchImportPayloadSchema = z.object({
  animes: z
    .array(animeImportSchema)
    .min(1, "O lote deve conter pelo menos 1 anime.")
    .max(100, "Limite máximo de 100 animes por requisição excedido."),
});

export async function handlePostCatalogImport(
  { request }: { request: Request },
  deps?: { assertSameSite?: () => void },
): Promise<Response> {
  try {
    // 1. Validação Same-Site e verificação de privilégio de administrador
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    const adminId = await requireAdminUser(request);

          // 2. Parse e validação do payload com Zod
          let rawBody: unknown;
          try {
            rawBody = await request.json();
          } catch {
            return Response.json({ ok: false, error: "JSON inválido." }, { status: 400 });
          }

          const parsed = batchImportPayloadSchema.safeParse(rawBody);
          if (!parsed.success) {
            const firstMsg = parsed.error.issues[0]?.message || "Dados de lote inválidos.";
            return Response.json(
              { ok: false, error: firstMsg, details: parsed.error.issues },
              { status: 400 },
            );
          }

          const animes = parsed.data.animes;

          let animeProcessedCount = 0;
          let seasonProcessedCount = 0;
          let episodeProcessedCount = 0;
          const errors: string[] = [];
          const affectedAnimeIds = new Set<string>();
          const importedEpisodeSources: Array<{
            episodeId: string;
            episodeAudio: EpisodeAudio | null;
            slots: Array<{ url: string | null; priority: number }>;
          }> = [];

          // 3. Execução transacional dedicada para integridade completa do lote
          try {
            await withHikariAdminTransaction(async (tx) => {
            for (const anime of animes) {
              const animeTitle =
                anime.titleRomaji?.trim() ||
                anime.titleEnglish?.trim() ||
                anime.titleNative?.trim() ||
                anime.id;

              const cleanCover =
                anime.cover?.trim() && !anime.cover.startsWith("blob:")
                  ? anime.cover.trim()
                  : null;
              const cleanBanner =
                anime.banner?.trim() && !anime.banner.startsWith("blob:")
                  ? anime.banner.trim()
                  : null;

              const cleanDuplicateOfId =
                typeof anime.duplicateOfId === "string" &&
                anime.duplicateOfId.trim()
                  ? anime.duplicateOfId.trim()
                  : null;

              const isDubbed = Boolean(
                inferIsDubbedFromTitles({
                  id: anime.id,
                  title: animeTitle,
                  titleRomaji: anime.titleRomaji,
                  titleEnglish: anime.titleEnglish,
                  titleNative: anime.titleNative,
                  duplicateOfId: cleanDuplicateOfId,
                }),
              );
              const identityIds = inferCatalogExternalIdentityIds({
                id: anime.id,
                anilistId: anime.anilistId,
                malId: anime.malId,
                kitsuId: anime.kitsuId,
              });
              const inferredAnilistId = identityIds.inferredAnilistId;
              const inferredMalId = identityIds.inferredMalId;
              const inferredKitsuId = identityIds.inferredKitsuId;

              await tx.query(
                `SELECT pg_advisory_xact_lock(hashtextextended(identity_key, 0))
                 FROM unnest($1::text[]) AS lock_keys(identity_key)
                 ORDER BY identity_key;`,
                [identityIds.lockKeys],
              );

              const reregResolution = await resolveReregistrationTargetId(tx, {
                requestedId: anime.id,
                id: anime.id,
                anilistId: inferredAnilistId,
                malId: inferredMalId,
                kitsuId: inferredKitsuId,
                title: animeTitle,
                titleRomaji: anime.titleRomaji,
                titleEnglish: anime.titleEnglish,
                titleNative: anime.titleNative,
                format: anime.format,
                year: anime.year,
                isDubbed,
                duplicateOfId: cleanDuplicateOfId,
              }, { includeUserSnapshotFallback: false });

              if (reregResolution.ambiguous) {
                throw new CatalogAnimeIdentityConflictError(
                  "ANIME_IDENTITY_AMBIGUOUS",
                  "Identidade do anime ambígua ou conflitante no catálogo; importação bloqueada para evitar duplicação.",
                  {
                    conflictingCandidateIds:
                      reregResolution.conflictingCandidateIds ?? [],
                  },
                );
              }

              const rawTargetId = reregResolution.targetId || anime.id;
              const isVolatileTarget =
                !rawTargetId ||
                rawTargetId.trim().toLowerCase() === "new" ||
                rawTargetId.trim().toLowerCase().startsWith("temp-");
              const targetAnimeId = isVolatileTarget
                ? `local-${crypto.randomUUID()}`
                : rawTargetId.trim();

              const existingRows = await tx.query<CatalogAnimeIdentityRow>(
                `SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative",
                        "anilistId", "malId", "kitsuId", "format", "year",
                        "hidden", "archived_at", "episode_history", "duplicate_of_id"
                 FROM "catalog_anime"
                 WHERE "id" = $1
                    OR "id" = $5
                    OR ($2::int IS NOT NULL AND "anilistId" = $2)
                    OR ($3::int IS NOT NULL AND "malId" = $3)
                    OR ($4::int IS NOT NULL AND "kitsuId" = $4);`,
                [
                  targetAnimeId,
                  inferredAnilistId,
                  inferredMalId,
                  inferredKitsuId,
                  anime.id,
                ],
              );

              const activeRows = existingRows.filter((r) => !r.archived_at);
              let resolvedAnilistId = inferredAnilistId;
              let resolvedMalId = inferredMalId;
              let resolvedKitsuId = inferredKitsuId;
              const sameBucketConflictIds = new Set<string>();
              const sameBucketConflictFields = new Set<string>();

              for (const r of activeRows) {
                if (r.id === targetAnimeId) continue;
                const sameDubBucket = rowIsDubbed(r) === isDubbed;
                const anilistCollision =
                  inferredAnilistId !== null && r.anilistId === inferredAnilistId;
                const malCollision =
                  inferredMalId !== null && r.malId === inferredMalId;
                const kitsuCollision =
                  inferredKitsuId !== null && r.kitsuId === inferredKitsuId;

                if (sameDubBucket) {
                  if (anilistCollision) sameBucketConflictFields.add("anilistId");
                  if (malCollision) sameBucketConflictFields.add("malId");
                  if (kitsuCollision) sameBucketConflictFields.add("kitsuId");
                  if (anilistCollision || malCollision || kitsuCollision) {
                    sameBucketConflictIds.add(r.id);
                  }
                  continue;
                }

                if (resolvedAnilistId !== null && r.anilistId === resolvedAnilistId) {
                  resolvedAnilistId = null;
                }
                if (resolvedMalId !== null && r.malId === resolvedMalId) {
                  resolvedMalId = null;
                }
                if (resolvedKitsuId !== null && r.kitsuId === resolvedKitsuId) {
                  resolvedKitsuId = null;
                }
              }

              if (sameBucketConflictIds.size > 0) {
                throw new CatalogAnimeIdentityConflictError(
                  "ANIME_IDENTITY_CONFLICT",
                  "Já existe outro registro ativo deste anime com o mesmo identificador externo; importação bloqueada para evitar duplicação.",
                  {
                    conflictingCandidateIds: Array.from(sameBucketConflictIds),
                    conflictingFields: Array.from(sameBucketConflictFields),
                  },
                );
              }

              if (resolvedAnilistId !== null) {
                await tx.query(
                  `UPDATE "catalog_anime"
                   SET "anilistId" = NULL
                   WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "anilistId" = $2;`,
                  [targetAnimeId, resolvedAnilistId],
                );
              }
              if (resolvedMalId !== null) {
                await tx.query(
                  `UPDATE "catalog_anime"
                   SET "malId" = NULL
                   WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "malId" = $2;`,
                  [targetAnimeId, resolvedMalId],
                );
              }
              if (resolvedKitsuId !== null) {
                await tx.query(
                  `UPDATE "catalog_anime"
                   SET "kitsuId" = NULL
                   WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "kitsuId" = $2;`,
                  [targetAnimeId, resolvedKitsuId],
                );
              }

              const previousRow = existingRows.find((r) => r.id === targetAnimeId) ?? null;

              const isExistingRowCompatibleArchived = (
                row: CatalogAnimeIdentityRow,
              ): boolean => {
                if (!row.archived_at || row.id === targetAnimeId) return false;
                if (rowIsDubbed(row) !== isDubbed) return false;
                const anilistConflict =
                  resolvedAnilistId !== null &&
                  row.anilistId !== null &&
                  row.anilistId !== resolvedAnilistId;
                const malConflict =
                  resolvedMalId !== null &&
                  row.malId !== null &&
                  row.malId !== resolvedMalId;
                const kitsuConflict =
                  resolvedKitsuId !== null &&
                  row.kitsuId !== null &&
                  row.kitsuId !== resolvedKitsuId;
                return !anilistConflict && !malConflict && !kitsuConflict;
              };

              const matchingTombstones = reregResolution.ambiguous
                ? []
                : await findMatchingTombstoneAliases(tx, {
                    id: anime.id,
                    anilistId: resolvedAnilistId,
                    malId: resolvedMalId,
                    kitsuId: resolvedKitsuId,
                    title: animeTitle,
                    titleRomaji: anime.titleRomaji,
                    titleEnglish: anime.titleEnglish,
                    titleNative: anime.titleNative,
                    format: anime.format,
                    year: anime.year,
                    isDubbed,
                    duplicateOfId: cleanDuplicateOfId,
                  });
              let mergedHistory: EpisodeHistoryEntry[] = mergeEpisodeHistory(
                parseEpisodeHistoryArray(previousRow?.episode_history),
                reregResolution.mergedEpisodeHistory,
              );
              for (const t of matchingTombstones) {
                mergedHistory = mergeEpisodeHistory(
                  mergedHistory,
                  parseEpisodeHistoryArray(t.episode_history),
                );
              }
              if (!reregResolution.ambiguous) {
                for (const row of existingRows) {
                  if (isExistingRowCompatibleArchived(row)) {
                    mergedHistory = mergeEpisodeHistory(
                      mergedHistory,
                      parseEpisodeHistoryArray(row.episode_history),
                    );
                  }
                }
              }
              const normTitle = normalizeIdentityTitle(animeTitle);

              const normalizedOrigin = normalizeCountryOfOrigin(
                anime.countryOfOrigin,
              );
              const hiddenProvided =
                anime.hidden !== undefined && anime.hidden !== null;

              // 3.1 Upsert do anime em catalog_anime (limpando archived_at)
              const savedAnimeRows = await tx.query<{
                id: string;
                anilistId: number | null;
                malId: number | null;
                kitsuId: number | null;
              }>(
                `INSERT INTO "catalog_anime" (
                   "id", "title", "anilistId", "malId", "kitsuId",
                   "titleRomaji", "titleEnglish", "titleNative",
                   "cover", "banner", "synopsis",
                   "format", "status", "episodesCount", "season",
                   "year", "genres", "trailerId",
                   "hidden", "score", "title_norm", "archived_at", "episode_history",
                   "country_of_origin", "duplicate_of_id",
                   "createdAt", "updatedAt"
                 )
                 VALUES (
                   $1, $2, $3, $4, $5,
                   $6, $7, $8,
                   $9, $10, $11,
                   $12, $13, $14, $15,
                   $16, $17, $18,
                   $19, $20, $21, NULL, $22::jsonb,
                   $23, $24,
                   CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
                 )
                 ON CONFLICT ("id") DO UPDATE
                 SET
                   "title" = COALESCE(EXCLUDED."title", "catalog_anime"."title"),
                   "anilistId" = COALESCE(EXCLUDED."anilistId", "catalog_anime"."anilistId"),
                   "malId" = COALESCE(EXCLUDED."malId", "catalog_anime"."malId"),
                   "kitsuId" = COALESCE(EXCLUDED."kitsuId", "catalog_anime"."kitsuId"),
                   "titleRomaji" = COALESCE(EXCLUDED."titleRomaji", "catalog_anime"."titleRomaji"),
                   "titleEnglish" = COALESCE(EXCLUDED."titleEnglish", "catalog_anime"."titleEnglish"),
                   "titleNative" = COALESCE(EXCLUDED."titleNative", "catalog_anime"."titleNative"),
                   "cover" = COALESCE(NULLIF("catalog_anime"."cover", ''), NULLIF(EXCLUDED."cover", '')),
                   "banner" = COALESCE(NULLIF("catalog_anime"."banner", ''), NULLIF(EXCLUDED."banner", '')),
                   "synopsis" = COALESCE(EXCLUDED."synopsis", "catalog_anime"."synopsis"),
                   "format" = COALESCE(EXCLUDED."format", "catalog_anime"."format"),
                   "status" = COALESCE(EXCLUDED."status", "catalog_anime"."status"),
                   "episodesCount" = COALESCE(EXCLUDED."episodesCount", "catalog_anime"."episodesCount"),
                   "season" = COALESCE(EXCLUDED."season", "catalog_anime"."season"),
                   "year" = COALESCE(EXCLUDED."year", "catalog_anime"."year"),
                   "genres" = CASE
                     WHEN cardinality(EXCLUDED."genres") > 0 THEN EXCLUDED."genres"
                     ELSE "catalog_anime"."genres"
                   END,
                   "trailerId" = COALESCE(EXCLUDED."trailerId", "catalog_anime"."trailerId"),
                   "hidden" = CASE
                     WHEN $25::boolean THEN EXCLUDED."hidden"
                     WHEN "catalog_anime"."archived_at" IS NOT NULL THEN false
                     ELSE "catalog_anime"."hidden"
                   END,
                   "score" = EXCLUDED."score",
                   "title_norm" = COALESCE(NULLIF(EXCLUDED."title_norm", ''), "catalog_anime"."title_norm"),
                   "archived_at" = NULL,
                   "episode_history" = EXCLUDED."episode_history",
                   "country_of_origin" = COALESCE(NULLIF(EXCLUDED."country_of_origin", ''), "catalog_anime"."country_of_origin"),
                   "duplicate_of_id" = COALESCE(NULLIF(EXCLUDED."duplicate_of_id", ''), "catalog_anime"."duplicate_of_id"),
                   "updatedAt" = CURRENT_TIMESTAMP
                 RETURNING "id", "anilistId", "malId", "kitsuId";`,
                [
                  targetAnimeId,
                  animeTitle,
                  resolvedAnilistId,
                  resolvedMalId,
                  resolvedKitsuId,
                  anime.titleRomaji?.trim() || null,
                  anime.titleEnglish?.trim() || null,
                  anime.titleNative?.trim() || null,
                  cleanCover,
                  cleanBanner,
                  anime.synopsis?.trim() || null,
                  anime.format?.trim() || "TV",
                  anime.status?.trim() || "FINISHED",
                  anime.episodesCount ?? null,
                  anime.season?.trim() || null,
                  anime.year ?? null,
                  anime.genres || [],
                  anime.trailerId?.trim() || null,
                  anime.hidden ?? false,
                  anime.score ?? null,
                  normTitle || null,
                  JSON.stringify(mergedHistory),
                  normalizedOrigin,
                  cleanDuplicateOfId,
                  hiddenProvided,
                ],
              );

              const savedAnimeRow = savedAnimeRows[0];

              await tx.query(
                `DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = $1;`,
                [targetAnimeId],
              );

              const existingAnimeIdRow = existingRows.find((r) => r.id === anime.id);
              const animeIdIsConflictingExisting = Boolean(
                existingAnimeIdRow &&
                  existingAnimeIdRow.id !== targetAnimeId &&
                  (!existingAnimeIdRow.archived_at ||
                    !isExistingRowCompatibleArchived(existingAnimeIdRow)),
              );

              const oldIdsSet = new Set<string>();
              if (
                anime.id &&
                anime.id.toLowerCase() !== "new" &&
                anime.id !== targetAnimeId &&
                !reregResolution.ambiguous &&
                !animeIdIsConflictingExisting
              ) {
                oldIdsSet.add(anime.id);
              }
              for (const srcId of reregResolution.sourceOldIds) {
                if (srcId && srcId.toLowerCase() !== "new" && srcId !== targetAnimeId) {
                  oldIdsSet.add(srcId);
                }
              }
              for (const t of matchingTombstones) {
                if (t.old_id !== targetAnimeId) oldIdsSet.add(t.old_id);
              }
              if (!reregResolution.ambiguous) {
                for (const row of existingRows) {
                  if (row.id !== targetAnimeId && isExistingRowCompatibleArchived(row)) {
                    oldIdsSet.add(row.id);
                  }
                }
              }
              for (const pointing of await getAllAliasIdsForCanonical(tx, targetAnimeId)) {
                if (pointing !== targetAnimeId) oldIdsSet.add(pointing);
              }

              const oldIds = Array.from(oldIdsSet);

              for (const oldId of oldIds) {
                await upsertAliasMapping(tx, {
                  oldId,
                  currentId: targetAnimeId,
                  anilistId: savedAnimeRow?.anilistId ?? resolvedAnilistId,
                  malId: savedAnimeRow?.malId ?? resolvedMalId,
                  kitsuId: savedAnimeRow?.kitsuId ?? resolvedKitsuId,
                  titleNorm: normTitle || null,
                  format: anime.format ?? null,
                  year: anime.year ?? null,
                  isDubbed,
                  episodeHistory: mergedHistory,
                  archivedAt: null,
                });
                affectedAnimeIds.add(oldId);
              }

              animeProcessedCount++;
              affectedAnimeIds.add(targetAnimeId);
              if (anime.id !== targetAnimeId) {
                affectedAnimeIds.add(anime.id);
              }

              // 3.2 Upsert de cada temporada em catalog_season
              for (const season of anime.seasons) {
                const sTitle = season.title?.trim() || `Temporada ${season.number}`;
                const sPos =
                  season.position !== undefined && season.position !== null
                    ? season.position
                    : season.number - 1;
                await tx.query(
                  `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
                   VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
                   ON CONFLICT ("animeId", "number") DO UPDATE
                   SET
                     "title" = COALESCE(EXCLUDED."title", "catalog_season"."title"),
                     "position" = EXCLUDED."position";`,
                  [targetAnimeId, season.number, sTitle, sPos],
                );
                seasonProcessedCount++;

                // 3.3 Upsert e verificação de conflitos de cada episódio
                for (const ep of season.episodes) {
                  const v1 = sanitizeVideoUrl(ep.videoUrl);
                  const v2 = sanitizeVideoUrl(ep.videoUrl2);
                  const v3 = sanitizeVideoUrl(ep.videoUrl3);
                  const v4 = sanitizeVideoUrl(ep.videoUrl4);
                  const v5 = sanitizeVideoUrl(ep.videoUrl5);
                  const hasValidUrlSource = Boolean(v1 || v2 || v3 || v4 || v5);

                  // Validação das duas regras de unicidade dos episódios
                  // Regra 1: ID não pode pertencer a outro anime
                  const existingById = await tx.query<{ id: string; animeId: string }>(
                    `SELECT "id", "animeId" FROM "catalog_episode" WHERE "id" = $1 LIMIT 1;`,
                    [ep.id],
                  );

                  if (existingById.length > 0 && existingById[0].animeId !== targetAnimeId) {
                    throw new Error(
                      `Conflito: episódio "${ep.id}" já pertence a outro anime (${existingById[0].animeId}).`,
                    );
                  }

                  // Regra 2: O slot (animeId, seasonNumber, number) não pode estar ocupado por outro ID
                  const existingBySlot = await tx.query<{ id: string }>(
                    `SELECT "id" FROM "catalog_episode"
                     WHERE "animeId" = $1 AND "seasonNumber" = $2 AND "number" = $3 AND "id" != $4 LIMIT 1;`,
                    [targetAnimeId, season.number, ep.number, ep.id],
                  );

                  if (existingBySlot.length > 0) {
                    throw new Error(
                      `Conflito: episódio número ${ep.number} da temporada ${season.number} do anime "${targetAnimeId}" já existe com outro ID ("${existingBySlot[0].id}").`,
                    );
                  }

                  const hasHikariPlayerField = ep.hikariPlayerEpisodeId !== undefined;
                  const hikariPlayerValidation = validateHikariPlayerEpisodeId(
                    ep.hikariPlayerEpisodeId,
                  );
                  if (
                    hasHikariPlayerField &&
                    !hikariPlayerValidation.valid &&
                    !hasValidUrlSource
                  ) {
                    throw new Error(
                      `Episódio ${ep.number} (${targetAnimeId}): ${hikariPlayerValidation.error}`,
                    );
                  }
                  const hasValidHikariId = Boolean(
                    hikariPlayerValidation.valid && hikariPlayerValidation.value,
                  );
                  const hasPlayableSource = hasValidUrlSource || hasValidHikariId;

                  const published = ep.published === true && hasPlayableSource;
                  const epTitle = ep.title?.trim() || `Episódio ${ep.number}`;
                  const badgesPatch = resolveEpisodeBadgesPatch({
                    recentBadges: ep.recentBadges,
                  });
                  const audioPatch = resolveEpisodeAudioPatch({
                    audio: ep.audio,
                  });

                  await tx.query(
                    `INSERT INTO "catalog_episode" (
                       "id", "animeId", "seasonNumber", "number",
                       "title", "thumbnail", "duration", "synopsis",
                       "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
                       "hikari_player_episode_id", "audio",
                       "badge_lancamento", "badge_novo", "badge_final",
                       "authorId",
                       "published", "publishedAt", "createdAt", "updatedAt"
                     )
                     VALUES (
                       $1, $2, $3, $4,
                       $5, $6, $7, $8,
                       $9, $10, $11, $12, $13,
                       $15, $24,
                       $17, $18, $19,
                       $23,
                       $14,
                       CASE WHEN $14 = true THEN CURRENT_TIMESTAMP ELSE NULL END,
                       CURRENT_TIMESTAMP,
                       CURRENT_TIMESTAMP
                     )
                     ON CONFLICT ("id") DO UPDATE
                     SET
                       "seasonNumber" = EXCLUDED."seasonNumber",
                       "number" = EXCLUDED."number",
                       "title" = COALESCE(EXCLUDED."title", "catalog_episode"."title"),
                       "thumbnail" = COALESCE(EXCLUDED."thumbnail", "catalog_episode"."thumbnail"),
                       "duration" = COALESCE(EXCLUDED."duration", "catalog_episode"."duration"),
                       "synopsis" = COALESCE(EXCLUDED."synopsis", "catalog_episode"."synopsis"),
                       "videoUrl" = EXCLUDED."videoUrl",
                       "videoUrl2" = EXCLUDED."videoUrl2",
                       "videoUrl3" = EXCLUDED."videoUrl3",
                       "videoUrl4" = EXCLUDED."videoUrl4",
                       "videoUrl5" = EXCLUDED."videoUrl5",
                       "hikari_player_episode_id" = CASE
                         WHEN $16 = true THEN EXCLUDED."hikari_player_episode_id"
                         ELSE "catalog_episode"."hikari_player_episode_id"
                       END,
                       "audio" = CASE
                         WHEN $25 = true THEN EXCLUDED."audio"
                         ELSE "catalog_episode"."audio"
                       END,
                       "badge_lancamento" = CASE
                         WHEN $20 = true THEN EXCLUDED."badge_lancamento"
                         ELSE "catalog_episode"."badge_lancamento"
                       END,
                       "badge_novo" = CASE
                         WHEN $21 = true THEN EXCLUDED."badge_novo"
                         ELSE "catalog_episode"."badge_novo"
                       END,
                       "badge_final" = CASE
                         WHEN $22 = true THEN EXCLUDED."badge_final"
                         ELSE "catalog_episode"."badge_final"
                       END,
                       "authorId" = COALESCE("catalog_episode"."authorId", EXCLUDED."authorId"),
                       "published" = EXCLUDED."published",
                       "publishedAt" = CASE
                         WHEN EXCLUDED."published" = true AND "catalog_episode"."publishedAt" IS NULL THEN CURRENT_TIMESTAMP
                         WHEN EXCLUDED."published" = false THEN NULL
                         ELSE "catalog_episode"."publishedAt"
                       END,
                       "updatedAt" = CURRENT_TIMESTAMP;`,
                    [
                      ep.id,
                      targetAnimeId,
                      season.number,
                      ep.number,
                      epTitle,
                      ep.thumbnail?.trim() || null,
                      ep.duration?.trim() || null,
                      ep.synopsis?.trim() || null,
                      v1,
                      v2,
                      v3,
                      v4,
                      v5,
                      published,
                      hasHikariPlayerField ? hikariPlayerValidation.value : null,
                      hasHikariPlayerField,
                      badgesPatch.badgeLancamento,
                      badgesPatch.badgeNovo,
                      badgesPatch.badgeFinal,
                      badgesPatch.hasLancamentoField,
                      badgesPatch.hasNovoField,
                      badgesPatch.hasFinalField,
                      adminId,
                      audioPatch.audio,
                      audioPatch.hasAudioField,
                    ],
                  );
                  const candidateSlots = [
                    { url: v1, priority: 0 },
                    { url: v2, priority: 1 },
                    { url: v3, priority: 2 },
                    { url: v4, priority: 3 },
                    { url: v5, priority: 4 },
                  ];
                  if (candidateSlots.some((slot) => Boolean(slot.url && parseAnitube22PlayerUrl(slot.url)))) {
                    importedEpisodeSources.push({
                      episodeId: ep.id,
                      episodeAudio: audioPatch.audio,
                      slots: candidateSlots,
                    });
                  }
                  episodeProcessedCount++;
                }
              }
            }
            });
          } catch (txErr) {
            const msg = txErr instanceof Error ? txErr.message : "Erro na transação de importação.";
            return Response.json(
              {
                ok: false,
                animeCount: 0,
                seasonCount: 0,
                episodeCount: 0,
                error: msg,
                errors: [msg],
              },
              { status: 409 },
            );
          }

          if (importedEpisodeSources.length > 0) {
            await runWithConcurrency(
              importedEpisodeSources.map((item) => () =>
                syncCatalogEpisodeSlotsToSources(item.episodeId, item.slots, {
                  replaceAnitube22: true,
                  skipProbe: true,
                  episodeAudio: item.episodeAudio,
                }),
              ),
              SOURCE_SYNC_CONCURRENCY,
            );
          }

          // Invalida cache de episódios e catálogo dos animes afetados
          invalidatePublicVisibilityCache();
          const epRes = await invalidateCatalogEpisodesCacheAsync(...Array.from(affectedAnimeIds));
          const homeEpRes = await invalidateHomePublicEpisodesCacheAsync({ skipHeroAndTrending: true });
          const recentRes = await invalidateHomeRecentlyAddedCacheAsync();
          const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
          const sitemapRes = await invalidateSitemapCacheAsync();
          const baseInvalidation = await invalidateServerCatalogCachesAsync();
          const cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
            { domain: "catalog_episodes", result: epRes },
            { domain: "home_episodes", result: homeEpRes },
            { domain: "home_recently_added", result: recentRes },
            { domain: "sitemap", result: sitemapRes },
          ]);

          return Response.json({
            ok: true,
            animeCount: animeProcessedCount,
            seasonCount: seasonProcessedCount,
            episodeCount: episodeProcessedCount,
            errors,
            cacheInvalidation,
            adminId,
          });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json(
              { ok: false, error: "Origem cruzada não permitida." },
              { status: err.status },
            );
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ ok: false, error: err.message }, { status: err.status });
          }
          if (err instanceof CatalogAnimeIdentityConflictError) {
            return Response.json(
              {
                ok: false,
                error: err.message,
                code: err.code,
                details: err.details,
                conflictingCandidateIds: err.details.conflictingCandidateIds,
              },
              { status: err.status },
            );
          }

          console.error("[catalog-import] Erro interno durante importação por lote:", err);
          return Response.json(
            {
              ok: false,
              error: err instanceof Error ? err.message : "Erro interno do servidor.",
            },
            { status: 500 },
          );
        }
}

export const Route = createFileRoute("/api/admin/catalog-import")({
  server: {
    handlers: {
      POST: ({ request }) => handlePostCatalogImport({ request }),
    },
  },
});

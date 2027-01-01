import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import {
  sanitizeEpisodeThumbnailUrl,
  sanitizePlayableVideoUrl,
} from "@/lib/published-episodes";
import type { Sql } from "@/lib/db";
import {
  HikariAdminDatabaseConfigurationError,
  getHikariAdminSql,
  withHikariAdminTransaction,
} from "@/lib/hikari-admin-db.server";
import { withEpisodeTransaction } from "@/lib/episode-db";
import {
  deleteEpisodeMetadataFromEpisodeDb,
  EpisodeMetadataConflictError,
  upsertEpisodeMetadataInEpisodeDb,
} from "@/lib/episode-persistence.server";
import { invalidateCatalogEpisodesCacheAsync } from "@/lib/catalog-episodes.server";
import { invalidateHomePublicEpisodesCacheAsync } from "@/lib/home-episodes";
import { invalidateHomeRecentlyAddedAllScopesAsync } from "@/lib/home-recently-added.server";
import {
  invalidateServerCatalogCachesAsync,
  mergeCacheInvalidationReports,
} from "@/lib/api";
import { validateHikariPlayerEpisodeId } from "@/lib/hikari-player";
import { fetchHikariPlayerEpisodePoster } from "@/lib/hikari-player-api.server";
import {
  deleteEpisodeSourcesForEpisode,
  SourceValidationError,
  syncCatalogEpisodeSlotsToSources,
  upsertEpisodeSource,
} from "@/lib/sources";
import {
  ANITUBE22_INVALID_URL_ERROR,
  isLegacyAnitube22Ref,
  parseAnitube22PlayerUrl,
} from "@/lib/anitube22";
import {
  episodePostSchema,
  resolveEpisodeAudioPatch,
  resolveEpisodeBadgesPatch,
  resolveOpeningTimestampsPatch,
} from "@/lib/episode-writer";
import {
  normalizeAnimeRecentBadges,
  normalizeEpisodeAudio,
  type AnimeRecentBadges,
  type EpisodeAudio,
} from "@/lib/types";
import {
  collectNormalizedTitles,
  findCanonicalCatalogAnime,
  getAllAliasIdsForCanonical,
  inferIsDubbedFromTitles,
  mergeEpisodeHistory,
  normalizeIdentityTitle,
  parseEpisodeHistoryArray,
  parsePositiveIntId,
  resolveReregistrationTargetId,
  rowIsDubbed,
  upsertAliasMapping,
  type CatalogAnimeIdentityRow,
  type EpisodeHistoryEntry,
} from "@/lib/anime-identity";
import { deleteUnreferencedBlobsSafely } from "@/lib/storage/blob-cleanup.server";
import { isTursoCatalogSyncEnabled } from "@/lib/turso-catalog-config";

export async function cleanupReplacedEpisodeThumbnail(
  sql: Sql,
  previousThumbnail: string | null | undefined,
  nextThumbnail: string | null | undefined,
  deps?: {
    cleanupBlobs?: typeof deleteUnreferencedBlobsSafely;
    del?: (urlOrPathname: string | string[], opts?: { token?: string }) => Promise<void>;
    token?: string;
  },
): Promise<void> {
  const prev = typeof previousThumbnail === "string" ? previousThumbnail.trim() : "";
  const next = typeof nextThumbnail === "string" ? nextThumbnail.trim() : "";
  if (!prev || prev === next) return;
  try {
    await (deps?.cleanupBlobs ?? deleteUnreferencedBlobsSafely)([prev], {
      adminSql: sql,
      del: deps?.del,
      token: deps?.token,
      reason: "catalog_episode_upsert",
    });
  } catch {
    // fail-open: erro na limpeza de Blob nunca bloqueia salvamento de episódio
  }
}

const episodeDeleteSchema = z.object({
  id: z.string().trim().min(1, "id é obrigatório"),
  animeId: z.string().trim().optional().nullable(),
  seasonNumber: z.number().int().min(1).optional().nullable(),
  number: z.number().int().min(0).optional().nullable(),
  audio: z
    .preprocess((val) => {
      if (val === undefined) return undefined;
      if (val === null || val === "") return null;
      return normalizeEpisodeAudio(val) ?? val;
    }, z.enum(["sub", "dub"]).nullable())
    .optional(),
});

class EpisodeHttpError extends Error {
  status: number;
  payload: Record<string, unknown>;

  constructor(status: number, payload: Record<string, unknown>) {
    super(typeof payload.error === "string" ? payload.error : "Erro ao salvar episódio.");
    this.status = status;
    this.payload = payload;
  }
}

function parseExternalIdsFromAnimeId(rawId: string): {
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
} {
  const clean = rawId.trim();
  const directNumeric = parsePositiveIntId(clean);
  if (directNumeric !== null) {
    return { anilistId: directNumeric, malId: null, kitsuId: null };
  }
  const anilistMatch = /^anilist-(\d+)$/i.exec(clean);
  if (anilistMatch) {
    return {
      anilistId: parsePositiveIntId(anilistMatch[1]),
      malId: null,
      kitsuId: null,
    };
  }
  const malMatch = /^mal-(\d+)$/i.exec(clean);
  if (malMatch) {
    return {
      anilistId: null,
      malId: parsePositiveIntId(malMatch[1]),
      kitsuId: null,
    };
  }
  const kitsuMatch = /^kitsu-(\d+)$/i.exec(clean);
  if (kitsuMatch) {
    return {
      anilistId: null,
      malId: null,
      kitsuId: parsePositiveIntId(kitsuMatch[1]),
    };
  }
  return { anilistId: null, malId: null, kitsuId: null };
}

function isVolatileAnimeId(id: string | null | undefined): boolean {
  if (!id) return true;
  const clean = id.trim().toLowerCase();
  return !clean || clean === "new" || clean.startsWith("temp-");
}

function sanitizeVideoUrl(url?: string | null): string | null {
  return sanitizePlayableVideoUrl(url);
}

export interface CatalogEpisodePostDeps {
  assertSameSite?: () => void;
  requireAdmin?: typeof requireAdminUser;
  getSql?: typeof getHikariAdminSql;
  withTransaction?: typeof withHikariAdminTransaction;
  withEpisodeTransaction?: typeof withEpisodeTransaction;
  commentsSql?: Sql | null;
  triggerTursoSync?: typeof import("@/lib/turso-sync.server").triggerReliableTursoCatalogSync;
}

export async function handlePostCatalogEpisode(
  { request }: { request: Request },
  deps?: CatalogEpisodePostDeps,
): Promise<Response> {
  let failurePhase = "request_validation";
  try {
    // 1. Validar same-site
    (deps?.assertSameSite ?? assertSameSiteRequest)();

    // 2. Validar administrador e obter adminId
    const adminId = await (deps?.requireAdmin ?? requireAdminUser)(request);

    // 3. Validar payload com Zod
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return Response.json({ error: "JSON inválido." }, { status: 400 });
    }

    const parsed = episodePostSchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstError = parsed.error.issues[0]?.message || "Dados inválidos.";
      return Response.json(
        { error: firstError, details: parsed.error.issues },
        { status: 400 },
      );
    }

    const data = parsed.data;
    const hasHikariPlayerField = data.hikariPlayerEpisodeId !== undefined;
    const hikariPlayerValidation = validateHikariPlayerEpisodeId(
      data.hikariPlayerEpisodeId,
    );

    function validateIncomingSlot(incoming: string | null | undefined): void {
      if (!incoming) return;
      const trimmed = incoming.trim();
      if (!trimmed) return;
      if (
        isLegacyAnitube22Ref(trimmed) ||
        /^\d{3,16}$/.test(trimmed) ||
        (trimmed.toLowerCase().includes("playerricas.php") &&
          !parseAnitube22PlayerUrl(trimmed))
      ) {
        throw new SourceValidationError(ANITUBE22_INVALID_URL_ERROR, 400);
      }
    }

    validateIncomingSlot(data.videoUrl);
    validateIncomingSlot(data.videoUrl2);
    validateIncomingSlot(data.videoUrl3);
    validateIncomingSlot(data.videoUrl4);
    validateIncomingSlot(data.videoUrl5);

    const shouldReplaceThumbnail = Boolean(data.replaceThumbnail);
    const hasExplicitHikariClear =
      hasHikariPlayerField &&
      hikariPlayerValidation.valid &&
      hikariPlayerValidation.value === null;
    const hasExplicitThumbnailClear =
      shouldReplaceThumbnail &&
      (data.thumbnail === null || (typeof data.thumbnail === "string" && data.thumbnail.trim() === ""));

    if (hasHikariPlayerField && !hikariPlayerValidation.valid) {
      return Response.json(
        { error: hikariPlayerValidation.error || "ID do Hikari Player inválido." },
        { status: 400 },
      );
    }

    failurePhase = "admin_database_connection";
    const sql = await (deps?.getSql ?? getHikariAdminSql)();

    // Persistência autoritativa do escopo no HIKARI EPISODE STORAGE.
    // Nunca faz fallback silencioso para DATABASE_URL quando a nova variável estiver ausente.
    failurePhase = "episode_storage_transaction";
    const episodeDbResult = await (deps?.withEpisodeTransaction ?? withEpisodeTransaction)(
      async (epTx) =>
        upsertEpisodeMetadataInEpisodeDb(epTx, {
          id: data.id,
          animeId: data.animeId,
          animeTitle: data.animeTitle ?? null,
          seasonNumber: data.seasonNumber,
          number: data.number,
          ...(data.audio !== undefined ? { audio: data.audio } : {}),
          ...(hasHikariPlayerField
            ? {
                hikariPlayerEpisodeId: hikariPlayerValidation.value,
                explicitClearHikariPlayerEpisodeId: hasExplicitHikariClear,
              }
            : {}),
          ...(data.thumbnail !== undefined
            ? {
                thumbnail: data.thumbnail,
                explicitClearThumbnail: hasExplicitThumbnailClear,
              }
            : hasExplicitThumbnailClear
              ? {
                  thumbnail: null,
                  explicitClearThumbnail: true,
                }
              : {}),
        }),
    );
    const authoritativeRow = episodeDbResult.row;
    const hasNonScopedVideoWrite = Boolean(
      data.replaceSources ||
        data.videoUrl?.trim() ||
        data.videoUrl2?.trim() ||
        data.videoUrl3?.trim() ||
        data.videoUrl4?.trim() ||
        data.videoUrl5?.trim(),
    );

    let txOutcome;
    try {
      failurePhase = "core_catalog_transaction";
      txOutcome = await (deps?.withTransaction ?? withHikariAdminTransaction)(async (tx) => {
      const rawAnimeId = data.animeId.trim();
      const extractedExt = parseExternalIdsFromAnimeId(rawAnimeId);
      const inferredFromTitle = inferIsDubbedFromTitles({
        id: rawAnimeId,
        title: data.animeTitle ?? null,
      });
      const explicitEpisodeDubbed: boolean | null =
        data.audio === "dub"
          ? true
          : data.audio === "sub"
            ? false
            : inferredFromTitle;

      // 4A. Verificar primeiro correspondência direta ATIVA (preserva inclusive local-* persistido)
      let directActiveRow: CatalogAnimeIdentityRow | null = null;
      if (!isVolatileAnimeId(rawAnimeId)) {
        const directActiveRows = await tx<CatalogAnimeIdentityRow>`
          SELECT "id", "title", "anilistId", "malId", "kitsuId",
                 "titleRomaji", "titleEnglish", "titleNative",
                 "cover", "banner", "synopsis", "format", "status",
                 "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
                 "country_of_origin", "duplicate_of_id"
          FROM "catalog_anime"
          WHERE "id" = ${rawAnimeId}
            AND "archived_at" IS NULL
          LIMIT 1
        `;
        directActiveRow = directActiveRows[0] ?? null;
      }

      let canonicalAnimeId = rawAnimeId;
      let matchedAnime: CatalogAnimeIdentityRow | null = directActiveRow;
      let matchedBy: string = "active_id";
      let sourceOldIds: string[] = [];
      let mergedAnimeHistory: EpisodeHistoryEntry[] = [];

      if (directActiveRow) {
        canonicalAnimeId = directActiveRow.id;
        mergedAnimeHistory = parseEpisodeHistoryArray(directActiveRow.episode_history);
      } else {
        let directArchivedRow: CatalogAnimeIdentityRow | null = null;
        if (!isVolatileAnimeId(rawAnimeId)) {
          const directArchRows = await tx<CatalogAnimeIdentityRow>`
            SELECT "id", "title", "anilistId", "malId", "kitsuId",
                   "titleRomaji", "titleEnglish", "titleNative",
                   "cover", "banner", "synopsis", "format", "status",
                   "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
                   "country_of_origin", "duplicate_of_id"
            FROM "catalog_anime"
            WHERE "id" = ${rawAnimeId}
              AND "archived_at" IS NOT NULL
            LIMIT 1
          `;
          directArchivedRow = directArchRows[0] ?? null;
        }

        const effectiveDubbedForResolution =
          explicitEpisodeDubbed !== null
            ? explicitEpisodeDubbed
            : directArchivedRow
              ? rowIsDubbed(directArchivedRow)
              : false;

        const reregResolution = await resolveReregistrationTargetId(tx, {
          requestedId: rawAnimeId,
          id: rawAnimeId,
          anilistId: extractedExt.anilistId,
          malId: extractedExt.malId,
          kitsuId: extractedExt.kitsuId,
          title: data.animeTitle?.trim() || null,
          isDubbed: effectiveDubbedForResolution,
        }, { includeUserSnapshotFallback: false });

        if (reregResolution.ambiguous) {
          throw new EpisodeHttpError(409, {
            error:
              "Identidade do anime ambígua ou conflitante no catálogo; não foi possível vincular o episódio com segurança.",
            code: "ANIME_IDENTITY_AMBIGUOUS",
            conflictingCandidateIds:
              reregResolution.conflictingCandidateIds ?? [],
          });
        }

        // Proteger contra reutilização de candidato arquivado com título explicitamente conflitante
        let rejectDirectArchivedByTitle = false;
        if (
          reregResolution.matchedBy === "archived_reuse" &&
          directArchivedRow &&
          reregResolution.targetId === directArchivedRow.id &&
          data.animeTitle?.trim()
        ) {
          const incomingNormTitle = normalizeIdentityTitle(data.animeTitle);
          const archNormTitles = collectNormalizedTitles(directArchivedRow);
          if (
            incomingNormTitle.length >= 4 &&
            archNormTitles.length > 0 &&
            !archNormTitles.includes(incomingNormTitle)
          ) {
            rejectDirectArchivedByTitle = true;
          }
        }

        if (rejectDirectArchivedByTitle) {
          canonicalAnimeId = `local-${crypto.randomUUID()}`;
          matchedBy = "new";
          sourceOldIds = [];
          mergedAnimeHistory = [];
        } else {
          const rawTargetId = reregResolution.targetId || rawAnimeId;
          canonicalAnimeId = isVolatileAnimeId(rawTargetId)
            ? `local-${crypto.randomUUID()}`
            : rawTargetId.trim();
          matchedBy = reregResolution.matchedBy;
          sourceOldIds = reregResolution.sourceOldIds;
          mergedAnimeHistory = reregResolution.mergedEpisodeHistory;
        }

        if (matchedBy !== "new") {
          const resolvedRows = await tx<CatalogAnimeIdentityRow>`
            SELECT "id", "title", "anilistId", "malId", "kitsuId",
                   "titleRomaji", "titleEnglish", "titleNative",
                   "cover", "banner", "synopsis", "format", "status",
                   "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
                   "country_of_origin", "duplicate_of_id"
            FROM "catalog_anime"
            WHERE "id" = ${canonicalAnimeId}
            LIMIT 1
          `;
          matchedAnime = resolvedRows[0] ?? null;

          // Bloquear qualquer convergência acidental de episódio dublado em anime Legendado diferente
          if (
            explicitEpisodeDubbed === true &&
            matchedAnime &&
            !rowIsDubbed(matchedAnime) &&
            matchedAnime.id !== rawAnimeId
          ) {
            canonicalAnimeId = isVolatileAnimeId(rawAnimeId)
              ? `local-${crypto.randomUUID()}`
              : rawAnimeId;
            matchedAnime = null;
            matchedBy = "new";
            sourceOldIds = [];
            mergedAnimeHistory = [];
          }
        }
      }

      const knownAliases = await getAllAliasIdsForCanonical(tx, canonicalAnimeId);
      const rawAnimeLinkedToCanonical =
        !isVolatileAnimeId(rawAnimeId) &&
        (rawAnimeId === canonicalAnimeId ||
          sourceOldIds.includes(rawAnimeId) ||
          knownAliases.includes(rawAnimeId));
      const candidateAnimeIds = Array.from(
        new Set([
          canonicalAnimeId,
          ...knownAliases,
          ...sourceOldIds.filter((id) => !isVolatileAnimeId(id)),
          ...(rawAnimeLinkedToCanonical ? [rawAnimeId] : []),
        ]),
      );

      // 4B. Buscar registros existentes de episódio por ID e por Slot
      type ExistingEpisodeLookupRow = {
        id: string;
        animeId: string;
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
        openingStartSeconds: number | null;
        openingEndSeconds: number | null;
        badgeLancamento: boolean;
        badgeNovo: boolean;
        badgeFinal: boolean;
        published: boolean;
        publishedAt: string | null;
        authorId: string | null;
      };

      const existingByIdRows = await tx.query<ExistingEpisodeLookupRow>(
        `SELECT "id", "animeId", "seasonNumber", "number", "title", "thumbnail",
                "duration", "synopsis", "videoUrl", "videoUrl2", "videoUrl3",
                "videoUrl4", "videoUrl5", "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
                "audio",
                "opening_start_seconds" AS "openingStartSeconds",
                "opening_end_seconds" AS "openingEndSeconds",
                COALESCE("badge_lancamento", false) AS "badgeLancamento",
                COALESCE("badge_novo", false) AS "badgeNovo",
                COALESCE("badge_final", false) AS "badgeFinal",
                "published", "publishedAt", "authorId"
         FROM "catalog_episode"
         WHERE "id" = $1 LIMIT 1;`,
        [data.id],
      );
      const existingBySlotRows = await tx.query<ExistingEpisodeLookupRow>(
        `SELECT "id", "animeId", "seasonNumber", "number", "title", "thumbnail",
                "duration", "synopsis", "videoUrl", "videoUrl2", "videoUrl3",
                "videoUrl4", "videoUrl5", "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
                "audio",
                "opening_start_seconds" AS "openingStartSeconds",
                "opening_end_seconds" AS "openingEndSeconds",
                COALESCE("badge_lancamento", false) AS "badgeLancamento",
                COALESCE("badge_novo", false) AS "badgeNovo",
                COALESCE("badge_final", false) AS "badgeFinal",
                "published", "publishedAt", "authorId"
         FROM "catalog_episode"
         WHERE "animeId" = ANY($1::text[]) AND "seasonNumber" = $2 AND "number" = $3 LIMIT 1;`,
        [candidateAnimeIds, data.seasonNumber, data.number],
      );
      const existingById = existingByIdRows[0] || null;
      const existingBySlot = existingBySlotRows[0] || null;

      // 5. Conflito de integridade: se o ID recebido já existe, ele NÃO pode pertencer a outro anime nem a outro slot
      const belongsToTargetAnime =
        Boolean(existingById) && candidateAnimeIds.includes(existingById!.animeId);
      if (
        existingById &&
        (!belongsToTargetAnime ||
          existingById.seasonNumber !== data.seasonNumber ||
          existingById.number !== data.number)
      ) {
        throw new EpisodeHttpError(409, {
          error: `Conflito de integridade: o identificador "${data.id}" já está associado a outro episódio (${existingById.animeId} - Temporada ${existingById.seasonNumber}, Ep. ${existingById.number}) e não pode ser reaproveitado em outro anime ou slot.`,
          code: "ID_BOUND_TO_OTHER_SLOT",
          existingSlot: {
            animeId: existingById.animeId,
            seasonNumber: existingById.seasonNumber,
            number: existingById.number,
          },
        });
      }

      // 6. Resolução canônica de ID do episódio
      let canonicalId = data.id;
      let existingRow = existingById;
      if (existingBySlot) {
        canonicalId = existingBySlot.id;
        existingRow = existingBySlot;
      } else if (existingById) {
        canonicalId = existingById.id;
        existingRow = existingById;
      }

      // 7. Resolver fontes e validar regras antes de qualquer gravação de stub/temporada/episódio
      function resolveSource(
        incoming: string | null | undefined,
        existing: string | null | undefined,
      ): string | null {
        if (data.replaceSources) {
          return sanitizeVideoUrl(incoming);
        }
        if (incoming !== undefined && incoming !== null) {
          const trimmed = incoming.trim();
          if (trimmed) {
            return sanitizeVideoUrl(trimmed);
          }
        }
        return existing || null;
      }

      const v1 = resolveSource(data.videoUrl, existingRow?.videoUrl);
      const v2 = resolveSource(data.videoUrl2, existingRow?.videoUrl2);
      const v3 = resolveSource(data.videoUrl3, existingRow?.videoUrl3);
      const v4 = resolveSource(data.videoUrl4, existingRow?.videoUrl4);
      const v5 = resolveSource(data.videoUrl5, existingRow?.videoUrl5);

      const hasValidUrlSource = Boolean(v1 || v2 || v3 || v4 || v5);

      if (hasHikariPlayerField && !hikariPlayerValidation.valid) {
        throw new EpisodeHttpError(400, {
          error: hikariPlayerValidation.error || "ID do Hikari Player inválido.",
        });
      }

      const hikariPlayerEpisodeId = hasHikariPlayerField
        ? hikariPlayerValidation.valid
          ? hikariPlayerValidation.value
          : null
        : existingRow?.hikariPlayerEpisodeId ?? null;

      const hasValidHikariId = Boolean(
        hikariPlayerEpisodeId &&
          validateHikariPlayerEpisodeId(hikariPlayerEpisodeId).valid,
      );
      const hasPlayableSource = hasValidUrlSource || hasValidHikariId;

      if (data.published === true && !hasPlayableSource) {
        throw new EpisodeHttpError(400, {
          error:
            "Um episódio só pode ser publicado quando possuir pelo menos uma fonte válida de reprodução (URL de vídeo de Player 1 a Player 5 ou ID válido do Hikari Player).",
        });
      }

      const openingPatch = resolveOpeningTimestampsPatch(
        {
          openingStartSeconds: data.openingStartSeconds,
          openingEndSeconds: data.openingEndSeconds,
        },
        existingRow,
      );

      if (!openingPatch.valid) {
        throw new EpisodeHttpError(400, {
          error: openingPatch.error,
        });
      }

      const published = Boolean(data.published && hasPlayableSource);
      const title =
        (data.title && data.title.trim()) ||
        existingRow?.title ||
        `Episódio ${data.number}`;
      const cleanIncomingThumbnail = sanitizeEpisodeThumbnailUrl(data.thumbnail);
      const thumbnail = shouldReplaceThumbnail
        ? cleanIncomingThumbnail
        : cleanIncomingThumbnail ?? existingRow?.thumbnail ?? null;
      const duration =
        (data.duration && data.duration.trim()) || existingRow?.duration || null;
      const synopsis =
        (data.synopsis && data.synopsis.trim()) || existingRow?.synopsis || null;

      // 8. Garantir/reativar anime e temporada dentro da transação (somente após todas as validações passarem)
      const fallbackAnimeTitle =
        matchedAnime?.title?.trim() || data.animeTitle?.trim() || canonicalAnimeId;
      const normTitle = normalizeIdentityTitle(fallbackAnimeTitle) || null;
      const searchBlob = fallbackAnimeTitle.toLowerCase();

      if (directActiveRow) {
        await tx.query(
          `UPDATE "catalog_anime"
           SET "updatedAt" = CURRENT_TIMESTAMP
           WHERE "id" = $1;`,
          [canonicalAnimeId],
        );
      } else {
        // Recuperar eventuais IDs externos preservados em tombstone se reativando
        let restoredAnilistId: number | null =
          matchedAnime?.anilistId ?? extractedExt.anilistId ?? null;
        let restoredMalId: number | null =
          matchedAnime?.malId ?? extractedExt.malId ?? null;
        let restoredKitsuId: number | null =
          matchedAnime?.kitsuId ?? extractedExt.kitsuId ?? null;

        if (
          (matchedBy === "archived_reuse" || matchedBy === "tombstone_reuse") &&
          (restoredAnilistId === null ||
            restoredMalId === null ||
            restoredKitsuId === null)
        ) {
          const aliasExtRows = await tx<{
            anilist_id: number | null;
            mal_id: number | null;
            kitsu_id: number | null;
          }>`
            SELECT "anilist_id", "mal_id", "kitsu_id"
            FROM "catalog_anime_id_alias"
            WHERE "old_id" = ${canonicalAnimeId}
               OR "old_id" = ANY(${sourceOldIds})
            ORDER BY COALESCE("archived_at", "updated_at") DESC
            LIMIT 1
          `;
          if (aliasExtRows[0]) {
            restoredAnilistId =
              restoredAnilistId ?? parsePositiveIntId(aliasExtRows[0].anilist_id);
            restoredMalId =
              restoredMalId ?? parsePositiveIntId(aliasExtRows[0].mal_id);
            restoredKitsuId =
              restoredKitsuId ?? parsePositiveIntId(aliasExtRows[0].kitsu_id);
          }
        }

        // Proteger unicidade contra outros registros ATIVOS e liberar travas em ARQUIVADOS
        if (
          restoredAnilistId !== null ||
          restoredMalId !== null ||
          restoredKitsuId !== null
        ) {
          const activeExtOwners = await tx<{
            id: string;
            anilistId: number | null;
            malId: number | null;
            kitsuId: number | null;
          }>`
            SELECT "id", "anilistId", "malId", "kitsuId"
            FROM "catalog_anime"
            WHERE "archived_at" IS NULL
              AND "id" <> ${canonicalAnimeId}
              AND (
                (${restoredAnilistId}::int IS NOT NULL AND "anilistId" = ${restoredAnilistId})
                OR (${restoredMalId}::int IS NOT NULL AND "malId" = ${restoredMalId})
                OR (${restoredKitsuId}::int IS NOT NULL AND "kitsuId" = ${restoredKitsuId})
              )
          `;
          for (const owner of activeExtOwners) {
            if (restoredAnilistId !== null && owner.anilistId === restoredAnilistId) {
              restoredAnilistId = null;
            }
            if (restoredMalId !== null && owner.malId === restoredMalId) {
              restoredMalId = null;
            }
            if (restoredKitsuId !== null && owner.kitsuId === restoredKitsuId) {
              restoredKitsuId = null;
            }
          }

          if (restoredAnilistId !== null) {
            await tx.query(
              `UPDATE "catalog_anime"
               SET "anilistId" = NULL
               WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "anilistId" = $2;`,
              [canonicalAnimeId, restoredAnilistId],
            );
          }
          if (restoredMalId !== null) {
            await tx.query(
              `UPDATE "catalog_anime"
               SET "malId" = NULL
               WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "malId" = $2;`,
              [canonicalAnimeId, restoredMalId],
            );
          }
          if (restoredKitsuId !== null) {
            await tx.query(
              `UPDATE "catalog_anime"
               SET "kitsuId" = NULL
               WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "kitsuId" = $2;`,
              [canonicalAnimeId, restoredKitsuId],
            );
          }
        }

        const upsertedAnime = await tx.query<CatalogAnimeIdentityRow>(
          `INSERT INTO "catalog_anime" (
             "id", "title", "anilistId", "malId", "kitsuId",
             "title_norm", "search_blob", "archived_at", "hidden", "episode_history",
             "createdAt", "updatedAt"
           )
           VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, NULL, false, $8::jsonb,
             CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
           )
           ON CONFLICT ("id") DO UPDATE
           SET "title" = COALESCE(NULLIF("catalog_anime"."title", "catalog_anime"."id"), EXCLUDED."title"),
               "anilistId" = COALESCE("catalog_anime"."anilistId", EXCLUDED."anilistId"),
               "malId" = COALESCE("catalog_anime"."malId", EXCLUDED."malId"),
               "kitsuId" = COALESCE("catalog_anime"."kitsuId", EXCLUDED."kitsuId"),
               "title_norm" = COALESCE(NULLIF("catalog_anime"."title_norm", ''), EXCLUDED."title_norm"),
               "search_blob" = COALESCE(NULLIF("catalog_anime"."search_blob", ''), EXCLUDED."search_blob"),
               "archived_at" = NULL,
               "hidden" = CASE
                 WHEN "catalog_anime"."archived_at" IS NOT NULL THEN false
                 ELSE "catalog_anime"."hidden"
               END,
               "updatedAt" = CURRENT_TIMESTAMP
           RETURNING "id", "title", "anilistId", "malId", "kitsuId",
                     "titleRomaji", "titleEnglish", "titleNative",
                     "cover", "banner", "synopsis", "format", "status",
                     "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
                     "country_of_origin", "duplicate_of_id";`,
          [
            canonicalAnimeId,
            fallbackAnimeTitle,
            restoredAnilistId,
            restoredMalId,
            restoredKitsuId,
            normTitle,
            searchBlob,
            JSON.stringify(mergedAnimeHistory),
          ],
        );
        matchedAnime = upsertedAnime[0] ?? matchedAnime;

        if (matchedBy !== "new") {
          await tx`
            DELETE FROM "catalog_anime_id_alias"
            WHERE "old_id" = ${canonicalAnimeId}
          `;
          const oldIdsToLink = Array.from(
            new Set(
              [
                ...sourceOldIds,
                rawAnimeLinkedToCanonical && rawAnimeId !== canonicalAnimeId
                  ? rawAnimeId
                  : "",
              ].filter((id) => Boolean(id) && !isVolatileAnimeId(id) && id !== canonicalAnimeId),
            ),
          );
          for (const oldId of oldIdsToLink) {
            await upsertAliasMapping(tx, {
              oldId,
              currentId: canonicalAnimeId,
              anilistId: matchedAnime?.anilistId ?? restoredAnilistId,
              malId: matchedAnime?.malId ?? restoredMalId,
              kitsuId: matchedAnime?.kitsuId ?? restoredKitsuId,
              titleNorm: normTitle,
              format: matchedAnime?.format ?? null,
              year: matchedAnime?.year ?? null,
              isDubbed: matchedAnime ? rowIsDubbed(matchedAnime) : Boolean(explicitEpisodeDubbed),
              episodeHistory: mergedAnimeHistory,
              archivedAt: null,
            });
          }
          // User-owned episode progress/favorites remain CORE-owned and are not rewritten here.
        }
      }

      const seasonTitle = `Temporada ${data.seasonNumber}`;
      await tx.query(
        `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
         ON CONFLICT ("animeId", "number") DO NOTHING;`,
        [canonicalAnimeId, data.seasonNumber, seasonTitle, data.seasonNumber - 1],
      );

      // 9. Gravação segura contra concorrência usando constraint UNIQUE (animeId, seasonNumber, number)
      const wasAlreadyPublished = existingRow?.published === true;
      const isFirstTimePublished = published && !wasAlreadyPublished;

      const {
        hasOpeningStartField,
        hasOpeningEndField,
        openingStartSeconds,
        openingEndSeconds,
      } = openingPatch;

      const badgesPatch = resolveEpisodeBadgesPatch(
        { recentBadges: data.recentBadges },
        existingRow,
      );
      const audioPatch = resolveEpisodeAudioPatch(
        { audio: data.audio },
        existingRow,
      );

      const upsertResult = await tx.query<{
        id: string;
        thumbnail: string | null;
        published: boolean;
        publishedAt: string | null;
        createdAt: string | null;
        hikariPlayerEpisodeId: string | null;
        audio: string | null;
        openingStartSeconds: number | null;
        openingEndSeconds: number | null;
        badgeLancamento: boolean;
        badgeNovo: boolean;
        badgeFinal: boolean;
        authorId: string | null;
      }>(
        `INSERT INTO "catalog_episode" (
           "id", "animeId", "seasonNumber", "number",
           "title", "thumbnail", "duration", "synopsis",
           "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
           "hikari_player_episode_id", "audio",
           "opening_start_seconds", "opening_end_seconds",
           "badge_lancamento", "badge_novo", "badge_final",
           "authorId",
           "published", "publishedAt", "createdAt", "updatedAt"
         )
         VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11, $12, $13,
           $17, $30,
           $19, $20,
           $23, $24, $25,
           $29,
           $14,
           CASE WHEN $14 = true THEN CURRENT_TIMESTAMP ELSE NULL END,
           CURRENT_TIMESTAMP,
           CURRENT_TIMESTAMP
         )
         ON CONFLICT ("animeId", "seasonNumber", "number") DO UPDATE
         SET
           "title" = EXCLUDED."title",
           "thumbnail" = CASE
             WHEN $16 = true THEN EXCLUDED."thumbnail"
             ELSE COALESCE(NULLIF(EXCLUDED."thumbnail", ''), "catalog_episode"."thumbnail")
           END,
           "duration" = COALESCE(NULLIF(EXCLUDED."duration", ''), "catalog_episode"."duration"),
           "synopsis" = COALESCE(NULLIF(EXCLUDED."synopsis", ''), "catalog_episode"."synopsis"),
           "videoUrl" = CASE
             WHEN $15 = true THEN EXCLUDED."videoUrl"
             ELSE COALESCE(NULLIF(EXCLUDED."videoUrl", ''), "catalog_episode"."videoUrl")
           END,
           "videoUrl2" = CASE
             WHEN $15 = true THEN EXCLUDED."videoUrl2"
             ELSE COALESCE(NULLIF(EXCLUDED."videoUrl2", ''), "catalog_episode"."videoUrl2")
           END,
           "videoUrl3" = CASE
             WHEN $15 = true THEN EXCLUDED."videoUrl3"
             ELSE COALESCE(NULLIF(EXCLUDED."videoUrl3", ''), "catalog_episode"."videoUrl3")
           END,
           "videoUrl4" = CASE
             WHEN $15 = true THEN EXCLUDED."videoUrl4"
             ELSE COALESCE(NULLIF(EXCLUDED."videoUrl4", ''), "catalog_episode"."videoUrl4")
           END,
           "videoUrl5" = CASE
             WHEN $15 = true THEN EXCLUDED."videoUrl5"
             ELSE COALESCE(NULLIF(EXCLUDED."videoUrl5", ''), "catalog_episode"."videoUrl5")
           END,
           "hikari_player_episode_id" = CASE
             WHEN $18 = true THEN EXCLUDED."hikari_player_episode_id"
             ELSE "catalog_episode"."hikari_player_episode_id"
           END,
           "audio" = CASE
             WHEN $31 = true THEN EXCLUDED."audio"
             ELSE "catalog_episode"."audio"
           END,
           "opening_start_seconds" = CASE
             WHEN $21 = true THEN EXCLUDED."opening_start_seconds"
             ELSE "catalog_episode"."opening_start_seconds"
           END,
           "opening_end_seconds" = CASE
             WHEN $22 = true THEN EXCLUDED."opening_end_seconds"
             ELSE "catalog_episode"."opening_end_seconds"
           END,
           "badge_lancamento" = CASE
             WHEN $26 = true THEN EXCLUDED."badge_lancamento"
             ELSE "catalog_episode"."badge_lancamento"
           END,
           "badge_novo" = CASE
             WHEN $27 = true THEN EXCLUDED."badge_novo"
             ELSE "catalog_episode"."badge_novo"
           END,
           "badge_final" = CASE
             WHEN $28 = true THEN EXCLUDED."badge_final"
             ELSE "catalog_episode"."badge_final"
           END,
           "authorId" = COALESCE("catalog_episode"."authorId", EXCLUDED."authorId"),
           "published" = EXCLUDED."published",
           "publishedAt" = CASE
             WHEN EXCLUDED."published" = true AND "catalog_episode"."publishedAt" IS NULL THEN CURRENT_TIMESTAMP
             WHEN EXCLUDED."published" = false THEN NULL
             ELSE "catalog_episode"."publishedAt"
           END,
           "updatedAt" = CURRENT_TIMESTAMP
         RETURNING "id", "thumbnail", "published", "publishedAt", "createdAt", "hikari_player_episode_id" AS "hikariPlayerEpisodeId", "audio", "opening_start_seconds" AS "openingStartSeconds", "opening_end_seconds" AS "openingEndSeconds", "badge_lancamento" AS "badgeLancamento", "badge_novo" AS "badgeNovo", "badge_final" AS "badgeFinal", "authorId";`,
        [
          canonicalId,
          canonicalAnimeId,
          data.seasonNumber,
          data.number,
          title,
          thumbnail,
          duration,
          synopsis,
          v1,
          v2,
          v3,
          v4,
          v5,
          published,
          Boolean(data.replaceSources),
          shouldReplaceThumbnail,
          hikariPlayerEpisodeId,
          hasHikariPlayerField,
          openingStartSeconds,
          openingEndSeconds,
          hasOpeningStartField,
          hasOpeningEndField,
          badgesPatch.badgeLancamento,
          badgesPatch.badgeNovo,
          badgesPatch.badgeFinal,
          badgesPatch.hasLancamentoField,
          badgesPatch.hasNovoField,
          badgesPatch.hasFinalField,
          existingRow?.authorId ?? adminId,
          audioPatch.audio,
          audioPatch.hasAudioField,
        ],
      );

      const savedRow = upsertResult[0];
      const effectiveId = savedRow ? savedRow.id : canonicalId;

      const cacheAliasIds = [
        ...candidateAnimeIds,
        matchedAnime?.anilistId ? String(matchedAnime.anilistId) : undefined,
        matchedAnime?.malId ? `mal-${matchedAnime.malId}` : undefined,
        matchedAnime?.kitsuId ? `kitsu-${matchedAnime.kitsuId}` : undefined,
      ];

      return {
        canonicalAnimeId,
        candidateAnimeIds,
        cacheAliasIds,
        matchedAnime,
        fallbackAnimeTitle,
        effectiveId,
        savedRow,
        existingRow,
        v1,
        v2,
        v3,
        v4,
        v5,
        thumbnail,
        published,
        hikariPlayerEpisodeId,
        hasValidHikariId,
        openingStartSeconds,
        openingEndSeconds,
        badgesPatch,
        audioPatch,
        isFirstTimePublished,
      };
      });
    } catch (coreErr) {
      if (
        coreErr instanceof SourceValidationError ||
        coreErr instanceof EpisodeHttpError
      ) {
        throw coreErr;
      }
      // Se a operação envolve apenas campos do escopo do novo Neon e o Neon antigo estiver indisponível,
      // confirma com transparência a gravação já efetivada no novo banco sem simular escrita no CORE.
      if (!hasNonScopedVideoWrite && data.published !== true) {
        console.warn(
          "[api/admin/catalog-episode] CORE indisponível após gravação confirmada no novo Neon:",
          coreErr instanceof Error ? coreErr.message : String(coreErr),
        );
        return Response.json({
          ok: true,
          episodeDbConfirmed: true,
          coreConfirmed: false,
          coreUnavailable: true,
          thumbnail: authoritativeRow.thumbnail,
          published: false,
          hikariPlayerEpisodeId: authoritativeRow.hikariPlayerEpisodeId,
          audio: authoritativeRow.audio,
          episodeId: authoritativeRow.id,
          canonicalId: authoritativeRow.id,
          animeId: authoritativeRow.animeId,
          reconciled: authoritativeRow.id !== data.id,
          previousId: data.id,
          adminId,
          warnings: episodeDbResult.warnings,
        });
      }
      console.error(
        "[api/admin/catalog-episode] Novo Neon confirmou metadados, mas CORE falhou ao salvar fontes/publicação:",
        coreErr instanceof Error ? coreErr.message : String(coreErr),
      );
      return Response.json(
        {
          ok: false,
          episodeDbConfirmed: true,
          coreConfirmed: false,
          error:
            "Metadados gravados no novo Neon, mas o banco principal do catálogo está indisponível para salvar fontes/publicação.",
          code: "CORE_UNAVAILABLE_AFTER_EPISODE_DB_COMMIT",
          episodeId: authoritativeRow.id,
          hikariPlayerEpisodeId: authoritativeRow.hikariPlayerEpisodeId,
          thumbnail: authoritativeRow.thumbnail,
        },
        { status: 503 },
      );
    }

    const {
      canonicalAnimeId,
      candidateAnimeIds,
      cacheAliasIds,
      matchedAnime,
      fallbackAnimeTitle,
      effectiveId,
      savedRow,
      existingRow,
      v1,
      v2,
      v3,
      v4,
      v5,
      thumbnail,
      published,
      hikariPlayerEpisodeId,
      hasValidHikariId,
      openingStartSeconds,
      openingEndSeconds,
      badgesPatch,
      audioPatch,
      isFirstTimePublished,
    } = txOutcome;

    let finalThumbnail = savedRow ? savedRow.thumbnail : thumbnail;
    const finalPublished = savedRow ? savedRow.published : published;
    const finalPublishedAt = savedRow ? savedRow.publishedAt : null;
    const finalCreatedAt = savedRow ? savedRow.createdAt : null;
    const finalHikariPlayerEpisodeId = savedRow
      ? savedRow.hikariPlayerEpisodeId
      : hikariPlayerEpisodeId;
    const finalAudio: EpisodeAudio | null = savedRow
      ? normalizeEpisodeAudio(savedRow.audio)
      : audioPatch.audio;
    const finalOpeningStartSeconds = savedRow
      ? savedRow.openingStartSeconds
      : openingStartSeconds;
    const finalOpeningEndSeconds = savedRow
      ? savedRow.openingEndSeconds
      : openingEndSeconds;
    const finalRecentBadges: AnimeRecentBadges = savedRow
      ? normalizeAnimeRecentBadges({
          lancamento: savedRow.badgeLancamento,
          novo: savedRow.badgeNovo,
          final: savedRow.badgeFinal,
        })
      : badgesPatch.recentBadges;

    // Fallback fail-open pós-commit: se houver ID válido do Hikari Player
    // e nenhuma thumbnail definida/existente/limpa manualmente, tenta recuperar `poster_url`.
    if (
      !shouldReplaceThumbnail &&
      !finalThumbnail &&
      hasValidHikariId &&
      hikariPlayerEpisodeId
    ) {
      try {
        const playerLookup = await fetchHikariPlayerEpisodePoster(
          hikariPlayerEpisodeId,
        );
        if (playerLookup.ok && playerLookup.posterUrl) {
          const updatedThumbRows = await sql.query<{ thumbnail: string | null }>(
            `UPDATE "catalog_episode"
             SET "thumbnail" = COALESCE(NULLIF("thumbnail", ''), $2),
                 "updatedAt" = CURRENT_TIMESTAMP
             WHERE "id" = $1
             RETURNING "thumbnail";`,
            [effectiveId, playerLookup.posterUrl],
          );
          finalThumbnail = updatedThumbRows[0]?.thumbnail ?? playerLookup.posterUrl;
        }
      } catch {
        // fail-open: erro no Hikari Player nunca bloqueia o salvamento do episódio
      }
    }

    // Sincroniza fontes duráveis em episode_sources pós-commit sem probes externos bloqueantes
    const resolvedSlots = [
      { url: v1, priority: 0 },
      { url: v2, priority: 1 },
      { url: v3, priority: 2 },
      { url: v4, priority: 3 },
      { url: v5, priority: 4 },
    ];
    const hasAnitubeInIncomingSlots = [
      data.videoUrl,
      data.videoUrl2,
      data.videoUrl3,
      data.videoUrl4,
      data.videoUrl5,
    ].some((url) => Boolean(url && parseAnitube22PlayerUrl(url)));
    const hasAnitubeInResolvedSlots = resolvedSlots.some((slot) =>
      Boolean(slot.url && parseAnitube22PlayerUrl(slot.url)),
    );
    const existingSlotUrls = existingRow
      ? [
          existingRow.videoUrl,
          existingRow.videoUrl2,
          existingRow.videoUrl3,
          existingRow.videoUrl4,
          existingRow.videoUrl5,
        ]
      : [];
    const clearedAnitubeUrlPaths: string[] = [];
    let hadExistingLegacyAnitube = false;
    for (const oldUrl of existingSlotUrls) {
      if (!oldUrl) continue;
      const parsedOld = parseAnitube22PlayerUrl(oldUrl);
      if (parsedOld) {
        clearedAnitubeUrlPaths.push(parsedOld.urlPath);
      } else if (isLegacyAnitube22Ref(oldUrl)) {
        hadExistingLegacyAnitube = true;
      }
    }
    const hadExistingAnitubeSlot =
      clearedAnitubeUrlPaths.length > 0 || hadExistingLegacyAnitube;
    const shouldSyncSlotsToSources = data.replaceSources
      ? hasAnitubeInResolvedSlots || hadExistingAnitubeSlot
      : hasAnitubeInIncomingSlots;

    failurePhase = "post_commit_side_effects";
    if (shouldSyncSlotsToSources) {
      await syncCatalogEpisodeSlotsToSources(effectiveId, resolvedSlots, {
        replaceAnitube22: Boolean(data.replaceSources),
        skipProbe: true,
        episodeAudio: finalAudio,
        clearedAnitubeUrlPaths:
          !hasAnitubeInResolvedSlots && Boolean(data.replaceSources)
            ? clearedAnitubeUrlPaths
            : undefined,
      });
    }
    if (Array.isArray(data.sources) && data.sources.length > 0) {
      for (const src of data.sources) {
        await upsertEpisodeSource(
          {
            episodeId: effectiveId,
            provider: src.provider,
            externalId: src.externalId,
            lang: src.lang,
            quality: src.quality ?? null,
            priority: src.priority ?? 0,
          },
          { skipProbe: true },
        );
      }
    }

    const allInvalidationAliases = Array.from(
      new Set(
        [
          canonicalAnimeId,
          data.animeId?.trim(),
          existingRow?.animeId,
          effectiveId,
          ...candidateAnimeIds,
          ...cacheAliasIds,
          matchedAnime?.anilistId ? String(matchedAnime.anilistId) : undefined,
          matchedAnime?.anilistId ? `anilist-${matchedAnime.anilistId}` : undefined,
          matchedAnime?.malId ? `mal-${matchedAnime.malId}` : undefined,
          matchedAnime?.malId ? String(matchedAnime.malId) : undefined,
          matchedAnime?.kitsuId ? `kitsu-${matchedAnime.kitsuId}` : undefined,
          matchedAnime?.kitsuId ? String(matchedAnime.kitsuId) : undefined,
        ]
          .filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
          .map((id) => id.trim()),
      ),
    );

    // Invalida cache em memória e Redis do anime (todos os aliases), catálogo e Home
    const epRes = await invalidateCatalogEpisodesCacheAsync(...allInvalidationAliases);
    const homeEpRes = await invalidateHomePublicEpisodesCacheAsync({
      skipHeroAndTrending: true,
    });
    const recentRes = await invalidateHomeRecentlyAddedAllScopesAsync();
    const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
    const sitemapRes = await invalidateSitemapCacheAsync();
    const baseInvalidation = await invalidateServerCatalogCachesAsync(
      canonicalAnimeId,
      {
        anilistId: matchedAnime?.anilistId,
        malId: matchedAnime?.malId,
        kitsuId: matchedAnime?.kitsuId,
        extraIds: allInvalidationAliases,
      },
    );
    const cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
      { domain: "catalog_episodes", result: epRes },
      { domain: "home_episodes", result: homeEpRes },
      { domain: "home_recently_added", result: recentRes },
      { domain: "sitemap", result: sitemapRes },
    ]);

    const triggerPostSync =
      deps?.triggerTursoSync ??
      (isTursoCatalogSyncEnabled()
        ? (await import("@/lib/turso-sync.server")).triggerReliableTursoCatalogSync
        : undefined);
    if (triggerPostSync) {
      await triggerPostSync({
        trigger: "admin_episode_post",
        request,
        animeIds: allInvalidationAliases,
        episodeIds: [effectiveId],
      });
    }

    // Limpeza pós-commit da miniatura anterior caso tenha sido substituída ou removida
    await cleanupReplacedEpisodeThumbnail(
      sql,
      existingRow?.thumbnail,
      finalThumbnail,
    );

    return Response.json({
      ok: true,
      episodeDbConfirmed: true,
      coreConfirmed: true,
      thumbnail: authoritativeRow.thumbnail ?? finalThumbnail,
      published: finalPublished,
      publishedAt: finalPublishedAt,
      createdAt: finalCreatedAt,
      hikariPlayerEpisodeId:
        authoritativeRow.hikariPlayerEpisodeId ??
        (hasExplicitHikariClear ? null : finalHikariPlayerEpisodeId),
      audio: authoritativeRow.audio ?? finalAudio,
      openingStartSeconds: finalOpeningStartSeconds,
      openingEndSeconds: finalOpeningEndSeconds,
      recentBadges: finalRecentBadges,
      episodeId: authoritativeRow.id || effectiveId,
      canonicalId: authoritativeRow.id || effectiveId,
      animeId: authoritativeRow.animeId || canonicalAnimeId,
      reconciled: (authoritativeRow.id || effectiveId) !== data.id,
      previousId: data.id,
      cacheInvalidation,
      adminId,
      notifiedFollowers: false,
      warnings: [
        ...episodeDbResult.warnings,
        ...(isFirstTimePublished
          ? [
              "Notificações não enviadas: o fluxo de publicação ainda não aciona o dispatcher. O armazenamento de notificações já pertence ao OPERATIONS, mas a seleção dos destinatários ainda depende de dados de público e identidade que precisam ser lidos das bases específicas antes de ativar o envio.",
            ]
          : []),
      ],
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json(
        { error: "Origem cruzada não permitida." },
        { status: err.status },
      );
    }
    if (err instanceof AdminGuardError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof HikariAdminDatabaseConfigurationError) {
      return Response.json(
        { error: err.message, code: "EPISODE_DB_UNCONFIGURED" },
        { status: 503 },
      );
    }
    if (err instanceof EpisodeMetadataConflictError) {
      return Response.json(
        { error: err.message, code: err.code, details: err.details },
        { status: err.status },
      );
    }
    if (err instanceof SourceValidationError) {
      return Response.json({ error: err.message }, { status: err.statusCode });
    }
    if (err instanceof EpisodeHttpError) {
      return Response.json(err.payload, { status: err.status });
    }

    const diagnosticError = err as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      detail?: unknown;
      constraint?: unknown;
      table?: unknown;
      column?: unknown;
      where?: unknown;
      stack?: unknown;
    };
    console.error("[api/admin/catalog-episode] Erro ao salvar episódio:", {
      phase: failurePhase,
      rayId: request.headers.get("cf-ray") ?? undefined,
      name: typeof diagnosticError?.name === "string" ? diagnosticError.name : "UnknownError",
      message: typeof diagnosticError?.message === "string" ? diagnosticError.message : String(err),
      code: typeof diagnosticError?.code === "string" ? diagnosticError.code : undefined,
      detail: typeof diagnosticError?.detail === "string" ? diagnosticError.detail : undefined,
      constraint: typeof diagnosticError?.constraint === "string" ? diagnosticError.constraint : undefined,
      table: typeof diagnosticError?.table === "string" ? diagnosticError.table : undefined,
      column: typeof diagnosticError?.column === "string" ? diagnosticError.column : undefined,
      where: typeof diagnosticError?.where === "string" ? diagnosticError.where : undefined,
      stack: typeof diagnosticError?.stack === "string" ? diagnosticError.stack : undefined,
    });
    return Response.json(
      { error: "Erro interno ao salvar episódio.", details: String(err) },
      { status: 500 },
    );
  }
}

export interface CatalogEpisodeDeleteDeps {
  assertSameSite?: () => void;
  requireAdmin?: typeof requireAdminUser;
  getSql?: typeof getHikariAdminSql;
  withTransaction?: typeof withHikariAdminTransaction;
  withEpisodeTransaction?: typeof withEpisodeTransaction;
  deleteSources?: (episodeId: string) => Promise<void>;
  cleanupBlobs?: typeof deleteUnreferencedBlobsSafely;
  del?: (urlOrPathname: string | string[], opts?: { token?: string }) => Promise<void>;
  token?: string;
  triggerTursoSync?: typeof import("@/lib/turso-sync.server").triggerReliableTursoCatalogSync;
}

export async function handleDeleteCatalogEpisode(
  { request }: { request: Request },
  deps?: CatalogEpisodeDeleteDeps,
): Promise<Response> {
  try {
    // 1. Validar same-site
    (deps?.assertSameSite ?? assertSameSiteRequest)();

    // 2. Validar administrador e obter adminId
    const adminId = await (deps?.requireAdmin ?? requireAdminUser)(request);

    // 3. Obter alvo completo do episódio a ser excluído (id + escopo opcional)
    let episodeId = "";
    let animeId: string | undefined;
    let seasonNumber: number | undefined;
    let episodeNumber: number | undefined;
    let audio: EpisodeAudio | null | undefined;

    const url = new URL(request.url);
    const qId = url.searchParams.get("id");
    const qAnimeId = url.searchParams.get("animeId");
    const qSeason = url.searchParams.get("seasonNumber");
    const qNumber = url.searchParams.get("number");
    const qAudio = url.searchParams.get("audio");

    if (qId) {
      episodeId = qId.trim();
      if (qAnimeId) animeId = qAnimeId.trim();
      if (qSeason) {
        const parsedSeason = Number.parseInt(qSeason, 10);
        if (Number.isFinite(parsedSeason) && parsedSeason >= 1) {
          seasonNumber = parsedSeason;
        }
      }
      if (qNumber) {
        const parsedNum = Number.parseInt(qNumber, 10);
        if (Number.isFinite(parsedNum) && parsedNum >= 0) {
          episodeNumber = parsedNum;
        }
      }
      if (qAudio !== null && qAudio.trim() !== "") {
        const normalizedQAudio = normalizeEpisodeAudio(qAudio);
        if (normalizedQAudio === null) {
          return Response.json(
            { error: `Áudio inválido "${qAudio}". Valores permitidos: "sub" ou "dub".`, code: "INVALID_AUDIO" },
            { status: 400 },
          );
        }
        audio = normalizedQAudio;
      } else if (qAudio !== null && qAudio.trim() === "") {
        audio = null;
      }
    } else {
      try {
        const body = await request.json();
        const parsed = episodeDeleteSchema.safeParse(body);
        if (!parsed.success) {
          return Response.json(
            { error: parsed.error.issues[0]?.message || "Dados inválidos para exclusão.", details: parsed.error.issues },
            { status: 400 },
          );
        }
        episodeId = parsed.data.id;
        animeId = parsed.data.animeId || undefined;
        seasonNumber = parsed.data.seasonNumber ?? undefined;
        episodeNumber = parsed.data.number ?? undefined;
        audio = parsed.data.audio;
      } catch {
        // Body vazio ou não JSON
      }
    }

    if (!episodeId) {
      return Response.json({ error: "Identificador 'id' do episódio é obrigatório." }, { status: 400 });
    }

    const sql = await (deps?.getSql ?? getHikariAdminSql)();

    // Exclusão autoritativa no HIKARI EPISODE STORAGE respeitando anime, temporada, episódio e áudio.
    const episodeDbDeleted = await (deps?.withEpisodeTransaction ?? withEpisodeTransaction)(
      async (epTx: Sql) =>
        deleteEpisodeMetadataFromEpisodeDb(epTx, {
          id: episodeId,
          animeId,
          seasonNumber,
          number: episodeNumber,
          audio,
        }),
    );

    let deleted: {
      id: string;
      animeId: string;
      seasonNumber: number | null;
      number: number;
      thumbnail: string | null;
    } | undefined = undefined;
    let targetAnimeId: string | undefined = animeId || episodeDbDeleted?.animeId;
    let coreConfirmed = false;

    try {
      const coreDelResult = await (deps?.withTransaction ?? withHikariAdminTransaction)(
        async (tx: Sql) => {
          const delParams: unknown[] = [episodeId];
          const delConds: string[] = [`"id" = $1`];
          if (animeId) {
            delParams.push(animeId);
            delConds.push(`"animeId" = $${delParams.length}`);
          }
          if (typeof seasonNumber === "number") {
            delParams.push(seasonNumber);
            delConds.push(`"seasonNumber" = $${delParams.length}`);
          }
          if (typeof episodeNumber === "number") {
            delParams.push(episodeNumber);
            delConds.push(`"number" = $${delParams.length}`);
          }
          if (audio === "dub") {
            delConds.push(`"audio" = 'dub'`);
          } else if (audio === "sub") {
            delConds.push(`("audio" = 'sub' OR "audio" IS NULL)`);
          }

          const result = await tx.query<{
            id: string;
            animeId: string;
            seasonNumber: number | null;
            number: number;
            thumbnail: string | null;
          }>(
            `DELETE FROM "catalog_episode"
             WHERE ${delConds.join(" AND ")}
             RETURNING "id", "animeId", "seasonNumber", "number", "thumbnail";`,
            delParams,
          );

          const del = result[0];
          const tAnimeId = animeId || del?.animeId || episodeDbDeleted?.animeId;
          if (del?.animeId) {
            const lookupRow = await tx.query<{ episode_history: unknown }>(
              `SELECT "episode_history" FROM "catalog_anime" WHERE "id" = $1`,
              [del.animeId],
            );
            const existingHist = parseEpisodeHistoryArray(lookupRow[0]?.episode_history);
            const newEntry = {
              episodeId: del.id,
              seasonNumber: Number(del.seasonNumber ?? 1),
              number: Number(del.number),
            };
            const merged = mergeEpisodeHistory(existingHist, [newEntry]);
            const mergedJson = JSON.stringify(merged);

            await tx.query(
              `UPDATE "catalog_anime"
               SET "episode_history" = $2::jsonb,
                   "updatedAt" = CURRENT_TIMESTAMP
               WHERE "id" = $1;`,
              [del.animeId, mergedJson],
            );

            await tx.query(
              `UPDATE "catalog_anime_id_alias"
               SET "episode_history" = $2::jsonb,
                   "updated_at" = CURRENT_TIMESTAMP
               WHERE "current_id" = $1 OR "old_id" = $1;`,
              [del.animeId, mergedJson],
            );
          }
          return { deleted: del, targetAnimeId: tAnimeId };
        },
      );
      deleted = coreDelResult.deleted;
      targetAnimeId = coreDelResult.targetAnimeId;
      coreConfirmed = true;
    } catch (coreDelErr) {
      console.warn(
        "[api/admin/catalog-episode] Novo Neon confirmou exclusão, mas CORE estava indisponível:",
        coreDelErr instanceof Error ? coreDelErr.message : String(coreDelErr),
      );
    }

    if (!coreConfirmed || !sql) {
      return Response.json({
        ok: true,
        episodeDbConfirmed: true,
        coreConfirmed: false,
        deletedId: episodeId,
        found: Boolean(episodeDbDeleted),
        adminId,
      });
    }

    await (deps?.deleteSources ?? deleteEpisodeSourcesForEpisode)(episodeId);

    if (deleted?.thumbnail) {
      try {
        await (deps?.cleanupBlobs ?? deleteUnreferencedBlobsSafely)(
          [deleted.thumbnail],
          {
            sql,
            del: deps?.del,
            token: deps?.token,
            reason: "catalog_episode_delete",
          },
        );
      } catch {
        // fail-open
      }
    }

    let matchedDelAnime: Awaited<ReturnType<typeof findCanonicalCatalogAnime>>["row"] = null;
    let delCanonicalId: string | undefined;
    let delAliases: string[] = [];
    let delEpRes: Awaited<ReturnType<typeof invalidateCatalogEpisodesCacheAsync>> | undefined;
    if (targetAnimeId) {
      const lookup = await findCanonicalCatalogAnime(
        sql,
        { id: targetAnimeId },
        { includeUserSnapshotFallback: false },
      );
      matchedDelAnime = lookup.row;
      delCanonicalId = lookup.canonicalId ?? undefined;
      delAliases = lookup.canonicalId
        ? await getAllAliasIdsForCanonical(sql, lookup.canonicalId)
        : [];
      delEpRes = await invalidateCatalogEpisodesCacheAsync(
        targetAnimeId,
        deleted?.animeId,
        matchedDelAnime?.id,
        ...delAliases,
        matchedDelAnime?.anilistId ? String(matchedDelAnime.anilistId) : undefined,
        matchedDelAnime?.malId ? `mal-${matchedDelAnime.malId}` : undefined,
        matchedDelAnime?.kitsuId ? `kitsu-${matchedDelAnime.kitsuId}` : undefined,
      );
    }
    let cacheInvalidation;
    if (deleted) {
      const homeEpRes = await invalidateHomePublicEpisodesCacheAsync();
      const recentRes = await invalidateHomeRecentlyAddedAllScopesAsync();
      const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
      const sitemapRes = await invalidateSitemapCacheAsync();
      const baseInvalidation = await invalidateServerCatalogCachesAsync(delCanonicalId || targetAnimeId, {
        anilistId: matchedDelAnime?.anilistId,
        malId: matchedDelAnime?.malId,
        kitsuId: matchedDelAnime?.kitsuId,
        extraIds: [targetAnimeId, deleted?.animeId, ...delAliases].filter(Boolean) as string[],
      });
      cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
        { domain: "catalog_episodes", result: delEpRes },
        { domain: "home_episodes", result: homeEpRes },
        { domain: "home_recently_added", result: recentRes },
        { domain: "sitemap", result: sitemapRes },
      ]);

      const triggerDeleteSync =
        deps?.triggerTursoSync ??
        (isTursoCatalogSyncEnabled()
          ? (await import("@/lib/turso-sync.server")).triggerReliableTursoCatalogSync
          : undefined);
      if (triggerDeleteSync) {
        const deleteAnimeIds = [
          delCanonicalId,
          targetAnimeId,
          deleted.animeId,
          matchedDelAnime?.id,
          ...delAliases,
        ].filter((id): id is string => typeof id === "string" && Boolean(id.trim()));
        await triggerDeleteSync({
          trigger: "admin_episode_delete",
          request,
          animeIds: deleteAnimeIds,
          deletedEpisodeIds: [episodeId],
        });
      }
    }

    return Response.json({
      ok: true,
      episodeDbConfirmed: true,
      coreConfirmed: true,
      deletedId: episodeId,
      found: Boolean(deleted || episodeDbDeleted),
      cacheInvalidation,
      adminId,
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
    }
    if (err instanceof AdminGuardError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof HikariAdminDatabaseConfigurationError) {
      return Response.json(
        { error: err.message, code: "EPISODE_DB_UNCONFIGURED" },
        { status: 503 },
      );
    }
    if (err instanceof EpisodeMetadataConflictError) {
      return Response.json(
        { error: err.message, code: err.code, details: err.details },
        { status: err.status },
      );
    }

    console.error("[api/admin/catalog-episode] Erro ao excluir episódio:", err);
    return Response.json(
      { error: "Erro interno ao excluir episódio.", details: String(err) },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/admin/catalog-episode")({
  server: {
    handlers: {
      POST: ({ request }) => handlePostCatalogEpisode({ request }),
      DELETE: ({ request }) => handleDeleteCatalogEpisode({ request }),
    },
  },
});

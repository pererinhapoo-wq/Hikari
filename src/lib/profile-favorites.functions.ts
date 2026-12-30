import { createServerFn } from "@tanstack/react-start";
import { authMiddleware, optionalAuthMiddleware } from "@/lib/auth/middleware";
import type { Sql } from "@/lib/db";
import type { EvaluatedPrivacy } from "@/lib/profile.functions";
import { resolveStudioProfileImage } from "@/lib/studio-logos";
import {
  isPermanentStudioImageUrl,
  resolveStudioEntry,
} from "@/lib/studio-registry";
import {
  areFormatsCompatible,
  areYearsCompatible,
  collectNormalizedTitles,
  extractIdentityFromSnapshot,
  findCanonicalCatalogAnime,
  inferIsDubbedFromTitles,
  mergeEpisodeHistory,
  normalizeIdentityTitle,
  parseEpisodeHistoryArray,
  parsePositiveIntId,
  reconcileAnimeIdentityReferences,
  resolveAnimeCandidateIdsFromDb,
  resolveCatalogMetadataMap,
  resolveReregistrationTargetId,
  upsertAliasMapping,
  type EpisodeHistoryEntry,
} from "@/lib/anime-identity";
import {
  addFavoriteSchema,
  removeFavoriteSchema,
  reorderFavoritesSchema,
  getFavoritesSchema,
  type FavoriteTargetType,
  type ProfileFavoriteItem,
  type ProfileFavoritesGrouped,
  type ProfileFavoritesResponse,
} from "@/types/favorite";
import type { TrackingStatus } from "@/types/profile-tracking";
import {
  buildReadSnapshotMap,
  deriveEffectiveIsDubbed,
  groupConvergentEntriesByIdentity,
  mergeReadSnapshots,
  parseReadSnapshot,
  pickCanonicalNumberField,
  pickCanonicalTextField,
} from "@/lib/canonical-read-resolver";

function assertAuthenticatedFavoriteUserId(userId: unknown): string {
  const cleanUserId = typeof userId === "string" ? userId.trim() : "";
  if (!cleanUserId) {
    const err = new Error("Unauthorized") as Error & { status?: number };
    err.name = "UnauthorizedError";
    err.status = 401;
    throw err;
  }
  return cleanUserId;
}

function buildFavoriteAnimeSnapshot(
  catalogRow: {
    id?: string;
    title?: string | null;
    titleRomaji?: string | null;
    titleEnglish?: string | null;
    titleNative?: string | null;
    cover?: string | null;
    banner?: string | null;
    synopsis?: string | null;
    format?: string | null;
    year?: number | null;
    episodesCount?: number | null;
    status?: string | null;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
  } | null,
  inputSnapshot?: Record<string, unknown> | null,
  fallbackId?: string,
): Record<string, unknown> | null {
  const snap = inputSnapshot ?? null;
  const extracted = extractIdentityFromSnapshot(snap, fallbackId);
  const title =
    (catalogRow?.title && catalogRow.title.trim()) ||
    (typeof snap?.title === "string" && snap.title.trim()) ||
    null;
  if (!catalogRow && !snap && !title) return null;
  return {
    title: title ?? fallbackId ?? "Sem título",
    titleRomaji:
      (catalogRow?.titleRomaji && catalogRow.titleRomaji.trim()) ||
      extracted.titleRomaji ||
      null,
    titleEnglish:
      (catalogRow?.titleEnglish && catalogRow.titleEnglish.trim()) ||
      extracted.titleEnglish ||
      null,
    titleNative:
      (catalogRow?.titleNative && catalogRow.titleNative.trim()) ||
      extracted.titleNative ||
      null,
    cover:
      catalogRow?.cover ??
      (typeof snap?.cover === "string" ? snap.cover.trim() || null : null),
    banner:
      catalogRow?.banner ??
      (typeof snap?.banner === "string" ? snap.banner.trim() || null : null),
    synopsis:
      catalogRow?.synopsis ??
      (typeof snap?.synopsis === "string" ? snap.synopsis.trim() || null : null),
    format: catalogRow?.format ?? extracted.format ?? null,
    year: catalogRow?.year ?? extracted.year ?? null,
    episodesCount:
      catalogRow?.episodesCount ??
      (typeof snap?.episodesCount === "number" ? snap.episodesCount : null),
    status:
      catalogRow?.status ??
      (typeof snap?.status === "string" ? snap.status.trim() || null : null),
    anilistId: catalogRow?.anilistId ?? extracted.anilistId ?? null,
    malId: catalogRow?.malId ?? extracted.malId ?? null,
    kitsuId: catalogRow?.kitsuId ?? extracted.kitsuId ?? null,
    serverCatalogId: catalogRow?.id ?? extracted.serverCatalogId ?? fallbackId ?? null,
  };
}

function parseExternalIdsFromCatalogId(rawId: string): {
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

function isVolatileCatalogId(id: string | null | undefined): boolean {
  if (!id) return true;
  const clean = id.trim().toLowerCase();
  return !clean || clean === "new" || clean.startsWith("temp-");
}

function hasPairwiseExternalIdConflict(
  a: { anilistId?: number | null; malId?: number | null; kitsuId?: number | null },
  b: { anilistId?: number | null; malId?: number | null; kitsuId?: number | null },
): boolean {
  const aAni = parsePositiveIntId(a.anilistId);
  const bAni = parsePositiveIntId(b.anilistId);
  if (aAni !== null && bAni !== null && aAni !== bAni) return true;

  const aMal = parsePositiveIntId(a.malId);
  const bMal = parsePositiveIntId(b.malId);
  if (aMal !== null && bMal !== null && aMal !== bMal) return true;

  const aKitsu = parsePositiveIntId(a.kitsuId);
  const bKitsu = parsePositiveIntId(b.kitsuId);
  if (aKitsu !== null && bKitsu !== null && aKitsu !== bKitsu) return true;

  return false;
}

/**
 * Valida se a entidade existe na tabela de catálogo correspondente da Migration 0019.
 */
export async function assertCatalogEntityExists(
  targetType: FavoriteTargetType,
  targetId: string,
  snapshots?: {
    anime?: {
      title?: string;
      titleRomaji?: string | null;
      titleEnglish?: string | null;
      titleNative?: string | null;
      cover?: string | null;
      banner?: string | null;
      synopsis?: string | null;
      format?: string | null;
      year?: number | null;
      episodesCount?: number | null;
      status?: string | null;
      anilistId?: number | null;
      malId?: number | null;
      kitsuId?: number | null;
      serverCatalogId?: string | null;
      duplicateOfId?: string | null;
      isDubbed?: boolean | null;
    } | null;
    character?: {
      name?: string;
      nativeName?: string | null;
      imageUrl?: string | null;
      description?: string | null;
    } | null;
    studio?: {
      name?: string;
      logoUrl?: string | null;
      establishedYear?: number | null;
      description?: string | null;
    } | null;
    person?: {
      name?: string;
      nativeName?: string | null;
      imageUrl?: string | null;
      biography?: string | null;
    } | null;
  },
  sqlClient?: Sql,
): Promise<{ canonicalId: string }> {
  const sql = sqlClient ?? (await (await import("@/lib/catalog-db")).getCatalogSql());
  const cleanTargetId = targetId.trim();

  let canonicalId = cleanTargetId;
  let exists = false;

  switch (targetType) {
    case "anime": {
      if (!cleanTargetId) {
        throw new Error("O identificador do anime é obrigatório.");
      }

      const snapIdent = extractIdentityFromSnapshot(snapshots?.anime, cleanTargetId);
      const idExt = parseExternalIdsFromCatalogId(cleanTargetId);
      const effectiveAnilistId = snapIdent.anilistId ?? idExt.anilistId;
      const effectiveMalId = snapIdent.malId ?? idExt.malId;
      const effectiveKitsuId = snapIdent.kitsuId ?? idExt.kitsuId;

      const isDubbed = inferIsDubbedFromTitles({
        id: snapIdent.serverCatalogId ?? cleanTargetId,
        requestedId: cleanTargetId,
        title: snapshots?.anime?.title ?? null,
        titleRomaji: snapshots?.anime?.titleRomaji ?? null,
        titleEnglish: snapshots?.anime?.titleEnglish ?? null,
        titleNative: snapshots?.anime?.titleNative ?? null,
        isDubbed: snapIdent.isDubbed,
        duplicateOfId: snapIdent.duplicateOfId ?? null,
      });

      const normTitles = collectNormalizedTitles({
        title: snapshots?.anime?.title ?? null,
        titleRomaji: snapshots?.anime?.titleRomaji ?? null,
        titleEnglish: snapshots?.anime?.titleEnglish ?? null,
        titleNative: snapshots?.anime?.titleNative ?? null,
      });
      const hasMetadataSignal = Boolean(
        effectiveAnilistId !== null ||
          effectiveMalId !== null ||
          effectiveKitsuId !== null ||
          normTitles.length > 0,
      );

      // 1. Verificar se targetId (inclusive local-* persistido) ou serverCatalogId já existe ATIVO
      const candidateActiveIds = Array.from(
        new Set(
          [cleanTargetId, snapIdent.serverCatalogId]
            .map((v) => (typeof v === "string" ? v.trim() : ""))
            .filter((v) => Boolean(v) && !isVolatileCatalogId(v)),
        ),
      );
      if (candidateActiveIds.length > 0) {
        const directActiveRows = await sql<{ id: string }>`
          SELECT "id"
          FROM "catalog_anime"
          WHERE "id" = ANY(${candidateActiveIds})
            AND "archived_at" IS NULL
          ORDER BY CASE WHEN "id" = ${cleanTargetId} THEN 1 ELSE 2 END ASC
          LIMIT 1
        `;
        if (directActiveRows[0]) {
          canonicalId = directActiveRows[0].id;
          exists = true;
          break;
        }
      }

      // 2. Resolver via resolvedor canônico ativo (aliases ativos, IDs externos ativos, título seguro)
      const resolved = await findCanonicalCatalogAnime(sql, {
        id: cleanTargetId,
        serverCatalogId: snapIdent.serverCatalogId,
        anilistId: effectiveAnilistId,
        malId: effectiveMalId,
        kitsuId: effectiveKitsuId,
        title: snapshots?.anime?.title ?? null,
        titleRomaji: snapshots?.anime?.titleRomaji ?? null,
        titleEnglish: snapshots?.anime?.titleEnglish ?? null,
        titleNative: snapshots?.anime?.titleNative ?? null,
        format: snapshots?.anime?.format ?? null,
        year: snapshots?.anime?.year ?? null,
        isDubbed,
        duplicateOfId: snapIdent.duplicateOfId ?? null,
      });

      if (resolved.ambiguous) {
        throw new Error(
          "Identidade do anime ambígua no catálogo; não foi possível associar o favorito com segurança.",
        );
      }

      if (resolved.canonicalId && resolved.row) {
        if (
          resolved.matchedBy === "external_id" &&
          hasPairwiseExternalIdConflict(
            {
              anilistId: effectiveAnilistId,
              malId: effectiveMalId,
              kitsuId: effectiveKitsuId,
            },
            {
              anilistId: resolved.row.anilistId,
              malId: resolved.row.malId,
              kitsuId: resolved.row.kitsuId,
            },
          )
        ) {
          throw new Error(
            "Conflito entre identificadores externos do anime; favorito não associado para evitar inconsistência.",
          );
        }
        canonicalId = resolved.canonicalId;
        exists = true;
        break;
      }

      // 3. Sem correspondência ativa: verificar registros arquivados e tombstones via resolveReregistrationTargetId
      let directArchivedRow: {
        id: string;
        title: string;
        titleRomaji: string | null;
        titleEnglish: string | null;
        titleNative: string | null;
        format: string | null;
        year: number | null;
      } | null = null;
      if (!isVolatileCatalogId(cleanTargetId)) {
        const directArchivedRows = await sql<{
          id: string;
          title: string;
          titleRomaji: string | null;
          titleEnglish: string | null;
          titleNative: string | null;
          format: string | null;
          year: number | null;
        }>`
          SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative", "format", "year"
          FROM "catalog_anime"
          WHERE "id" = ${cleanTargetId}
            AND "archived_at" IS NOT NULL
          LIMIT 1
        `;
        directArchivedRow = directArchivedRows[0] ?? null;
        if (directArchivedRow && !hasMetadataSignal) {
          throw new Error(
            "Este anime encontra-se arquivado e requer resolução segura de reativação para ser favoritado.",
          );
        }
      }

      const reregResolution = await resolveReregistrationTargetId(sql, {
        requestedId: cleanTargetId,
        id: snapIdent.serverCatalogId ?? cleanTargetId,
        anilistId: effectiveAnilistId,
        malId: effectiveMalId,
        kitsuId: effectiveKitsuId,
        title: snapshots?.anime?.title ?? null,
        titleRomaji: snapshots?.anime?.titleRomaji ?? null,
        titleEnglish: snapshots?.anime?.titleEnglish ?? null,
        titleNative: snapshots?.anime?.titleNative ?? null,
        format: snapshots?.anime?.format ?? null,
        year: snapshots?.anime?.year ?? null,
        isDubbed: Boolean(isDubbed),
        duplicateOfId: snapIdent.duplicateOfId ?? null,
      });

      if (reregResolution.ambiguous) {
        throw new Error(
          "Identidade do anime ambígua ou conflitante entre registros arquivados; favorito não associado.",
        );
      }

      if (
        (reregResolution.matchedBy === "archived_reuse" ||
          reregResolution.matchedBy === "tombstone_reuse") &&
        !hasMetadataSignal &&
        reregResolution.targetId === cleanTargetId
      ) {
        throw new Error(
          "Este anime encontra-se arquivado e não possui metadados suficientes para reativação segura.",
        );
      }

      if (
        reregResolution.matchedBy === "new" &&
        isVolatileCatalogId(cleanTargetId) &&
        !hasMetadataSignal
      ) {
        throw new Error(
          "Identificador temporário inválido sem metadados de anime para criação segura.",
        );
      }

      let rejectIncompatibleDirectArchived = false;
      if (
        reregResolution.matchedBy === "archived_reuse" &&
        directArchivedRow &&
        reregResolution.targetId === directArchivedRow.id
      ) {
        const archNorms = collectNormalizedTitles(directArchivedRow);
        const titleMismatch =
          normTitles.some((t) => t.length >= 4) &&
          archNorms.length > 0 &&
          !normTitles.some((t) => archNorms.includes(t));
        const formatMismatch = !areFormatsCompatible(
          snapshots?.anime?.format ?? null,
          directArchivedRow.format,
        );
        const yearMismatch = !areYearsCompatible(
          snapshots?.anime?.year ?? null,
          directArchivedRow.year,
        );
        if (titleMismatch || formatMismatch || yearMismatch) {
          rejectIncompatibleDirectArchived = true;
        }
      }

      const rawResolvedTarget = rejectIncompatibleDirectArchived
        ? `local-${crypto.randomUUID()}`
        : reregResolution.targetId || cleanTargetId;
      const safeTargetId = isVolatileCatalogId(rawResolvedTarget)
        ? `local-${crypto.randomUUID()}`
        : rawResolvedTarget.trim();
      const effectiveMatchedBy = rejectIncompatibleDirectArchived
        ? "new"
        : reregResolution.matchedBy;

      // 4. Proteger unicidade de IDs externos em registros ATIVOS diferentes (ex.: Legendado vs Dublado)
      // e liberar eventual trava em registros ARQUIVADOS antes do upsert
      let resolvedAnilistId = effectiveAnilistId;
      let resolvedMalId = effectiveMalId;
      let resolvedKitsuId = effectiveKitsuId;

      if (
        resolvedAnilistId !== null ||
        resolvedMalId !== null ||
        resolvedKitsuId !== null
      ) {
        const activeExtOwners = await sql<{
          id: string;
          anilistId: number | null;
          malId: number | null;
          kitsuId: number | null;
        }>`
          SELECT "id", "anilistId", "malId", "kitsuId"
          FROM "catalog_anime"
          WHERE "archived_at" IS NULL
            AND "id" <> ${safeTargetId}
            AND (
              (${resolvedAnilistId}::int IS NOT NULL AND "anilistId" = ${resolvedAnilistId})
              OR (${resolvedMalId}::int IS NOT NULL AND "malId" = ${resolvedMalId})
              OR (${resolvedKitsuId}::int IS NOT NULL AND "kitsuId" = ${resolvedKitsuId})
            )
        `;
        for (const owner of activeExtOwners) {
          if (resolvedAnilistId !== null && owner.anilistId === resolvedAnilistId) {
            resolvedAnilistId = null;
          }
          if (resolvedMalId !== null && owner.malId === resolvedMalId) {
            resolvedMalId = null;
          }
          if (resolvedKitsuId !== null && owner.kitsuId === resolvedKitsuId) {
            resolvedKitsuId = null;
          }
        }

        if (resolvedAnilistId !== null) {
          await sql`
            UPDATE "catalog_anime"
            SET "anilistId" = NULL
            WHERE "id" <> ${safeTargetId}
              AND "archived_at" IS NOT NULL
              AND "anilistId" = ${resolvedAnilistId}
          `;
        }
        if (resolvedMalId !== null) {
          await sql`
            UPDATE "catalog_anime"
            SET "malId" = NULL
            WHERE "id" <> ${safeTargetId}
              AND "archived_at" IS NOT NULL
              AND "malId" = ${resolvedMalId}
          `;
        }
        if (resolvedKitsuId !== null) {
          await sql`
            UPDATE "catalog_anime"
            SET "kitsuId" = NULL
            WHERE "id" <> ${safeTargetId}
              AND "archived_at" IS NOT NULL
              AND "kitsuId" = ${resolvedKitsuId}
          `;
        }
      }

      const finalTitle =
        snapshots?.anime?.title?.trim() ||
        snapshots?.anime?.titleRomaji?.trim() ||
        snapshots?.anime?.titleEnglish?.trim() ||
        snapshots?.anime?.titleNative?.trim() ||
        safeTargetId;
      const normTitle = normalizeIdentityTitle(finalTitle) || null;
      const searchBlob = [
        finalTitle,
        snapshots?.anime?.titleRomaji?.trim() ?? "",
        snapshots?.anime?.titleEnglish?.trim() ?? "",
        snapshots?.anime?.titleNative?.trim() ?? "",
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      const existingTargetRows = await sql<{ episode_history: unknown }>`
        SELECT "episode_history"
        FROM "catalog_anime"
        WHERE "id" = ${safeTargetId}
        LIMIT 1
      `;
      const mergedHistory: EpisodeHistoryEntry[] = mergeEpisodeHistory(
        parseEpisodeHistoryArray(existingTargetRows[0]?.episode_history),
        rejectIncompatibleDirectArchived ? [] : reregResolution.mergedEpisodeHistory,
      );

      const colRows = await sql<{ column_name: string }>`
        SELECT "column_name"
        FROM "information_schema"."columns"
        WHERE "table_name" = 'catalog_anime'
          AND "column_name" = 'duplicate_of_id'
        LIMIT 1
      `.catch(() => [] as Array<{ column_name: string }>);
      const hasDuplicateOfIdCol = colRows.length > 0;

      const cleanDuplicateOfId =
        typeof snapIdent.duplicateOfId === "string" && snapIdent.duplicateOfId.trim()
          ? snapIdent.duplicateOfId.trim()
          : null;

      if (hasDuplicateOfIdCol) {
        await sql.query(
          `INSERT INTO "catalog_anime" (
            "id", "title", "titleRomaji", "titleEnglish", "titleNative",
            "cover", "banner", "synopsis", "format", "year", "episodesCount", "status",
            "kitsuId", "anilistId", "malId", "title_norm", "search_blob",
            "archived_at", "hidden", "episode_history", "duplicate_of_id",
            "createdAt", "updatedAt"
          )
          VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, $10, $11, $12,
            $13, $14, $15, $16, $17,
            NULL, false, $18::jsonb, $19,
            CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
          )
          ON CONFLICT ("id") DO UPDATE SET
            "title" = COALESCE(NULLIF(EXCLUDED."title", EXCLUDED."id"), "catalog_anime"."title"),
            "titleRomaji" = COALESCE(EXCLUDED."titleRomaji", "catalog_anime"."titleRomaji"),
            "titleEnglish" = COALESCE(EXCLUDED."titleEnglish", "catalog_anime"."titleEnglish"),
            "titleNative" = COALESCE(EXCLUDED."titleNative", "catalog_anime"."titleNative"),
            "cover" = COALESCE(EXCLUDED."cover", "catalog_anime"."cover"),
            "banner" = COALESCE(EXCLUDED."banner", "catalog_anime"."banner"),
            "synopsis" = COALESCE(EXCLUDED."synopsis", "catalog_anime"."synopsis"),
            "format" = COALESCE(EXCLUDED."format", "catalog_anime"."format"),
            "year" = COALESCE(EXCLUDED."year", "catalog_anime"."year"),
            "episodesCount" = COALESCE(EXCLUDED."episodesCount", "catalog_anime"."episodesCount"),
            "status" = COALESCE(EXCLUDED."status", "catalog_anime"."status"),
            "kitsuId" = COALESCE(EXCLUDED."kitsuId", "catalog_anime"."kitsuId"),
            "anilistId" = COALESCE(EXCLUDED."anilistId", "catalog_anime"."anilistId"),
            "malId" = COALESCE(EXCLUDED."malId", "catalog_anime"."malId"),
            "title_norm" = COALESCE(NULLIF(EXCLUDED."title_norm", ''), "catalog_anime"."title_norm"),
            "search_blob" = COALESCE(NULLIF(EXCLUDED."search_blob", ''), "catalog_anime"."search_blob"),
            "archived_at" = NULL,
            "hidden" = CASE
              WHEN "catalog_anime"."archived_at" IS NOT NULL THEN false
              ELSE "catalog_anime"."hidden"
            END,
            "episode_history" = CASE
              WHEN jsonb_array_length(EXCLUDED."episode_history") > 0 THEN EXCLUDED."episode_history"
              ELSE "catalog_anime"."episode_history"
            END,
            "duplicate_of_id" = COALESCE(NULLIF(EXCLUDED."duplicate_of_id", ''), "catalog_anime"."duplicate_of_id"),
            "updatedAt" = CURRENT_TIMESTAMP`,
          [
            safeTargetId,
            finalTitle,
            snapshots?.anime?.titleRomaji ?? null,
            snapshots?.anime?.titleEnglish ?? null,
            snapshots?.anime?.titleNative ?? null,
            snapshots?.anime?.cover ?? null,
            snapshots?.anime?.banner ?? null,
            snapshots?.anime?.synopsis ?? null,
            snapshots?.anime?.format ?? null,
            snapshots?.anime?.year ?? null,
            snapshots?.anime?.episodesCount ?? null,
            snapshots?.anime?.status ?? null,
            resolvedKitsuId,
            resolvedAnilistId,
            resolvedMalId,
            normTitle,
            searchBlob,
            JSON.stringify(mergedHistory),
            cleanDuplicateOfId,
          ],
        );
      } else {
        await sql.query(
          `INSERT INTO "catalog_anime" (
            "id", "title", "titleRomaji", "titleEnglish", "titleNative",
            "cover", "banner", "synopsis", "format", "year", "episodesCount", "status",
            "kitsuId", "anilistId", "malId", "title_norm", "search_blob",
            "archived_at", "hidden", "episode_history",
            "createdAt", "updatedAt"
          )
          VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, $10, $11, $12,
            $13, $14, $15, $16, $17,
            NULL, false, $18::jsonb,
            CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
          )
          ON CONFLICT ("id") DO UPDATE SET
            "title" = COALESCE(NULLIF(EXCLUDED."title", EXCLUDED."id"), "catalog_anime"."title"),
            "titleRomaji" = COALESCE(EXCLUDED."titleRomaji", "catalog_anime"."titleRomaji"),
            "titleEnglish" = COALESCE(EXCLUDED."titleEnglish", "catalog_anime"."titleEnglish"),
            "titleNative" = COALESCE(EXCLUDED."titleNative", "catalog_anime"."titleNative"),
            "cover" = COALESCE(EXCLUDED."cover", "catalog_anime"."cover"),
            "banner" = COALESCE(EXCLUDED."banner", "catalog_anime"."banner"),
            "synopsis" = COALESCE(EXCLUDED."synopsis", "catalog_anime"."synopsis"),
            "format" = COALESCE(EXCLUDED."format", "catalog_anime"."format"),
            "year" = COALESCE(EXCLUDED."year", "catalog_anime"."year"),
            "episodesCount" = COALESCE(EXCLUDED."episodesCount", "catalog_anime"."episodesCount"),
            "status" = COALESCE(EXCLUDED."status", "catalog_anime"."status"),
            "kitsuId" = COALESCE(EXCLUDED."kitsuId", "catalog_anime"."kitsuId"),
            "anilistId" = COALESCE(EXCLUDED."anilistId", "catalog_anime"."anilistId"),
            "malId" = COALESCE(EXCLUDED."malId", "catalog_anime"."malId"),
            "title_norm" = COALESCE(NULLIF(EXCLUDED."title_norm", ''), "catalog_anime"."title_norm"),
            "search_blob" = COALESCE(NULLIF(EXCLUDED."search_blob", ''), "catalog_anime"."search_blob"),
            "archived_at" = NULL,
            "hidden" = CASE
              WHEN "catalog_anime"."archived_at" IS NOT NULL THEN false
              ELSE "catalog_anime"."hidden"
            END,
            "episode_history" = CASE
              WHEN jsonb_array_length(EXCLUDED."episode_history") > 0 THEN EXCLUDED."episode_history"
              ELSE "catalog_anime"."episode_history"
            END,
            "updatedAt" = CURRENT_TIMESTAMP`,
          [
            safeTargetId,
            finalTitle,
            snapshots?.anime?.titleRomaji ?? null,
            snapshots?.anime?.titleEnglish ?? null,
            snapshots?.anime?.titleNative ?? null,
            snapshots?.anime?.cover ?? null,
            snapshots?.anime?.banner ?? null,
            snapshots?.anime?.synopsis ?? null,
            snapshots?.anime?.format ?? null,
            snapshots?.anime?.year ?? null,
            snapshots?.anime?.episodesCount ?? null,
            snapshots?.anime?.status ?? null,
            resolvedKitsuId,
            resolvedAnilistId,
            resolvedMalId,
            normTitle,
            searchBlob,
            JSON.stringify(mergedHistory),
          ],
        );
      }

      if (
        effectiveMatchedBy === "archived_reuse" ||
        effectiveMatchedBy === "tombstone_reuse"
      ) {
        if (!sql || typeof sql.transaction !== "function") {
          throw new Error("Database driver does not support transactions required for atomic reconciliation.");
        }
        await sql.transaction(async (tx) => {
          await tx`
            DELETE FROM "catalog_anime_id_alias"
            WHERE "old_id" = ${safeTargetId}
          `;
          const oldIdsToLink = Array.from(
            new Set(
              [
                ...reregResolution.sourceOldIds,
                !isVolatileCatalogId(cleanTargetId) && cleanTargetId !== safeTargetId
                  ? cleanTargetId
                  : "",
              ].filter((v) => Boolean(v) && !isVolatileCatalogId(v) && v !== safeTargetId),
            ),
          );
          for (const oldId of oldIdsToLink) {
            await upsertAliasMapping(tx, {
              oldId,
              currentId: safeTargetId,
              anilistId: resolvedAnilistId,
              malId: resolvedMalId,
              kitsuId: resolvedKitsuId,
              titleNorm: normTitle,
              format: snapshots?.anime?.format ?? null,
              year: snapshots?.anime?.year ?? null,
              isDubbed: Boolean(isDubbed),
              episodeHistory: mergedHistory,
              archivedAt: null,
            });
          }
          if (oldIdsToLink.length > 0) {
            await reconcileAnimeIdentityReferences(tx, {
              canonicalId: safeTargetId,
              oldIds: oldIdsToLink,
              episodeHistory: mergedHistory,
            });
          }
        });
      }

      canonicalId = safeTargetId;
      exists = true;
      break;
    }
    case "character": {
      const nameToUse = snapshots?.character?.name?.trim() || "";
      let rows = await sql<{ id: string }>`
        SELECT "id" FROM "catalog_character"
        WHERE "id" = ${targetId}
          OR (${nameToUse.length > 0} AND LOWER("name") = LOWER(${nameToUse}))
        ORDER BY CASE WHEN "id" = ${targetId} THEN 1 ELSE 2 END ASC, "createdAt" ASC
        LIMIT 1
      `;
      if (rows.length === 0) {
        const finalName = nameToUse || targetId;
        await sql.query(
          `INSERT INTO "catalog_character" (
            "id", "name", "nativeName", "imageUrl", "description",
            "createdAt", "updatedAt"
          )
          VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          ON CONFLICT ("id") DO UPDATE SET
            "name" = COALESCE(EXCLUDED."name", "catalog_character"."name"),
            "imageUrl" = COALESCE(EXCLUDED."imageUrl", "catalog_character"."imageUrl"),
            "description" = COALESCE(EXCLUDED."description", "catalog_character"."description"),
            "updatedAt" = CURRENT_TIMESTAMP`,
          [
            targetId,
            finalName,
            snapshots?.character?.nativeName ?? null,
            snapshots?.character?.imageUrl ?? null,
            snapshots?.character?.description ?? null,
          ],
        );
        rows = await sql<{ id: string }>`
          SELECT "id" FROM "catalog_character" WHERE "id" = ${targetId} LIMIT 1
        `;
      }
      if (rows.length > 0) {
        canonicalId = rows[0].id;
        exists = true;
      }
      break;
    }
    case "studio": {
      const nameToUse = snapshots?.studio?.name?.trim() || targetId;
      const studioEntry =
        resolveStudioEntry(targetId, nameToUse) ?? resolveStudioEntry(nameToUse);
      const canonicalNameToUse = studioEntry?.canonicalName || nameToUse;
      const matchNames = studioEntry
        ? Array.from(
            new Set(
              [nameToUse, studioEntry.canonicalName, ...studioEntry.aliases]
                .map((name) => name.trim().toLowerCase())
                .filter(Boolean),
            ),
          )
        : [nameToUse.toLowerCase()];

      let rows = await sql<{ id: string; logoUrl: string | null }>`
        SELECT "id", "logoUrl" FROM "catalog_studio"
        WHERE "id" = ${targetId}
          OR LOWER(TRIM("name")) = ANY(${matchNames})
        ORDER BY CASE WHEN "id" = ${targetId} THEN 1 ELSE 2 END ASC, "createdAt" ASC
        LIMIT 1
      `;

      const resolvedOfficial = resolveStudioProfileImage({
        id: targetId,
        name: canonicalNameToUse,
        dbLogoUrl: snapshots?.studio?.logoUrl ?? null,
      });
      const permanentLogoToUse = resolvedOfficial.isOfficialHosted
        ? resolvedOfficial.src
        : isPermanentStudioImageUrl(snapshots?.studio?.logoUrl)
          ? snapshots!.studio!.logoUrl!.trim()
          : null;

      if (rows.length === 0) {
        await sql.query(
          `INSERT INTO "catalog_studio" (
            "id", "name", "logoUrl", "establishedYear", "description",
            "createdAt", "updatedAt"
          )
          VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          ON CONFLICT ("name") DO UPDATE SET
            "logoUrl" = CASE
              WHEN "catalog_studio"."logoUrl" IS NOT NULL
                AND BTRIM("catalog_studio"."logoUrl") <> ''
                AND LOWER(BTRIM("catalog_studio"."logoUrl")) NOT LIKE 'data:%'
                AND LOWER(BTRIM("catalog_studio"."logoUrl")) NOT LIKE 'blob:%'
                THEN "catalog_studio"."logoUrl"
              ELSE COALESCE(EXCLUDED."logoUrl", "catalog_studio"."logoUrl")
            END,
            "updatedAt" = CURRENT_TIMESTAMP`,
          [
            targetId,
            canonicalNameToUse,
            permanentLogoToUse,
            snapshots?.studio?.establishedYear ?? null,
            snapshots?.studio?.description ?? null,
          ],
        );
        rows = await sql<{ id: string; logoUrl: string | null }>`
          SELECT "id", "logoUrl" FROM "catalog_studio"
          WHERE "id" = ${targetId}
            OR LOWER(TRIM("name")) = ANY(${matchNames})
          ORDER BY CASE WHEN "id" = ${targetId} THEN 1 ELSE 2 END ASC, "createdAt" ASC
          LIMIT 1
        `;
      } else if (
        permanentLogoToUse &&
        !isPermanentStudioImageUrl(rows[0].logoUrl)
      ) {
        await sql.query(
          `UPDATE "catalog_studio"
           SET "logoUrl" = $1, "updatedAt" = CURRENT_TIMESTAMP
           WHERE "id" = $2`,
          [permanentLogoToUse, rows[0].id],
        );
      }

      if (rows.length > 0) {
        canonicalId = rows[0].id;
        exists = true;
      }
      break;
    }
    case "company": {
      const rows = await sql<{ id: string }>`
        SELECT "id" FROM "catalog_company"
        WHERE "id" = ${targetId}
          OR LOWER("name") = LOWER(${targetId})
        ORDER BY CASE WHEN "id" = ${targetId} THEN 1 ELSE 2 END ASC, "createdAt" ASC
        LIMIT 1
      `;
      if (rows.length > 0) {
        canonicalId = rows[0].id;
        exists = true;
      }
      break;
    }
    case "person": {
      const nameToUse = snapshots?.person?.name?.trim() || "";
      let rows = await sql<{ id: string }>`
        SELECT "id" FROM "catalog_person"
        WHERE "id" = ${targetId}
          OR (${nameToUse.length > 0} AND LOWER("name") = LOWER(${nameToUse}))
        ORDER BY CASE WHEN "id" = ${targetId} THEN 1 ELSE 2 END ASC, "createdAt" ASC
        LIMIT 1
      `;
      if (rows.length === 0) {
        const finalName = nameToUse || targetId;
        await sql.query(
          `INSERT INTO "catalog_person" (
            "id", "name", "nativeName", "imageUrl", "biography",
            "createdAt", "updatedAt"
          )
          VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          ON CONFLICT ("id") DO UPDATE SET
            "name" = COALESCE(EXCLUDED."name", "catalog_person"."name"),
            "imageUrl" = COALESCE(EXCLUDED."imageUrl", "catalog_person"."imageUrl"),
            "biography" = COALESCE(EXCLUDED."biography", "catalog_person"."biography"),
            "updatedAt" = CURRENT_TIMESTAMP`,
          [
            targetId,
            finalName,
            snapshots?.person?.nativeName ?? null,
            snapshots?.person?.imageUrl ?? null,
            snapshots?.person?.biography ?? null,
          ],
        );
        rows = await sql<{ id: string }>`
          SELECT "id" FROM "catalog_person" WHERE "id" = ${targetId} LIMIT 1
        `;
      }
      if (rows.length > 0) {
        canonicalId = rows[0].id;
        exists = true;
      }
      break;
    }
  }

  if (!exists) {
    throw new Error(
      `O item de destino (${targetType}) não foi encontrado no catálogo oficial.`,
    );
  }

  return { canonicalId };
}

/**
 * 1. Adicionar favorito oficial do perfil.
 * Serializa adições com lock na linha do usuário ("user FOR UPDATE") e calcula
 * a próxima posição de forma atômica no CTE.
 */
export async function executeAddProfileFavorite(
  userId: string,
  rawData: unknown,
) {
  const cleanUserId = assertAuthenticatedFavoriteUserId(userId);
  const data = addFavoriteSchema.parse(rawData);
  const {
    targetType,
    targetId,
    animeSnapshot,
    characterSnapshot,
    studioSnapshot,
    personSnapshot,
  } = data;

  const catalogSql = await (await import("@/lib/catalog-db")).getCatalogSql();
  const { canonicalId } = await (await import("@/lib/db-registry")).withDatabaseTransaction(
    "catalog",
    (catalogTx) => assertCatalogEntityExists(
      targetType,
      targetId,
      {
        anime: animeSnapshot,
        character: characterSnapshot,
        studio: studioSnapshot,
        person: personSnapshot,
      },
      catalogTx,
    ),
  );
  const finalTargetId = canonicalId || targetId;

  return (await import("@/lib/profile-db")).withProfileTransaction(async (tx) => {
    const sql = tx;

    let candidateAnimeIds: string[] = [];
    let animeSnapshotJson: string | null = null;
    if (targetType === "anime") {
      const resFinal = await resolveAnimeCandidateIdsFromDb(catalogSql, finalTargetId);
      const resOrig =
        targetId !== finalTargetId && !isVolatileCatalogId(targetId)
          ? await resolveAnimeCandidateIdsFromDb(catalogSql, targetId)
          : { canonicalId: null, candidateIds: [] as string[] };
      const activeCatalogRows = await catalogSql<{
        id: string;
        title: string;
        titleRomaji: string | null;
        titleEnglish: string | null;
        titleNative: string | null;
        cover: string | null;
        banner: string | null;
        synopsis: string | null;
        format: string | null;
        year: number | null;
        episodesCount: number | null;
        status: string | null;
        anilistId: number | null;
        malId: number | null;
        kitsuId: number | null;
      }>`
        SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative",
               "cover", "banner", "synopsis", "format", "year", "episodesCount", "status",
               "anilistId", "malId", "kitsuId"
        FROM "catalog_anime"
        WHERE "id" = ${finalTargetId} AND "archived_at" IS NULL
        LIMIT 1
      `;

      const origMatchesSameCanonical =
        targetId === finalTargetId || resOrig.canonicalId === finalTargetId;
      candidateAnimeIds = Array.from(
        new Set([
          finalTargetId,
          ...resFinal.candidateIds,
          ...(origMatchesSameCanonical ? [targetId, ...resOrig.candidateIds] : []),
        ]),
      );
      const snapObj = buildFavoriteAnimeSnapshot(
        activeCatalogRows[0] ?? null,
        (animeSnapshot as Record<string, unknown> | null) ?? null,
        finalTargetId,
      );
      animeSnapshotJson = snapObj ? JSON.stringify(snapObj) : null;
    }

    // 2. Pré-validação de duplicata rápida e segura (com separação estrita sub/dub e alias)
    const duplicateCheck = await sql.query<{ id: string }>(
      `SELECT "id" FROM "user_favorite"
       WHERE "userId" = $1 AND (
         ($2 = 'anime' AND "animeId" = ANY($3::text[])) OR
         ($2 = 'character' AND "characterId" = $4) OR
         ($2 = 'studio' AND "studioId" = $4) OR
         ($2 = 'company' AND "companyId" = $4) OR
         ($2 = 'person' AND "personId" = $4)
       )
       LIMIT 1`,
      [cleanUserId, targetType, candidateAnimeIds.length ? candidateAnimeIds : [finalTargetId], finalTargetId],
    );

    if (duplicateCheck.length > 0) {
      throw new Error("Esse item já está nos seus favoritos.");
    }

    // 2b. Validação estrita de limite independente de no máximo 10 favoritos por categoria
    if (targetType === "anime") {
      const animeCount = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM "user_favorite"
        WHERE "userId" = ${cleanUserId} AND "targetType" = 'anime'
      `;
      if ((animeCount[0]?.count ?? 0) >= 10) {
        throw new Error("Você atingiu o limite de 10 animes favoritos.");
      }
    } else if (targetType === "character") {
      const charCount = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM "user_favorite"
        WHERE "userId" = ${cleanUserId} AND "targetType" = 'character'
      `;
      if ((charCount[0]?.count ?? 0) >= 10) {
        throw new Error("Você atingiu o limite de 10 personagens favoritos.");
      }
    } else if (targetType === "studio" || targetType === "company") {
      const studioCount = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM "user_favorite"
        WHERE "userId" = ${cleanUserId} AND "targetType" IN ('studio', 'company')
      `;
      if ((studioCount[0]?.count ?? 0) >= 10) {
        throw new Error("Você atingiu o limite de 10 estúdios favoritos.");
      }
    } else if (targetType === "person") {
      // Diferenciação estrita entre Dubladores e People
      const isVoiceActorCandidate =
        Boolean(personSnapshot?.biography?.toLowerCase().includes("dublador")) ||
        Boolean(personSnapshot?.biography?.toLowerCase().includes("voice actor")) ||
        Boolean(personSnapshot?.biography?.toLowerCase().includes("seiyuu")) ||
        Boolean(String(personSnapshot?.primaryOccupation ?? "").toLowerCase().includes("dublador")) ||
        Boolean(String(personSnapshot?.primaryOccupation ?? "").toLowerCase().includes("seiyuu"));

      const dbPersonCheck = await catalogSql<{ is_va: boolean }>`
        SELECT (
          EXISTS(SELECT 1 FROM "character_voice_actor" cva WHERE cva."personId" = ${finalTargetId}) OR
          EXISTS(SELECT 1 FROM "catalog_person" cp WHERE cp."id" = ${finalTargetId} AND (
            LOWER(COALESCE(cp."biography", '')) LIKE '%dublador%' OR
            LOWER(COALESCE(cp."biography", '')) LIKE '%voice actor%' OR
            LOWER(COALESCE(cp."biography", '')) LIKE '%seiyuu%'
          ))
        ) AS is_va
      `;

      const isVoiceActor = isVoiceActorCandidate || Boolean(dbPersonCheck[0]?.is_va);

      const existingPersonFavorites = await sql.query<{ personId: string }>(
        `SELECT "personId" FROM "user_favorite"
         WHERE "userId" = $1 AND "targetType" = 'person' AND "personId" IS NOT NULL`,
        [cleanUserId],
      );
      const existingPersonRows = existingPersonFavorites.length
        ? await catalogSql.query<{ personId: string; is_va: boolean }>(
            `SELECT ids.id AS "personId", (
               EXISTS(SELECT 1 FROM "character_voice_actor" cva WHERE cva."personId" = ids.id) OR
               EXISTS(SELECT 1 FROM "catalog_person" cp WHERE cp."id" = ids.id AND (
                 LOWER(COALESCE(cp."biography", '')) LIKE '%dublador%' OR
                 LOWER(COALESCE(cp."biography", '')) LIKE '%voice actor%' OR
                 LOWER(COALESCE(cp."biography", '')) LIKE '%seiyuu%'
               ))
             ) AS is_va
             FROM unnest($1::text[]) AS ids(id)`,
            [existingPersonFavorites.map(row => row.personId)],
          )
        : [];

      let dubladoresCount = 0;
      let peopleCount = 0;
      for (const row of existingPersonRows) {
        if (row.is_va) {
          dubladoresCount++;
        } else {
          peopleCount++;
        }
      }

      if (isVoiceActor && dubladoresCount >= 10) {
        throw new Error("Você atingiu o limite de 10 dubladores favoritos.");
      }
      if (!isVoiceActor && peopleCount >= 10) {
        throw new Error("Você atingiu o limite de 10 pessoas favoritas.");
      }
    }

    // 3. Monta mapeamento exclusivo de colunas conforme targetType
    const animeId = targetType === "anime" ? finalTargetId : null;
    const characterId = targetType === "character" ? finalTargetId : null;
    const studioId = targetType === "studio" ? finalTargetId : null;
    const companyId = targetType === "company" ? finalTargetId : null;
    const personId = targetType === "person" ? finalTargetId : null;

    const favoriteId = crypto.randomUUID();

    // 4. Executa inserção com bloqueio da linha do usuário, cálculo atômico da próxima posição e verificação estrita de não-existência
    const insertQuery = `
      WITH user_lock AS (
        SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
      ),
      next_pos AS (
        SELECT COALESCE(MAX("position"), -1) + 1 AS pos
        FROM "user_favorite"
        WHERE "userId" = $1 AND "targetType" = $2
      )
      INSERT INTO "user_favorite" (
        "id", "userId", "targetType",
        "animeId", "characterId", "studioId", "companyId", "personId",
        "animeSnapshot", "position"
      )
      SELECT $3, $1, $2, $4, $5, $6, $7, $8, $9::jsonb, np.pos
      FROM user_lock ul
      CROSS JOIN next_pos np
      WHERE NOT EXISTS (
        SELECT 1 FROM "user_favorite" uf
        WHERE uf."userId" = $1 AND (
          ($2 = 'anime' AND uf."animeId" = ANY($10::text[])) OR
          ($2 = 'character' AND uf."characterId" = $5) OR
          ($2 = 'studio' AND uf."studioId" = $6) OR
          ($2 = 'company' AND uf."companyId" = $7) OR
          ($2 = 'person' AND uf."personId" = $8)
        )
      )
      RETURNING "id", "userId", "targetType", "position", "createdAt";
    `;

    try {
      const inserted = await sql.query<{
        id: string;
        userId: string;
        targetType: FavoriteTargetType;
        position: number;
        createdAt: string;
      }>(insertQuery, [
        cleanUserId,
        targetType,
        favoriteId,
        animeId,
        characterId,
        studioId,
        companyId,
        personId,
        animeSnapshotJson,
        candidateAnimeIds,
      ]);

      const record = inserted[0];
      if (!record) {
        throw new Error("Esse item já está nos seus favoritos.");
      }

      return {
        id: record.id,
        userId: record.userId,
        targetType: record.targetType,
        targetId: finalTargetId,
        position: Number(record.position),
        createdAt: record.createdAt,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (
        message.includes("user_favorite_user_") ||
        message.includes("unique constraint") ||
        message.includes("duplicate key") ||
        message.includes("já está nos seus favoritos")
      ) {
        throw new Error("Esse item já está nos seus favoritos.", { cause: err });
      }
      throw err;
    }
  });
}

/**
 * 1. Adicionar favorito oficial do perfil.
 * Serializa adições com lock na linha do usuário ("user FOR UPDATE") e calcula
 * a próxima posição de forma atômica no CTE.
 */
export const addProfileFavorite = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(addFavoriteSchema)
  .handler(async ({ context, data }) => {
    const userId = assertAuthenticatedFavoriteUserId(context?.userId);
    return executeAddProfileFavorite(userId, data);
  });

export async function executeRemoveProfileFavorite(
  sql: Sql,
  userId: string,
  data: {
    favoriteId?: string;
    targetType?: FavoriteTargetType;
    targetId?: string;
  },
  catalogSql: Sql = sql,
): Promise<{
  success: boolean;
  removedId: string;
  targetType: FavoriteTargetType;
}> {
  const cleanUserId = assertAuthenticatedFavoriteUserId(userId);
  const { favoriteId, targetType, targetId } = data;
  const cleanTargetId = targetId?.trim() || null;

  if (targetType === "anime" && cleanTargetId && !favoriteId) {
    const userAnimeFavs = await sql.query<{
      id: string;
      animeId: string | null;
      animeSnapshot: unknown;
    }>(
      `SELECT "id", "animeId", "animeSnapshot"
       FROM "user_favorite"
       WHERE "userId" = $1 AND "targetType" = 'anime'
       ORDER BY "position" ASC, "createdAt" ASC`,
      [cleanUserId],
    );

    const favSnaps = buildReadSnapshotMap(
      userAnimeFavs,
      (r) => r.animeId ?? "",
      (r) => r.animeSnapshot,
    );
    const allIds = Array.from(
      new Set([
        cleanTargetId,
        ...userAnimeFavs
          .map((r) => r.animeId?.trim() || "")
          .filter(Boolean),
      ]),
    );
    const [metaMap, candRes] = await Promise.all([
      resolveCatalogMetadataMap(catalogSql, allIds, favSnaps),
      resolveAnimeCandidateIdsFromDb(catalogSql, cleanTargetId),
    ]);

    const targetMeta = metaMap.get(cleanTargetId);
    const targetCanonicalId =
      targetMeta?.canonicalId ??
      (candRes.row ? candRes.canonicalId : null);
    const targetIsDubbed: boolean | null = targetMeta
      ? targetMeta.isDubbed
      : candRes.row
        ? Boolean(inferIsDubbedFromTitles(candRes.row))
        : null;
    const candSet = new Set<string>([cleanTargetId, ...candRes.candidateIds]);

    const matchedFavIds: string[] = [];
    for (const fav of userAnimeFavs) {
      const rawAnimeId = fav.animeId?.trim() || "";
      if (!rawAnimeId) continue;
      const favSnap = parseReadSnapshot(fav.animeSnapshot);
      const favMeta = metaMap.get(rawAnimeId);
      const favIsDubbed = deriveEffectiveIsDubbed(rawAnimeId, favSnap, favMeta);

      // Strict Sub/Dub isolation unless literal exact same ID was explicitly passed
      if (
        rawAnimeId !== cleanTargetId &&
        targetIsDubbed !== null &&
        favIsDubbed !== targetIsDubbed
      ) {
        continue;
      }

      const matchesByExactOrCandidate =
        rawAnimeId === cleanTargetId || candSet.has(rawAnimeId);
      const matchesByCanonical =
        Boolean(targetCanonicalId) &&
        Boolean(favMeta?.canonicalId) &&
        favMeta!.canonicalId === targetCanonicalId &&
        (targetIsDubbed === null || favIsDubbed === targetIsDubbed);

      if (matchesByExactOrCandidate || matchesByCanonical) {
        matchedFavIds.push(fav.id);
      }
    }

    if (matchedFavIds.length === 0) {
      throw new Error("Favorito não encontrado ou não pertence ao usuário.");
    }

    const deletedRows = await sql.query<{
      id: string;
      targetType: FavoriteTargetType;
      position: number;
    }>(
      `WITH user_lock AS (
         SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
       )
       DELETE FROM "user_favorite" uf
       USING user_lock
       WHERE uf."userId" = $1
         AND uf."targetType" = 'anime'
         AND uf."id" = ANY($2::text[])
       RETURNING uf."id", uf."targetType", uf."position";`,
      [cleanUserId, matchedFavIds],
    );

    if (deletedRows.length === 0) {
      throw new Error("Favorito não encontrado ou não pertence ao usuário.");
    }

    return {
      success: true,
      removedId: deletedRows[0].id,
      targetType: deletedRows[0].targetType,
    };
  }

  const candidateAnimeIds =
    targetType === "anime" && cleanTargetId
      ? (await resolveAnimeCandidateIdsFromDb(catalogSql, cleanTargetId)).candidateIds
      : [];

  const deleteQuery = `
    WITH user_lock AS (
      SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
    )
    DELETE FROM "user_favorite" uf
    USING user_lock
    WHERE uf."userId" = $1
      AND (
        ($2::text IS NOT NULL AND uf."id" = $2)
        OR (
          $3::text IS NOT NULL AND $4::text IS NOT NULL AND uf."targetType" = $3 AND (
            ($3 = 'anime' AND (
              uf."animeId" = $4
              OR uf."animeId" = ANY($5::text[])
            )) OR
            ($3 = 'character' AND uf."characterId" = $4) OR
            ($3 = 'studio' AND uf."studioId" = $4) OR
            ($3 = 'company' AND uf."companyId" = $4) OR
            ($3 = 'person' AND uf."personId" = $4)
          )
        )
      )
    RETURNING uf."id", uf."targetType", uf."position";
  `;

  const deletedRows = await sql.query<{
    id: string;
    targetType: FavoriteTargetType;
    position: number;
  }>(deleteQuery, [
    cleanUserId,
    favoriteId ?? null,
    targetType ?? null,
    cleanTargetId,
    candidateAnimeIds,
  ]);

  if (deletedRows.length === 0) {
    throw new Error("Favorito não encontrado ou não pertence ao usuário.");
  }

  return {
    success: true,
    removedId: deletedRows[0].id,
    targetType: deletedRows[0].targetType,
  };
}

/**
 * 2. Remover favorito oficial do perfil.
 * Remove somente o favorito pertencente ao usuário autenticado de maneira atômica.
 * Suporta remoção por favoriteId OU por targetType + targetId.
 */
export const removeProfileFavorite = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(removeFavoriteSchema)
  .handler(async ({ context, data }) => {
    const userId = assertAuthenticatedFavoriteUserId(context?.userId);
    const [profileSql, catalogSql] = await Promise.all([
      (await import("@/lib/profile-db")).getProfileSql(),
      (await import("@/lib/catalog-db")).getCatalogSql(),
    ]);
    return executeRemoveProfileFavorite(profileSql, userId, {
      favoriteId: data.favoriteId,
      targetType: data.targetType,
      targetId: data.targetId,
    }, catalogSql);
  });

export function createEmptyFavoritesGrouped(): ProfileFavoritesGrouped {
  return {
    anime: [],
    character: [],
    studio: [],
    company: [],
    person: [],
  };
}

const FAVORITE_TRACKING_STATUS_PRIORITY: Record<TrackingStatus, number> = {
  completed: 5,
  watching: 4,
  on_hold: 3,
  dropped: 2,
  planning: 1,
};

interface RawFavoriteSqlRow {
  id: string;
  userId: string;
  targetType: FavoriteTargetType;
  position: number;
  createdAt: string;
  animeSnapshot: unknown;
  targetId: string;
  title: string;
  nativeTitle: string | null;
  image: string | null;
  banner: string | null;
  description: string | null;
  subtitle: string | null;
}

interface RawFavoriteTrackingRow {
  animeId: string;
  status: TrackingStatus;
  score: number | string | null;
  episodesWatched: number;
  animeSnapshot: unknown;
  updatedAt: string;
}

function pickCanonicalTrackingScore(
  trackRows: RawFavoriteTrackingRow[],
  preferredCanonicalId: string | null,
): number | null {
  if (trackRows.length === 0) return null;
  const sorted = [...trackRows].sort((a, b) => {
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
      (FAVORITE_TRACKING_STATUS_PRIORITY[b.status] ?? 0) -
      (FAVORITE_TRACKING_STATUS_PRIORITY[a.status] ?? 0);
    if (stDiff !== 0) return stDiff;

    const aHasScore =
      a.score !== null && a.score !== undefined && String(a.score).trim() !== ""
        ? 1
        : 0;
    const bHasScore =
      b.score !== null && b.score !== undefined && String(b.score).trim() !== ""
        ? 1
        : 0;
    if (bHasScore !== aHasScore) return bHasScore - aHasScore;

    return (
      (Date.parse(String(b.updatedAt)) || 0) -
      (Date.parse(String(a.updatedAt)) || 0)
    );
  });

  for (const r of sorted) {
    if (
      r.score !== null &&
      r.score !== undefined &&
      String(r.score).trim() !== ""
    ) {
      const n = Number(r.score);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

async function resolveProfileFavoritesForUser(
  profileSql: Sql,
  targetUserId: string,
  options?: {
    targetType?: FavoriteTargetType | null;
    targetId?: string | null;
    catalogSql?: Sql;
  },
): Promise<ProfileFavoritesResponse> {
  const targetTypeFilter = options?.targetType ?? null;
  const targetIdFilter = options?.targetId ? options.targetId.trim() : null;
  const catalogSql = options?.catalogSql ?? (await (await import("@/lib/catalog-db")).getCatalogSql());

  const favoriteRows = await profileSql.query<{
    id: string; userId: string; targetType: FavoriteTargetType; position: number;
    createdAt: string; animeSnapshot: unknown; targetId: string;
  }>(
    `SELECT "id", "userId", "targetType", "position", "createdAt", "animeSnapshot",
      COALESCE("animeId", "characterId", "studioId", "companyId", "personId") AS "targetId"
     FROM "user_favorite"
     WHERE "userId" = $1 AND ($2::text IS NULL OR "targetType" = $2)
     ORDER BY "targetType" ASC, "position" ASC, "createdAt" ASC`,
    [targetUserId, targetTypeFilter],
  );

  const animeRows = favoriteRows.filter((row) => row.targetType === "anime");
  const trackingRows = animeRows.length
    ? await profileSql.query<RawFavoriteTrackingRow>(
        `SELECT "animeId", "status", "score", "episodesWatched", "animeSnapshot", "updatedAt"
         FROM "user_anime_tracking" WHERE "userId" = $1 ORDER BY "updatedAt" DESC`,
        [targetUserId],
      )
    : [];

  const allAnimeIds = Array.from(new Set([
    ...animeRows.map((row) => row.targetId),
    ...trackingRows.map((row) => row.animeId),
    ...(targetIdFilter && targetTypeFilter === "anime" ? [targetIdFilter] : []),
  ]));
  const animeSnapshots = buildReadSnapshotMap(
    [...animeRows, ...trackingRows],
    (row) => "targetId" in row ? row.targetId : row.animeId,
    (row) => row.animeSnapshot,
  );
  const resolvedMetaMap = allAnimeIds.length
    ? await resolveCatalogMetadataMap(catalogSql, allAnimeIds, animeSnapshots)
    : new Map();

  const entityIds = {
    character: favoriteRows.filter(r => r.targetType === "character").map(r => r.targetId),
    studio: favoriteRows.filter(r => r.targetType === "studio").map(r => r.targetId),
    company: favoriteRows.filter(r => r.targetType === "company").map(r => r.targetId),
    person: favoriteRows.filter(r => r.targetType === "person").map(r => r.targetId),
  };
  const [characters, studios, companies, people] = await Promise.all([
    entityIds.character.length ? catalogSql.query<any>(
      `SELECT "id", "name", "nativeName", "imageUrl", "description" FROM "catalog_character" WHERE "id" = ANY($1::text[])`,
      [entityIds.character],
    ) : [],
    entityIds.studio.length ? catalogSql.query<any>(
      `SELECT "id", "name", "logoUrl", "establishedYear", "description" FROM "catalog_studio" WHERE "id" = ANY($1::text[])`,
      [entityIds.studio],
    ) : [],
    entityIds.company.length ? catalogSql.query<any>(
      `SELECT "id", "name", "logoUrl", "website" FROM "catalog_company" WHERE "id" = ANY($1::text[])`,
      [entityIds.company],
    ) : [],
    entityIds.person.length ? catalogSql.query<any>(
      `SELECT "id", "name", "nativeName", "imageUrl", "biography" FROM "catalog_person" WHERE "id" = ANY($1::text[])`,
      [entityIds.person],
    ) : [],
  ]);
  const byId = (rows: any[]) => new Map(rows.map(row => [row.id, row]));
  const entityMaps = {
    character: byId(characters), studio: byId(studios),
    company: byId(companies), person: byId(people),
  };
  const [characterRoles, staffRoles, voiceActorRoles] = await Promise.all([
    entityIds.character.length ? catalogSql.query<{ characterId: string; subtitle: string }>(
      `SELECT DISTINCT ON (ac."characterId") ac."characterId",
        CASE WHEN ac."role" = 'main' THEN 'Protagonista'
             WHEN ac."role" = 'supporting' THEN 'Secundário'
             ELSE 'Personagem' END AS subtitle
       FROM "anime_character" ac
       LEFT JOIN "catalog_anime" ca ON ca."id" = ac."animeId"
       WHERE ac."characterId" = ANY($1::text[])
       ORDER BY ac."characterId",
         CASE WHEN ca."id" IS NOT NULL AND ca."archived_at" IS NULL THEN 0 ELSE 1 END,
         CASE ac."role" WHEN 'main' THEN 0 WHEN 'supporting' THEN 1 ELSE 2 END,
         COALESCE(ca."updatedAt", ac."createdAt") DESC, ac."animeId" ASC`,
      [entityIds.character],
    ) : [],
    entityIds.person.length ? catalogSql.query<{ personId: string; subtitle: string }>(
      `SELECT DISTINCT ON (ans."personId") ans."personId", ans."role" AS subtitle
       FROM "anime_staff" ans
       LEFT JOIN "catalog_anime" ca ON ca."id" = ans."animeId"
       WHERE ans."personId" = ANY($1::text[])
       ORDER BY ans."personId",
         CASE WHEN ca."id" IS NOT NULL AND ca."archived_at" IS NULL THEN 0 ELSE 1 END,
         COALESCE(ca."updatedAt", ans."createdAt") DESC, ans."role" ASC, ans."animeId" ASC`,
      [entityIds.person],
    ) : [],
    entityIds.person.length ? catalogSql.query<{ personId: string; subtitle: string }>(
      `SELECT DISTINCT ON (cva."personId") cva."personId",
         'Dublador(a) (' || cva."language" || ')' AS subtitle
       FROM "character_voice_actor" cva
       LEFT JOIN "catalog_anime" ca ON ca."id" = cva."animeId"
       WHERE cva."personId" = ANY($1::text[])
       ORDER BY cva."personId",
         CASE WHEN ca."id" IS NOT NULL AND ca."archived_at" IS NULL THEN 0 ELSE 1 END,
         CASE WHEN LOWER(cva."language") LIKE '%portugu%' OR LOWER(cva."language") LIKE '%pt%' THEN 0
              WHEN LOWER(cva."language") LIKE '%japan%' THEN 1 ELSE 2 END,
         COALESCE(ca."updatedAt", cva."createdAt") DESC, cva."animeId" ASC`,
      [entityIds.person],
    ) : [],
  ]);
  const characterRoleMap = byId(characterRoles.map(row => ({id: row.characterId, subtitle: row.subtitle})));
  const staffRoleMap = byId(staffRoles.map(row => ({id: row.personId, subtitle: row.subtitle})));
  const voiceActorRoleMap = byId(voiceActorRoles.map(row => ({id: row.personId, subtitle: row.subtitle})));

  const animeResolvedItems: ProfileFavoriteItem[] = [];
  const filterMeta = targetIdFilter ? resolvedMetaMap.get(targetIdFilter) : undefined;
  const animeFavRows = animeRows.filter((row) => {
    if (!targetIdFilter || targetTypeFilter !== "anime") return true;
    if (row.targetId === targetIdFilter) return true;
    const rowCanonicalId = resolvedMetaMap.get(row.targetId)?.canonicalId;
    return Boolean(filterMeta?.canonicalId && rowCanonicalId === filterMeta.canonicalId);
  });
  const groups = groupConvergentEntriesByIdentity([
    ...animeFavRows.map(row => ({ kind: "fav" as const, animeId: row.targetId, snapshot: row.animeSnapshot, row })),
    ...trackingRows.map(row => ({ kind: "track" as const, animeId: row.animeId, snapshot: row.animeSnapshot, row })),
  ], {
    getAnimeId: entry => entry.animeId,
    getSnapshot: entry => entry.snapshot,
    metaMap: resolvedMetaMap,
  });
  for (const group of groups) {
    const favEntries = group.entries.filter((entry): entry is typeof group.entries[number] & {kind:"fav"} => entry.kind === "fav");
    if (!favEntries.length) continue;
    const trackEntries = group.entries.filter((entry): entry is typeof group.entries[number] & {kind:"track"} => entry.kind === "track").map(entry => entry.row as RawFavoriteTrackingRow);
    const first = favEntries[0].row as (typeof animeRows)[number];
    const canonical = group.isActive && group.canonicalId
      ? (favEntries.find(entry => entry.row.targetId === group.canonicalId)?.row as typeof first | undefined) ?? first
      : first;
    const meta = group.meta;
    const active = group.isActive && Boolean(meta?.isActive);
    const targetId = active && meta ? meta.canonicalId : canonical.targetId;
    const snapshot = mergeReadSnapshots([
      parseReadSnapshot(canonical.animeSnapshot),
      ...favEntries.map(entry => parseReadSnapshot(entry.row.animeSnapshot)),
    ]);
    const title = pickCanonicalTextField({isActive:active,activeValue:meta?.title,snapshotValue:snapshot?.title,archivedValue:meta?.title}) ?? "Sem título";
    const year = pickCanonicalNumberField({isActive:active,activeValue:meta?.year,snapshotValue:snapshot?.year,archivedValue:meta?.year});
    const format = pickCanonicalTextField({isActive:active,activeValue:meta?.format,snapshotValue:snapshot?.format,archivedValue:meta?.format});
    animeResolvedItems.push({
      id: canonical.id, userId: canonical.userId, targetType:"anime", targetId,
      position:Number(canonical.position), createdAt:String(canonical.createdAt), title,
      nativeTitle:pickCanonicalTextField({isActive:active,activeValue:meta?.titleNative,snapshotValue:snapshot?.titleNative,archivedValue:meta?.titleNative}),
      image:pickCanonicalTextField({isActive:active,activeValue:meta?.cover,snapshotValue:snapshot?.cover,archivedValue:meta?.cover}),
      banner:pickCanonicalTextField({isActive:active,activeValue:meta?.banner,snapshotValue:snapshot?.banner,archivedValue:meta?.banner}),
      description:pickCanonicalTextField({isActive:active,activeValue:meta?.synopsis,snapshotValue:snapshot?.synopsis,archivedValue:meta?.synopsis}),
      subtitle:year !== null && format ? `${format} • ${year}` : year !== null ? String(year) : format ?? null,
      userScore:pickCanonicalTrackingScore(trackEntries, active ? targetId : null),
    });
  }

  const nonAnimeItems: ProfileFavoriteItem[] = [];
  const seenNonAnime = new Set<string>();
  for (const row of favoriteRows) {
    if (row.targetType === "anime") continue;
    if (targetIdFilter && targetTypeFilter && row.targetType === targetTypeFilter && row.targetId !== targetIdFilter) continue;
    const entity = entityMaps[row.targetType as keyof typeof entityMaps].get(row.targetId);
    const snapshot = parseReadSnapshot(row.animeSnapshot) as Record<string, any> | null;
    const title = entity?.name || snapshot?.name || "Sem título";
    const entityKey = `${row.targetType}:${row.targetId}`;
    const titleKey = `${row.targetType}:${title.toLowerCase().trim()}`;
    if (seenNonAnime.has(entityKey) || (title !== "Sem título" && seenNonAnime.has(titleKey))) continue;
    seenNonAnime.add(entityKey);
    if (title !== "Sem título") seenNonAnime.add(titleKey);
    const image = row.targetType === "studio"
      ? resolveStudioProfileImage({id:row.targetId,name:title,dbLogoUrl:entity?.logoUrl ?? snapshot?.logoUrl ?? null}).src
      : entity?.imageUrl ?? entity?.logoUrl ?? snapshot?.imageUrl ?? null;
    nonAnimeItems.push({
      id:row.id,userId:row.userId,targetType:row.targetType,targetId:row.targetId,
      position:Number(row.position),createdAt:String(row.createdAt),title,
      nativeTitle:entity?.nativeName ?? snapshot?.nativeName ?? null,
      image,banner:null,
      description:entity?.description ?? entity?.biography ?? snapshot?.description ?? snapshot?.biography ?? null,
      subtitle:row.targetType === "character"
        ? characterRoleMap.get(row.targetId)?.subtitle ?? "Personagem"
        : row.targetType === "studio" && entity?.establishedYear
          ? `Fundado em ${entity.establishedYear}`
          : row.targetType === "company"
            ? entity?.website ?? null
            : row.targetType === "person"
              ? staffRoleMap.get(row.targetId)?.subtitle ?? voiceActorRoleMap.get(row.targetId)?.subtitle ?? entity?.biography ?? "Produção & Elenco"
              : null,
      userScore:null,
    });
  }

  const items = [...animeResolvedItems, ...nonAnimeItems];
  const grouped = createEmptyFavoritesGrouped();
  for (const item of items) {
    if (grouped[item.targetType]) grouped[item.targetType].push(item);
  }
  return {items,grouped};
}

export async function executeGetMyProfileFavorites(
  sql: Sql,
  userId: string,
  options?: {
    targetType?: FavoriteTargetType | null;
    targetId?: string | null;
    catalogSql?: Sql;
  },
): Promise<ProfileFavoritesResponse> {
  const cleanUserId = assertAuthenticatedFavoriteUserId(userId);
  return resolveProfileFavoritesForUser(sql, cleanUserId, options);
}

/**
 * 3. Consultar favoritos do usuário autenticado.
 * Retorna itens enriquecidos com os dados canônicos do catálogo via resolução read-only.
 */
export const getMyProfileFavorites = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator(getFavoritesSchema)
  .handler(async ({ context, data }): Promise<ProfileFavoritesResponse> => {
    const userId = assertAuthenticatedFavoriteUserId(context?.userId);
    const [profileSql, catalogSql] = await Promise.all([
      (await import("@/lib/profile-db")).getProfileSql(),
      (await import("@/lib/catalog-db")).getCatalogSql(),
    ]);
    return executeGetMyProfileFavorites(profileSql, userId, {
      targetType: data?.targetType ?? null,
      targetId: data?.targetId ?? null,
      catalogSql,
    });
  });

export async function executeGetPublicProfileFavorites(
  sql: Sql,
  targetUserId: string,
  viewerId: string | null,
  options?: {
    targetType?: FavoriteTargetType | null;
    privacy?: EvaluatedPrivacy;
    profileSql?: Sql;
    catalogSql?: Sql;
  },
): Promise<ProfileFavoritesResponse> {
  const cleanTargetUserId = (targetUserId || "").trim();
  if (!cleanTargetUserId) throw new Error("Usuário não informado.");

  let privacy = options?.privacy;
  if (!privacy) {
    const { evaluateUserPrivacy } = await import("@/lib/profile.functions");
    privacy = await evaluateUserPrivacy(
      sql,
      cleanTargetUserId,
      viewerId,
      undefined,
      undefined,
      options?.profileSql,
    );
  }

  if (!privacy.canViewAccount || privacy.isBlocked || !privacy.canViewFavorites) {
    throw new Error("Os favoritos deste perfil são privados.");
  }

  const profileSql = options?.profileSql ?? (await (await import("@/lib/profile-db")).getProfileSql());
  return resolveProfileFavoritesForUser(profileSql, cleanTargetUserId, {
    targetType: options?.targetType ?? null,
    catalogSql: options?.catalogSql,
  });
}

/**
 * Consultar favoritos públicos de um perfil respeitando as permissões de privacidade.
 */
export const getPublicProfileFavorites = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator((d: { userId: string; targetType?: FavoriteTargetType }) => d)
  .handler(async ({ context, data }): Promise<ProfileFavoritesResponse> => {
    const viewerId = context?.userId ?? null;
    const targetUserId = (data?.userId || "").trim();
    if (!targetUserId) throw new Error("Usuário não informado.");

    const [profileSql, catalogSql] = await Promise.all([
      (await import("@/lib/profile-db")).getProfileSql(),
      (await import("@/lib/catalog-db")).getCatalogSql(),
    ]);
    return executeGetPublicProfileFavorites(profileSql, targetUserId, viewerId, {
      targetType: data?.targetType ?? null,
      profileSql,
      catalogSql,
    });
  });

/**
 * 4. Reordenar favoritos dentro de uma categoria.
 * Valida que todos os IDs pertencem ao usuário e à categoria sem omissões ou duplicatas,
 * e atualiza de forma atômica utilizando advisory lock no banco PROFILE.
 */
export const reorderProfileFavorites = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(reorderFavoritesSchema)
  .handler(async ({ context, data }) => {
    const userId = assertAuthenticatedFavoriteUserId(context?.userId);
    const { targetType, orderedFavoriteIds } = data;

    // 1. Rejeita IDs duplicados na lista informada antes de ir ao banco
    const uniqueIds = new Set(orderedFavoriteIds);
    if (uniqueIds.size !== orderedFavoriteIds.length) {
      throw new Error("A lista de reordenação contém IDs duplicados.");
    }

    const sql = await (await import("@/lib/profile-db")).getProfileSql();

    // 2. Serializa a operação no PROFILE, valida a lista
    // e atualização sequencial das posições (de zero em diante) em uma única instrução SQL atômica.
    const atomicReorderQuery = `
      WITH user_lock AS (
        SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
      ),
      incoming AS (
        SELECT elem AS id, (ord - 1)::int AS new_pos
        FROM unnest($2::text[]) WITH ORDINALITY AS t(elem, ord)
      ),
      current_favs AS (
        SELECT uf."id"
        FROM "user_favorite" uf
        CROSS JOIN user_lock ul
        WHERE uf."userId" = $1
          AND uf."targetType" = $3
      ),
      validation AS (
        SELECT
          (SELECT count(*) FROM user_lock)::int AS user_count,
          (SELECT count(*) FROM incoming)::int AS incoming_count,
          (SELECT count(DISTINCT id) FROM incoming)::int AS unique_incoming_count,
          (SELECT count(*) FROM current_favs)::int AS current_count,
          (
            SELECT count(*)
            FROM current_favs cf
            JOIN incoming inc ON inc.id = cf."id"
          )::int AS matched_count,
          (
            SELECT inc.id
            FROM incoming inc
            LEFT JOIN current_favs cf ON cf."id" = inc.id
            WHERE cf."id" IS NULL
            LIMIT 1
          ) AS invalid_id
      ),
      updated_rows AS (
        UPDATE "user_favorite" uf
        SET "position" = inc.new_pos
        FROM incoming inc, user_lock ul, validation v
        WHERE v.user_count = 1
          AND v.incoming_count = v.unique_incoming_count
          AND v.incoming_count = v.current_count
          AND v.matched_count = v.current_count
          AND uf."id" = inc.id
          AND uf."userId" = $1
          AND uf."targetType" = $3
        RETURNING uf."id", uf."position"
      )
      SELECT
        v.user_count,
        v.incoming_count,
        v.unique_incoming_count,
        v.current_count,
        v.matched_count,
        v.invalid_id,
        (SELECT count(*)::int FROM updated_rows) AS updated_count
      FROM validation v;
    `;

    const results = await sql.query<{
      user_count: number;
      incoming_count: number;
      unique_incoming_count: number;
      current_count: number;
      matched_count: number;
      invalid_id: string | null;
      updated_count: number;
    }>(atomicReorderQuery, [userId, orderedFavoriteIds, targetType]);

    const result = results[0];
    if (!result || result.user_count === 0) {
      throw new Error("Usuário não encontrado.");
    }

    if (result.incoming_count !== result.unique_incoming_count) {
      throw new Error("A lista de reordenação contém IDs duplicados.");
    }

    if (result.invalid_id) {
      throw new Error(
        `O favorito '${result.invalid_id}' é inválido ou não pertence aos seus favoritos desta categoria.`,
      );
    }

    if (
      result.incoming_count !== result.current_count ||
      result.matched_count !== result.current_count
    ) {
      throw new Error(
        `A nova ordem deve conter exatamente todos os ${result.current_count} favoritos dessa categoria.`,
      );
    }

    if (result.updated_count !== result.incoming_count) {
      throw new Error("Falha ao atualizar as posições dos favoritos.");
    }

    return {
      success: true,
      targetType,
      updatedCount: result.updated_count,
    };
  });

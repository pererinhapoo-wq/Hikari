import { createServerFn } from "@tanstack/react-start";
import { authMiddleware, optionalAuthMiddleware } from "@/lib/auth/middleware";
import { getSql, withTransaction, type Sql } from "@/lib/db";
import type { EvaluatedPrivacy } from "@/lib/profile.functions";
import { getStudioLogo } from "@/lib/studio-logos";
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

function parseJsonSnapshot(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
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
  const sql = sqlClient ?? (await getSql());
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

      let hasDuplicateOfIdCol = false;
      try {
        const colRows = await sql<{ column_name: string }>`
          SELECT "column_name"
          FROM "information_schema"."columns"
          WHERE "table_name" = 'catalog_anime'
            AND "column_name" = 'duplicate_of_id'
          LIMIT 1
        `;
        hasDuplicateOfIdCol = colRows.length > 0;
      } catch {
        hasDuplicateOfIdCol = false;
      }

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
        await sql`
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
          await upsertAliasMapping(sql, {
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
          await reconcileAnimeIdentityReferences(sql, {
            canonicalId: safeTargetId,
            oldIds: oldIdsToLink,
            episodeHistory: mergedHistory,
          });
        }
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
      let rows = await sql<{ id: string }>`
        SELECT "id" FROM "catalog_studio"
        WHERE "id" = ${targetId}
          OR LOWER("name") = LOWER(${nameToUse})
        ORDER BY CASE WHEN "id" = ${targetId} THEN 1 ELSE 2 END ASC, "createdAt" ASC
        LIMIT 1
      `;
      if (rows.length === 0) {
        const logoToUse = snapshots?.studio?.logoUrl ?? getStudioLogo(nameToUse);
        await sql.query(
          `INSERT INTO "catalog_studio" (
            "id", "name", "logoUrl", "establishedYear", "description",
            "createdAt", "updatedAt"
          )
          VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          ON CONFLICT ("name") DO UPDATE SET
            "logoUrl" = COALESCE(EXCLUDED."logoUrl", "catalog_studio"."logoUrl"),
            "updatedAt" = CURRENT_TIMESTAMP`,
          [
            targetId,
            nameToUse,
            logoToUse,
            snapshots?.studio?.establishedYear ?? null,
            snapshots?.studio?.description ?? null,
          ],
        );
        rows = await sql<{ id: string }>`
          SELECT "id" FROM "catalog_studio" WHERE "id" = ${targetId} OR LOWER("name") = LOWER(${nameToUse}) LIMIT 1
        `;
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
  const data = addFavoriteSchema.parse(rawData);
  const {
    targetType,
    targetId,
    animeSnapshot,
    characterSnapshot,
    studioSnapshot,
    personSnapshot,
  } = data;

  return withTransaction(async (tx) => {
    const sql = tx;

    // 1. Verifica se a entidade existe no catálogo (com resolução canônica e reativação segura dentro da transação)
    const { canonicalId } = await assertCatalogEntityExists(
      targetType,
      targetId,
      {
        anime: animeSnapshot,
        character: characterSnapshot,
        studio: studioSnapshot,
        person: personSnapshot,
      },
      tx,
    );
    const finalTargetId = canonicalId || targetId;

    let candidateAnimeIds: string[] = [];
    let animeSnapshotJson: string | null = null;
    if (targetType === "anime") {
      const resFinal = await resolveAnimeCandidateIdsFromDb(sql, finalTargetId);
      const resOrig =
        targetId !== finalTargetId && !isVolatileCatalogId(targetId)
          ? await resolveAnimeCandidateIdsFromDb(sql, targetId)
          : { canonicalId: null, candidateIds: [] as string[] };
      const activeCatalogRows = await sql<{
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
    const duplicateCheck = await sql<{ id: string }>`
      SELECT uf."id" FROM "user_favorite" uf
      WHERE uf."userId" = ${userId}
        AND (
          (${targetType} = 'anime' AND uf."animeId" = ANY(${candidateAnimeIds})) OR
          (${targetType} = 'character' AND (
            uf."characterId" = ${finalTargetId} OR
            uf."characterId" = ${targetId} OR
            uf."characterId" IN (
              SELECT cc."id" FROM "catalog_character" cc
              WHERE cc."id" = ${finalTargetId}
                OR (LOWER(TRIM(cc."name")) = (SELECT LOWER(TRIM(cc2."name")) FROM "catalog_character" cc2 WHERE cc2."id" = ${finalTargetId}))
            )
          )) OR
          (${targetType} = 'studio' AND (
            uf."studioId" = ${finalTargetId} OR
            uf."studioId" = ${targetId} OR
            uf."studioId" IN (
              SELECT cs."id" FROM "catalog_studio" cs
              WHERE cs."id" = ${finalTargetId}
                OR (LOWER(TRIM(cs."name")) = (SELECT LOWER(TRIM(cs2."name")) FROM "catalog_studio" cs2 WHERE cs2."id" = ${finalTargetId}))
            )
          )) OR
          (${targetType} = 'company' AND (
            uf."companyId" = ${finalTargetId} OR
            uf."companyId" = ${targetId} OR
            uf."companyId" IN (
              SELECT cco."id" FROM "catalog_company" cco
              WHERE cco."id" = ${finalTargetId}
                OR (LOWER(TRIM(cco."name")) = (SELECT LOWER(TRIM(cco2."name")) FROM "catalog_company" cco2 WHERE cco2."id" = ${finalTargetId}))
            )
          )) OR
          (${targetType} = 'person' AND (
            uf."personId" = ${finalTargetId} OR
            uf."personId" = ${targetId} OR
            uf."personId" IN (
              SELECT cp."id" FROM "catalog_person" cp
              WHERE cp."id" = ${finalTargetId}
                OR (LOWER(TRIM(cp."name")) = (SELECT LOWER(TRIM(cp2."name")) FROM "catalog_person" cp2 WHERE cp2."id" = ${finalTargetId}))
            )
          ))
        )
      LIMIT 1
    `;

    if (duplicateCheck.length > 0) {
      throw new Error("Esse item já está nos seus favoritos.");
    }

    // 2b. Validação estrita de limite independente de no máximo 10 favoritos por categoria
    if (targetType === "anime") {
      const animeCount = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM "user_favorite"
        WHERE "userId" = ${userId} AND "targetType" = 'anime'
      `;
      if ((animeCount[0]?.count ?? 0) >= 10) {
        throw new Error("Você atingiu o limite de 10 animes favoritos.");
      }
    } else if (targetType === "character") {
      const charCount = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM "user_favorite"
        WHERE "userId" = ${userId} AND "targetType" = 'character'
      `;
      if ((charCount[0]?.count ?? 0) >= 10) {
        throw new Error("Você atingiu o limite de 10 personagens favoritos.");
      }
    } else if (targetType === "studio" || targetType === "company") {
      const studioCount = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM "user_favorite"
        WHERE "userId" = ${userId} AND "targetType" IN ('studio', 'company')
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

      const dbPersonCheck = await sql<{ is_va: boolean }>`
        SELECT (
          EXISTS(SELECT 1 FROM "character_voice_actor" cva WHERE cva."personId" = ${finalTargetId}) OR
          EXISTS(SELECT 1 FROM "catalog_person" cp WHERE cp."id" = ${finalTargetId} AND (
            LOWER(COALESCE(cp."biography", '')) LIKE '%dublador%' OR
            LOWER(COALESCE(cp."biography", '')) LIKE '%voice actor%' OR
            LOWER(COALESCE(cp."biography", '')) LIKE '%seiyuu%' OR
            LOWER(COALESCE(cp."primaryOccupation", '')) LIKE '%dublador%' OR
            LOWER(COALESCE(cp."primaryOccupation", '')) LIKE '%seiyuu%'
          ))
        ) AS is_va
      `;

      const isVoiceActor = isVoiceActorCandidate || Boolean(dbPersonCheck[0]?.is_va);

      const existingPersonRows = await sql<{
        personId: string;
        is_va: boolean;
      }>`
        SELECT uf."personId", (
          EXISTS(SELECT 1 FROM "character_voice_actor" cva WHERE cva."personId" = uf."personId") OR
          EXISTS(SELECT 1 FROM "catalog_person" cp WHERE cp."id" = uf."personId" AND (
            LOWER(COALESCE(cp."biography", '')) LIKE '%dublador%' OR
            LOWER(COALESCE(cp."biography", '')) LIKE '%voice actor%' OR
            LOWER(COALESCE(cp."biography", '')) LIKE '%seiyuu%' OR
            LOWER(COALESCE(cp."primaryOccupation", '')) LIKE '%dublador%' OR
            LOWER(COALESCE(cp."primaryOccupation", '')) LIKE '%seiyuu%'
          ))
        ) AS is_va
        FROM "user_favorite" uf
        WHERE uf."userId" = ${userId} AND uf."targetType" = 'person'
      `;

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
        SELECT "id" FROM "user" WHERE "id" = $1 FOR UPDATE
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
      SELECT $3, ul."id", $2, $4, $5, $6, $7, $8, $9::jsonb, np.pos
      FROM user_lock ul
      CROSS JOIN next_pos np
      WHERE NOT EXISTS (
        SELECT 1 FROM "user_favorite" uf
        WHERE uf."userId" = $1
          AND (
            ($2 = 'anime' AND uf."animeId" = ANY($10::text[])) OR
            ($2 = 'character' AND (uf."characterId" = $5 OR uf."characterId" IN (
              SELECT cc."id" FROM "catalog_character" cc
              WHERE cc."id" = $5 OR LOWER(TRIM(cc."name")) = (SELECT LOWER(TRIM(cc2."name")) FROM "catalog_character" cc2 WHERE cc2."id" = $5)
            ))) OR
            ($2 = 'studio' AND (uf."studioId" = $6 OR uf."studioId" IN (
              SELECT cs."id" FROM "catalog_studio" cs
              WHERE cs."id" = $6 OR LOWER(TRIM(cs."name")) = (SELECT LOWER(TRIM(cs2."name")) FROM "catalog_studio" cs2 WHERE cs2."id" = $6)
            ))) OR
            ($2 = 'company' AND (uf."companyId" = $7 OR uf."companyId" IN (
              SELECT cco."id" FROM "catalog_company" cco
              WHERE cco."id" = $7 OR LOWER(TRIM(cco."name")) = (SELECT LOWER(TRIM(cco2."name")) FROM "catalog_company" cco2 WHERE cco2."id" = $7)
            ))) OR
            ($2 = 'person' AND (uf."personId" = $8 OR uf."personId" IN (
              SELECT cp."id" FROM "catalog_person" cp
              WHERE cp."id" = $8 OR LOWER(TRIM(cp."name")) = (SELECT LOWER(TRIM(cp2."name")) FROM "catalog_person" cp2 WHERE cp2."id" = $8)
            )))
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
        userId,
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
        throw new Error("Esse item já está nos seus favoritos.");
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
    return executeAddProfileFavorite(context.userId, data);
  });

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
    const userId = context.userId;
    const { favoriteId, targetType, targetId } = data;

    const sql = await getSql();

    const candidateAnimeIds =
      targetType === "anime" && targetId
        ? (await resolveAnimeCandidateIdsFromDb(sql, targetId)).candidateIds
        : [];

    const deleteQuery = `
      WITH user_lock AS (
        SELECT "id" FROM "user" WHERE "id" = $1 FOR UPDATE
      )
      DELETE FROM "user_favorite" uf
      USING user_lock ul
      WHERE uf."userId" = ul."id"
        AND (
          ($2::text IS NOT NULL AND uf."id" = $2)
          OR (
            $3::text IS NOT NULL AND $4::text IS NOT NULL AND uf."targetType" = $3 AND (
              ($3 = 'anime' AND (
                uf."animeId" = $4
                OR uf."animeId" = ANY($5::text[])
              )) OR
              ($3 = 'character' AND (uf."characterId" = $4 OR uf."characterId" IN (SELECT cc."id" FROM "catalog_character" cc WHERE cc."name" = $4))) OR
              ($3 = 'studio' AND (uf."studioId" = $4 OR uf."studioId" IN (SELECT cs."id" FROM "catalog_studio" cs WHERE cs."name" = $4))) OR
              ($3 = 'company' AND (uf."companyId" = $4 OR uf."companyId" IN (SELECT cco."id" FROM "catalog_company" cco WHERE cco."name" = $4))) OR
              ($3 = 'person' AND (uf."personId" = $4 OR uf."personId" IN (SELECT cp."id" FROM "catalog_person" cp WHERE cp."name" = $4)))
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
      userId,
      favoriteId ?? null,
      targetType ?? null,
      targetId ?? null,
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

export async function executeGetMyProfileFavorites(
  sql: Sql,
  userId: string,
  options?: {
    targetType?: FavoriteTargetType | null;
    targetId?: string | null;
  },
): Promise<ProfileFavoritesResponse> {
  const targetTypeFilter = options?.targetType ?? null;
  const targetIdFilter = options?.targetId ? options.targetId.trim() : null;

  const query = `
    SELECT
      uf."id",
      uf."userId",
      uf."targetType",
      uf."position",
      uf."createdAt",
      uf."animeSnapshot",
      COALESCE(uf."animeId", uf."characterId", uf."studioId", uf."companyId", uf."personId") AS "targetId",
      COALESCE(ca."title", (uf."animeSnapshot"->>'title'), cc."name", cs."name", cco."name", cp."name", 'Sem título') AS "title",
      COALESCE(ca."titleNative", (uf."animeSnapshot"->>'titleNative'), cc."nativeName", cp."nativeName") AS "nativeTitle",
      COALESCE(ca."cover", (uf."animeSnapshot"->>'cover'), cc."imageUrl", cs."logoUrl", cco."logoUrl", cp."imageUrl") AS "image",
      COALESCE(ca."banner", (uf."animeSnapshot"->>'banner')) AS "banner",
      COALESCE(ca."synopsis", (uf."animeSnapshot"->>'synopsis'), cc."description", cs."description", cp."biography") AS "description",
      CASE
        WHEN uf."targetType" = 'anime' THEN
          CASE
            WHEN ca."id" IS NOT NULL THEN
              CASE
                WHEN ca."year" IS NOT NULL AND ca."format" IS NOT NULL THEN ca."format" || ' • ' || ca."year"
                WHEN ca."year" IS NOT NULL THEN ca."year"::text
                ELSE ca."format"
              END
            WHEN (uf."animeSnapshot"->>'year') IS NOT NULL AND (uf."animeSnapshot"->>'format') IS NOT NULL THEN
              (uf."animeSnapshot"->>'format') || ' • ' || (uf."animeSnapshot"->>'year')
            ELSE COALESCE((uf."animeSnapshot"->>'format'), (uf."animeSnapshot"->>'year'))
          END
        WHEN uf."targetType" = 'character' THEN
          COALESCE(
            (SELECT CASE
              WHEN ac."role" = 'main' THEN 'Protagonista'
              WHEN ac."role" = 'supporting' THEN 'Secundário'
              ELSE 'Personagem'
             END
             FROM "anime_character" ac
             WHERE ac."characterId" = cc."id"
             LIMIT 1
            ),
            'Personagem'
          )
        WHEN uf."targetType" = 'studio' THEN
          CASE
            WHEN cs."establishedYear" IS NOT NULL THEN 'Fundado em ' || cs."establishedYear"
            ELSE 'Estúdio de animação'
          END
        WHEN uf."targetType" = 'company' THEN cco."website"
        WHEN uf."targetType" = 'person' THEN
          COALESCE(
            (SELECT ans."role" FROM "anime_staff" ans WHERE ans."personId" = cp."id" LIMIT 1),
            (SELECT 'Dublador(a) (' || cva."language" || ')' FROM "character_voice_actor" cva WHERE cva."personId" = cp."id" LIMIT 1),
            NULLIF(cp."biography", ''),
            'Produção & Elenco'
          )
        ELSE NULL
      END AS "subtitle",
      uat."score" AS "userScore"
    FROM "user_favorite" uf
    LEFT JOIN "catalog_anime" ca ON ca."id" = uf."animeId" AND ca."archived_at" IS NULL
    LEFT JOIN "catalog_character" cc ON cc."id" = uf."characterId"
    LEFT JOIN "catalog_studio" cs ON cs."id" = uf."studioId"
    LEFT JOIN "catalog_company" cco ON cco."id" = uf."companyId"
    LEFT JOIN "catalog_person" cp ON cp."id" = uf."personId"
    LEFT JOIN "user_anime_tracking" uat ON uat."userId" = uf."userId" AND uat."animeId" = uf."animeId"
    WHERE uf."userId" = $1
      AND ($2::text IS NULL OR uf."targetType" = $2)
      AND ($3::text IS NULL OR COALESCE(uf."animeId", uf."characterId", uf."studioId", uf."companyId", uf."personId") = $3)
    ORDER BY uf."targetType" ASC, uf."position" ASC, uf."createdAt" ASC;
  `;

  const rawRows = await sql.query<{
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
    userScore: number | string | null;
  }>(query, [userId, targetTypeFilter, targetIdFilter]);

  const animeTargetIds = rawRows
    .filter((r) => r.targetType === "anime" && r.targetId)
    .map((r) => r.targetId);
  const resolvedMetaMap =
    animeTargetIds.length > 0
      ? await resolveCatalogMetadataMap(sql, animeTargetIds)
      : new Map();

  const seenEntities = new Set<string>();
  const items: ProfileFavoriteItem[] = [];

  for (const row of rawRows) {
    const aliasMeta =
      row.targetType === "anime" ? resolvedMetaMap.get(row.targetId) : undefined;
    const activeAliasMeta = aliasMeta?.isActive ? aliasMeta : undefined;
    const snap = parseJsonSnapshot(row.animeSnapshot);

    const resolvedTargetId =
      row.targetType === "anime" && activeAliasMeta
        ? activeAliasMeta.canonicalId
        : row.targetId;
    const entityKey = `${row.targetType}:${resolvedTargetId}`;
    const titleKey =
      row.targetType === "anime"
        ? null
        : `${row.targetType}:${(row.title || "").toLowerCase().trim()}`;

    if (
      seenEntities.has(entityKey) ||
      (titleKey && row.title && row.title !== "Sem título" && seenEntities.has(titleKey))
    ) {
      continue;
    }
    seenEntities.add(entityKey);
    if (titleKey && row.title && row.title !== "Sem título") {
      seenEntities.add(titleKey);
    }

    const title =
      activeAliasMeta?.title ||
      (row.title && row.title !== "Sem título" ? row.title : null) ||
      (typeof snap?.title === "string" && snap.title.trim()) ||
      aliasMeta?.title ||
      "Sem título";
    const nativeTitle =
      activeAliasMeta?.titleNative ??
      row.nativeTitle ??
      (typeof snap?.titleNative === "string" ? snap.titleNative : null) ??
      aliasMeta?.titleNative ??
      null;
    const image =
      activeAliasMeta?.cover ||
      row.image ||
      (typeof snap?.cover === "string" ? snap.cover : null) ||
      aliasMeta?.cover ||
      (row.targetType === "studio" ? getStudioLogo(title) : null);
    const banner =
      activeAliasMeta?.banner ??
      row.banner ??
      (typeof snap?.banner === "string" ? snap.banner : null) ??
      aliasMeta?.banner ??
      null;
    const subtitle =
      row.targetType === "anime" && activeAliasMeta
        ? activeAliasMeta.year != null && activeAliasMeta.format
          ? `${activeAliasMeta.format} • ${activeAliasMeta.year}`
          : activeAliasMeta.year != null
            ? String(activeAliasMeta.year)
            : activeAliasMeta.format
        : row.subtitle ?? null;

    items.push({
      id: row.id,
      userId: row.userId,
      targetType: row.targetType,
      targetId: resolvedTargetId,
      position: Number(row.position),
      createdAt: row.createdAt,
      title,
      nativeTitle,
      image,
      banner,
      description: row.description ?? null,
      subtitle,
      userScore: row.userScore !== null && row.userScore !== undefined ? Number(row.userScore) : null,
    });
  }

  const grouped = createEmptyFavoritesGrouped();

  for (const item of items) {
    if (grouped[item.targetType]) {
      grouped[item.targetType].push(item);
    }
  }

  return {
    items,
    grouped,
  };
}

/**
 * 3. Consultar favoritos do usuário autenticado.
 * Retorna itens enriquecidos com os dados canônicos do catálogo via LEFT JOIN.
 */
export const getMyProfileFavorites = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator(getFavoritesSchema)
  .handler(async ({ context, data }): Promise<ProfileFavoritesResponse> => {
    const sql = await getSql();
    return executeGetMyProfileFavorites(sql, context.userId, {
      targetType: data?.targetType ?? null,
      targetId: data?.targetId ?? null,
    });
  });

export async function executeGetPublicProfileFavorites(
  sql: Sql,
  targetUserId: string,
  viewerId: string | null,
  options?: {
    targetType?: FavoriteTargetType | null;
    privacy?: EvaluatedPrivacy;
  },
): Promise<ProfileFavoritesResponse> {
  const cleanTargetUserId = (targetUserId || "").trim();
  if (!cleanTargetUserId) throw new Error("Usuário não informado.");

  let privacy = options?.privacy;
  if (!privacy) {
    const { evaluateUserPrivacy } = await import("@/lib/profile.functions");
    privacy = await evaluateUserPrivacy(sql, cleanTargetUserId, viewerId);
  }

  if (!privacy.canViewAccount || privacy.isBlocked || !privacy.canViewFavorites) {
    throw new Error("Os favoritos deste perfil são privados.");
  }

  const targetTypeFilter = options?.targetType ?? null;

  const query = `
    SELECT
      uf."id",
      uf."userId",
      uf."targetType",
      uf."position",
      uf."createdAt",
      uf."animeSnapshot",
      COALESCE(uf."animeId", uf."characterId", uf."studioId", uf."companyId", uf."personId") AS "targetId",
      COALESCE(ca."title", (uf."animeSnapshot"->>'title'), cc."name", cs."name", cco."name", cp."name", 'Sem título') AS "title",
      COALESCE(ca."titleNative", (uf."animeSnapshot"->>'titleNative'), cc."nativeName", cp."nativeName") AS "nativeTitle",
      COALESCE(ca."cover", (uf."animeSnapshot"->>'cover'), cc."imageUrl", cs."logoUrl", cco."logoUrl", cp."imageUrl") AS "image",
      COALESCE(ca."banner", (uf."animeSnapshot"->>'banner')) AS "banner",
      COALESCE(ca."synopsis", (uf."animeSnapshot"->>'synopsis'), cc."description", cs."description", cp."biography") AS "description",
      CASE
        WHEN uf."targetType" = 'anime' THEN
          CASE
            WHEN ca."id" IS NOT NULL THEN
              CASE
                WHEN ca."year" IS NOT NULL AND ca."format" IS NOT NULL THEN ca."format" || ' • ' || ca."year"
                WHEN ca."year" IS NOT NULL THEN ca."year"::text
                ELSE ca."format"
              END
            WHEN (uf."animeSnapshot"->>'year') IS NOT NULL AND (uf."animeSnapshot"->>'format') IS NOT NULL THEN
              (uf."animeSnapshot"->>'format') || ' • ' || (uf."animeSnapshot"->>'year')
            ELSE COALESCE((uf."animeSnapshot"->>'format'), (uf."animeSnapshot"->>'year'))
          END
        WHEN uf."targetType" = 'character' THEN
          COALESCE(
            (SELECT CASE
              WHEN ac."role" = 'main' THEN 'Protagonista'
              WHEN ac."role" = 'supporting' THEN 'Secundário'
              ELSE 'Personagem'
             END
             FROM "anime_character" ac
             WHERE ac."characterId" = cc."id"
             LIMIT 1
            ),
            'Personagem'
          )
        WHEN uf."targetType" = 'studio' THEN
          CASE
            WHEN cs."establishedYear" IS NOT NULL THEN 'Fundado em ' || cs."establishedYear"
            ELSE 'Estúdio de animação'
          END
        WHEN uf."targetType" = 'company' THEN cco."website"
        WHEN uf."targetType" = 'person' THEN
          COALESCE(
            (SELECT ans."role" FROM "anime_staff" ans WHERE ans."personId" = cp."id" LIMIT 1),
            (SELECT 'Dublador(a) (' || cva."language" || ')' FROM "character_voice_actor" cva WHERE cva."personId" = cp."id" LIMIT 1),
            NULLIF(cp."biography", ''),
            'Produção & Elenco'
          )
        ELSE NULL
      END AS "subtitle",
      uat."score" AS "userScore"
    FROM "user_favorite" uf
    LEFT JOIN "catalog_anime" ca ON ca."id" = uf."animeId" AND ca."archived_at" IS NULL
    LEFT JOIN "catalog_character" cc ON cc."id" = uf."characterId"
    LEFT JOIN "catalog_studio" cs ON cs."id" = uf."studioId"
    LEFT JOIN "catalog_company" cco ON cco."id" = uf."companyId"
    LEFT JOIN "catalog_person" cp ON cp."id" = uf."personId"
    LEFT JOIN "user_anime_tracking" uat ON uat."userId" = uf."userId" AND uat."animeId" = uf."animeId"
    WHERE uf."userId" = $1
      AND ($2::text IS NULL OR uf."targetType" = $2)
    ORDER BY uf."targetType" ASC, uf."position" ASC, uf."createdAt" ASC;
  `;

  const rawRows = await sql.query<{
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
    userScore: number | string | null;
  }>(query, [cleanTargetUserId, targetTypeFilter]);

  const animeTargetIds = rawRows
    .filter((r) => r.targetType === "anime" && r.targetId)
    .map((r) => r.targetId);
  const resolvedMetaMap =
    animeTargetIds.length > 0
      ? await resolveCatalogMetadataMap(sql, animeTargetIds)
      : new Map();

  const seenEntities = new Set<string>();
  const items: ProfileFavoriteItem[] = [];

  for (const row of rawRows) {
    const aliasMeta =
      row.targetType === "anime" ? resolvedMetaMap.get(row.targetId) : undefined;
    const activeAliasMeta = aliasMeta?.isActive ? aliasMeta : undefined;
    const snap = parseJsonSnapshot(row.animeSnapshot);

    const resolvedTargetId =
      row.targetType === "anime" && activeAliasMeta
        ? activeAliasMeta.canonicalId
        : row.targetId;
    const entityKey = `${row.targetType}:${resolvedTargetId}`;
    const titleKey =
      row.targetType === "anime"
        ? null
        : `${row.targetType}:${(row.title || "").toLowerCase().trim()}`;

    if (
      seenEntities.has(entityKey) ||
      (titleKey && row.title && row.title !== "Sem título" && seenEntities.has(titleKey))
    ) {
      continue;
    }
    seenEntities.add(entityKey);
    if (titleKey && row.title && row.title !== "Sem título") {
      seenEntities.add(titleKey);
    }

    const title =
      activeAliasMeta?.title ||
      (row.title && row.title !== "Sem título" ? row.title : null) ||
      (typeof snap?.title === "string" && snap.title.trim()) ||
      aliasMeta?.title ||
      "Sem título";
    const nativeTitle =
      activeAliasMeta?.titleNative ??
      row.nativeTitle ??
      (typeof snap?.titleNative === "string" ? snap.titleNative : null) ??
      aliasMeta?.titleNative ??
      null;
    const image =
      activeAliasMeta?.cover ||
      row.image ||
      (typeof snap?.cover === "string" ? snap.cover : null) ||
      aliasMeta?.cover ||
      (row.targetType === "studio" ? getStudioLogo(title) : null);
    const banner =
      activeAliasMeta?.banner ??
      row.banner ??
      (typeof snap?.banner === "string" ? snap.banner : null) ??
      aliasMeta?.banner ??
      null;
    const subtitle =
      row.targetType === "anime" && activeAliasMeta
        ? activeAliasMeta.year != null && activeAliasMeta.format
          ? `${activeAliasMeta.format} • ${activeAliasMeta.year}`
          : activeAliasMeta.year != null
            ? String(activeAliasMeta.year)
            : activeAliasMeta.format
        : row.subtitle ?? null;

    items.push({
      id: row.id,
      userId: row.userId,
      targetType: row.targetType,
      targetId: resolvedTargetId,
      position: Number(row.position),
      createdAt: row.createdAt,
      title,
      nativeTitle,
      image,
      banner,
      description: row.description ?? null,
      subtitle,
      userScore: row.userScore !== null && row.userScore !== undefined ? Number(row.userScore) : null,
    });
  }

  const grouped = createEmptyFavoritesGrouped();

  for (const item of items) {
    if (grouped[item.targetType]) {
      grouped[item.targetType].push(item);
    }
  }

  return {
    items,
    grouped,
  };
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

    const sql = await getSql();
    return executeGetPublicProfileFavorites(sql, targetUserId, viewerId, {
      targetType: data?.targetType ?? null,
    });
  });

/**
 * 4. Reordenar favoritos dentro de uma categoria.
 * Valida que todos os IDs pertencem ao usuário e à categoria sem omissões ou duplicatas,
 * e atualiza de forma atômica utilizando CTE com bloqueio do usuário ("user FOR UPDATE").
 */
export const reorderProfileFavorites = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(reorderFavoritesSchema)
  .handler(async ({ context, data }) => {
    const userId = context.userId;
    const { targetType, orderedFavoriteIds } = data;

    // 1. Rejeita IDs duplicados na lista informada antes de ir ao banco
    const uniqueIds = new Set(orderedFavoriteIds);
    if (uniqueIds.size !== orderedFavoriteIds.length) {
      throw new Error("A lista de reordenação contém IDs duplicados.");
    }

    const sql = await getSql();

    // 2. Executa bloqueio da linha do usuário (SELECT ... FOR UPDATE), validação da lista
    // e atualização sequencial das posições (de zero em diante) em uma única instrução SQL atômica.
    const atomicReorderQuery = `
      WITH user_lock AS (
        SELECT "id" FROM "user" WHERE "id" = $1 FOR UPDATE
      ),
      incoming AS (
        SELECT elem AS id, (ord - 1)::int AS new_pos
        FROM unnest($2::text[]) WITH ORDINALITY AS t(elem, ord)
      ),
      current_favs AS (
        SELECT uf."id"
        FROM "user_favorite" uf
        JOIN user_lock ul ON uf."userId" = ul."id"
        WHERE uf."targetType" = $3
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
          AND uf."userId" = ul."id"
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

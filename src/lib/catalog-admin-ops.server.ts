import { z } from "zod";
import type { Sql } from "@/lib/db";
import {
  getHikariAdminSql,
  withHikariAdminTransaction,
} from "@/lib/hikari-admin-db.server";
import { invalidateCatalogEpisodesCacheScopedAsync } from "@/lib/catalog-episodes.server";
import { invalidateHomePublicEpisodesCacheAsync } from "@/lib/home-episodes";
import {
  invalidateHomeRecentlyAddedAllScopesAsync,
  invalidateHomeRecentlyAddedCacheAsync,
} from "@/lib/home-recently-added.server";
import {
  invalidateServerCatalogCachesAsync,
  mergeCacheInvalidationReports,
  type CacheInvalidationReport,
} from "@/lib/api";
import { invalidateCatalogIndexAsync } from "@/lib/catalog-server-overlay.server";
import { invalidateSitemapCacheAsync } from "@/lib/seo";
import { stripCatalogImageVersion } from "@/lib/image-utils";
import { resolveCatalogAnimeMediaWrite } from "@/lib/types";
import {
  deleteAnimeRecentBadgesFromDb,
  invalidateAnimeRecentBadgesCache,
  saveAnimeRecentBadgesToDb,
} from "@/lib/catalog-badges";
import { invalidatePublicVisibilityCache } from "@/lib/public-visibility-server";
import { normalizeCountryOfOrigin } from "@/lib/public-visibility";
import type { RedisEvalClient } from "@/lib/redis";
import { deleteUnreferencedBlobsSafely } from "@/lib/storage/blob-cleanup.server";
import {
  findCanonicalCatalogAnime,
  findMatchingTombstoneAliases,
  getAllAliasIdsForCanonical,
  inferIsDubbedFromTitles,
  mergeEpisodeHistory,
  normalizeIdentityTitle,
  parseEpisodeHistoryArray,
  parsePositiveIntId,
  resolveReregistrationTargetId,
  rowIsDubbed,
  snapshotCatalogEpisodesMap,
  upsertAliasMapping,
  type CatalogAnimeIdentityRow,
  type EpisodeHistoryEntry,
} from "@/lib/anime-identity";

export class CatalogAnimeIdentityConflictError extends Error {
  readonly status = 409;
  readonly code: "ANIME_IDENTITY_AMBIGUOUS" | "ANIME_IDENTITY_CONFLICT";
  readonly details: {
    conflictingCandidateIds: string[];
    conflictingFields?: string[];
  };

  constructor(
    code: "ANIME_IDENTITY_AMBIGUOUS" | "ANIME_IDENTITY_CONFLICT",
    message: string,
    details: {
      conflictingCandidateIds: string[];
      conflictingFields?: string[];
    },
  ) {
    super(message);
    this.name = "CatalogAnimeIdentityConflictError";
    this.code = code;
    this.details = details;
  }
}

export function inferCatalogExternalIdentityIds(input: {
  id: string;
  anilistId?: number | null;
  malId?: number | null;
  kitsuId?: number | null;
  kitsuCatalogImport?: boolean;
}): {
  explicitAnilistId: number | null;
  explicitMalId: number | null;
  explicitKitsuId: number | null;
  inferredAnilistId: number | null;
  inferredMalId: number | null;
  inferredKitsuId: number | null;
  lockKeys: string[];
} {
  const cleanId = input.id.trim();
  const lowerId = cleanId.toLowerCase();
  const explicitAnilistId = parsePositiveIntId(input.anilistId);
  const explicitMalId = parsePositiveIntId(input.malId);
  const explicitKitsuId = parsePositiveIntId(input.kitsuId);
  const numericId = /^\d+$/.test(cleanId) ? parsePositiveIntId(cleanId) : null;

  const inferredAnilistId =
    explicitAnilistId ??
    (!input.kitsuCatalogImport &&
    !explicitMalId &&
    !explicitKitsuId &&
    numericId !== null
      ? numericId
      : null);
  const inferredMalId =
    explicitMalId ??
    (lowerId.startsWith("mal-") ? parsePositiveIntId(cleanId.slice(4)) : null);
  const inferredKitsuId =
    explicitKitsuId ??
    (lowerId.startsWith("kitsu-")
      ? parsePositiveIntId(cleanId.slice(6))
      : input.kitsuCatalogImport && numericId !== null
        ? numericId
        : null);

  const lockKeys = Array.from(
    new Set([
      `id:${cleanId}`,
      ...(inferredAnilistId ? [`anilist:${inferredAnilistId}`] : []),
      ...(inferredMalId ? [`mal:${inferredMalId}`] : []),
      ...(inferredKitsuId ? [`kitsu:${inferredKitsuId}`] : []),
    ]),
  ).sort();

  return {
    explicitAnilistId,
    explicitMalId,
    explicitKitsuId,
    inferredAnilistId,
    inferredMalId,
    inferredKitsuId,
    lockKeys,
  };
}

export const seasonItemSchema = z.object({
  number: z.number().int().min(1, "number da temporada deve ser >= 1"),
  title: z.string().max(255).optional().nullable(),
  position: z.number().int().min(0).optional().nullable(),
});

export const VALID_ADMIN_STATUSES = [
  "FINISHED",
  "RELEASING",
  "NOT_YET_RELEASED",
  "CANCELLED",
  "HIATUS",
] as const;

export const animeAdminPostSchema = z.object({
  id: z.string().trim().min(1, "id é obrigatório").max(128, "id muito longo"),
  // Marcador interno do fluxo de criação Kitsu; não habilita sincronização Neon → Turso.
  kitsuCatalogImport: z.boolean().optional(),
  title: z.string().max(255).optional().nullable(),
  titleRomaji: z.string().max(255).optional().nullable(),
  titleEnglish: z.string().max(255).optional().nullable(),
  titleNative: z.string().max(255).optional().nullable(),
  cover: z.string().max(2048).optional().nullable(),
  banner: z.string().max(2048).optional().nullable(),
  coverExplicitlyEdited: z.boolean().optional(),
  bannerExplicitlyEdited: z.boolean().optional(),
  synopsis: z.string().max(10000).optional().nullable(),
  format: z.string().max(32).optional().nullable(),
  status: z.union([
    z.enum(VALID_ADMIN_STATUSES),
    z.literal(""),
    z.null(),
  ]).optional().transform((val) => {
    if (val === undefined) return undefined;
    if (val === "" || val === null) return null;
    return val;
  }),
  episodesCount: z.number().int().min(0).optional().nullable(),
  year: z.number().int().min(1900).max(2100).optional().nullable(),
  season: z.string().max(32).optional().nullable(),
  genres: z.array(z.string().max(64)).optional().nullable(),
  trailerId: z.string().max(128).optional().nullable(),
  anilistId: z.number().int().optional().nullable(),
  malId: z.number().int().optional().nullable(),
  kitsuId: z.number().int().optional().nullable(),
  hidden: z.boolean().optional().nullable(),
  score: z.number().int().min(0).max(100).optional().nullable(),
  recentBadges: z
    .object({
      lancamento: z.boolean(),
      novo: z.boolean(),
      final: z.boolean(),
    })
    .optional()
    .nullable(),
  badgesExplicitlyEdited: z.boolean().optional(),
  countryOfOrigin: z.string().max(16).optional().nullable(),
  duplicateOfId: z.string().max(128).optional().nullable(),
  showInRecent: z.boolean().optional().nullable(),
  showInRecentExplicitlyEdited: z.boolean().optional(),
  seasons: z.array(seasonItemSchema).optional().nullable(),
});

export type AdminCatalogAnimeUpsertInput = z.infer<typeof animeAdminPostSchema>;

export function sanitizeAdminCatalogImageUrl(url?: string | null): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("blob:")) {
    throw new Error("URLs com esquema temporário 'blob:' não são permitidas.");
  }
  if (lower.startsWith("data:") && trimmed.length > 2048) {
    throw new Error("Data URLs em Base64 excedem o limite de 2048 caracteres.");
  }
  return stripCatalogImageVersion(trimmed);
}

export function collectReplacedCatalogMediaUrls(
  previous: { cover?: string | null; banner?: string | null } | null | undefined,
  next: { cover?: string | null; banner?: string | null },
): string[] {
  if (!previous) return [];
  const urls: string[] = [];
  const prevCover = typeof previous.cover === "string" ? previous.cover.trim() : "";
  const nextCover = typeof next.cover === "string" ? next.cover.trim() : "";
  if (prevCover && prevCover !== nextCover) {
    urls.push(prevCover);
  }
  const prevBanner = typeof previous.banner === "string" ? previous.banner.trim() : "";
  const nextBanner = typeof next.banner === "string" ? next.banner.trim() : "";
  if (prevBanner && prevBanner !== nextBanner) {
    urls.push(prevBanner);
  }
  return Array.from(new Set(urls));
}

export async function executeAdminUpsertCatalogAnime(
  data: AdminCatalogAnimeUpsertInput,
  options?: {
    redisOverride?: RedisEvalClient | null;
    cleanupBlobs?: typeof deleteUnreferencedBlobsSafely;
    del?: (urlOrPathname: string | string[], opts?: { token?: string }) => Promise<void>;
    token?: string;
    withTransactionOverride?: typeof withHikariAdminTransaction;
  },
): Promise<{
  animeId: string;
  reusedOriginalId: boolean;
  matchedBy: string;
  aliases: string[];
  cover: string | null;
  banner: string | null;
  updatedAt: number;
  cacheInvalidation?: CacheInvalidationReport;
}> {
  const cleanCover = sanitizeAdminCatalogImageUrl(data.cover);
  const cleanBanner = sanitizeAdminCatalogImageUrl(data.banner);

  const canonicalTitle =
    data.title?.trim() ||
    data.titleRomaji?.trim() ||
    data.titleEnglish?.trim() ||
    data.titleNative?.trim() ||
    data.id;

  const genresArray = Array.isArray(data.genres)
    ? data.genres.map((g) => g.trim()).filter(Boolean)
    : null;

  const incomingIsDubbed = Boolean(
    inferIsDubbedFromTitles({
      id: data.id,
      title: canonicalTitle,
      titleRomaji: data.titleRomaji,
      titleEnglish: data.titleEnglish,
      titleNative: data.titleNative,
      duplicateOfId: data.duplicateOfId ?? null,
    }),
  );

  const manualFields: string[] = [];
  if (data.title !== undefined && data.title !== null && data.title.trim() !== "") {
    manualFields.push("title");
  }
  if (data.synopsis !== undefined && data.synopsis !== null && data.synopsis.trim() !== "") {
    manualFields.push("synopsis");
  }
  if (data.titleRomaji !== undefined && data.titleRomaji !== null && data.titleRomaji.trim() !== "") {
    manualFields.push("titleRomaji");
  }
  if (data.titleEnglish !== undefined && data.titleEnglish !== null && data.titleEnglish.trim() !== "") {
    manualFields.push("titleEnglish");
  }
  if (data.titleNative !== undefined && data.titleNative !== null && data.titleNative.trim() !== "") {
    manualFields.push("titleNative");
  }
  if (data.coverExplicitlyEdited) {
    manualFields.push("cover");
  }
  if (data.bannerExplicitlyEdited) {
    manualFields.push("banner");
  }

  const runTransaction = options?.withTransactionOverride ?? withHikariAdminTransaction;
  const txResult = await runTransaction(async (tx) => {
    // Serializar gravações simultâneas da mesma identidade no próprio PostgreSQL.
    // Infere IDs externos a partir de formatos canônicos ("1535", "mal-1535", "kitsu-1376")
    // e ordena as chaves para evitar deadlocks quando mais de um ID externo coincide.
    const identityIds = inferCatalogExternalIdentityIds({
      id: data.id,
      anilistId: data.anilistId,
      malId: data.malId,
      kitsuId: data.kitsuId,
      kitsuCatalogImport: data.kitsuCatalogImport,
    });
    await tx.query(
      `SELECT pg_advisory_xact_lock(hashtextextended(identity_key, 0))
       FROM unnest($1::text[]) AS lock_keys(identity_key)
       ORDER BY identity_key;`,
      [identityIds.lockKeys],
    );

    // 1. Resolver identidade canônica / reutilização segura de ID original em recadastro
    const reregResolution = await resolveReregistrationTargetId(tx, {
      requestedId: data.id,
      id: data.id,
      anilistId: identityIds.inferredAnilistId,
      malId: identityIds.inferredMalId,
      kitsuId: identityIds.inferredKitsuId,
      kitsuCatalogImport: data.kitsuCatalogImport === true,
      title: canonicalTitle,
      titleRomaji: data.titleRomaji,
      titleEnglish: data.titleEnglish,
      titleNative: data.titleNative,
      format: data.format,
      year: data.year,
      isDubbed: incomingIsDubbed,
      duplicateOfId: data.duplicateOfId ?? null,
    }, { includeUserSnapshotFallback: false });

    if (reregResolution.ambiguous) {
      throw new CatalogAnimeIdentityConflictError(
        "ANIME_IDENTITY_AMBIGUOUS",
        "Identidade do anime ambígua ou conflitante no catálogo; operação bloqueada para evitar duplicação.",
        {
          conflictingCandidateIds: reregResolution.conflictingCandidateIds ?? [],
        },
      );
    }

    const rawTargetId = reregResolution.targetId || data.id;
    const isVolatileTarget =
      !rawTargetId ||
      rawTargetId.trim().toLowerCase() === "new" ||
      rawTargetId.trim().toLowerCase().startsWith("temp-");
    const targetId = isVolatileTarget
      ? `local-${crypto.randomUUID()}`
      : rawTargetId.trim();

    // Buscar linhas existentes (ativas OU arquivadas) para targetId, data.id ou IDs externos
    const existingRows = await tx.query<CatalogAnimeIdentityRow>(
      `SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative",
              "anilistId", "malId", "kitsuId", "format", "year",
              "cover", "banner", "synopsis", "status", "episodesCount", "season",
              "hidden", "archived_at", "episode_history", "duplicate_of_id"
       FROM "catalog_anime"
       WHERE "id" = $1
          OR "id" = $5
          OR ($2::int IS NOT NULL AND "anilistId" = $2)
          OR ($3::int IS NOT NULL AND "malId" = $3)
          OR ($4::int IS NOT NULL AND "kitsuId" = $4);`,
      [
        targetId,
        identityIds.inferredAnilistId,
        identityIds.inferredMalId,
        identityIds.inferredKitsuId,
        data.id,
      ],
    );

    const activeRows = existingRows.filter((r) => !r.archived_at);

    // Proteger unicidade entre registros ATIVOS diferentes:
    // - Só remove IDs externos quando há coexistência legítima Sub vs Dub (incomingIsDubbed !== rowIsDubbed).
    // - Quando o mesmo bucket de dublagem já possui outro registro ativo com o mesmo ID externo,
    //   bloqueia com 409 em vez de zerar os IDs externos e criar/manter um duplicado com NULL.
    let resolvedAnilistId = identityIds.explicitAnilistId;
    let resolvedMalId = identityIds.explicitMalId;
    let resolvedKitsuId = identityIds.explicitKitsuId;
    const sameBucketConflictIds = new Set<string>();
    const sameBucketConflictFields = new Set<string>();

    for (const r of activeRows) {
      if (r.id === targetId) continue;
      const sameDubBucket = rowIsDubbed(r) === incomingIsDubbed;

      const anilistCollision =
        identityIds.inferredAnilistId !== null &&
        r.anilistId === identityIds.inferredAnilistId;
      const malCollision =
        identityIds.inferredMalId !== null &&
        r.malId === identityIds.inferredMalId;
      const kitsuCollision =
        identityIds.inferredKitsuId !== null &&
        r.kitsuId === identityIds.inferredKitsuId;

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
        "Já existe outro registro ativo deste anime com o mesmo identificador externo; salvamento bloqueado para evitar duplicação.",
        {
          conflictingCandidateIds: Array.from(sameBucketConflictIds),
          conflictingFields: Array.from(sameBucketConflictFields),
        },
      );
    }

    // Liberar constraints UNIQUE em quaisquer registros ARQUIVADOS antigos que ainda
    // possam segurar os mesmos IDs externos antes de inserir/atualizar targetId.
    if (resolvedAnilistId !== null) {
      await tx.query(
        `UPDATE "catalog_anime"
         SET "anilistId" = NULL
         WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "anilistId" = $2;`,
        [targetId, resolvedAnilistId],
      );
    }
    if (resolvedMalId !== null) {
      await tx.query(
        `UPDATE "catalog_anime"
         SET "malId" = NULL
         WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "malId" = $2;`,
        [targetId, resolvedMalId],
      );
    }
    if (resolvedKitsuId !== null) {
      await tx.query(
        `UPDATE "catalog_anime"
         SET "kitsuId" = NULL
         WHERE "id" <> $1 AND "archived_at" IS NOT NULL AND "kitsuId" = $2;`,
        [targetId, resolvedKitsuId],
      );
    }

    const previousRow = existingRows.find((r) => r.id === targetId) ?? null;
    const targetExists = previousRow !== null;

    const isExistingRowCompatibleArchived = (row: CatalogAnimeIdentityRow): boolean => {
      if (!row.archived_at || row.id === targetId) return false;
      if (rowIsDubbed(row) !== incomingIsDubbed) return false;
      const anilistConflict =
        resolvedAnilistId !== null && row.anilistId !== null && row.anilistId !== resolvedAnilistId;
      const malConflict =
        resolvedMalId !== null && row.malId !== null && row.malId !== resolvedMalId;
      const kitsuConflict =
        resolvedKitsuId !== null && row.kitsuId !== null && row.kitsuId !== resolvedKitsuId;
      return !anilistConflict && !malConflict && !kitsuConflict;
    };

    // Descobrir tombstones históricos mantidos no banco do catálogo.
    const matchingTombstones = reregResolution.ambiguous
      ? []
      : await findMatchingTombstoneAliases(tx, {
          id: data.id,
          anilistId: resolvedAnilistId,
          malId: resolvedMalId,
          kitsuId: resolvedKitsuId,
          title: canonicalTitle,
          titleRomaji: data.titleRomaji,
          titleEnglish: data.titleEnglish,
          titleNative: data.titleNative,
          format: data.format,
          year: data.year,
          isDubbed: incomingIsDubbed,
          duplicateOfId: data.duplicateOfId ?? null,
        });

    let mergedEpisodeHistory: EpisodeHistoryEntry[] = mergeEpisodeHistory(
      parseEpisodeHistoryArray(previousRow?.episode_history),
      reregResolution.mergedEpisodeHistory,
    );
    for (const tomb of matchingTombstones) {
      mergedEpisodeHistory = mergeEpisodeHistory(
        mergedEpisodeHistory,
        parseEpisodeHistoryArray(tomb.episode_history),
      );
    }
    if (!reregResolution.ambiguous) {
      for (const row of existingRows) {
        if (isExistingRowCompatibleArchived(row)) {
          mergedEpisodeHistory = mergeEpisodeHistory(
            mergedEpisodeHistory,
            parseEpisodeHistoryArray(row.episode_history),
          );
        }
      }
    }

    const mediaWrite = resolveCatalogAnimeMediaWrite({
      cover: data.cover,
      banner: data.banner,
      coverExplicitlyEdited: data.coverExplicitlyEdited,
      bannerExplicitlyEdited: data.bannerExplicitlyEdited,
      targetExists,
      cleanCover,
      cleanBanner,
    });
    const hiddenProvided = data.hidden !== undefined && data.hidden !== null;
    const scoreProvided = data.score !== undefined && data.score !== null;

    const normTitle = normalizeIdentityTitle(canonicalTitle);
    const searchBlob = [
      canonicalTitle,
      data.titleRomaji?.trim() ?? "",
      data.titleEnglish?.trim() ?? "",
      data.titleNative?.trim() ?? "",
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    const normalizedCountryOfOrigin = normalizeCountryOfOrigin(
      data.countryOfOrigin,
    );
    const cleanDuplicateOfId =
      typeof data.duplicateOfId === "string" && data.duplicateOfId.trim()
        ? data.duplicateOfId.trim()
        : null;

    let hasCountryOfOriginCol: boolean;
    let hasDuplicateOfIdCol: boolean;
    let hasShowInRecentCol: boolean;
    try {
      const colCheck = await tx.query<{ column_name: string }>(
        `SELECT "column_name"
         FROM "information_schema"."columns"
         WHERE "table_name" = 'catalog_anime'
           AND "column_name" IN ('country_of_origin', 'duplicate_of_id', 'show_in_recent');`,
      );
      if (colCheck.length > 0) {
        const presentCols = new Set(colCheck.map((r) => r.column_name));
        hasCountryOfOriginCol = presentCols.has("country_of_origin");
        hasDuplicateOfIdCol = presentCols.has("duplicate_of_id");
        hasShowInRecentCol = presentCols.has("show_in_recent");
      } else {
        hasCountryOfOriginCol = false;
        hasDuplicateOfIdCol = false;
        hasShowInRecentCol = false;
      }
    } catch {
      hasCountryOfOriginCol = false;
      hasDuplicateOfIdCol = false;
      hasShowInRecentCol = false;
    }

    const visibilityInsertCols: string[] = [];
    const visibilityInsertVals: string[] = [];
    const visibilityUpdates: string[] = [];
    const upsertParams: unknown[] = [
      targetId,
      canonicalTitle,
      resolvedAnilistId,
      resolvedMalId,
      resolvedKitsuId,
      data.titleRomaji?.trim() ?? null,
      data.titleEnglish?.trim() ?? null,
      data.titleNative?.trim() ?? null,
      mediaWrite.insertCover,
      mediaWrite.insertBanner,
      data.synopsis?.trim() ?? null,
      data.format?.trim() ?? null,
      data.status?.trim() ?? null,
      data.episodesCount ?? null,
      data.year ?? null,
      data.season?.trim() ?? null,
      genresArray,
      data.trailerId?.trim() ?? null,
      mediaWrite.shouldWriteCover,
      mediaWrite.shouldWriteBanner,
      data.hidden ?? false,
      data.score ?? null,
      hiddenProvided,
      scoreProvided,
      manualFields,
      normTitle,
      searchBlob,
      JSON.stringify(mergedEpisodeHistory),
    ];

    if (hasCountryOfOriginCol) {
      upsertParams.push(normalizedCountryOfOrigin);
      visibilityInsertCols.push(`"country_of_origin"`);
      visibilityInsertVals.push(`$${upsertParams.length}`);
      visibilityUpdates.push(
        `"country_of_origin" = COALESCE(NULLIF(EXCLUDED."country_of_origin", ''), "catalog_anime"."country_of_origin")`,
      );
    }
    if (hasDuplicateOfIdCol) {
      upsertParams.push(cleanDuplicateOfId);
      visibilityInsertCols.push(`"duplicate_of_id"`);
      visibilityInsertVals.push(`$${upsertParams.length}`);
      visibilityUpdates.push(
        `"duplicate_of_id" = COALESCE(NULLIF(EXCLUDED."duplicate_of_id", ''), "catalog_anime"."duplicate_of_id")`,
      );
    }
    if (hasShowInRecentCol) {
      const showInRecentProvided =
        data.showInRecentExplicitlyEdited === true &&
        typeof data.showInRecent === "boolean";
      const showInRecentInsertValue = showInRecentProvided
        ? data.showInRecent
        : false;
      upsertParams.push(showInRecentInsertValue);
      const showInRecentValParam = upsertParams.length;
      upsertParams.push(showInRecentProvided);
      const showInRecentProvidedParam = upsertParams.length;
      visibilityInsertCols.push(`"show_in_recent"`);
      visibilityInsertVals.push(`$${showInRecentValParam}`);
      visibilityUpdates.push(
        `"show_in_recent" = CASE WHEN $${showInRecentProvidedParam}::boolean THEN EXCLUDED."show_in_recent" ELSE "catalog_anime"."show_in_recent" END`,
      );
    }

    const visInsertColsSql =
      visibilityInsertCols.length > 0
        ? `, ${visibilityInsertCols.join(", ")}`
        : "";
    const visInsertValsSql =
      visibilityInsertVals.length > 0
        ? `, ${visibilityInsertVals.join(", ")}`
        : "";
    const visUpdatesSql =
      visibilityUpdates.length > 0
        ? `,\n         ${visibilityUpdates.join(",\n         ")}`
        : "";

    // 2. Upsert do anime ativo (sempre limpando archived_at = NULL)
    const result = await tx.query<{
      id: string;
      cover: string | null;
      banner: string | null;
      anilistId: number | null;
      malId: number | null;
      kitsuId: number | null;
      title: string;
      titleRomaji: string | null;
      titleEnglish: string | null;
      titleNative: string | null;
      format: string | null;
      status: string | null;
      episodesCount: number | null;
      year: number | null;
      updatedAt: string | Date;
    }>(
      `INSERT INTO "catalog_anime" (
         "id", "title", "anilistId", "malId", "kitsuId",
         "titleRomaji", "titleEnglish", "titleNative",
         "cover", "banner", "synopsis", "format", "status",
         "episodesCount", "year", "season", "genres", "trailerId",
         "hidden", "score", "manual_fields",
         "title_norm", "search_blob", "archived_at", "episode_history"${visInsertColsSql},
         "createdAt", "updatedAt"
       )
       VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8,
         $9, $10, $11, $12, $13,
         $14, $15, $16,
         COALESCE($17::text[], '{}'::text[]),
         $18,
         $21, $22,
         COALESCE($25::text[], '{}'::text[]),
         $26, $27, NULL, $28::jsonb${visInsertValsSql},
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
         "cover" = CASE
           WHEN $19::boolean THEN EXCLUDED."cover"
           ELSE "catalog_anime"."cover"
         END,
         "banner" = CASE
           WHEN $20::boolean THEN EXCLUDED."banner"
           ELSE "catalog_anime"."banner"
         END,
         "synopsis" = COALESCE(EXCLUDED."synopsis", "catalog_anime"."synopsis"),
         "format" = COALESCE(EXCLUDED."format", "catalog_anime"."format"),
         "status" = COALESCE(EXCLUDED."status", "catalog_anime"."status"),
         "episodesCount" = COALESCE(EXCLUDED."episodesCount", "catalog_anime"."episodesCount"),
         "year" = COALESCE(EXCLUDED."year", "catalog_anime"."year"),
         "season" = COALESCE(EXCLUDED."season", "catalog_anime"."season"),
         "genres" = CASE
           WHEN $17::text[] IS NOT NULL THEN EXCLUDED."genres"
           ELSE "catalog_anime"."genres"
         END,
         "trailerId" = CASE
           WHEN $18::text IS NOT NULL THEN EXCLUDED."trailerId"
           ELSE "catalog_anime"."trailerId"
         END,
         "hidden" = CASE
           WHEN $23::boolean THEN EXCLUDED."hidden"
           ELSE false
         END,
         "score" = CASE
           WHEN $24::boolean THEN EXCLUDED."score"
           ELSE "catalog_anime"."score"
         END,
         "manual_fields" = array(
           SELECT DISTINCT u
           FROM unnest(
             array_cat(
               COALESCE("catalog_anime"."manual_fields", '{}'::text[]),
               COALESCE($25::text[], '{}'::text[])
             )
           ) AS u
         ),
         "title_norm" = COALESCE(NULLIF(EXCLUDED."title_norm", ''), "catalog_anime"."title_norm"),
         "search_blob" = COALESCE(NULLIF(EXCLUDED."search_blob", ''), "catalog_anime"."search_blob"),
         "archived_at" = NULL,
         "episode_history" = EXCLUDED."episode_history"${visUpdatesSql},
         "updatedAt" = CURRENT_TIMESTAMP
       RETURNING "id", "cover", "banner", "anilistId", "malId", "kitsuId",
                 "title", "titleRomaji", "titleEnglish", "titleNative",
                 "format", "status", "episodesCount", "year", "updatedAt";`,
      upsertParams,
    );

    const savedRow = result[0];
    const canonicalSavedId = savedRow?.id || targetId;

    // 3. Upsert das temporadas quando fornecidas
    if (Array.isArray(data.seasons) && data.seasons.length > 0) {
      for (let i = 0; i < data.seasons.length; i++) {
        const s = data.seasons[i];
        const seasonNum = s.number;
        const seasonTitle = s.title?.trim() || `Temporada ${seasonNum}`;
        const seasonPos = s.position ?? i;

        await tx.query(
          `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
           VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
           ON CONFLICT ("animeId", "number") DO UPDATE
           SET
             "title" = COALESCE(EXCLUDED."title", "catalog_season"."title"),
             "position" = EXCLUDED."position";`,
          [canonicalSavedId, seasonNum, seasonTitle, seasonPos],
        );
      }
    }

    // 4. Vincular oldIds -> canonicalSavedId em catalog_anime_id_alias e achatar cadeias anteriores
    await tx.query(
      `DELETE FROM "catalog_anime_id_alias" WHERE "old_id" = $1;`,
      [canonicalSavedId],
    );

    const oldIdsSet = new Set<string>();
    const existingDataIdRow = existingRows.find((r) => r.id === data.id);
    const dataIdIsConflictingExistingRow = Boolean(
      existingDataIdRow &&
        existingDataIdRow.id !== canonicalSavedId &&
        (!existingDataIdRow.archived_at || !isExistingRowCompatibleArchived(existingDataIdRow)),
    );
    if (
      data.id &&
      data.id.toLowerCase() !== "new" &&
      data.id !== canonicalSavedId &&
      !reregResolution.ambiguous &&
      !dataIdIsConflictingExistingRow
    ) {
      oldIdsSet.add(data.id);
    }
    for (const srcId of reregResolution.sourceOldIds) {
      if (srcId && srcId.toLowerCase() !== "new" && srcId !== canonicalSavedId) {
        oldIdsSet.add(srcId);
      }
    }
    for (const tomb of matchingTombstones) {
      if (tomb.old_id !== canonicalSavedId) oldIdsSet.add(tomb.old_id);
    }
    if (!reregResolution.ambiguous) {
      for (const row of existingRows) {
        if (row.id !== canonicalSavedId && isExistingRowCompatibleArchived(row)) {
          oldIdsSet.add(row.id);
        }
      }
    }
    const existingPointingAliases = await getAllAliasIdsForCanonical(
      tx,
      canonicalSavedId,
    );
    for (const a of existingPointingAliases) {
      if (a !== canonicalSavedId) oldIdsSet.add(a);
    }

    const oldIdsList = Array.from(oldIdsSet);

    for (const oldId of oldIdsList) {
      await upsertAliasMapping(tx, {
        oldId,
        currentId: canonicalSavedId,
        anilistId: savedRow?.anilistId ?? resolvedAnilistId,
        malId: savedRow?.malId ?? resolvedMalId,
        kitsuId: savedRow?.kitsuId ?? resolvedKitsuId,
        titleNorm: normTitle || null,
        format: savedRow?.format ?? data.format ?? null,
        year: savedRow?.year ?? data.year ?? null,
        isDubbed: incomingIsDubbed,
        episodeHistory: mergedEpisodeHistory,
        archivedAt: null,
      });
    }

    const shouldUpdateBadges =
      data.badgesExplicitlyEdited === true && data.recentBadges !== undefined;
    if (shouldUpdateBadges) {
      if (data.recentBadges === null) {
        await deleteAnimeRecentBadgesFromDb(canonicalSavedId, {
          sqlOverride: tx,
          skipCacheInvalidation: true,
        });
        for (const oldId of oldIdsList) {
          await deleteAnimeRecentBadgesFromDb(oldId, {
            sqlOverride: tx,
            skipCacheInvalidation: true,
          });
        }
      } else {
        const previousAliasId = oldIdsList[0] ?? null;
        await saveAnimeRecentBadgesToDb(
          {
            animeId: canonicalSavedId,
            anilistId: savedRow?.anilistId ?? resolvedAnilistId ?? null,
            malId: savedRow?.malId ?? resolvedMalId ?? null,
            kitsuId: savedRow?.kitsuId ?? resolvedKitsuId ?? null,
            badges: data.recentBadges,
            previousAliasId,
          },
          {
            sqlOverride: tx,
            skipCacheInvalidation: true,
          },
        );
        for (const oldId of oldIdsList) {
          if (oldId !== previousAliasId && oldId !== canonicalSavedId) {
            await deleteAnimeRecentBadgesFromDb(oldId, {
              sqlOverride: tx,
              skipCacheInvalidation: true,
            });
          }
        }
      }
    }

    // Favorites, tracking, and custom-list items remain CORE-owned; PROFILE stores
    // profile metadata only. Do not reconcile user references in this ADMIN transaction.
    const allKnownAliases = await getAllAliasIdsForCanonical(tx, canonicalSavedId);

    return {
      canonicalSavedId,
      reusedOriginalId: reregResolution.reusedOriginalId,
      matchedBy: reregResolution.matchedBy,
      savedRow,
      previousRow,
      allKnownAliases,
      oldIdsList,
      badgesUpdated: shouldUpdateBadges,
    };
  });

  const {
    canonicalSavedId,
    reusedOriginalId,
    matchedBy,
    savedRow,
    previousRow,
    allKnownAliases,
    oldIdsList,
    badgesUpdated,
  } = txResult;

  if (badgesUpdated) {
    invalidateAnimeRecentBadgesCache();
  }

  const invalidationExtraIds: Array<string | number | null | undefined> = [
    data.id !== canonicalSavedId ? data.id : null,
    ...oldIdsList,
    ...allKnownAliases,
    previousRow?.id,
    previousRow?.anilistId,
    previousRow?.anilistId ? `anilist-${previousRow.anilistId}` : null,
    previousRow?.malId ? `mal-${previousRow.malId}` : null,
    previousRow?.kitsuId ? `kitsu-${previousRow.kitsuId}` : null,
    savedRow?.anilistId,
    savedRow?.anilistId ? `anilist-${savedRow.anilistId}` : null,
    savedRow?.malId ? `mal-${savedRow.malId}` : null,
    savedRow?.kitsuId ? `kitsu-${savedRow.kitsuId}` : null,
    data.anilistId,
    data.anilistId ? `anilist-${data.anilistId}` : null,
    data.malId ? `mal-${data.malId}` : null,
    data.kitsuId ? `kitsu-${data.kitsuId}` : null,
  ];

  const epRes = await invalidateCatalogEpisodesCacheScopedAsync({
    animeIds: [
      canonicalSavedId,
      data.id !== canonicalSavedId ? data.id : undefined,
      ...invalidationExtraIds.map((v) =>
        typeof v === "number" ? String(v) : v ?? undefined,
      ),
    ],
    sourceScope: "neon",
    redisOverride: options?.redisOverride,
  });
  const homeEpRes = await invalidateHomePublicEpisodesCacheAsync({
    skipHeroAndTrending: true,
    redisOverride: options?.redisOverride,
    sourceScope: "neon",
  });
  const recentRes = await invalidateHomeRecentlyAddedAllScopesAsync(
    options?.redisOverride,
  );

  invalidatePublicVisibilityCache({ sourceScope: "neon" });
  const sitemapRes = await invalidateSitemapCacheAsync(
    options?.redisOverride,
    "neon",
  );

  const baseInvalidation = await invalidateServerCatalogCachesAsync(
    canonicalSavedId,
    {
      anilistId: savedRow?.anilistId ?? data.anilistId,
      malId: savedRow?.malId ?? data.malId,
      kitsuId: savedRow?.kitsuId ?? data.kitsuId,
      extraIds: invalidationExtraIds,
    },
    options?.redisOverride,
    { sourceScope: "neon" },
  );
  const cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
    { domain: "catalog_episodes", result: epRes },
    { domain: "home_episodes", result: homeEpRes },
    { domain: "home_recently_added", result: recentRes },
    { domain: "sitemap", result: sitemapRes },
  ]);

  const rawUpdatedAt = savedRow?.updatedAt;
  const parsedUpdatedAt =
    rawUpdatedAt instanceof Date
      ? rawUpdatedAt.getTime()
      : typeof rawUpdatedAt === "string"
        ? Date.parse(rawUpdatedAt)
        : Date.now();
  const updatedAtMs =
    Number.isFinite(parsedUpdatedAt) && parsedUpdatedAt > 0
      ? parsedUpdatedAt
      : Date.now();

  const finalCover = savedRow?.cover ?? cleanCover;
  const finalBanner = savedRow?.banner ?? cleanBanner;
  const replacedMediaUrls = collectReplacedCatalogMediaUrls(previousRow, {
    cover: finalCover,
    banner: finalBanner,
  });
  if (replacedMediaUrls.length > 0) {
    try {
      const sql = await getHikariAdminSql();
      await (options?.cleanupBlobs ?? deleteUnreferencedBlobsSafely)(
        replacedMediaUrls,
        {
          sql: sql as Sql,
          del: options?.del,
          token: options?.token,
          reason: "catalog_anime_upsert",
        },
      );
    } catch {
      // fail-open: limpeza do Blob nunca bloqueia o upsert do catálogo
    }
  }

  return {
    animeId: canonicalSavedId,
    reusedOriginalId,
    matchedBy,
    aliases: allKnownAliases,
    cover: finalCover,
    banner: finalBanner,
    updatedAt: updatedAtMs,
    cacheInvalidation,
  };
}

export async function executeAdminArchiveCatalogAnime(
  animeId: string,
  options?: {
    redisOverride?: RedisEvalClient | null;
    withTransactionOverride?: typeof withHikariAdminTransaction;
  },
): Promise<{
  found: boolean;
  targetId: string;
  allAliases: string[];
  cacheInvalidation?: CacheInvalidationReport;
}> {
  const runTransaction = options?.withTransactionOverride ?? withHikariAdminTransaction;
  let archiveStage = "transaction:start";
  const markArchiveStage = (stage: string) => {
    archiveStage = stage;
    console.info("[catalog-admin-archive] etapa:", stage);
  };
  markArchiveStage("transaction:begin");
  const archiveResult = await runTransaction(async (tx) => {
    markArchiveStage("transaction:lookup-canonical");
    const lookup = await findCanonicalCatalogAnime(
      tx,
      { id: animeId },
      { includeUserSnapshotFallback: false },
    );
    let target = lookup.row;

    if (!target) {
      markArchiveStage("transaction:lookup-direct-id");
      const directRows = await tx.query<CatalogAnimeIdentityRow>(
        `SELECT "id", "title", "anilistId", "malId", "kitsuId",
                "titleRomaji", "titleEnglish", "titleNative",
                "cover", "banner", "synopsis", "format", "status",
                "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
                "duplicate_of_id"
         FROM "catalog_anime"
         WHERE "id" = $1
         LIMIT 1;`,
        [animeId],
      );
      target = directRows[0] ?? null;
    }

    if (!target) {
      // Uma repetição após o commit não deve transformar uma exclusão concluída
      // em 404: aliases arquivados mantêm a identidade original para recuperação.
      const archivedAliasRows = await tx.query<{
        old_id: string;
        anilist_id: number | null;
        mal_id: number | null;
        kitsu_id: number | null;
      }>(
        `SELECT "old_id", "anilist_id", "mal_id", "kitsu_id"
         FROM "catalog_anime_id_alias"
         WHERE "old_id" = $1
           AND "current_id" IS NULL
           AND "archived_at" IS NOT NULL
         LIMIT 1;`,
        [animeId],
      );
      const archivedAlias = archivedAliasRows[0];
      if (archivedAlias) {
        return {
          found: true,
          targetId: animeId,
          previousExternalIds: {
            anilistId: archivedAlias.anilist_id,
            malId: archivedAlias.mal_id,
            kitsuId: archivedAlias.kitsu_id,
          },
          allAliases: [animeId],
          alreadyArchived: true,
        };
      }
      return {
        found: false,
        targetId: animeId,
        previousExternalIds: null as {
          anilistId?: number | null;
          malId?: number | null;
          kitsuId?: number | null;
        } | null,
        allAliases: [animeId],
      };
    }

    markArchiveStage("transaction:snapshot-episodes");
    const existingEpSnapshot = await snapshotCatalogEpisodesMap(tx, target.id);
    const mergedHistory = mergeEpisodeHistory(
      parseEpisodeHistoryArray(target.episode_history),
      existingEpSnapshot,
    );
    const historyJson = JSON.stringify(mergedHistory);

    markArchiveStage("transaction:load-aliases");
    const previousAliases = await getAllAliasIdsForCanonical(tx, target.id);
    const previousExternalIds = {
      anilistId: target.anilistId,
      malId: target.malId,
      kitsuId: target.kitsuId,
    };

    const normTitle =
      normalizeIdentityTitle(
        target.title ||
          target.titleRomaji ||
          target.titleEnglish ||
          target.titleNative,
      ) || null;
    const dubbed = rowIsDubbed(target);

    markArchiveStage("transaction:write-archive-alias");
    await tx.query(
      `INSERT INTO "catalog_anime_id_alias" (
         "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
         "title_norm", "format", "year", "is_dubbed", "episode_history",
         "archived_at", "updated_at"
       )
       VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("old_id") DO UPDATE
       SET
         "current_id" = NULL,
         "anilist_id" = COALESCE(EXCLUDED."anilist_id", "catalog_anime_id_alias"."anilist_id"),
         "mal_id" = COALESCE(EXCLUDED."mal_id", "catalog_anime_id_alias"."mal_id"),
         "kitsu_id" = COALESCE(EXCLUDED."kitsu_id", "catalog_anime_id_alias"."kitsu_id"),
         "title_norm" = COALESCE(EXCLUDED."title_norm", "catalog_anime_id_alias"."title_norm"),
         "format" = COALESCE(EXCLUDED."format", "catalog_anime_id_alias"."format"),
         "year" = COALESCE(EXCLUDED."year", "catalog_anime_id_alias"."year"),
         "is_dubbed" = EXCLUDED."is_dubbed",
         "episode_history" = EXCLUDED."episode_history",
         "archived_at" = CURRENT_TIMESTAMP,
         "updated_at" = CURRENT_TIMESTAMP;`,
      [
        target.id,
        target.anilistId,
        target.malId,
        target.kitsuId,
        normTitle,
        target.format,
        target.year,
        dubbed,
        historyJson,
      ],
    );

    if (previousAliases.length > 0) {
      await tx.query(
        `UPDATE "catalog_anime_id_alias"
         SET "current_id" = NULL,
             "anilist_id" = COALESCE("anilist_id", $2),
             "mal_id" = COALESCE("mal_id", $3),
             "kitsu_id" = COALESCE("kitsu_id", $4),
             "title_norm" = COALESCE("title_norm", $5),
             "format" = COALESCE("format", $6),
             "year" = COALESCE("year", $7),
             "is_dubbed" = $8,
             "episode_history" = $9::jsonb,
             "archived_at" = CURRENT_TIMESTAMP,
             "updated_at" = CURRENT_TIMESTAMP
         WHERE "current_id" = $1 OR "old_id" = ANY($10);`,
        [
          target.id,
          target.anilistId,
          target.malId,
          target.kitsuId,
          normTitle,
          target.format,
          target.year,
          dubbed,
          historyJson,
          previousAliases,
        ],
      );
    }

    markArchiveStage("transaction:archive-catalog-row");
    await tx.query(
      `UPDATE "catalog_anime"
       SET "archived_at" = CURRENT_TIMESTAMP,
           "hidden" = true,
           "anilistId" = NULL,
           "malId" = NULL,
           "kitsuId" = NULL,
           "episode_history" = $2::jsonb,
           "updatedAt" = CURRENT_TIMESTAMP
       WHERE "id" = $1;`,
      [target.id, historyJson],
    );

    // Preservar temporadas, episódios e episode_sources durante o arquivamento lógico
    // para que IDs originais, URLs e estado published sobrevivam intactos à reativação.
    // Tabelas de calendário (catalog_airing_schedule / catalog_weekly_recurrence) não
    // pertencem ao schema isolado HIKARI ADMIN e não são manipuladas nesta transação.

    return {
      found: true,
      targetId: target.id,
      previousExternalIds,
      allAliases: Array.from(new Set([animeId, target.id, ...previousAliases])),
    };
  }).catch((error) => {
    console.error("[catalog-admin-archive] falha durante transação:", {
      stage: archiveStage,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  });

  markArchiveStage("post-commit:delete-recent-badges");
  await Promise.all(
    archiveResult.allAliases.map((aliasId) =>
      deleteAnimeRecentBadgesFromDb(aliasId),
    ),
  );

  markArchiveStage("post-commit:prepare-cache-invalidation");
  const epInvalidationIds: Array<string | undefined> = [
    ...archiveResult.allAliases,
    archiveResult.previousExternalIds?.anilistId
      ? String(archiveResult.previousExternalIds.anilistId)
      : undefined,
    archiveResult.previousExternalIds?.malId
      ? `mal-${archiveResult.previousExternalIds.malId}`
      : undefined,
    archiveResult.previousExternalIds?.kitsuId
      ? `kitsu-${archiveResult.previousExternalIds.kitsuId}`
      : undefined,
  ];
  invalidatePublicVisibilityCache({ sourceScope: "neon" });
  markArchiveStage("post-commit:invalidate-caches");
  const [epRes, homeEpRes, recentRes, sitemapRes, baseInvalidation] =
    await Promise.all([
      invalidateCatalogEpisodesCacheScopedAsync({
        animeIds: epInvalidationIds,
        sourceScope: "neon",
        redisOverride: options?.redisOverride,
      }),
      archiveResult.found
        ? invalidateHomePublicEpisodesCacheAsync({
            skipHeroAndTrending: true,
            redisOverride: options?.redisOverride,
            sourceScope: "neon",
          })
        : Promise.resolve(undefined),
      archiveResult.found
        ? invalidateHomeRecentlyAddedCacheAsync({
            redisOverride: options?.redisOverride,
            sourceScope: "neon",
          })
        : Promise.resolve(undefined),
      invalidateSitemapCacheAsync(options?.redisOverride, "neon"),
      invalidateServerCatalogCachesAsync(
        archiveResult.targetId,
        {
          anilistId: archiveResult.previousExternalIds?.anilistId,
          malId: archiveResult.previousExternalIds?.malId,
          kitsuId: archiveResult.previousExternalIds?.kitsuId,
          extraIds: archiveResult.allAliases,
        },
        options?.redisOverride,
        { sourceScope: "neon" },
      ),
      invalidateCatalogIndexAsync(options?.redisOverride, "neon"),
    ]).then(([episodes, homeEpisodes, homeRecent, sitemap, catalog]) => [
      episodes,
      homeEpisodes,
      homeRecent,
      sitemap,
      catalog,
    ] as const);
  markArchiveStage("post-commit:merge-cache-reports");
  const cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
    { domain: "catalog_episodes", result: epRes },
    { domain: "home_episodes", result: homeEpRes },
    { domain: "home_recently_added", result: recentRes },
    { domain: "sitemap", result: sitemapRes },
  ]);

  markArchiveStage("complete");
  return {
    found: archiveResult.found,
    targetId: archiveResult.targetId,
    allAliases: archiveResult.allAliases,
    cacheInvalidation,
  };
}

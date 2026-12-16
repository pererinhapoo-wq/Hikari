import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import { getSql, withTransaction } from "@/lib/db";
import {
  loadAllSettingsFromDb,
  saveSettingsWithInvalidation,
  invalidatePublicSettingsCacheAsync,
} from "@/lib/settings/settings.server";
import { invalidateCatalogEpisodesCacheAsync } from "@/lib/catalog-episodes.server";
import { invalidateHomePublicEpisodesCacheAsync } from "@/lib/home-episodes";
import { invalidateHomeRecentlyAddedCacheAsync } from "@/lib/home-recently-added.server";
import {
  invalidateServerCatalogCachesAsync,
  mergeCacheInvalidationReports,
} from "@/lib/api";
import { sanitizePlayableVideoUrl } from "@/lib/published-episodes";
import { syncCatalogEpisodeSlotsToSources } from "@/lib/sources";
import { validateHikariPlayerEpisodeId } from "@/lib/hikari-player";
import { parseAnitube22PlayerUrl } from "@/lib/anitube22";
import { SOURCE_SYNC_CONCURRENCY, runWithConcurrency } from "@/lib/concurrency";
import { resolveEpisodeAudioPatch, resolveEpisodeBadgesPatch } from "@/lib/episode-writer";
import { normalizeCountryOfOrigin } from "@/lib/public-visibility";
import { invalidatePublicVisibilityCache } from "@/lib/public-visibility-server";
import { normalizeEpisodeAudio, type EpisodeAudio } from "@/lib/types";
import {
  discoverMatchingOrphanIdsFromUserTables,
  findMatchingTombstoneAliases,
  getAllAliasIdsForCanonical,
  inferIsDubbedFromTitles,
  normalizeIdentityTitle,
  parseEpisodeHistoryArray,
  parsePositiveIntId,
  mergeEpisodeHistory,
  reconcileAnimeIdentityReferences,
  reconcileEpisodeIdentityReferences,
  resolveReregistrationTargetId,
  rowIsDubbed,
  upsertAliasMapping,
  type CatalogAnimeIdentityRow,
  type EpisodeHistoryEntry,
} from "@/lib/anime-identity";
import {
  buildMetadataRecoveryPlan,
  executeMetadataRecovery,
} from "@/lib/backup-metadata-recovery.server";
import { invalidateCatalogIndexAsync } from "@/lib/catalog-server-overlay.server";
import { isTursoCatalogSyncEnabled } from "@/lib/turso-catalog-config";

const episodeSchema = z.object({
  id: z.string().trim().min(1).max(128),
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

const seasonSchema = z.object({
  id: z.string().optional().nullable(),
  number: z.number().int().min(1),
  title: z.string().max(255).optional().nullable(),
  position: z.number().int().min(0).optional().nullable(),
  episodes: z.array(episodeSchema).default([]),
});

const animeSchema = z.object({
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
  countryOfOrigin: z.string().max(16).optional().nullable(),
  duplicateOfId: z.string().max(128).optional().nullable(),
  hidden: z.boolean().optional().nullable(),
  seasons: z.array(seasonSchema).default([]),
});

export type ValidatedBackupAnime = z.infer<typeof animeSchema>;

export interface InvalidBackupRecord {
  index: number;
  id: string;
  title: string;
  reason: string;
}

const settingsRecordSchema = z.record(z.string(), z.unknown());

type ParsedBackupEnvelope =
  | {
      ok: true;
      sourceFormat: "array" | "catalog_object" | "animes_object" | "settings_object" | "zustand_object";
      version: string;
      exportedAt: string | null;
      rawAnimes: unknown[];
      settings: Record<string, unknown> | undefined;
    }
  | {
      ok: false;
      error: string;
      issues?: z.ZodIssue[];
    };

const KNOWN_ANIME_STATUSES = new Set([
  "FINISHED",
  "RELEASING",
  "NOT_YET_RELEASED",
  "CANCELLED",
  "HIATUS",
]);

function normalizeAnimeStatus(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  return KNOWN_ANIME_STATUSES.has(upper) ? upper : trimmed;
}

function normalizeIncomingAnimeRecord(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }

  const item = raw as Record<string, unknown>;
  const titleObj =
    item.title && typeof item.title === "object" && !Array.isArray(item.title)
      ? (item.title as Record<string, unknown>)
      : item.titles && typeof item.titles === "object" && !Array.isArray(item.titles)
        ? (item.titles as Record<string, unknown>)
        : null;
  const plainTitle = typeof item.title === "string" ? item.title : undefined;

  const coverImageObj =
    item.coverImage && typeof item.coverImage === "object" && !Array.isArray(item.coverImage)
      ? (item.coverImage as Record<string, unknown>)
      : null;

  const startDateObj =
    item.startDate && typeof item.startDate === "object" && !Array.isArray(item.startDate)
      ? (item.startDate as Record<string, unknown>)
      : null;

  const normalizedId =
    typeof item.id === "number" && Number.isSafeInteger(item.id) && item.id > 0
      ? String(item.id)
      : item.id;

  const looksLikeAniListShape = Boolean(
    titleObj || coverImageObj || startDateObj || item.idMal !== undefined || item.averageScore !== undefined,
  );

  const inferredAniListFromNumericId =
    item.anilistId === undefined &&
    typeof item.id === "number" &&
    Number.isSafeInteger(item.id) &&
    item.id > 0 &&
    looksLikeAniListShape
      ? item.id
      : undefined;

  const normalized: Record<string, unknown> = {
    id: normalizedId,
    titleRomaji:
      item.titleRomaji !== undefined
        ? item.titleRomaji
        : titleObj?.romaji !== undefined
          ? titleObj.romaji
          : plainTitle !== undefined && item.titleEnglish === undefined && item.titleNative === undefined
            ? plainTitle
            : undefined,
    titleEnglish: item.titleEnglish !== undefined ? item.titleEnglish : titleObj?.english,
    titleNative: item.titleNative !== undefined ? item.titleNative : titleObj?.native,
    cover:
      item.cover !== undefined
        ? item.cover
        : coverImageObj
          ? (coverImageObj.extraLarge ?? coverImageObj.large ?? coverImageObj.medium ?? null)
          : undefined,
    banner: item.banner !== undefined ? item.banner : item.bannerImage,
    synopsis: item.synopsis !== undefined ? item.synopsis : item.description,
    score: item.score !== undefined ? item.score : item.averageScore,
    genres: item.genres === undefined || item.genres === null ? [] : item.genres,
    format: item.format,
    status: normalizeAnimeStatus(item.status),
    episodesCount: item.episodesCount !== undefined ? item.episodesCount : item.episodes,
    season: item.season,
    year:
      item.year !== undefined
        ? item.year
        : item.seasonYear !== undefined
          ? item.seasonYear
          : startDateObj?.year,
    trailerId: item.trailerId,
    anilistId: item.anilistId !== undefined ? item.anilistId : inferredAniListFromNumericId,
    malId: item.malId !== undefined ? item.malId : item.idMal,
    kitsuId: item.kitsuId,
    countryOfOrigin: item.countryOfOrigin !== undefined ? item.countryOfOrigin : item.country_of_origin,
    duplicateOfId: item.duplicateOfId !== undefined ? item.duplicateOfId : item.duplicate_of_id,
    hidden: item.hidden,
    seasons: item.seasons === undefined || item.seasons === null ? [] : item.seasons,
  };

  return normalized;
}

function extractInvalidRecordSummary(
  raw: unknown,
  index: number,
  issues: z.ZodIssue[],
): InvalidBackupRecord {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  const rawId = obj?.id;
  const id =
    typeof rawId === "string" && rawId.trim()
      ? rawId.trim()
      : typeof rawId === "number" && Number.isFinite(rawId)
        ? String(rawId)
        : `#${index + 1}`;

  const titleObj =
    obj?.title && typeof obj.title === "object" && !Array.isArray(obj.title)
      ? (obj.title as Record<string, unknown>)
      : obj?.titles && typeof obj.titles === "object" && !Array.isArray(obj.titles)
        ? (obj.titles as Record<string, unknown>)
        : null;

  const candidates = [
    obj?.titleRomaji,
    obj?.titleEnglish,
    obj?.titleNative,
    typeof obj?.title === "string" ? obj.title : undefined,
    titleObj?.romaji,
    titleObj?.english,
    titleObj?.native,
  ];
  const foundTitle = candidates.find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  const title = foundTitle ? foundTitle.trim() : `Registro #${index + 1}`;
  const reason =
    issues
      .slice(0, 3)
      .map((iss) => {
        const pathStr = iss.path.length > 0 ? `${iss.path.join(".")}: ` : "";
        return `${pathStr}${iss.message}`;
      })
      .join(" | ") || "Estrutura de registro inválida.";

  return { index, id, title, reason };
}

function parseBackupEnvelope(rawContent: unknown): ParsedBackupEnvelope {
  if (!rawContent || typeof rawContent !== "object") {
    return {
      ok: false,
      error: "Nenhum conteúdo JSON válido recebido para validação.",
    };
  }

  if (Array.isArray(rawContent)) {
    return {
      ok: true,
      sourceFormat: "array",
      version: "2.0",
      exportedAt: null,
      rawAnimes: rawContent,
      settings: undefined,
    };
  }

  const obj = rawContent as Record<string, unknown>;

  if (obj.version !== undefined && typeof obj.version !== "string") {
    return { ok: false, error: "Campo 'version' inválido." };
  }
  if (obj.exportedAt !== undefined && obj.exportedAt !== null && typeof obj.exportedAt !== "string") {
    return { ok: false, error: "Campo 'exportedAt' inválido." };
  }

  let parsedSettings: Record<string, unknown> | undefined;
  if (obj.settings !== undefined) {
    const settingsRes = settingsRecordSchema.safeParse(obj.settings);
    if (!settingsRes.success) {
      return {
        ok: false,
        error: "Estrutura de 'settings' inválida.",
        issues: settingsRes.error.issues,
      };
    }
    parsedSettings = settingsRes.data;
  }

  const version = typeof obj.version === "string" && obj.version.trim() ? obj.version.trim() : "1.0";
  const exportedAt = typeof obj.exportedAt === "string" ? obj.exportedAt : null;

  if (obj.catalog !== undefined) {
    if (!Array.isArray(obj.catalog)) {
      return { ok: false, error: "Campo 'catalog' deve ser um array de animes." };
    }
    return {
      ok: true,
      sourceFormat: "catalog_object",
      version,
      exportedAt,
      rawAnimes: obj.catalog,
      settings: parsedSettings,
    };
  }

  if (obj.animes !== undefined) {
    if (!Array.isArray(obj.animes)) {
      return { ok: false, error: "Campo 'animes' deve ser um array de animes." };
    }
    return {
      ok: true,
      sourceFormat: "animes_object",
      version,
      exportedAt,
      rawAnimes: obj.animes,
      settings: parsedSettings,
    };
  }

  if (obj.state && typeof obj.state === "object" && !Array.isArray(obj.state)) {
    const stateObj = obj.state as Record<string, unknown>;
    if (stateObj.animes !== undefined) {
      if (!Array.isArray(stateObj.animes)) {
        return { ok: false, error: "Campo 'state.animes' deve ser um array de animes." };
      }
      return {
        ok: true,
        sourceFormat: "zustand_object",
        version,
        exportedAt,
        rawAnimes: stateObj.animes,
        settings: parsedSettings,
      };
    }
  }

  if (parsedSettings !== undefined) {
    return {
      ok: true,
      sourceFormat: "settings_object",
      version,
      exportedAt,
      rawAnimes: [],
      settings: parsedSettings,
    };
  }

  return {
    ok: false,
    error: "Estrutura do arquivo inválida: esperado um array de animes ou objeto de backup ('catalog', 'animes' ou 'settings').",
  };
}

function validateBackupRecords(rawAnimes: unknown[]): {
  validAnimes: ValidatedBackupAnime[];
  invalidRecords: InvalidBackupRecord[];
} {
  const validAnimes: ValidatedBackupAnime[] = [];
  const invalidRecords: InvalidBackupRecord[] = [];

  for (let i = 0; i < rawAnimes.length; i++) {
    const rawItem = rawAnimes[i];
    const normalized = normalizeIncomingAnimeRecord(rawItem);
    const parsed = animeSchema.safeParse(normalized);
    if (!parsed.success) {
      invalidRecords.push(extractInvalidRecordSummary(rawItem, i, parsed.error.issues));
      continue;
    }
    validAnimes.push(parsed.data);
  }

  return { validAnimes, invalidRecords };
}

export async function handleGetBackup({ request }: { request: Request }): Promise<Response> {
  try {
    assertSameSiteRequest();
    const adminId = await requireAdminUser(request);

          const url = new URL(request.url);
          const type = (url.searchParams.get("type") || "full").trim().toLowerCase();
          const sql = await getSql();

          const now = new Date().toISOString().split("T")[0];

          // 1. Exportação de Configurações
          if (type === "settings") {
            const settings = await loadAllSettingsFromDb();
            const payload = {
              version: "2.0",
              type: "settings",
              exportedAt: new Date().toISOString(),
              adminId,
              settings,
            };

            return new Response(JSON.stringify(payload, null, 2), {
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Disposition": `attachment; filename="hikari-settings-backup-${now}.json"`,
              },
            });
          }

          // 2. Consulta do Catálogo Completo (Animes + Temporadas + Episódios)
          const animes = await sql.query<{
            id: string;
            title: string;
            titleEnglish: string | null;
            titleNative: string | null;
            cover: string | null;
            banner: string | null;
            synopsis: string | null;
            score: number | null;
            genres: string[] | null;
            format: string | null;
            status: string | null;
            episodesCount: number | null;
            season: string | null;
            year: number | null;
            trailerId: string | null;
            hidden: boolean | null;
          }>(`
            SELECT
              "id", "title", "titleEnglish", "titleNative",
              "cover", "banner", "synopsis", "score",
              "genres", "format", "status", "episodesCount",
              "season", "year", "trailerId", "hidden"
            FROM "catalog_anime"
            WHERE "archived_at" IS NULL
            ORDER BY "title" ASC;
          `);

          const seasons = await sql.query<{
            animeId: string;
            number: number;
            title: string | null;
            position: number;
          }>(`
            SELECT s."animeId", s."number", s."title", s."position"
            FROM "catalog_season" s
            INNER JOIN "catalog_anime" a ON a."id" = s."animeId"
            WHERE a."archived_at" IS NULL
            ORDER BY s."animeId" ASC, s."number" ASC;
          `);

          const episodes = await sql.query<{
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
            badgeLancamento: boolean;
            badgeNovo: boolean;
            badgeFinal: boolean;
            published: boolean | null;
          }>(`
            SELECT
              e."id", e."animeId", e."seasonNumber", e."number",
              e."title", e."thumbnail", e."duration", e."synopsis",
              e."videoUrl", e."videoUrl2", e."videoUrl3", e."videoUrl4", e."videoUrl5",
              e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
              e."audio",
              COALESCE(e."badge_lancamento", false) AS "badgeLancamento",
              COALESCE(e."badge_novo", false) AS "badgeNovo",
              COALESCE(e."badge_final", false) AS "badgeFinal",
              e."published"
            FROM "catalog_episode" e
            INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
            WHERE a."archived_at" IS NULL
            ORDER BY e."animeId" ASC, e."seasonNumber" ASC, e."number" ASC;
          `);

          // Agrupamento hierárquico
          const episodesBySeason = new Map<string, typeof episodes>();
          for (const ep of episodes) {
            const key = `${ep.animeId}_${ep.seasonNumber}`;
            const list = episodesBySeason.get(key) || [];
            list.push(ep);
            episodesBySeason.set(key, list);
          }

          const seasonsByAnime = new Map<string, any[]>();
          for (const s of seasons) {
            const epList = episodesBySeason.get(`${s.animeId}_${s.number}`) || [];
            const list = seasonsByAnime.get(s.animeId) || [];
            list.push({
              number: s.number,
              title: s.title,
              position: s.position,
              episodes: epList.map((e) => ({
                id: e.id,
                number: e.number,
                title: e.title,
                thumbnail: e.thumbnail,
                duration: e.duration,
                synopsis: e.synopsis,
                videoUrl: sanitizePlayableVideoUrl(e.videoUrl),
                videoUrl2: sanitizePlayableVideoUrl(e.videoUrl2),
                videoUrl3: sanitizePlayableVideoUrl(e.videoUrl3),
                videoUrl4: sanitizePlayableVideoUrl(e.videoUrl4),
                videoUrl5: sanitizePlayableVideoUrl(e.videoUrl5),
                hikariPlayerEpisodeId: e.hikariPlayerEpisodeId ?? null,
                audio: normalizeEpisodeAudio(e.audio),
                recentBadges: {
                  lancamento: Boolean(e.badgeLancamento),
                  novo: Boolean(e.badgeNovo),
                  final: Boolean(e.badgeFinal),
                },
                published: Boolean(e.published),
              })),
            });
            seasonsByAnime.set(s.animeId, list);
          }

          const catalogTree = animes.map((a) => {
            const aSeasons = seasonsByAnime.get(a.id) || [];
            return {
              id: a.id,
              titleRomaji: a.title,
              titleEnglish: a.titleEnglish,
              titleNative: a.titleNative,
              cover: a.cover,
              banner: a.banner,
              synopsis: a.synopsis,
              score: a.score,
              genres: a.genres || [],
              format: a.format,
              status: a.status,
              episodesCount: a.episodesCount,
              season: a.season,
              year: a.year,
              trailerId: a.trailerId,
              hidden: Boolean(a.hidden),
              seasons: aSeasons,
            };
          });

          if (type === "catalog") {
            const payload = {
              version: "2.0",
              type: "catalog",
              exportedAt: new Date().toISOString(),
              adminId,
              counts: {
                animes: catalogTree.length,
                seasons: seasons.length,
                episodes: episodes.length,
              },
              animes: catalogTree,
            };

            return new Response(JSON.stringify(payload, null, 2), {
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Disposition": `attachment; filename="hikari-catalog-backup-${now}.json"`,
              },
            });
          }

          // 3. Exportação Unificada Completa (Catálogo + Configurações)
          const allSettings = await loadAllSettingsFromDb();

          const fullPayload = {
            version: "2.0",
            type: "full_backup",
            exportedAt: new Date().toISOString(),
            adminId,
            counts: {
              animes: catalogTree.length,
              seasons: seasons.length,
              episodes: episodes.length,
              settingsKeys: Object.keys(allSettings).length,
            },
            catalog: catalogTree,
            settings: allSettings,
          };

          return new Response(JSON.stringify(fullPayload, null, 2), {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="hikari-full-backup-${now}.json"`,
            },
          });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          console.error("[api/admin/backup] Erro na exportação:", err);
          return Response.json({ error: "Erro interno durante a exportação." }, { status: 500 });
        }
}

export async function handlePostBackup(
  { request }: { request: Request },
  deps?: {
    assertSameSite?: () => void;
    withTransactionOverride?: typeof withTransaction;
  },
): Promise<Response> {
  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    const adminId = await requireAdminUser(request);

          let rawBody: unknown;
          try {
            rawBody = await request.json();
          } catch {
            return Response.json({ error: "JSON inválido." }, { status: 400 });
          }

          const bodyObj = rawBody as Record<string, unknown>;
          const action = bodyObj?.action;

          // 1. Validação Prévia / Dry-Run Detalhada
          if (action === "preview") {
            const rawContent = bodyObj?.content;
            const envelope = parseBackupEnvelope(rawContent);
            if (!envelope.ok) {
              return Response.json(
                {
                  valid: false,
                  error: envelope.error,
                  ...(envelope.issues ? { details: envelope.issues } : {}),
                },
                { status: 400 },
              );
            }

            const { validAnimes, invalidRecords } = validateBackupRecords(envelope.rawAnimes);
            const sql = await getSql();

            let totalSeasons = 0;
            let totalEpisodes = 0;
            const newAnimes: Array<{ id: string; title: string }> = [];
            const existingAnimes: Array<{ id: string; title: string }> = [];
            const statusChanges: Array<{ id: string; title: string; oldStatus: string | null; newStatus: string | null }> = [];
            const ambiguousRecords: Array<{ id: string; title: string; reason: string }> = [];

            for (const a of validAnimes) {
              totalSeasons += a.seasons?.length || 0;
              for (const s of a.seasons || []) {
                totalEpisodes += s.episodes?.length || 0;
              }

              const animeTitle =
                a.titleRomaji?.trim() ||
                a.titleEnglish?.trim() ||
                a.titleNative?.trim() ||
                a.id;

              const inferredAnilistId =
                parsePositiveIntId(a.anilistId) ?? parsePositiveIntId(a.id);
              const inferredMalId =
                parsePositiveIntId(a.malId) ??
                (a.id.startsWith("mal-") ? parsePositiveIntId(a.id.slice(4)) : null);
              const inferredKitsuId =
                parsePositiveIntId(a.kitsuId) ??
                (a.id.startsWith("kitsu-") ? parsePositiveIntId(a.id.slice(6)) : null);
              const isDubbed = Boolean(
                inferIsDubbedFromTitles({
                  id: a.id,
                  title: animeTitle,
                  titleRomaji: a.titleRomaji,
                  titleEnglish: a.titleEnglish,
                  titleNative: a.titleNative,
                  duplicateOfId: a.duplicateOfId,
                }),
              );

              const reregResolution = await resolveReregistrationTargetId(sql, {
                requestedId: a.id,
                id: a.id,
                anilistId: inferredAnilistId,
                malId: inferredMalId,
                kitsuId: inferredKitsuId,
                title: animeTitle,
                titleRomaji: a.titleRomaji,
                titleEnglish: a.titleEnglish,
                titleNative: a.titleNative,
                format: a.format,
                year: a.year,
                isDubbed,
                duplicateOfId: a.duplicateOfId,
              });

              if (reregResolution.ambiguous) {
                ambiguousRecords.push({
                  id: a.id,
                  title: animeTitle,
                  reason: "Correspondência ambígua detectada no catálogo. Registro ignorado.",
                });
                continue;
              }

              const targetId = reregResolution.targetId;
              const isActiveMatch =
                reregResolution.matchedBy === "active_id" ||
                reregResolution.matchedBy === "active_alias" ||
                reregResolution.matchedBy === "active_external" ||
                reregResolution.matchedBy === "active_title";

              const existingRows = isActiveMatch
                ? await sql<{ id: string; status: string | null; archived_at: string | null }>`
                    SELECT "id", "status", "archived_at"
                    FROM "catalog_anime"
                    WHERE "id" = ${targetId}
                      AND "archived_at" IS NULL
                    LIMIT 1
                  `
                : [];

              const existing = existingRows[0];
              if (existing && !existing.archived_at) {
                existingAnimes.push({ id: existing.id, title: animeTitle });
                const currentStatus = existing.status?.trim() || null;
                const newStatus = a.status?.trim() || null;
                if (newStatus && currentStatus !== newStatus) {
                  statusChanges.push({
                    id: existing.id,
                    title: animeTitle,
                    oldStatus: currentStatus,
                    newStatus,
                  });
                }
              } else {
                newAnimes.push({ id: a.id, title: animeTitle });
              }
            }

            const settingsCount = envelope.settings ? Object.keys(envelope.settings).length : 0;

            return Response.json({
              valid: true,
              format: envelope.sourceFormat,
              counts: {
                totalRecords: envelope.rawAnimes.length,
                validCount: validAnimes.length,
                invalidCount: invalidRecords.length,
                animes: validAnimes.length,
                seasons: totalSeasons,
                episodes: totalEpisodes,
                settings: settingsCount,
                newAnimesCount: newAnimes.length,
                existingAnimesCount: existingAnimes.length,
                statusChangesCount: statusChanges.length,
                ambiguousCount: ambiguousRecords.length,
              },
              details: {
                newAnimes,
                existingAnimes,
                statusChanges,
                ambiguousRecords,
                invalidRecords,
              },
              version: envelope.version,
              exportedAt: envelope.exportedAt,
            });
          }

          // 2. Execução da Importação com Confirmação Obrigatória
          if (action === "import") {
            const confirmed = bodyObj?.confirmed === true;
            if (!confirmed) {
              return Response.json(
                { error: "A confirmação explícita é obrigatória para executar a importação." },
                { status: 400 },
              );
            }

            const rawContent = bodyObj?.content;
            const envelope = parseBackupEnvelope(rawContent);
            if (!envelope.ok) {
              return Response.json(
                {
                  error: envelope.error || "Dados inválidos para importação.",
                  ...(envelope.issues ? { details: envelope.issues } : {}),
                },
                { status: 400 },
              );
            }

            const { validAnimes: animesList, invalidRecords } = validateBackupRecords(
              envelope.rawAnimes,
            );
            const settingsMap = envelope.settings;

            if (animesList.length === 0 && (!settingsMap || Object.keys(settingsMap).length === 0)) {
              return Response.json(
                {
                  error:
                    invalidRecords.length > 0
                      ? "Nenhum registro válido encontrado no arquivo para importação."
                      : "O arquivo não possui animes ou configurações para importar.",
                  invalidCount: invalidRecords.length,
                  invalidRecords,
                },
                { status: 400 },
              );
            }

            let importedAnimes = 0;
            let createdAnimes = 0;
            let updatedAnimes = 0;
            let skippedAmbiguous = 0;
            let importedSeasons = 0;
            let importedEpisodes = 0;
            let importedSettings = 0;
            const importedEpisodeSources: Array<{
              episodeId: string;
              episodeAudio: EpisodeAudio | null;
              slots: Array<{ url: string | null; priority: number }>;
            }> = [];
            const affectedAnimeIds = new Set<string>();

            // Transação dedicada e segura para o catálogo
            if (animesList.length > 0) {
              await withTransaction(async (tx) => {
                for (const anime of animesList) {
                  const animeTitle =
                    anime.titleRomaji?.trim() ||
                    anime.titleEnglish?.trim() ||
                    anime.titleNative?.trim() ||
                    anime.id;

                  const cleanDuplicateOfId =
                    typeof anime.duplicateOfId === "string" &&
                    anime.duplicateOfId.trim()
                      ? anime.duplicateOfId.trim()
                      : null;

                  const inferredAnilistId =
                    parsePositiveIntId(anime.anilistId) ?? parsePositiveIntId(anime.id);
                  const inferredMalId =
                    parsePositiveIntId(anime.malId) ??
                    (anime.id.startsWith("mal-")
                      ? parsePositiveIntId(anime.id.slice(4))
                      : null);
                  const inferredKitsuId =
                    parsePositiveIntId(anime.kitsuId) ??
                    (anime.id.startsWith("kitsu-")
                      ? parsePositiveIntId(anime.id.slice(6))
                      : null);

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
                  });

                  if (reregResolution.ambiguous) {
                    // Correspondência ambígua: ignorar automaticamente e não alterar nenhum registro nem duplicar
                    skippedAmbiguous++;
                    continue;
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
                            "anilistId", "malId", "kitsuId", "format", "status", "year",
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

                  for (const r of activeRows) {
                    if (r.id === targetAnimeId) continue;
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

                  const activeExistingRow =
                    activeRows.find((r) => r.id === targetAnimeId) ?? null;

                  if (activeExistingRow) {
                    // ANIME JÁ EXISTENTE: Preservar dados manuais, capas, banners, sinopses, títulos, notas, gêneros, episódios e temporadas.
                    // Atualizar SOMENTE status (quando alterado/autorizado) e IDs externos ausentes sem conflito.
                    const newStatus = anime.status?.trim() || null;
                    const statusChanged = Boolean(
                      newStatus && activeExistingRow.status !== newStatus,
                    );
                    const fillsExternalId =
                      (activeExistingRow.anilistId === null && resolvedAnilistId !== null) ||
                      (activeExistingRow.malId === null && resolvedMalId !== null) ||
                      (activeExistingRow.kitsuId === null && resolvedKitsuId !== null);

                    if (statusChanged) {
                      await tx.query(
                        `UPDATE "catalog_anime"
                         SET "status" = $1,
                             "anilistId" = COALESCE("anilistId", $2),
                             "malId" = COALESCE("malId", $3),
                             "kitsuId" = COALESCE("kitsuId", $4),
                             "updatedAt" = CURRENT_TIMESTAMP
                         WHERE "id" = $5;`,
                        [
                          newStatus,
                          resolvedAnilistId,
                          resolvedMalId,
                          resolvedKitsuId,
                          targetAnimeId,
                        ],
                      );
                      affectedAnimeIds.add(targetAnimeId);
                    } else if (fillsExternalId) {
                      await tx.query(
                        `UPDATE "catalog_anime"
                         SET "anilistId" = COALESCE("anilistId", $1),
                             "malId" = COALESCE("malId", $2),
                             "kitsuId" = COALESCE("kitsuId", $3),
                             "updatedAt" = CURRENT_TIMESTAMP
                         WHERE "id" = $4;`,
                        [
                          resolvedAnilistId,
                          resolvedMalId,
                          resolvedKitsuId,
                          targetAnimeId,
                        ],
                      );
                      affectedAnimeIds.add(targetAnimeId);
                    }

                    updatedAnimes++;
                    importedAnimes++;
                    continue;
                  }

                  // ANIME NOVO OU REATIVADO: Cadastrar/reativar preservando histórico e aliases
                  const previousRow =
                    existingRows.find((r) => r.id === targetAnimeId) ?? null;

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

                  const matchingTombstones = await findMatchingTombstoneAliases(tx, {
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
                  const legacyOrphans = await discoverMatchingOrphanIdsFromUserTables(tx, {
                    canonicalId: targetAnimeId,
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
                  for (const row of existingRows) {
                    if (isExistingRowCompatibleArchived(row)) {
                      mergedHistory = mergeEpisodeHistory(
                        mergedHistory,
                        parseEpisodeHistoryArray(row.episode_history),
                      );
                    }
                  }

                  const cleanCover =
                    anime.cover?.trim() && !anime.cover.startsWith("blob:")
                      ? anime.cover.trim()
                      : null;
                  const cleanBanner =
                    anime.banner?.trim() && !anime.banner.startsWith("blob:")
                      ? anime.banner.trim()
                      : null;

                  const normTitle = normalizeIdentityTitle(animeTitle);
                  const normalizedOrigin = normalizeCountryOfOrigin(
                    anime.countryOfOrigin,
                  );
                  const hiddenProvided =
                    anime.hidden !== undefined && anime.hidden !== null;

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
                  for (const legacyId of legacyOrphans) {
                    if (legacyId !== targetAnimeId) oldIdsSet.add(legacyId);
                  }
                  for (const row of existingRows) {
                    if (row.id !== targetAnimeId && isExistingRowCompatibleArchived(row)) {
                      oldIdsSet.add(row.id);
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

                  const reconcileIds = new Set<string>(oldIds);
                  if (savedAnimeRow?.anilistId && !isDubbed) {
                    reconcileIds.add(String(savedAnimeRow.anilistId));
                  }
                  if (savedAnimeRow?.malId && !isDubbed) {
                    reconcileIds.add(`mal-${savedAnimeRow.malId}`);
                  }
                  if (savedAnimeRow?.kitsuId && !isDubbed) {
                    reconcileIds.add(`kitsu-${savedAnimeRow.kitsuId}`);
                  }

                  if (reconcileIds.size > 0) {
                    await reconcileAnimeIdentityReferences(tx, {
                      canonicalId: targetAnimeId,
                      oldIds: Array.from(reconcileIds),
                      episodeHistory: mergedHistory,
                    });
                  }

                  affectedAnimeIds.add(targetAnimeId);
                  if (anime.id !== targetAnimeId) {
                    affectedAnimeIds.add(anime.id);
                  }
                  createdAnimes++;
                  importedAnimes++;

                  for (const season of anime.seasons || []) {
                    const sTitle = season.title?.trim() || `Temporada ${season.number}`;
                    const sPos = season.position ?? (season.number - 1);

                    await tx.query(
                      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
                       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
                       ON CONFLICT ("animeId", "number") DO UPDATE
                       SET
                         "title" = COALESCE(EXCLUDED."title", "catalog_season"."title"),
                         "position" = EXCLUDED."position";`,
                      [targetAnimeId, season.number, sTitle, sPos],
                    );
                    importedSeasons++;

                    for (const ep of season.episodes || []) {
                      const v1 = sanitizePlayableVideoUrl(ep.videoUrl);
                      const v2 = sanitizePlayableVideoUrl(ep.videoUrl2);
                      const v3 = sanitizePlayableVideoUrl(ep.videoUrl3);
                      const v4 = sanitizePlayableVideoUrl(ep.videoUrl4);
                      const v5 = sanitizePlayableVideoUrl(ep.videoUrl5);
                      const hasValidUrlSource = Boolean(v1 || v2 || v3 || v4 || v5);
                      const hasHikariPlayerField = ep.hikariPlayerEpisodeId !== undefined;
                      const hikariPlayerValidation = validateHikariPlayerEpisodeId(
                        ep.hikariPlayerEpisodeId,
                      );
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
                      await reconcileEpisodeIdentityReferences(tx, {
                        animeId: targetAnimeId,
                        episodeId: ep.id,
                        seasonNumber: season.number,
                        number: ep.number,
                      });
                      importedEpisodes++;
                    }
                  }
                }
              });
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

            // Importação de Configurações se houver
            let settingsInvalidation: { ok: boolean; error?: string } | undefined;
            if (settingsMap && typeof settingsMap === "object") {
              const savedSettings = await saveSettingsWithInvalidation(settingsMap as any);
              settingsInvalidation = savedSettings.cacheInvalidation;
              importedSettings = Object.keys(settingsMap).length;
            }

            // Invalidação geral de caches
            invalidatePublicVisibilityCache();
            const epRes = await invalidateCatalogEpisodesCacheAsync(...Array.from(affectedAnimeIds));
            const homeEpRes = await invalidateHomePublicEpisodesCacheAsync({ skipHeroAndTrending: true });
            const recentRes = await invalidateHomeRecentlyAddedCacheAsync();
            const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
            const sitemapRes = await invalidateSitemapCacheAsync();
            const baseInvalidation = await invalidateServerCatalogCachesAsync(undefined, {
              extraIds: Array.from(affectedAnimeIds),
            });
            const finalSettingsRes = await invalidatePublicSettingsCacheAsync();
            const cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
              { domain: "catalog_episodes", result: epRes },
              { domain: "home_episodes", result: homeEpRes },
              { domain: "home_recently_added", result: recentRes },
              { domain: "sitemap", result: sitemapRes },
              { domain: "public_settings", result: settingsInvalidation ?? finalSettingsRes },
            ]);

            return Response.json({
              ok: true,
              adminId,
              message: "Importação concluída com sucesso no Neon PostgreSQL!",
              imported: {
                animes: importedAnimes,
                createdAnimes,
                updatedAnimes,
                skippedAmbiguous,
                skippedInvalid: invalidRecords.length,
                seasons: importedSeasons,
                episodes: importedEpisodes,
                settings: importedSettings,
              },
              cacheInvalidation,
            });
          }

          // 3. Restauração Seletiva de Metadados — Dry-Run (Prévia Sem Gravação)
          if (action === "recover_metadata_preview") {
            const rawContent = bodyObj?.content;
            const envelope = parseBackupEnvelope(rawContent);
            if (!envelope.ok) {
              return Response.json(
                {
                  valid: false,
                  error: envelope.error,
                  ...(envelope.issues ? { details: envelope.issues } : {}),
                },
                { status: 400 },
              );
            }

            if (envelope.rawAnimes.length === 0) {
              return Response.json(
                {
                  valid: false,
                  error: "O arquivo selecionado não contém animes para restauração de metadados.",
                },
                { status: 400 },
              );
            }

            const sql = await getSql();
            const plan = await buildMetadataRecoveryPlan(sql, envelope.rawAnimes);

            return Response.json({
              valid: true,
              dryRun: true,
              format: envelope.sourceFormat,
              counts: plan.counts,
              details: plan.details,
              version: envelope.version,
              exportedAt: envelope.exportedAt,
            });
          }

          // 4. Restauração Seletiva de Metadados — Execução Transacional com Confirmação Obrigatória
          if (action === "recover_metadata") {
            const confirmed = bodyObj?.confirmed === true;
            if (!confirmed) {
              return Response.json(
                { error: "A confirmação explícita é obrigatória para restaurar metadados." },
                { status: 400 },
              );
            }

            const rawContent = bodyObj?.content;
            const envelope = parseBackupEnvelope(rawContent);
            if (!envelope.ok) {
              return Response.json(
                {
                  error: envelope.error || "Dados inválidos para restauração de metadados.",
                  ...(envelope.issues ? { details: envelope.issues } : {}),
                },
                { status: 400 },
              );
            }

            if (envelope.rawAnimes.length === 0) {
              return Response.json(
                { error: "O arquivo selecionado não contém animes para restauração de metadados." },
                { status: 400 },
              );
            }

            const sql = await getSql();
            const result = await executeMetadataRecovery(sql, envelope.rawAnimes, {
              ...(deps?.withTransactionOverride
                ? { withTransactionOverride: deps.withTransactionOverride }
                : {}),
            });

            invalidatePublicVisibilityCache();
            const epRes = await invalidateCatalogEpisodesCacheAsync(...result.affectedAnimeIds);
            const homeEpRes = await invalidateHomePublicEpisodesCacheAsync({ skipHeroAndTrending: true });
            const recentRes = await invalidateHomeRecentlyAddedCacheAsync();
            const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
            const sitemapRes = await invalidateSitemapCacheAsync();
            const baseInvalidation = await invalidateServerCatalogCachesAsync(undefined, {
              extraIds: result.affectedAnimeIds,
            });
            await invalidateCatalogIndexAsync(undefined, "neon");
            const cacheInvalidation = mergeCacheInvalidationReports(baseInvalidation, [
              { domain: "catalog_episodes", result: epRes },
              { domain: "home_episodes", result: homeEpRes },
              { domain: "home_recently_added", result: recentRes },
              { domain: "sitemap", result: sitemapRes },
            ]);

            if (result.affectedAnimeIds.length > 0 && isTursoCatalogSyncEnabled()) {
              const { triggerReliableTursoCatalogSync } = await import("@/lib/turso-sync.server");
              await triggerReliableTursoCatalogSync({
                trigger: "admin_backup_metadata_recovery",
                request,
                animeIds: result.affectedAnimeIds,
              }).catch(() => undefined);
            }

            return Response.json({
              ok: true,
              adminId,
              message:
                result.animesRecovered > 0
                  ? `Metadados restaurados com segurança em ${result.animesRecovered} anime(s)!`
                  : "Nenhum campo ausente ou incompleto precisou ser restaurado.",
              recovered: {
                animesRecovered: result.animesRecovered,
                alreadyComplete: result.alreadyComplete,
                unmatched: result.unmatched,
                ambiguous: result.ambiguous,
                invalid: result.invalid,
                fieldsRestored: result.fieldsRestored,
              },
              cacheInvalidation,
            });
          }

          return Response.json({ error: "Ação não suportada." }, { status: 400 });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
    console.error("[api/admin/backup] Erro de importação:", err);
    return Response.json(
      { error: err instanceof Error ? err.message : "Erro interno durante a importação." },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/admin/backup")({
  server: {
    handlers: {
      GET: ({ request }) => handleGetBackup({ request }),
      POST: ({ request }) => handlePostBackup({ request }),
    },
  },
});

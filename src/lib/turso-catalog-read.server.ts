import type { Client, InValue } from "@libsql/client/web";
import {
  ANITUBE22_PROVIDER,
  buildAnitube22PlayerUrlFromParts,
  normalizeSourceLang,
  stripTimeQueryParam,
  type EpisodeSourceItem,
  type SourceLang,
  type SourceStatus,
} from "@/lib/anitube22";
import {
  collectNormalizedTitles,
  inferIsDubbedFromTitles,
  isTitleFallbackCompatible,
  parsePositiveIntId,
  rowIsDubbed,
  type CatalogAnimeIdAliasRow,
  type CatalogAnimeIdentityRow,
} from "@/lib/anime-identity";
import type {
  CatalogEpisodeItem,
  CatalogEpisodesResult,
  CatalogSeasonItem,
  PaginatedPublicEpisodesInput,
  PaginatedPublicEpisodesResult,
  PublicCatalogAnimeOption,
  PublicEpisodeRow,
  PublicEpisodesResult,
} from "@/lib/catalog-episodes";
import type {
  CatalogIndex,
  DbCatalogAnimeRow,
} from "@/lib/catalog-server-overlay.server";
import { buildHikariPlayerEpisodeUrl } from "@/lib/hikari-player";
import type { HomeEpisodeRow, HomeEpisodesResult } from "@/lib/home-episodes";
import {
  MAX_HOME_RECENTLY_ADDED_ITEMS,
  type HomeRecentlyAddedResult,
} from "@/lib/home-recently-added.server";
import { stripCatalogImageVersion } from "@/lib/image-utils";
import {
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  filterPublicAnimes,
  isConfirmedDonghuaOrigin,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
  normalizeCountryOfOrigin,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import {
  buildServerVisibilityContextFromRows,
  type VisibilityDbAliasRow,
  type VisibilityDbCatalogRow,
} from "@/lib/public-visibility-server";
import {
  isHikariPlayableUrl,
  isPublishedEpisodeDubbed,
} from "@/lib/published-episodes";
import type {
  PublicHeroCatalogCandidateCacheRow,
  PublicHeroEpisodeSourceCacheRow,
  PublicTrendingCatalogCandidateCacheRow,
  PublicTrendingEpisodeSourceCacheRow,
} from "@/lib/redis";
import type { ResolvedEpisodeSource } from "@/lib/sources";
import {
  executeTursoQuery,
  sanitizeTursoErrorMessage,
  TursoError,
} from "@/lib/turso";
import {
  assertTursoCatalogSchemaAndReady,
  type CatalogFeatureFlagEnv,
} from "@/lib/turso-catalog-config";
import {
  normalizeAnimeRecentBadges,
  normalizeEpisodeAudio,
  type Anime,
  type Season,
  type SlimAnime,
} from "@/lib/types";

export const TURSO_READ_DEFAULT_PAGE_SIZE = 24;
export const TURSO_READ_MAX_PAGE_SIZE = 100;
export const TURSO_READ_MAX_SEARCH_LIMIT = 50;
export const TURSO_READ_MAX_EPISODES_LIMIT = 10_000;
const SQLITE_IN_CHUNK_SIZE = 400;

export interface TursoCatalogReadOptions {
  clientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  timeoutMs?: number;
  bypassCache?: boolean;
  includeBlocked?: boolean;
  visCtx?: VisibilityIndexContext;
}

export interface TursoPublicAnimeListInput {
  page?: number;
  pageSize?: number;
  format?: string;
  status?: string;
  season?: string;
  year?: number;
  genre?: string;
  onlyWithEpisodes?: boolean;
}

export interface TursoPublicAnimeListResult {
  items: SlimAnime[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

type RawTursoAnimeRow = {
  id: unknown;
  title: unknown;
  anilistId: unknown;
  malId: unknown;
  kitsuId: unknown;
  titleRomaji: unknown;
  titleEnglish: unknown;
  titleNative: unknown;
  cover: unknown;
  banner: unknown;
  synopsis: unknown;
  format: unknown;
  status: unknown;
  episodesCount: unknown;
  year: unknown;
  season: unknown;
  genres: unknown;
  trailerId: unknown;
  title_norm: unknown;
  search_blob: unknown;
  hidden: unknown;
  score: unknown;
  popularity: unknown;
  trending: unknown;
  archived_at: unknown;
  episode_history: unknown;
  country_of_origin: unknown;
  duplicate_of_id: unknown;
  createdAt: unknown;
  updatedAt: unknown;
};

type RawTursoEpisodeRow = {
  id: unknown;
  animeId: unknown;
  seasonNumber: unknown;
  number: unknown;
  title: unknown;
  thumbnail: unknown;
  duration: unknown;
  synopsis: unknown;
  videoUrl: unknown;
  videoUrl2: unknown;
  videoUrl3: unknown;
  videoUrl4: unknown;
  videoUrl5: unknown;
  hikariPlayerEpisodeId: unknown;
  audio: unknown;
  hasValidDubSource: unknown;
  openingStartSeconds: unknown;
  openingEndSeconds: unknown;
  published: unknown;
  publishedAt: unknown;
  createdAt: unknown;
  updatedAt: unknown;
  badgeLancamento: unknown;
  badgeNovo: unknown;
  badgeFinal: unknown;
};

type RawTursoJoinedEpisodeRow = RawTursoEpisodeRow & {
  animeTitle: unknown;
  animeTitleRomaji: unknown;
  animeTitleEnglish: unknown;
  animeTitleNative: unknown;
  animeCover: unknown;
  animeBanner: unknown;
  animeStatus: unknown;
  animeEpisodesCount: unknown;
  animeCreatedAt: unknown;
  animeUpdatedAt: unknown;
  animeAnilistId: unknown;
  animeMalId: unknown;
  animeKitsuId: unknown;
  animeCountryOfOrigin: unknown;
  animeDuplicateOfId: unknown;
  animeSearchBlob?: unknown;
  seasonTitle: unknown;
};

type RawTursoEpisodeSourceRow = {
  id: unknown;
  episode_id: unknown;
  provider: unknown;
  external_id: unknown;
  lang: unknown;
  quality: unknown;
  priority: unknown;
  status: unknown;
  fail_count: unknown;
  last_checked_at: unknown;
  name_path: unknown;
  url_path: unknown;
  img_url: unknown;
  page_url: unknown;
  direct_url: unknown;
  resolved_at: unknown;
};

const TURSO_PUBLIC_ANIME_COLUMNS = `
  a."id",
  a."title",
  a."anilistId",
  a."malId",
  a."kitsuId",
  a."titleRomaji",
  a."titleEnglish",
  a."titleNative",
  a."cover",
  a."banner",
  a."synopsis",
  a."format",
  a."status",
  a."episodesCount",
  a."year",
  a."season",
  a."genres",
  a."trailerId",
  a."title_norm",
  a."search_blob",
  a."hidden",
  a."score",
  a."popularity",
  a."trending",
  a."archived_at",
  a."episode_history",
  a."country_of_origin",
  a."duplicate_of_id",
  a."createdAt",
  a."updatedAt"
`;

function assertServerOnly(caller: string): void {
  if (typeof window !== "undefined") {
    throw new TursoError(
      `@/lib/turso-catalog-read.server is server-only — never call ${caller}() from browser code.`,
      "SERVER_ONLY",
    );
  }
}

function toQueryOpts(options?: TursoCatalogReadOptions) {
  return {
    clientOverride: options?.clientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
  };
}

export async function assertTursoCatalogReadAdapterReady(
  options?: TursoCatalogReadOptions,
): Promise<void> {
  assertServerOnly("assertTursoCatalogReadAdapterReady");
  await assertTursoCatalogSchemaAndReady({
    clientOverride: options?.clientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
    bypassCache: options?.bypassCache,
    forceCheck: true,
  });
}

function toBool(val: unknown): boolean {
  if (val === true || val === 1 || val === "1") return true;
  if (typeof val === "string") {
    return val.trim().toLowerCase() === "true";
  }
  return false;
}

function toNullableString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toStringOrEmpty(val: unknown): string {
  return typeof val === "string" ? val : val == null ? "" : String(val);
}

function toNullableInt(val: unknown): number | null {
  if (typeof val === "number") {
    return Number.isFinite(val) ? Math.trunc(val) : null;
  }
  if (typeof val === "string" && val.trim()) {
    const parsed = Number(val.trim());
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
  }
  return null;
}

function toNumberOr(val: unknown, fallback = 0): number {
  const n = toNullableInt(val);
  return n !== null ? n : fallback;
}

function toTimestampMs(val: unknown): number {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === "string")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === "string")
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonUnknown(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    return JSON.parse(trimmed);
  } catch {
    return [];
  }
}

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(min, Math.floor(value)), max);
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function buildInClause(columnSql: string, values: readonly InValue[]): {
  sql: string;
  args: InValue[];
} {
  if (values.length === 0) {
    return { sql: "1 = 0", args: [] };
  }
  return {
    sql: `${columnSql} IN (${values.map(() => "?").join(", ")})`,
    args: [...values],
  };
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

function normalizeSearchText(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function parseEpisodeSearchQuery(rawQuery?: string | null): {
  hasQuery: boolean;
  cleanLower: string;
  normalized: string;
  likePattern: string | null;
  exactEpisodeNumber: number | null;
} {
  const clean = typeof rawQuery === "string" ? rawQuery.trim() : "";
  if (!clean) {
    return {
      hasQuery: false,
      cleanLower: "",
      normalized: "",
      likePattern: null,
      exactEpisodeNumber: null,
    };
  }
  const normalized = normalizeSearchText(clean);
  const numMatch = normalized.match(/^(?:(?:episodio|ep)\.?\s*)?(\d+)$/i);
  let exactEpisodeNumber: number | null = null;
  if (numMatch) {
    const parsedNum = Number(numMatch[1]);
    if (
      Number.isSafeInteger(parsedNum) &&
      parsedNum >= 0 &&
      parsedNum <= 2147483647
    ) {
      exactEpisodeNumber = parsedNum;
    }
  }
  return {
    hasQuery: true,
    cleanLower: clean.toLowerCase(),
    normalized,
    likePattern: `%${escapeSqlLike(clean)}%`,
    exactEpisodeNumber,
  };
}

function hasAnyPlayableSlot(ep: {
  videoUrl?: string | null;
  videoUrl2?: string | null;
  videoUrl3?: string | null;
  videoUrl4?: string | null;
  videoUrl5?: string | null;
  hikariPlayerEpisodeId?: string | null;
}): boolean {
  return (
    [
      ep.videoUrl,
      ep.videoUrl2,
      ep.videoUrl3,
      ep.videoUrl4,
      ep.videoUrl5,
    ].some((u) => isHikariPlayableUrl(u)) ||
    buildHikariPlayerEpisodeUrl(ep.hikariPlayerEpisodeId) !== null
  );
}

function evaluateRowIsDubbed(params: {
  audio?: string | null;
  hasValidDubSource?: boolean;
  episodeTitle?: string | null;
  seasonTitle?: string | null;
  animeTitle?: string | null;
  animeTitleRomaji?: string | null;
  animeTitleEnglish?: string | null;
  animeTitleNative?: string | null;
}): boolean {
  const altTitles = [
    params.animeTitleRomaji,
    params.animeTitleEnglish,
    params.animeTitleNative,
  ].filter((t): t is string => typeof t === "string" && Boolean(t.trim()));

  return isPublishedEpisodeDubbed({
    episodeTitle: params.episodeTitle ?? "",
    seasonTitle: params.seasonTitle ?? "",
    animeTitle:
      params.animeTitle?.trim() ||
      params.animeTitleRomaji?.trim() ||
      params.animeTitleEnglish?.trim() ||
      "Anime",
    animeAltTitles: altTitles,
    audio: params.audio ?? undefined,
    hasValidDubSource: Boolean(params.hasValidDubSource),
  });
}

function mapRawAnimeRowToIdentity(
  row: RawTursoAnimeRow,
): CatalogAnimeIdentityRow {
  return {
    id: toStringOrEmpty(row.id),
    title: toStringOrEmpty(row.title),
    anilistId: toNullableInt(row.anilistId),
    malId: toNullableInt(row.malId),
    kitsuId: toNullableInt(row.kitsuId),
    titleRomaji: toNullableString(row.titleRomaji),
    titleEnglish: toNullableString(row.titleEnglish),
    titleNative: toNullableString(row.titleNative),
    cover: toNullableString(row.cover),
    banner: toNullableString(row.banner),
    synopsis: toNullableString(row.synopsis),
    format: toNullableString(row.format),
    status: toNullableString(row.status),
    episodesCount: toNullableInt(row.episodesCount),
    year: toNullableInt(row.year),
    season: toNullableString(row.season),
    hidden: toBool(row.hidden),
    archived_at: toNullableString(row.archived_at),
    episode_history: parseJsonUnknown(row.episode_history),
    country_of_origin: normalizeCountryOfOrigin(toNullableString(row.country_of_origin)),
    duplicate_of_id: toNullableString(row.duplicate_of_id),
  };
}

function mapRawAnimeRowToDbCatalogRow(
  row: RawTursoAnimeRow,
  flags: { hasEpisode: boolean; hasDubbedEpisode: boolean },
): DbCatalogAnimeRow {
  const origin = normalizeCountryOfOrigin(toNullableString(row.country_of_origin));
  const duplicate = toNullableString(row.duplicate_of_id);
  return {
    id: toStringOrEmpty(row.id),
    title: toStringOrEmpty(row.title),
    anilistId: toNullableInt(row.anilistId),
    malId: toNullableInt(row.malId),
    kitsuId: toNullableInt(row.kitsuId),
    titleRomaji: toNullableString(row.titleRomaji),
    titleEnglish: toNullableString(row.titleEnglish),
    titleNative: toNullableString(row.titleNative),
    cover: toNullableString(row.cover),
    banner: toNullableString(row.banner),
    synopsis: toNullableString(row.synopsis),
    format: toNullableString(row.format),
    status: toNullableString(row.status),
    episodesCount: toNullableInt(row.episodesCount),
    year: toNullableInt(row.year),
    season: toNullableString(row.season),
    genres: parseJsonStringArray(row.genres),
    trailerId: toNullableString(row.trailerId),
    hidden: toBool(row.hidden),
    score: toNullableInt(row.score),
    updatedAt: toNullableString(row.updatedAt),
    countryOfOrigin: origin,
    duplicateOfId: duplicate,
    country_of_origin: origin,
    duplicate_of_id: duplicate,
    hasEpisode: flags.hasEpisode,
    hasDubbedEpisode: flags.hasDubbedEpisode,
  };
}

function mapRawAnimeRowToSlim(
  row: RawTursoAnimeRow,
  flags: { hasEpisode: boolean; isDubbed: boolean },
): SlimAnime {
  const id = toStringOrEmpty(row.id);
  const anilistId = toNullableInt(row.anilistId);
  const malId = toNullableInt(row.malId);
  const kitsuId = toNullableInt(row.kitsuId);
  const rawTitle = toStringOrEmpty(row.title).trim();
  const titleRomaji = toNullableString(row.titleRomaji);
  const titleEnglish = toNullableString(row.titleEnglish);
  const titleNative = toNullableString(row.titleNative);

  const isStubTitle =
    !rawTitle ||
    rawTitle === id ||
    (anilistId !== null && rawTitle === String(anilistId));

  const romaji =
    titleRomaji ||
    (!isStubTitle ? rawTitle : "") ||
    titleEnglish ||
    titleNative ||
    "Anime";

  const updatedAtMs = toTimestampMs(row.updatedAt);
  const createdAtMs = toTimestampMs(row.createdAt);

  return {
    id,
    ...(anilistId !== null && anilistId > 0 ? { anilistId } : {}),
    ...(malId !== null && malId > 0 ? { malId } : {}),
    ...(kitsuId !== null && kitsuId > 0 ? { kitsuId } : {}),
    titles: {
      romaji,
      english: titleEnglish || "",
      native: titleNative || "",
    },
    cover: stripCatalogImageVersion(toNullableString(row.cover)),
    banner: stripCatalogImageVersion(toNullableString(row.banner)),
    synopsis: toNullableString(row.synopsis) || "",
    score: toNullableInt(row.score),
    genres: parseJsonStringArray(row.genres),
    format: toNullableString(row.format) || "TV",
    status: toNullableString(row.status) || "FINISHED",
    episodesCount: toNullableInt(row.episodesCount),
    season: toNullableString(row.season),
    year: toNullableInt(row.year),
    trailerId: toNullableString(row.trailerId),
    source: "local",
    catalogUpdatedAt: updatedAtMs || createdAtMs || undefined,
    serverCatalogId: id,
    hasEpisode: flags.hasEpisode,
    isDubbed: flags.hasEpisode ? flags.isDubbed : false,
    countryOfOrigin: normalizeCountryOfOrigin(toNullableString(row.country_of_origin)),
    duplicateOfId: toNullableString(row.duplicate_of_id),
  };
}

function mapRawEpisodeRowToCatalogItem(
  row: RawTursoEpisodeRow,
): CatalogEpisodeItem {
  return {
    id: toStringOrEmpty(row.id),
    animeId: toStringOrEmpty(row.animeId),
    seasonNumber: toNumberOr(row.seasonNumber, 1),
    number: toNumberOr(row.number, 0),
    title: toNullableString(row.title),
    thumbnail: toNullableString(row.thumbnail),
    duration: toNullableString(row.duration),
    synopsis: toNullableString(row.synopsis),
    videoUrl: toNullableString(row.videoUrl),
    videoUrl2: toNullableString(row.videoUrl2),
    videoUrl3: toNullableString(row.videoUrl3),
    videoUrl4: toNullableString(row.videoUrl4),
    videoUrl5: toNullableString(row.videoUrl5),
    hikariPlayerEpisodeId: toNullableString(row.hikariPlayerEpisodeId),
    audio: toNullableString(row.audio),
    hasValidDubSource: toBool(row.hasValidDubSource),
    openingStartSeconds: toNullableInt(row.openingStartSeconds),
    openingEndSeconds: toNullableInt(row.openingEndSeconds),
    published: toBool(row.published),
    publishedAt: toNullableString(row.publishedAt),
    createdAt: toNullableString(row.createdAt) ?? undefined,
    updatedAt: toNullableString(row.updatedAt) ?? undefined,
    badgeLancamento: toBool(row.badgeLancamento),
    badgeNovo: toBool(row.badgeNovo),
    badgeFinal: toBool(row.badgeFinal),
  };
}

function mapRawJoinedEpisodeRowToPublicRow(
  row: RawTursoJoinedEpisodeRow,
): PublicEpisodeRow {
  const animeId = toStringOrEmpty(row.animeId);
  const rawAnimeTitle = toNullableString(row.animeTitle);
  const romaji = toNullableString(row.animeTitleRomaji);
  const english = toNullableString(row.animeTitleEnglish);
  return {
    id: toStringOrEmpty(row.id),
    animeId,
    seasonNumber: toNumberOr(row.seasonNumber, 1),
    number: toNumberOr(row.number, 0),
    title: toNullableString(row.title),
    thumbnail: toNullableString(row.thumbnail),
    duration: toNullableString(row.duration),
    synopsis: toNullableString(row.synopsis),
    videoUrl: toNullableString(row.videoUrl),
    videoUrl2: toNullableString(row.videoUrl2),
    videoUrl3: toNullableString(row.videoUrl3),
    videoUrl4: toNullableString(row.videoUrl4),
    videoUrl5: toNullableString(row.videoUrl5),
    hikariPlayerEpisodeId: toNullableString(row.hikariPlayerEpisodeId),
    audio: toNullableString(row.audio),
    hasValidDubSource: toBool(row.hasValidDubSource),
    openingStartSeconds: toNullableInt(row.openingStartSeconds),
    openingEndSeconds: toNullableInt(row.openingEndSeconds),
    published: toBool(row.published),
    publishedAt: toNullableString(row.publishedAt),
    createdAt: toNullableString(row.createdAt) ?? "",
    updatedAt: toNullableString(row.updatedAt) ?? "",
    badgeLancamento: toBool(row.badgeLancamento),
    badgeNovo: toBool(row.badgeNovo),
    badgeFinal: toBool(row.badgeFinal),
    animeTitle: rawAnimeTitle || romaji || english || "Anime",
    animeTitleRomaji: romaji,
    animeTitleEnglish: english,
    animeTitleNative: toNullableString(row.animeTitleNative),
    animeCover: toNullableString(row.animeCover),
    animeBanner: toNullableString(row.animeBanner),
    animeStatus: toNullableString(row.animeStatus),
    animeEpisodesCount: toNullableInt(row.animeEpisodesCount),
    animeCreatedAt: toNullableString(row.animeCreatedAt),
    animeUpdatedAt: toNullableString(row.animeUpdatedAt),
    animeAnilistId: toNullableInt(row.animeAnilistId),
    animeMalId: toNullableInt(row.animeMalId),
    animeKitsuId: toNullableInt(row.animeKitsuId),
    animeCountryOfOrigin: normalizeCountryOfOrigin(
      toNullableString(row.animeCountryOfOrigin),
    ),
    animeDuplicateOfId: toNullableString(row.animeDuplicateOfId),
    seasonTitle: toNullableString(row.seasonTitle),
  };
}

/**
 * Consulta linhas públicas de visibilidade e aliases exclusivamente no Turso.
 */
export async function queryTursoPublicVisibilityRows(
  options?: TursoCatalogReadOptions,
): Promise<{
  catalogRows: VisibilityDbCatalogRow[];
  aliasRows: VisibilityDbAliasRow[];
}> {
  await assertTursoCatalogReadAdapterReady(options);
  const queryOpts = toQueryOpts(options);

  const [catalogRes, aliasRes] = await Promise.all([
    executeTursoQuery(
      `SELECT
         "id",
         "anilistId",
         "malId",
         "kitsuId",
         "country_of_origin" AS "countryOfOrigin",
         "duplicate_of_id" AS "duplicateOfId"
       FROM "catalog_anime"`,
      [],
      queryOpts,
    ),
    executeTursoQuery(
      `SELECT
         "old_id" AS "oldId",
         "current_id" AS "currentId",
         "anilist_id" AS "anilistId",
         "mal_id" AS "malId",
         "kitsu_id" AS "kitsuId"
       FROM "catalog_anime_id_alias"`,
      [],
      queryOpts,
    ),
  ]);

  const catalogRows: VisibilityDbCatalogRow[] = catalogRes.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      id: toStringOrEmpty(row.id),
      anilistId: toNullableInt(row.anilistId),
      malId: toNullableInt(row.malId),
      kitsuId: toNullableInt(row.kitsuId),
      countryOfOrigin: toNullableString(row.countryOfOrigin),
      duplicateOfId: toNullableString(row.duplicateOfId),
    };
  });

  const aliasRows: VisibilityDbAliasRow[] = aliasRes.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      oldId: toStringOrEmpty(row.oldId),
      currentId: toNullableString(row.currentId),
      anilistId: toNullableInt(row.anilistId),
      malId: toNullableInt(row.malId),
      kitsuId: toNullableInt(row.kitsuId),
    };
  });

  return { catalogRows, aliasRows };
}

export async function getTursoPublicVisibilityContext(
  options?: TursoCatalogReadOptions,
): Promise<VisibilityIndexContext> {
  const { catalogRows, aliasRows } = await queryTursoPublicVisibilityRows(options);
  return buildServerVisibilityContextFromRows(catalogRows, aliasRows);
}

async function resolveTursoVisibilityContext(
  options?: TursoCatalogReadOptions,
): Promise<VisibilityIndexContext> {
  if (options?.includeBlocked) {
    return EMPTY_PUBLIC_VISIBILITY_CONTEXT;
  }
  if (options?.visCtx) {
    return options.visCtx;
  }
  return getTursoPublicVisibilityContext(options);
}

/**
 * Resolve cadeia multi-hop de aliases no Turso com proteção contra ciclos.
 */
async function resolveTursoAliasChain(
  startId: string,
  options?: TursoCatalogReadOptions,
): Promise<{
  canonicalId: string | null;
  canonicalRow: CatalogAnimeIdentityRow | null;
  visitedIds: string[];
  aliasRecords: CatalogAnimeIdAliasRow[];
}> {
  const cleanStart = startId.trim();
  if (!cleanStart) {
    return {
      canonicalId: null,
      canonicalRow: null,
      visitedIds: [],
      aliasRecords: [],
    };
  }

  const queryOpts = toQueryOpts(options);
  const visited = new Set<string>();
  const visitedIds: string[] = [];
  const aliasRecords: CatalogAnimeIdAliasRow[] = [];
  let cursor: string | null = cleanStart;

  for (let hop = 0; hop < 20 && cursor; hop++) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    visitedIds.push(cursor);

    const aliasRes = await executeTursoQuery(
      `SELECT
         "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
         "title_norm", "format", "year", "is_dubbed",
         "episode_history", "archived_at", "created_at", "updated_at"
       FROM "catalog_anime_id_alias"
       WHERE "old_id" = ?
       LIMIT 1`,
      [cursor],
      queryOpts,
    );
    const rawAlias = aliasRes.rows[0] as Record<string, unknown> | undefined;
    if (!rawAlias) break;

    const aliasRecord: CatalogAnimeIdAliasRow = {
      old_id: toStringOrEmpty(rawAlias.old_id),
      current_id: toNullableString(rawAlias.current_id),
      anilist_id: toNullableInt(rawAlias.anilist_id),
      mal_id: toNullableInt(rawAlias.mal_id),
      kitsu_id: toNullableInt(rawAlias.kitsu_id),
      title_norm: toNullableString(rawAlias.title_norm),
      format: toNullableString(rawAlias.format),
      year: toNullableInt(rawAlias.year),
      is_dubbed: toBool(rawAlias.is_dubbed),
      episode_history: parseJsonUnknown(rawAlias.episode_history),
      archived_at: toNullableString(rawAlias.archived_at),
      created_at: toNullableString(rawAlias.created_at),
      updated_at: toNullableString(rawAlias.updated_at),
    };
    aliasRecords.push(aliasRecord);

    if (!aliasRecord.current_id) {
      break;
    }

    const activeRes = await executeTursoQuery(
      `SELECT ${TURSO_PUBLIC_ANIME_COLUMNS}
       FROM "catalog_anime" a
       WHERE a."id" = ? AND a."archived_at" IS NULL
       LIMIT 1`,
      [aliasRecord.current_id],
      queryOpts,
    );
    const activeRaw = activeRes.rows[0] as unknown as
      | RawTursoAnimeRow
      | undefined;
    if (activeRaw) {
      return {
        canonicalId: toStringOrEmpty(activeRaw.id),
        canonicalRow: mapRawAnimeRowToIdentity(activeRaw),
        visitedIds,
        aliasRecords,
      };
    }
    cursor = aliasRecord.current_id;
  }

  return {
    canonicalId: null,
    canonicalRow: null,
    visitedIds,
    aliasRecords,
  };
}

async function getTursoAllAliasIdsForCanonical(
  canonicalId: string,
  options?: TursoCatalogReadOptions,
): Promise<string[]> {
  const clean = canonicalId.trim();
  if (!clean) return [];
  const queryOpts = toQueryOpts(options);
  const found = new Set<string>();
  const frontier = [clean];

  for (let hop = 0; hop < 10 && frontier.length > 0; hop++) {
    const batch = frontier.splice(0, frontier.length);
    for (const chunk of chunkArray(batch, SQLITE_IN_CHUNK_SIZE)) {
      const { sql, args } = buildInClause(`"current_id"`, chunk);
      const res = await executeTursoQuery(
        `SELECT "old_id" FROM "catalog_anime_id_alias" WHERE ${sql}`,
        args,
        queryOpts,
      );
      for (const r of res.rows) {
        const oldId = toNullableString((r as Record<string, unknown>).old_id);
        if (oldId && !found.has(oldId) && oldId !== clean) {
          found.add(oldId);
          frontier.push(oldId);
        }
      }
    }
  }
  return Array.from(found);
}

/**
 * Resolve ID canônico e aliases exclusivamente nas tabelas públicas do Turso
 * (nunca acessa user_anime_tracking / user_custom_list_item / user_favorite).
 */
export async function resolveTursoAnimeCandidateIds(
  inputId: string,
  options?: TursoCatalogReadOptions,
): Promise<{
  canonicalId: string;
  candidateIds: string[];
  resolvedFromAliasId?: string;
  row: RawTursoAnimeRow | null;
}> {
  await assertTursoCatalogReadAdapterReady(options);
  const cleanId = inputId?.trim() ?? "";
  if (!cleanId) {
    return { canonicalId: "", candidateIds: [], row: null };
  }

  const queryOpts = toQueryOpts(options);
  const ids = new Set<string>([cleanId]);

  const fetchRawById = async (
    id: string,
    onlyActive = true,
  ): Promise<RawTursoAnimeRow | null> => {
    const res = await executeTursoQuery(
      `SELECT ${TURSO_PUBLIC_ANIME_COLUMNS}
       FROM "catalog_anime" a
       WHERE a."id" = ? ${onlyActive ? `AND a."archived_at" IS NULL` : ""}
       LIMIT 1`,
      [id],
      queryOpts,
    );
    return (res.rows[0] as unknown as RawTursoAnimeRow | undefined) ?? null;
  };

  // 1. Direct active ID match
  const directRaw = await fetchRawById(cleanId, true);
  if (directRaw) {
    const aliases = await getTursoAllAliasIdsForCanonical(cleanId, options);
    for (const a of aliases) ids.add(a);
    const ani = toNullableInt(directRaw.anilistId);
    const mal = toNullableInt(directRaw.malId);
    const kitsu = toNullableInt(directRaw.kitsuId);
    if (ani) ids.add(String(ani));
    if (mal) ids.add(String(mal));
    if (kitsu) ids.add(String(kitsu));
    return {
      canonicalId: toStringOrEmpty(directRaw.id),
      candidateIds: Array.from(ids),
      row: directRaw,
    };
  }

  // 2. Alias chain lookup
  const chain = await resolveTursoAliasChain(cleanId, options);
  if (chain.canonicalId && chain.canonicalRow) {
    const targetRaw = await fetchRawById(chain.canonicalId, true);
    const aliases = await getTursoAllAliasIdsForCanonical(chain.canonicalId, options);
    ids.add(chain.canonicalId);
    for (const a of aliases) ids.add(a);
    for (const v of chain.visitedIds) ids.add(v);
    if (targetRaw) {
      const ani = toNullableInt(targetRaw.anilistId);
      const mal = toNullableInt(targetRaw.malId);
      const kitsu = toNullableInt(targetRaw.kitsuId);
      if (ani) ids.add(String(ani));
      if (mal) ids.add(String(mal));
      if (kitsu) ids.add(String(kitsu));
    }
    return {
      canonicalId: chain.canonicalId,
      candidateIds: Array.from(ids),
      resolvedFromAliasId: chain.canonicalId !== cleanId ? cleanId : undefined,
      row: targetRaw,
    };
  }

  // 3. Recover metadata from tombstone alias or archived row for external/title fallback
  let meta: {
    anilistId: number | null;
    malId: number | null;
    kitsuId: number | null;
    titles: string[];
    format: string | null;
    year: number | null;
    isDubbed: boolean | null;
  } = {
    anilistId: parsePositiveIntId(cleanId),
    malId: cleanId.startsWith("mal-") ? parsePositiveIntId(cleanId.slice(4)) : null,
    kitsuId: cleanId.startsWith("kitsu-")
      ? parsePositiveIntId(cleanId.slice(6))
      : null,
    titles: [],
    format: null,
    year: null,
    isDubbed: inferIsDubbedFromTitles({ title: cleanId }),
  };

  if (chain.aliasRecords.length > 0) {
    const tail = chain.aliasRecords[chain.aliasRecords.length - 1];
    meta = {
      anilistId: tail.anilist_id ?? meta.anilistId,
      malId: tail.mal_id ?? meta.malId,
      kitsuId: tail.kitsu_id ?? meta.kitsuId,
      titles: tail.title_norm ? [tail.title_norm] : [],
      format: tail.format,
      year: tail.year,
      isDubbed: tail.is_dubbed,
    };
  } else {
    const archivedRaw = await fetchRawById(cleanId, false);
    if (archivedRaw && toNullableString(archivedRaw.archived_at)) {
      const ident = mapRawAnimeRowToIdentity(archivedRaw);
      meta = {
        anilistId: ident.anilistId ?? meta.anilistId,
        malId: ident.malId ?? meta.malId,
        kitsuId: ident.kitsuId ?? meta.kitsuId,
        titles: collectNormalizedTitles(ident),
        format: ident.format,
        year: ident.year,
        isDubbed: rowIsDubbed(ident),
      };
    }
  }

  // 4. External ID lookup among active rows
  if (meta.anilistId || meta.malId || meta.kitsuId) {
    const extConds: string[] = [];
    const extArgs: InValue[] = [];
    if (meta.anilistId) {
      extConds.push(`a."anilistId" = ?`);
      extArgs.push(meta.anilistId);
    }
    if (meta.malId) {
      extConds.push(`a."malId" = ?`);
      extArgs.push(meta.malId);
    }
    if (meta.kitsuId) {
      extConds.push(`a."kitsuId" = ?`);
      extArgs.push(meta.kitsuId);
    }

    const extRes = await executeTursoQuery(
      `SELECT ${TURSO_PUBLIC_ANIME_COLUMNS}
       FROM "catalog_anime" a
       WHERE a."archived_at" IS NULL
         AND (${extConds.join(" OR ")})`,
      extArgs,
      queryOpts,
    );

    const rows = extRes.rows as unknown as RawTursoAnimeRow[];
    const compatible = rows.filter((r) => {
      const ident = mapRawAnimeRowToIdentity(r);
      if (meta.isDubbed !== null && rowIsDubbed(ident) !== meta.isDubbed) {
        return false;
      }
      return true;
    });

    if (compatible.length === 1) {
      const target = compatible[0];
      const canonicalId = toStringOrEmpty(target.id);
      const aliases = await getTursoAllAliasIdsForCanonical(canonicalId, options);
      ids.add(canonicalId);
      for (const a of aliases) ids.add(a);
      const ani = toNullableInt(target.anilistId);
      const mal = toNullableInt(target.malId);
      const kitsu = toNullableInt(target.kitsuId);
      if (ani) ids.add(String(ani));
      if (mal) ids.add(String(mal));
      if (kitsu) ids.add(String(kitsu));
      return {
        canonicalId,
        candidateIds: Array.from(ids),
        resolvedFromAliasId: canonicalId !== cleanId ? cleanId : undefined,
        row: target,
      };
    }
  }

  // 5. Normalized title + format + year + isDubbed fallback
  if (meta.titles.length > 0) {
    const titleConds: string[] = [];
    const titleArgs: InValue[] = [];
    for (const normTitle of meta.titles) {
      if (!normTitle) continue;
      titleConds.push(
        `LOWER(COALESCE(a."title_norm", '')) = ?`,
        `LOWER(COALESCE(a."title", '')) = ?`,
      );
      titleArgs.push(normTitle, normTitle);
    }
    if (titleConds.length > 0) {
      const candRes = await executeTursoQuery(
        `SELECT ${TURSO_PUBLIC_ANIME_COLUMNS}
         FROM "catalog_anime" a
         WHERE a."archived_at" IS NULL
           AND (${titleConds.join(" OR ")})
         LIMIT 25`,
        titleArgs,
        queryOpts,
      );
      const candidates = (candRes.rows as unknown as RawTursoAnimeRow[]).filter(
        (r) => {
          const ident = mapRawAnimeRowToIdentity(r);
          if (meta.isDubbed !== null && rowIsDubbed(ident) !== meta.isDubbed) {
            return false;
          }
          return isTitleFallbackCompatible(
            {
              titleNorms: collectNormalizedTitles(ident),
              format: ident.format,
              year: ident.year,
              anilistId: ident.anilistId,
              malId: ident.malId,
              kitsuId: ident.kitsuId,
            },
            {
              format: meta.format,
              year: meta.year,
              anilistId: meta.anilistId,
              malId: meta.malId,
              kitsuId: meta.kitsuId,
            },
          );
        },
      );
      if (candidates.length === 1) {
        const target = candidates[0];
        const canonicalId = toStringOrEmpty(target.id);
        const aliases = await getTursoAllAliasIdsForCanonical(canonicalId, options);
        ids.add(canonicalId);
        for (const a of aliases) ids.add(a);
        return {
          canonicalId,
          candidateIds: Array.from(ids),
          resolvedFromAliasId: canonicalId !== cleanId ? cleanId : undefined,
          row: target,
        };
      }
    }
  }

  const backAliases = await getTursoAllAliasIdsForCanonical(cleanId, options);
  for (const a of backAliases) ids.add(a);

  return {
    canonicalId: cleanId,
    candidateIds: Array.from(ids),
    row: null,
  };
}

/**
 * Avalia `hasEpisode` e `hasDubbedEpisode` por animeId a partir dos episódios publicados reais
 * e suas fontes `'dub'` ativas em `episode_sources`.
 */
async function computeEpisodeFlagsByAnimeIds(
  animeRows: ReadonlyArray<RawTursoAnimeRow>,
  options?: TursoCatalogReadOptions,
  requirePlayable = false,
): Promise<Map<string, { hasEpisode: boolean; hasDubbedEpisode: boolean }>> {
  const result = new Map<
    string,
    { hasEpisode: boolean; hasDubbedEpisode: boolean }
  >();
  if (animeRows.length === 0) return result;

  const animeById = new Map<string, RawTursoAnimeRow>();
  for (const a of animeRows) {
    const id = toStringOrEmpty(a.id);
    if (id) {
      animeById.set(id, a);
      result.set(id, { hasEpisode: false, hasDubbedEpisode: false });
    }
  }

  const queryOpts = toQueryOpts(options);
  const animeIds = Array.from(animeById.keys());

  for (const chunk of chunkArray(animeIds, SQLITE_IN_CHUNK_SIZE)) {
    const { sql: inSql, args } = buildInClause(`e."animeId"`, chunk);
    const epRes = await executeTursoQuery(
      `SELECT
         e."id",
         e."animeId",
         e."seasonNumber",
         e."title",
         e."audio",
         e."videoUrl",
         e."videoUrl2",
         e."videoUrl3",
         e."videoUrl4",
         e."videoUrl5",
         e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
         cs."title" AS "seasonTitle",
         EXISTS (
           SELECT 1
           FROM "episode_sources" es
           WHERE es."episode_id" = e."id"
             AND es."lang" = 'dub'
             AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
         ) AS "hasValidDubSource"
       FROM "catalog_episode" e
       LEFT JOIN "catalog_season" cs
         ON cs."animeId" = e."animeId"
        AND cs."number" = e."seasonNumber"
       WHERE ${inSql}
         AND e."published" = 1`,
      args,
      queryOpts,
    );

    for (const raw of epRes.rows) {
      const r = raw as Record<string, unknown>;
      const animeId = toStringOrEmpty(r.animeId);
      const entry = result.get(animeId);
      if (!entry) continue;

      if (requirePlayable) {
        const playable = hasAnyPlayableSlot({
          videoUrl: toNullableString(r.videoUrl),
          videoUrl2: toNullableString(r.videoUrl2),
          videoUrl3: toNullableString(r.videoUrl3),
          videoUrl4: toNullableString(r.videoUrl4),
          videoUrl5: toNullableString(r.videoUrl5),
          hikariPlayerEpisodeId: toNullableString(r.hikariPlayerEpisodeId),
        });
        if (!playable) continue;
      }

      entry.hasEpisode = true;
      if (!entry.hasDubbedEpisode) {
        const animeRow = animeById.get(animeId);
        const dubbed = evaluateRowIsDubbed({
          audio: toNullableString(r.audio),
          hasValidDubSource: toBool(r.hasValidDubSource),
          episodeTitle: toNullableString(r.title),
          seasonTitle: toNullableString(r.seasonTitle),
          animeTitle: animeRow ? toNullableString(animeRow.title) : null,
          animeTitleRomaji: animeRow
            ? toNullableString(animeRow.titleRomaji)
            : null,
          animeTitleEnglish: animeRow
            ? toNullableString(animeRow.titleEnglish)
            : null,
          animeTitleNative: animeRow
            ? toNullableString(animeRow.titleNative)
            : null,
        });
        if (dubbed) {
          entry.hasDubbedEpisode = true;
        }
      }
    }
  }

  return result;
}

/**
 * Carrega linhas de índice de catálogo no Turso compatíveis com `loadCatalogIndex`.
 */
export async function loadTursoCatalogIndexRows(
  options?: TursoCatalogReadOptions,
): Promise<DbCatalogAnimeRow[]> {
  await assertTursoCatalogReadAdapterReady(options);
  const queryOpts = toQueryOpts(options);
  const res = await executeTursoQuery(
    `SELECT ${TURSO_PUBLIC_ANIME_COLUMNS}
     FROM "catalog_anime" a
     WHERE a."archived_at" IS NULL
     ORDER BY CASE WHEN a."updatedAt" IS NULL THEN 1 ELSE 0 END ASC, a."updatedAt" DESC, a."id" ASC`,
    [],
    queryOpts,
  );

  const rawRows = res.rows as unknown as RawTursoAnimeRow[];
  const flagsById = await computeEpisodeFlagsByAnimeIds(rawRows, options, false);

  return rawRows.map((r) => {
    const id = toStringOrEmpty(r.id);
    const flags = flagsById.get(id) ?? {
      hasEpisode: false,
      hasDubbedEpisode: false,
    };
    return mapRawAnimeRowToDbCatalogRow(r, flags);
  });
}

function isDubbedCatalogTitleRow(row: {
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
}): boolean {
  return /\b(dub|dublado|dublada)\b/i.test(
    `${row.title ?? ""} ${row.titleRomaji ?? ""} ${row.titleEnglish ?? ""} ${row.titleNative ?? ""}`,
  );
}

export async function loadTursoCatalogIndex(
  options?: TursoCatalogReadOptions,
): Promise<CatalogIndex | null> {
  const rows = await loadTursoCatalogIndexRows(options);
  if (rows.length === 0) return null;

  const byId = new Map<string, DbCatalogAnimeRow>();
  const byAnilistId = new Map<number, DbCatalogAnimeRow>();
  const byMalId = new Map<number, DbCatalogAnimeRow>();
  const byKitsuId = new Map<number, DbCatalogAnimeRow>();

  for (const row of rows) {
    if (row.hidden) continue;
    if (!byId.has(row.id)) {
      byId.set(row.id, row);
    }
    if (isDubbedCatalogTitleRow(row)) {
      continue;
    }
    if (
      typeof row.anilistId === "number" &&
      row.anilistId > 0 &&
      !byAnilistId.has(row.anilistId)
    ) {
      byAnilistId.set(row.anilistId, row);
    }
    if (
      typeof row.malId === "number" &&
      row.malId > 0 &&
      !byMalId.has(row.malId)
    ) {
      byMalId.set(row.malId, row);
    }
    if (
      typeof row.kitsuId === "number" &&
      row.kitsuId > 0 &&
      !byKitsuId.has(row.kitsuId)
    ) {
      byKitsuId.set(row.kitsuId, row);
    }
  }

  return { byId, byAnilistId, byMalId, byKitsuId };
}

/**
 * Listagem pública paginada de animes com ordenação determinística e limite máximo.
 */
export async function listTursoPublicCatalogAnimes(
  input?: TursoPublicAnimeListInput,
  options?: TursoCatalogReadOptions,
): Promise<TursoPublicAnimeListResult> {
  await assertTursoCatalogReadAdapterReady(options);
  const page = clampInt(input?.page, 1, 1, 100_000);
  const pageSize = clampInt(
    input?.pageSize,
    TURSO_READ_DEFAULT_PAGE_SIZE,
    1,
    TURSO_READ_MAX_PAGE_SIZE,
  );
  const queryOpts = toQueryOpts(options);
  const visCtx = await resolveTursoVisibilityContext(options);

  const conds: string[] = [
    `a."archived_at" IS NULL`,
    `COALESCE(a."hidden", 0) = 0`,
    `UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`,
  ];
  const args: InValue[] = [];

  if (input?.format?.trim()) {
    conds.push(`UPPER(TRIM(COALESCE(a."format", ''))) = ?`);
    args.push(input.format.trim().toUpperCase());
  }
  if (input?.status?.trim()) {
    conds.push(`UPPER(TRIM(COALESCE(a."status", ''))) = ?`);
    args.push(input.status.trim().toUpperCase());
  }
  if (input?.season?.trim()) {
    conds.push(`UPPER(TRIM(COALESCE(a."season", ''))) = ?`);
    args.push(input.season.trim().toUpperCase());
  }
  if (typeof input?.year === "number" && Number.isFinite(input.year)) {
    conds.push(`a."year" = ?`);
    args.push(Math.trunc(input.year));
  }
  if (input?.onlyWithEpisodes) {
    conds.push(
      `EXISTS (SELECT 1 FROM "catalog_episode" e WHERE e."animeId" = a."id" AND e."published" = 1)`,
    );
  }
  const genreFilter = input?.genre?.trim().toLowerCase();
  if (genreFilter) {
    conds.push(`LOWER(COALESCE(a."genres", '')) LIKE ?`);
    args.push(`%${escapeSqlLike(genreFilter)}%`);
  }
  if (visCtx.blockedCatalogIds && visCtx.blockedCatalogIds.size > 0) {
    const { sql: notInSql, args: notInArgs } = buildInClause(`a."id"`, Array.from(visCtx.blockedCatalogIds));
    conds.push(`NOT (${notInSql})`);
    args.push(...notInArgs);
  }
  if (visCtx.blockedAnilistIds && visCtx.blockedAnilistIds.size > 0) {
    const { sql: notInSql, args: notInArgs } = buildInClause(`a."anilistId"`, Array.from(visCtx.blockedAnilistIds));
    conds.push(`(a."anilistId" IS NULL OR NOT (${notInSql}))`);
    args.push(...notInArgs);
  }

  const countRes = await executeTursoQuery(
    `SELECT COUNT(*) AS cnt FROM "catalog_anime" a WHERE ${conds.join(" AND ")}`,
    args,
    queryOpts,
  );
  const totalCount = Number((countRes.rows[0] as Record<string, unknown>)?.cnt ?? 0) || 0;
  const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 1;
  const offset = (page - 1) * pageSize;

  const res = await executeTursoQuery(
    `SELECT ${TURSO_PUBLIC_ANIME_COLUMNS}
     FROM "catalog_anime" a
     WHERE ${conds.join(" AND ")}
     ORDER BY COALESCE(a."popularity", 0) DESC,
              CASE WHEN a."updatedAt" IS NULL THEN 1 ELSE 0 END ASC,
              a."updatedAt" DESC,
              a."id" ASC
     LIMIT ? OFFSET ?`,
    [...args, pageSize, offset],
    queryOpts,
  );

  const pageRows = (res.rows as unknown as RawTursoAnimeRow[]).filter((r) => {
    const id = toStringOrEmpty(r.id);
    const origin = normalizeCountryOfOrigin(toNullableString(r.country_of_origin));
    if (isConfirmedDonghuaOrigin(origin)) return false;
    if (
      isPubliclyBlockedAnime(
        {
          id,
          anilistId: toNullableInt(r.anilistId),
          malId: toNullableInt(r.malId),
          kitsuId: toNullableInt(r.kitsuId),
          countryOfOrigin: origin,
          duplicateOfId: toNullableString(r.duplicate_of_id),
        },
        visCtx,
      )
    ) {
      return false;
    }
    return true;
  });

  const flagsById = await computeEpisodeFlagsByAnimeIds(pageRows, options, false);
  const items = pageRows.map((r) => {
    const id = toStringOrEmpty(r.id);
    const flags = flagsById.get(id) ?? {
      hasEpisode: false,
      hasDubbedEpisode: false,
    };
    return mapRawAnimeRowToSlim(r, {
      hasEpisode: flags.hasEpisode,
      isDubbed: flags.hasDubbedEpisode,
    });
  });

  return {
    items,
    totalCount,
    page,
    pageSize,
    totalPages,
  };
}

/**
 * Busca detalhes completos de anime por ID ou alias histórico, incluindo temporadas ordenadas
 * e episódios estritamente publicados (`published = 1`). Nunca inclui `manual_fields` ou `authorId`.
 */
export async function buildTursoLocalAnimeById(
  animeId: string,
  options?: TursoCatalogReadOptions,
): Promise<Anime | null> {
  await assertTursoCatalogReadAdapterReady(options);
  const cleanId = animeId?.trim();
  if (!cleanId) return null;

  const visCtx = await resolveTursoVisibilityContext(options);
  if (!options?.includeBlocked && isPubliclyBlockedId(cleanId, visCtx)) {
    return null;
  }

  const candidateLookup = await resolveTursoAnimeCandidateIds(cleanId, options);
  const row = candidateLookup.row;
  if (!row) return null;

  const canonicalId = toStringOrEmpty(row.id);
  if (!options?.includeBlocked) {
    if (toBool(row.hidden) || toNullableString(row.archived_at)) {
      return null;
    }
    const origin = normalizeCountryOfOrigin(toNullableString(row.country_of_origin));
    if (
      isPubliclyBlockedAnime(
        {
          id: canonicalId,
          resolvedFromAliasId: candidateLookup.resolvedFromAliasId ?? cleanId,
          resolvedAliasIds: candidateLookup.candidateIds,
          anilistId: toNullableInt(row.anilistId),
          malId: toNullableInt(row.malId),
          kitsuId: toNullableInt(row.kitsuId),
          countryOfOrigin: origin,
          duplicateOfId: toNullableString(row.duplicate_of_id),
        },
        visCtx,
      )
    ) {
      return null;
    }
  }

  const queryOpts = toQueryOpts(options);
  const [seasonRes, episodeRes] = await Promise.all([
    executeTursoQuery(
      `SELECT "number", "title", "position"
       FROM "catalog_season"
       WHERE "animeId" = ?
       ORDER BY "position" ASC, "number" ASC`,
      [canonicalId],
      queryOpts,
    ),
    executeTursoQuery(
      `SELECT
         "id", "animeId", "seasonNumber", "number", "title", "thumbnail",
         "duration", "synopsis", "videoUrl", "videoUrl2",
         "videoUrl3", "videoUrl4", "videoUrl5",
         "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
         "audio",
         EXISTS (
           SELECT 1
           FROM "episode_sources" es
           WHERE es."episode_id" = "catalog_episode"."id"
             AND es."lang" = 'dub'
             AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
         ) AS "hasValidDubSource",
         "opening_start_seconds" AS "openingStartSeconds",
         "opening_end_seconds" AS "openingEndSeconds",
         "published", "publishedAt", "createdAt", "updatedAt",
         COALESCE("badge_lancamento", 0) AS "badgeLancamento",
         COALESCE("badge_novo", 0) AS "badgeNovo",
         COALESCE("badge_final", 0) AS "badgeFinal"
       FROM "catalog_episode"
       WHERE "animeId" = ? AND "published" = 1
       ORDER BY "seasonNumber" ASC, "number" ASC`,
      [canonicalId],
      queryOpts,
    ),
  ]);

  const seasonOrder: number[] = [];
  const seasonMap = new Map<number, Season>();
  for (const sRaw of seasonRes.rows) {
    const s = sRaw as Record<string, unknown>;
    const num = toNumberOr(s.number, 1);
    seasonOrder.push(num);
    seasonMap.set(num, {
      id: `s-${canonicalId}-${num}`,
      number: num,
      title: toNullableString(s.title) || `Temporada ${num}`,
      episodes: [],
    });
  }

  const rawEpRows = episodeRes.rows as unknown as RawTursoEpisodeRow[];
  for (const epRaw of rawEpRows) {
    const ep = mapRawEpisodeRowToCatalogItem(epRaw);
    let targetSeason = seasonMap.get(ep.seasonNumber);
    if (!targetSeason) {
      targetSeason = {
        id: `s-${canonicalId}-${ep.seasonNumber}`,
        number: ep.seasonNumber,
        title: `Temporada ${ep.seasonNumber}`,
        episodes: [],
      };
      seasonMap.set(ep.seasonNumber, targetSeason);
      seasonOrder.push(ep.seasonNumber);
    }
    targetSeason.episodes.push({
      id: ep.id,
      number: ep.number,
      title: ep.title?.trim() || `Episódio ${ep.number}`,
      thumbnail: ep.thumbnail || undefined,
      duration: ep.duration || undefined,
      synopsis: ep.synopsis || undefined,
      videoUrl: ep.videoUrl || undefined,
      videoUrl2: ep.videoUrl2 || undefined,
      videoUrl3: ep.videoUrl3 || undefined,
      videoUrl4: ep.videoUrl4 || undefined,
      videoUrl5: ep.videoUrl5 || undefined,
      hikariPlayerEpisodeId: ep.hikariPlayerEpisodeId || undefined,
      audio: normalizeEpisodeAudio(ep.audio) ?? undefined,
      ...(ep.hasValidDubSource ? { hasValidDubSource: true } : {}),
      published: true,
      recentBadges: normalizeAnimeRecentBadges({
        lancamento: Boolean(ep.badgeLancamento),
        novo: Boolean(ep.badgeNovo),
        final: Boolean(ep.badgeFinal),
      }),
      aired: ep.publishedAt
        ? new Date(ep.publishedAt).toLocaleDateString("pt-BR")
        : undefined,
    });
  }

  const orderedSeasons = seasonOrder
    .map((num) => seasonMap.get(num))
    .filter((s): s is Season => Boolean(s));

  const slim = mapRawAnimeRowToSlim(row, {
    hasEpisode: rawEpRows.length > 0,
    isDubbed: rawEpRows.some((ep) =>
      evaluateRowIsDubbed({
        audio: toNullableString(ep.audio),
        hasValidDubSource: toBool(ep.hasValidDubSource),
        episodeTitle: toNullableString(ep.title),
        seasonTitle: seasonMap.get(toNumberOr(ep.seasonNumber, 1))?.title ?? null,
        animeTitle: toNullableString(row.title),
        animeTitleRomaji: toNullableString(row.titleRomaji),
        animeTitleEnglish: toNullableString(row.titleEnglish),
        animeTitleNative: toNullableString(row.titleNative),
      }),
    ),
  });

  return {
    ...slim,
    studios: [],
    streamingEpisodes: [],
    seasons:
      orderedSeasons.length > 0
        ? orderedSeasons
        : [{ id: `s-${canonicalId}-1`, number: 1, title: "Temporada 1", episodes: [] }],
    recommendations: [],
    characters: [],
    staff: [],
    resolvedFromAliasId:
      candidateLookup.resolvedFromAliasId ??
      (cleanId !== canonicalId ? cleanId : undefined),
    resolvedAliasIds: candidateLookup.candidateIds,
  };
}

export const getTursoCatalogAnimeById = buildTursoLocalAnimeById;

/**
 * Consulta detalhes públicos de anime por identificador externo (anilistId / malId / kitsuId).
 */
export async function getTursoCatalogAnimeByExternalId(
  externalIds: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
  },
  options?: TursoCatalogReadOptions,
): Promise<Anime | null> {
  await assertTursoCatalogReadAdapterReady(options);
  const ani = parsePositiveIntId(externalIds.anilistId);
  const mal = parsePositiveIntId(externalIds.malId);
  const kitsu = parsePositiveIntId(externalIds.kitsuId);
  if (!ani && !mal && !kitsu) return null;

  const conds: string[] = [];
  const args: InValue[] = [];
  if (ani) {
    conds.push(`a."anilistId" = ?`);
    args.push(ani);
  }
  if (mal) {
    conds.push(`a."malId" = ?`);
    args.push(mal);
  }
  if (kitsu) {
    conds.push(`a."kitsuId" = ?`);
    args.push(kitsu);
  }

  const res = await executeTursoQuery(
    `SELECT a."id"
     FROM "catalog_anime" a
     WHERE a."archived_at" IS NULL
       AND COALESCE(a."hidden", 0) = 0
       AND (${conds.join(" OR ")})
     ORDER BY CASE WHEN a."updatedAt" IS NULL THEN 1 ELSE 0 END ASC, a."updatedAt" DESC, a."id" ASC
     LIMIT 10`,
    args,
    toQueryOpts(options),
  );

  for (const r of res.rows) {
    const id = toNullableString((r as Record<string, unknown>).id);
    if (!id) continue;
    const anime = await buildTursoLocalAnimeById(id, options);
    if (anime) return anime;
  }
  return null;
}

/**
 * Consulta temporadas de um anime no Turso ordenadas por `position ASC, number ASC`.
 */
export async function getTursoAnimeSeasons(
  animeId: string,
  options?: TursoCatalogReadOptions,
): Promise<CatalogSeasonItem[]> {
  await assertTursoCatalogReadAdapterReady(options);
  const cleanId = animeId?.trim();
  if (!cleanId) return [];

  const visCtx = await resolveTursoVisibilityContext(options);
  if (!options?.includeBlocked && isPubliclyBlockedId(cleanId, visCtx)) {
    return [];
  }

  const candidateInfo = await resolveTursoAnimeCandidateIds(cleanId, options);
  const candidateIds = candidateInfo.candidateIds.filter(Boolean);
  if (candidateIds.length === 0) return [];
  if (
    !options?.includeBlocked &&
    candidateIds.some((cid) => isPubliclyBlockedId(cid, visCtx))
  ) {
    return [];
  }
  if (
    !options?.includeBlocked &&
    candidateInfo.row &&
    (toBool(candidateInfo.row.hidden) ||
      toNullableString(candidateInfo.row.archived_at) ||
      isPubliclyBlockedAnime(
        {
          id: toStringOrEmpty(candidateInfo.row.id),
          anilistId: toNullableInt(candidateInfo.row.anilistId),
          malId: toNullableInt(candidateInfo.row.malId),
          kitsuId: toNullableInt(candidateInfo.row.kitsuId),
          countryOfOrigin: toNullableString(candidateInfo.row.country_of_origin),
          duplicateOfId: toNullableString(candidateInfo.row.duplicate_of_id),
        },
        visCtx,
      ))
  ) {
    return [];
  }

  const { sql: inSql, args } = buildInClause(`s."animeId"`, candidateIds);
  const res = await executeTursoQuery(
    `SELECT s."animeId", s."number", s."title", s."position", s."createdAt"
     FROM "catalog_season" s
     INNER JOIN "catalog_anime" a ON a."id" = s."animeId"
     WHERE ${inSql}
       AND a."archived_at" IS NULL
       ${options?.includeBlocked ? "" : `AND COALESCE(a."hidden", 0) = 0`}
     ORDER BY s."position" ASC, s."number" ASC`,
    args,
    toQueryOpts(options),
  );

  return res.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      animeId: toStringOrEmpty(row.animeId),
      number: toNumberOr(row.number, 1),
      title: toNullableString(row.title),
      position: toNumberOr(row.position, 0),
      createdAt: toNullableString(row.createdAt) ?? undefined,
    };
  });
}

/**
 * Consulta temporadas e episódios estritamente PUBLICADOS (`published = 1`) de um anime no Turso.
 */
export async function getTursoPublishedEpisodes(
  animeId: string,
  options?: TursoCatalogReadOptions & { includeUnpublished?: boolean },
): Promise<CatalogEpisodesResult> {
  if (options?.includeUnpublished) {
    throw new TursoError(
      "O adaptador público do Turso não permite leitura de episódios não publicados.",
      "CONFIG_ERROR",
    );
  }

  await assertTursoCatalogReadAdapterReady(options);
  const cleanId = animeId?.trim();
  if (!cleanId) {
    return { animeId: "", seasons: [], episodes: [] };
  }

  const visCtx = await resolveTursoVisibilityContext(options);
  if (!options?.includeBlocked && isPubliclyBlockedId(cleanId, visCtx)) {
    return { animeId: cleanId, seasons: [], episodes: [] };
  }

  const candidateInfo = await resolveTursoAnimeCandidateIds(cleanId, options);
  const candidateIds = candidateInfo.candidateIds.filter(Boolean);
  if (candidateIds.length === 0) {
    return { animeId: cleanId, seasons: [], episodes: [] };
  }
  if (
    !options?.includeBlocked &&
    candidateIds.some((cid) => isPubliclyBlockedId(cid, visCtx))
  ) {
    return { animeId: cleanId, seasons: [], episodes: [] };
  }
  if (
    !options?.includeBlocked &&
    candidateInfo.row &&
    (toBool(candidateInfo.row.hidden) ||
      toNullableString(candidateInfo.row.archived_at) ||
      isPubliclyBlockedAnime(
        {
          id: toStringOrEmpty(candidateInfo.row.id),
          anilistId: toNullableInt(candidateInfo.row.anilistId),
          malId: toNullableInt(candidateInfo.row.malId),
          kitsuId: toNullableInt(candidateInfo.row.kitsuId),
          countryOfOrigin: toNullableString(candidateInfo.row.country_of_origin),
          duplicateOfId: toNullableString(candidateInfo.row.duplicate_of_id),
        },
        visCtx,
      ))
  ) {
    return { animeId: cleanId, seasons: [], episodes: [] };
  }

  const queryOpts = toQueryOpts(options);
  const { sql: epInSql, args: epArgs } = buildInClause(`e."animeId"`, candidateIds);
  const { sql: seasonInSql, args: seasonArgs } = buildInClause(
    `s."animeId"`,
    candidateIds,
  );
  const hiddenFilter = options?.includeBlocked
    ? ""
    : `AND COALESCE(a."hidden", 0) = 0`;

  const [epRes, seasonRes] = await Promise.all([
    executeTursoQuery(
      `SELECT
         e."id", e."animeId", e."seasonNumber", e."number", e."title", e."thumbnail",
         e."duration", e."synopsis", e."videoUrl", e."videoUrl2",
         e."videoUrl3", e."videoUrl4", e."videoUrl5",
         e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
         e."audio",
         EXISTS (
           SELECT 1
           FROM "episode_sources" es
           WHERE es."episode_id" = e."id"
             AND es."lang" = 'dub'
             AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
         ) AS "hasValidDubSource",
         e."opening_start_seconds" AS "openingStartSeconds",
         e."opening_end_seconds" AS "openingEndSeconds",
         e."published", e."publishedAt", e."createdAt", e."updatedAt",
         COALESCE(e."badge_lancamento", 0) AS "badgeLancamento",
         COALESCE(e."badge_novo", 0) AS "badgeNovo",
         COALESCE(e."badge_final", 0) AS "badgeFinal"
       FROM "catalog_episode" e
       INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
       WHERE ${epInSql}
         AND e."published" = 1
         AND a."archived_at" IS NULL
         ${hiddenFilter}
       ORDER BY e."seasonNumber" ASC, e."number" ASC`,
      epArgs,
      queryOpts,
    ),
    executeTursoQuery(
      `SELECT s."animeId", s."number", s."title", s."position", s."createdAt"
       FROM "catalog_season" s
       INNER JOIN "catalog_anime" a ON a."id" = s."animeId"
       WHERE ${seasonInSql}
         AND a."archived_at" IS NULL
         ${hiddenFilter}
       ORDER BY s."position" ASC, s."number" ASC`,
      seasonArgs,
      queryOpts,
    ),
  ]);

  return {
    animeId: cleanId,
    seasons: seasonRes.rows.map((r) => {
      const row = r as Record<string, unknown>;
      return {
        animeId: toStringOrEmpty(row.animeId),
        number: toNumberOr(row.number, 1),
        title: toNullableString(row.title),
        position: toNumberOr(row.position, 0),
        createdAt: toNullableString(row.createdAt) ?? undefined,
      };
    }),
    episodes: (epRes.rows as unknown as RawTursoEpisodeRow[]).map(
      mapRawEpisodeRowToCatalogItem,
    ),
  };
}

/**
 * Listagem global de episódios públicos no Turso (usada por caches gerais / compatibilidade).
 */
export async function getTursoPublicCatalogEpisodes(
  params?: { limit?: number; offset?: number },
  options?: TursoCatalogReadOptions,
): Promise<PublicEpisodesResult> {
  await assertTursoCatalogReadAdapterReady(options);
  const limit = clampInt(
    params?.limit,
    TURSO_READ_MAX_EPISODES_LIMIT,
    1,
    TURSO_READ_MAX_EPISODES_LIMIT,
  );
  const offset = clampInt(params?.offset, 0, 0, 1_000_000);
  const visCtx = await resolveTursoVisibilityContext(options);

  const res = await executeTursoQuery(
    `SELECT
       e."id",
       e."animeId",
       e."seasonNumber",
       e."number",
       e."title",
       e."thumbnail",
       e."duration",
       e."synopsis",
       e."videoUrl",
       e."videoUrl2",
       e."videoUrl3",
       e."videoUrl4",
       e."videoUrl5",
       e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
       e."audio",
       EXISTS (
         SELECT 1
         FROM "episode_sources" es
         WHERE es."episode_id" = e."id"
           AND es."lang" = 'dub'
           AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
       ) AS "hasValidDubSource",
       e."opening_start_seconds" AS "openingStartSeconds",
       e."opening_end_seconds" AS "openingEndSeconds",
       e."published",
       e."publishedAt",
       e."createdAt",
       e."updatedAt",
       COALESCE(e."badge_lancamento", 0) AS "badgeLancamento",
       COALESCE(e."badge_novo", 0) AS "badgeNovo",
       COALESCE(e."badge_final", 0) AS "badgeFinal",
       a."title" AS "animeTitle",
       a."titleRomaji" AS "animeTitleRomaji",
       a."titleEnglish" AS "animeTitleEnglish",
       a."titleNative" AS "animeTitleNative",
       a."cover" AS "animeCover",
       a."banner" AS "animeBanner",
       a."status" AS "animeStatus",
       a."episodesCount" AS "animeEpisodesCount",
       a."createdAt" AS "animeCreatedAt",
       a."updatedAt" AS "animeUpdatedAt",
       a."anilistId" AS "animeAnilistId",
       a."malId" AS "animeMalId",
       a."kitsuId" AS "animeKitsuId",
       a."country_of_origin" AS "animeCountryOfOrigin",
       a."duplicate_of_id" AS "animeDuplicateOfId",
       s."title" AS "seasonTitle"
     FROM "catalog_episode" e
     INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
     LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
     WHERE e."published" = 1
       AND a."archived_at" IS NULL
       AND COALESCE(a."hidden", 0) = 0
       AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'
     ORDER BY CASE WHEN e."publishedAt" IS NULL THEN 1 ELSE 0 END ASC,
              e."publishedAt" DESC,
              e."createdAt" DESC,
              e."seasonNumber" DESC,
              e."number" DESC
     LIMIT ? OFFSET ?`,
    [limit, offset],
    toQueryOpts(options),
  );

  const mapped = (res.rows as unknown as RawTursoJoinedEpisodeRow[]).map(
    mapRawJoinedEpisodeRowToPublicRow,
  );
  const episodes = mapped.filter(
    (row) =>
      !isPubliclyBlockedAnime(
        {
          id: row.animeId,
          animeId: row.animeId,
          animeAnilistId: row.animeAnilistId,
          animeMalId: row.animeMalId,
          animeKitsuId: row.animeKitsuId,
          animeCountryOfOrigin: row.animeCountryOfOrigin,
          duplicateOfId: row.animeDuplicateOfId,
        },
        visCtx,
      ),
  );

  return {
    status: episodes.length > 0 ? "success" : "empty",
    episodes,
    total: episodes.length,
  };
}

/**
 * Consulta paginada server-side de episódios públicos no Turso para `/episodes`.
 * Aplica cap máximo de `pageSize` (100), validação rigorosa de URLs reproduzíveis,
 * visibilidade pública e busca segura parametrizada (incluindo aliases e número exato de episódio).
 */
export async function getTursoPaginatedPublicEpisodes(
  input?: PaginatedPublicEpisodesInput,
  options?: TursoCatalogReadOptions,
): Promise<PaginatedPublicEpisodesResult> {
  const page = clampInt(input?.page, 1, 1, 100_000);
  const pageSize = clampInt(
    input?.pageSize,
    TURSO_READ_DEFAULT_PAGE_SIZE,
    1,
    TURSO_READ_MAX_PAGE_SIZE,
  );

  await assertTursoCatalogReadAdapterReady(options);
  const visCtx = await resolveTursoVisibilityContext(options);
  const queryOpts = toQueryOpts(options);

  const cleanAnimeId =
    typeof input?.animeId === "string" ? input.animeId.trim() : "";
  const parsedSearch = parseEpisodeSearchQuery(input?.q);

  const conds: string[] = [
    `e."published" = 1`,
    `a."archived_at" IS NULL`,
    `COALESCE(a."hidden", 0) = 0`,
    `UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`,
    `(
      NULLIF(TRIM(COALESCE(e."videoUrl", '')), '') IS NOT NULL
      OR NULLIF(TRIM(COALESCE(e."videoUrl2", '')), '') IS NOT NULL
      OR NULLIF(TRIM(COALESCE(e."videoUrl3", '')), '') IS NOT NULL
      OR NULLIF(TRIM(COALESCE(e."videoUrl4", '')), '') IS NOT NULL
      OR NULLIF(TRIM(COALESCE(e."videoUrl5", '')), '') IS NOT NULL
      OR NULLIF(TRIM(COALESCE(e."hikari_player_episode_id", '')), '') IS NOT NULL
    )`,
  ];
  const args: InValue[] = [];

  if (cleanAnimeId && cleanAnimeId.toLowerCase() !== "all") {
    conds.push(`e."animeId" = ?`);
    args.push(cleanAnimeId);
  }

  if (parsedSearch.hasQuery && parsedSearch.likePattern) {
    const searchConds = [
      `COALESCE(a."title", '') LIKE ? ESCAPE '\\'`,
      `COALESCE(a."titleRomaji", '') LIKE ? ESCAPE '\\'`,
      `COALESCE(a."titleEnglish", '') LIKE ? ESCAPE '\\'`,
      `COALESCE(a."titleNative", '') LIKE ? ESCAPE '\\'`,
      `COALESCE(a."title_norm", '') LIKE ? ESCAPE '\\'`,
      `COALESCE(a."search_blob", '') LIKE ? ESCAPE '\\'`,
      `COALESCE(e."title", '') LIKE ? ESCAPE '\\'`,
      `EXISTS (SELECT 1 FROM "anime_alias" aa WHERE aa."anime_id" = a."id" AND COALESCE(aa."alias_norm", '') LIKE ? ESCAPE '\\')`,
    ];
    for (let i = 0; i < 8; i++) {
      args.push(parsedSearch.likePattern);
    }
    if (parsedSearch.exactEpisodeNumber !== null) {
      searchConds.push(`e."number" = ?`);
      args.push(parsedSearch.exactEpisodeNumber);
    }
    conds.push(`(${searchConds.join(" OR ")})`);
  }

  const res = await executeTursoQuery(
    `SELECT
       e."id",
       e."animeId",
       e."seasonNumber",
       e."number",
       e."title",
       e."thumbnail",
       e."duration",
       e."synopsis",
       e."videoUrl",
       e."videoUrl2",
       e."videoUrl3",
       e."videoUrl4",
       e."videoUrl5",
       e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
       e."audio",
       EXISTS (
         SELECT 1
         FROM "episode_sources" es
         WHERE es."episode_id" = e."id"
           AND es."lang" = 'dub'
           AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
       ) AS "hasValidDubSource",
       e."opening_start_seconds" AS "openingStartSeconds",
       e."opening_end_seconds" AS "openingEndSeconds",
       e."published",
       e."publishedAt",
       e."createdAt",
       e."updatedAt",
       COALESCE(e."badge_lancamento", 0) AS "badgeLancamento",
       COALESCE(e."badge_novo", 0) AS "badgeNovo",
       COALESCE(e."badge_final", 0) AS "badgeFinal",
       a."title" AS "animeTitle",
       a."titleRomaji" AS "animeTitleRomaji",
       a."titleEnglish" AS "animeTitleEnglish",
       a."titleNative" AS "animeTitleNative",
       a."cover" AS "animeCover",
       a."banner" AS "animeBanner",
       a."status" AS "animeStatus",
       a."episodesCount" AS "animeEpisodesCount",
       a."createdAt" AS "animeCreatedAt",
       a."updatedAt" AS "animeUpdatedAt",
       a."anilistId" AS "animeAnilistId",
       a."malId" AS "animeMalId",
       a."kitsuId" AS "animeKitsuId",
       a."country_of_origin" AS "animeCountryOfOrigin",
       a."duplicate_of_id" AS "animeDuplicateOfId",
       s."title" AS "seasonTitle"
     FROM "catalog_episode" e
     INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
     LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
     WHERE ${conds.join(" AND ")}
     ORDER BY CASE WHEN e."publishedAt" IS NULL THEN 1 ELSE 0 END ASC,
              e."publishedAt" DESC,
              e."createdAt" DESC,
              e."seasonNumber" DESC,
              e."number" DESC,
              e."id" DESC`,
    args,
    queryOpts,
  );

  const verifiedRows = (res.rows as unknown as RawTursoJoinedEpisodeRow[])
    .map(mapRawJoinedEpisodeRowToPublicRow)
    .filter(
      (row) =>
        hasAnyPlayableSlot(row) &&
        !isPubliclyBlockedAnime(
          {
            id: row.animeId,
            animeId: row.animeId,
            animeAnilistId: row.animeAnilistId,
            animeMalId: row.animeMalId,
            animeKitsuId: row.animeKitsuId,
            animeCountryOfOrigin: row.animeCountryOfOrigin,
            duplicateOfId: row.animeDuplicateOfId,
          },
          visCtx,
        ),
    );

  const totalCount = verifiedRows.length;
  const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 0;
  const offset = (page - 1) * pageSize;
  const episodes = verifiedRows.slice(offset, offset + pageSize);

  return {
    status: episodes.length > 0 ? "success" : "empty",
    episodes,
    totalCount,
    page,
    pageSize,
    totalPages,
  };
}

/**
 * Opções de filtro de animes que possuem ao menos 1 episódio publicado e reproduzível.
 */
export async function getTursoPublicCatalogAnimeOptions(
  options?: TursoCatalogReadOptions,
): Promise<PublicCatalogAnimeOption[]> {
  await assertTursoCatalogReadAdapterReady(options);
  const visCtx = await resolveTursoVisibilityContext(options);

  const res = await executeTursoQuery(
    `SELECT
       a."id",
       a."anilistId",
       a."malId",
       a."kitsuId",
       a."country_of_origin" AS "countryOfOrigin",
       a."duplicate_of_id" AS "duplicateOfId",
       COALESCE(
         NULLIF(TRIM(a."title"), ''),
         NULLIF(TRIM(a."titleRomaji"), ''),
         NULLIF(TRIM(a."titleEnglish"), ''),
         NULLIF(TRIM(a."titleNative"), ''),
         'Anime'
       ) AS "resolvedTitle",
       e."videoUrl",
       e."videoUrl2",
       e."videoUrl3",
       e."videoUrl4",
       e."videoUrl5",
       e."hikari_player_episode_id" AS "hikariPlayerEpisodeId"
     FROM "catalog_anime" a
     INNER JOIN "catalog_episode" e ON e."animeId" = a."id"
     WHERE a."archived_at" IS NULL
       AND COALESCE(a."hidden", 0) = 0
       AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'
       AND e."published" = 1`,
    [],
    toQueryOpts(options),
  );

  const optionsById = new Map<string, PublicCatalogAnimeOption>();
  for (const raw of res.rows) {
    const r = raw as Record<string, unknown>;
    const id = toStringOrEmpty(r.id);
    if (!id || optionsById.has(id)) continue;

    const playable = hasAnyPlayableSlot({
      videoUrl: toNullableString(r.videoUrl),
      videoUrl2: toNullableString(r.videoUrl2),
      videoUrl3: toNullableString(r.videoUrl3),
      videoUrl4: toNullableString(r.videoUrl4),
      videoUrl5: toNullableString(r.videoUrl5),
      hikariPlayerEpisodeId: toNullableString(r.hikariPlayerEpisodeId),
    });
    if (!playable) continue;

    if (
      isPubliclyBlockedAnime(
        {
          id,
          anilistId: toNullableInt(r.anilistId),
          malId: toNullableInt(r.malId),
          kitsuId: toNullableInt(r.kitsuId),
          countryOfOrigin: toNullableString(r.countryOfOrigin),
          duplicateOfId: toNullableString(r.duplicateOfId),
        },
        visCtx,
      )
    ) {
      continue;
    }

    optionsById.set(id, {
      id,
      title: toNullableString(r.resolvedTitle) || "Anime",
    });
  }

  return Array.from(optionsById.values()).sort((a, b) => {
    const cmp = a.title.toLowerCase().localeCompare(b.title.toLowerCase());
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
}

/**
 * Busca pública no Turso por `title_norm`, `search_blob`, títulos e `anime_alias.alias_norm`.
 * Parametrizada, determinística (`hasEpisode DESC, updatedAt DESC, id ASC`) e limitada a no máximo 50 itens.
 */
export async function searchTursoCatalogAnimes(
  query: string,
  limit = 12,
  options?: TursoCatalogReadOptions,
): Promise<SlimAnime[]> {
  await assertTursoCatalogReadAdapterReady(options);
  const clean = normalizeSearchText(query);
  if (!clean || clean.length < 2) return [];

  const safeLimit = clampInt(limit, 12, 1, TURSO_READ_MAX_SEARCH_LIMIT);
  const includeBlocked = Boolean(options?.includeBlocked);
  const visCtx = await resolveTursoVisibilityContext(options);
  const queryOpts = toQueryOpts(options);

  const likeRaw = `%${escapeSqlLike(query.trim())}%`;
  const likeNorm = `%${escapeSqlLike(clean)}%`;

  const res = await executeTursoQuery(
    `SELECT DISTINCT ${TURSO_PUBLIC_ANIME_COLUMNS}
     FROM "catalog_anime" a
     LEFT JOIN "anime_alias" aa ON aa."anime_id" = a."id"
     WHERE ${includeBlocked ? "" : `COALESCE(a."hidden", 0) = 0 AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN' AND `}a."archived_at" IS NULL
       AND (
         LOWER(COALESCE(a."search_blob", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(a."title_norm", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(a."title", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(a."titleRomaji", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(a."titleEnglish", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(aa."alias_norm", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(aa."alias", '')) LIKE ? ESCAPE '\\'
       )
     ORDER BY (
       CASE WHEN EXISTS (
         SELECT 1 FROM "catalog_episode" e
         WHERE e."animeId" = a."id" AND e."published" = 1
       ) THEN 1 ELSE 0 END
     ) DESC,
     CASE WHEN a."updatedAt" IS NULL THEN 1 ELSE 0 END ASC,
     a."updatedAt" DESC,
     a."id" ASC
     LIMIT ?`,
    [
      likeNorm,
      likeNorm,
      likeRaw,
      likeRaw,
      likeRaw,
      likeNorm,
      likeRaw,
      safeLimit * 2,
    ],
    queryOpts,
  );

  const candidateRows = res.rows as unknown as RawTursoAnimeRow[];
  const flagsById = await computeEpisodeFlagsByAnimeIds(
    candidateRows,
    options,
    false,
  );

  const slimList = candidateRows.map((r) => {
    const id = toStringOrEmpty(r.id);
    const flags = flagsById.get(id) ?? {
      hasEpisode: false,
      hasDubbedEpisode: false,
    };
    return mapRawAnimeRowToSlim(r, {
      hasEpisode: flags.hasEpisode,
      isDubbed: flags.hasDubbedEpisode,
    });
  });

  if (includeBlocked) {
    return slimList.slice(0, safeLimit);
  }
  return filterPublicAnimes(slimList, visCtx).slice(0, safeLimit);
}

/**
 * Consulta "Animes Recém-Adicionados" da Home no Turso:
 * apenas animes ativos, visíveis (`hidden = 0`, não CN, não bloqueados),
 * com ao menos 1 episódio publicado e reproduzível, ordenados por `updatedAt DESC, createdAt DESC, id ASC`.
 */
export async function getTursoHomeRecentlyAdded(
  options?: TursoCatalogReadOptions,
): Promise<HomeRecentlyAddedResult> {
  try {
    await assertTursoCatalogReadAdapterReady(options);
    const visCtx = await resolveTursoVisibilityContext(options);
    const queryOpts = toQueryOpts(options);

    const res = await executeTursoQuery(
      `SELECT ${TURSO_PUBLIC_ANIME_COLUMNS}
       FROM "catalog_anime" a
       WHERE a."archived_at" IS NULL
         AND COALESCE(a."hidden", 0) = 0
         AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'
         AND EXISTS (
           SELECT 1
           FROM "catalog_episode" e
           WHERE e."animeId" = a."id"
             AND e."published" = 1
             AND (
               NULLIF(TRIM(COALESCE(e."videoUrl", '')), '') IS NOT NULL
               OR NULLIF(TRIM(COALESCE(e."videoUrl2", '')), '') IS NOT NULL
               OR NULLIF(TRIM(COALESCE(e."videoUrl3", '')), '') IS NOT NULL
               OR NULLIF(TRIM(COALESCE(e."videoUrl4", '')), '') IS NOT NULL
               OR NULLIF(TRIM(COALESCE(e."videoUrl5", '')), '') IS NOT NULL
               OR NULLIF(TRIM(COALESCE(e."hikari_player_episode_id", '')), '') IS NOT NULL
             )
         )
       ORDER BY CASE WHEN a."updatedAt" IS NULL THEN 1 ELSE 0 END ASC,
                a."updatedAt" DESC,
                CASE WHEN a."createdAt" IS NULL THEN 1 ELSE 0 END ASC,
                a."createdAt" DESC,
                a."id" ASC
       LIMIT ?`,
      [MAX_HOME_RECENTLY_ADDED_ITEMS * 3],
      queryOpts,
    );

    const rawRows = res.rows as unknown as RawTursoAnimeRow[];
    const flagsById = await computeEpisodeFlagsByAnimeIds(rawRows, options, true);

    const mapped = rawRows
      .filter((r) => flagsById.get(toStringOrEmpty(r.id))?.hasEpisode === true)
      .map((r) => {
        const id = toStringOrEmpty(r.id);
        const flags = flagsById.get(id)!;
        return mapRawAnimeRowToSlim(r, {
          hasEpisode: true,
          isDubbed: flags.hasDubbedEpisode,
        });
      });

    const items = filterPublicAnimes(mapped, visCtx).slice(
      0,
      MAX_HOME_RECENTLY_ADDED_ITEMS,
    );

    return {
      status: items.length > 0 ? "success" : "empty",
      items,
      total: items.length,
    };
  } catch (err) {
    const sanitized = sanitizeTursoErrorMessage(err);
    return {
      status: "error",
      items: [],
      total: 0,
      error: sanitized.errorMessage,
    };
  }
}

/**
 * Consulta episódios públicos exibidos na Home no Turso:
 * mantém o primeiro e o último episódio publicado/reproduzível por
 * (grupo canônico do anime, temporada, dubbed).
 */
export async function getTursoHomePublicEpisodes(
  params?: { limit?: number; offset?: number },
  options?: TursoCatalogReadOptions,
): Promise<HomeEpisodesResult> {
  try {
    await assertTursoCatalogReadAdapterReady(options);
    const limit = clampInt(
      params?.limit,
      TURSO_READ_MAX_EPISODES_LIMIT,
      1,
      TURSO_READ_MAX_EPISODES_LIMIT,
    );
    const offset = clampInt(params?.offset, 0, 0, 1_000_000);
    const visCtx = await resolveTursoVisibilityContext(options);

    const res = await executeTursoQuery(
      `SELECT
         e."id",
         e."animeId",
         CASE WHEN COALESCE(e."seasonNumber", 0) = 0 THEN 1 ELSE e."seasonNumber" END AS "seasonNumber",
         e."number",
         e."title",
         e."thumbnail",
         NULL AS "duration",
         NULL AS "synopsis",
         e."videoUrl",
         e."videoUrl2",
         e."videoUrl3",
         e."videoUrl4",
         e."videoUrl5",
         e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
         e."audio",
         EXISTS (
           SELECT 1
           FROM "episode_sources" es
           WHERE es."episode_id" = e."id"
             AND es."lang" = 'dub'
             AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
         ) AS "hasValidDubSource",
         e."published",
         e."publishedAt",
         e."createdAt",
         e."updatedAt",
         COALESCE(e."badge_lancamento", 0) AS "badgeLancamento",
         COALESCE(e."badge_novo", 0) AS "badgeNovo",
         COALESCE(e."badge_final", 0) AS "badgeFinal",
         a."title" AS "animeTitle",
         a."titleRomaji" AS "animeTitleRomaji",
         a."titleEnglish" AS "animeTitleEnglish",
         a."titleNative" AS "animeTitleNative",
         a."cover" AS "animeCover",
         a."banner" AS "animeBanner",
         a."status" AS "animeStatus",
         a."episodesCount" AS "animeEpisodesCount",
         a."anilistId" AS "animeAnilistId",
         a."malId" AS "animeMalId",
         a."kitsuId" AS "animeKitsuId",
         a."country_of_origin" AS "animeCountryOfOrigin",
         a."duplicate_of_id" AS "animeDuplicateOfId",
         alias_id."current_id" AS "aliasCurrentId",
         alias_id."anilist_id" AS "aliasAnilistId",
         a_alias."anilistId" AS "targetAnimeAnilistId",
         s."title" AS "seasonTitle"
       FROM "catalog_episode" e
       INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
       LEFT JOIN "catalog_anime_id_alias" alias_id ON alias_id."old_id" = e."animeId"
       LEFT JOIN "catalog_anime" a_alias ON alias_id."current_id" IS NOT NULL AND a_alias."id" = alias_id."current_id"
       LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
       WHERE e."published" = 1
         AND a."archived_at" IS NULL
         AND COALESCE(a."hidden", 0) = 0
         AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`,
      [],
      toQueryOpts(options),
    );

    type CandidateItem = {
      row: HomeEpisodeRow;
      groupKey: string;
      seasonNumber: number;
      number: number;
      publishedAtMs: number;
      createdAtMs: number;
      dubbed: boolean;
    };

    const candidates: CandidateItem[] = [];
    for (const raw of res.rows) {
      const r = raw as unknown as RawTursoJoinedEpisodeRow & {
        aliasCurrentId?: unknown;
        aliasAnilistId?: unknown;
        targetAnimeAnilistId?: unknown;
      };
      const joined = mapRawJoinedEpisodeRowToPublicRow(r);
      if (!hasAnyPlayableSlot(joined)) continue;
      if (
        isPubliclyBlockedAnime(
          {
            id: joined.animeId,
            animeId: joined.animeId,
            animeAnilistId: joined.animeAnilistId,
            animeMalId: joined.animeMalId,
            animeKitsuId: joined.animeKitsuId,
            animeCountryOfOrigin: joined.animeCountryOfOrigin,
            duplicateOfId: joined.animeDuplicateOfId,
          },
          visCtx,
        )
      ) {
        continue;
      }

      const firstPlayableVideoUrl =
        [
          joined.videoUrl,
          joined.videoUrl2,
          joined.videoUrl3,
          joined.videoUrl4,
          joined.videoUrl5,
        ].find((u) => isHikariPlayableUrl(u)) ?? joined.videoUrl;

      const dubbed = evaluateRowIsDubbed({
        audio: joined.audio,
        hasValidDubSource: joined.hasValidDubSource,
        episodeTitle: joined.title,
        seasonTitle: joined.seasonTitle,
        animeTitle: joined.animeTitle,
        animeTitleRomaji: joined.animeTitleRomaji,
        animeTitleEnglish: joined.animeTitleEnglish,
        animeTitleNative: joined.animeTitleNative,
      });

      const targetAni =
        joined.animeAnilistId ??
        toNullableInt(r.aliasAnilistId) ??
        toNullableInt(r.targetAnimeAnilistId);
      const aliasCur = toNullableString(r.aliasCurrentId);
      const canonicalGroup = targetAni
        ? `anilist:${targetAni}`
        : aliasCur
          ? aliasCur
          : /^\d+$/.test(joined.animeId)
            ? `anilist:${joined.animeId}`
            : joined.animeId;

      const row: HomeEpisodeRow = {
        id: joined.id,
        animeId: joined.animeId,
        seasonNumber: joined.seasonNumber,
        number: joined.number,
        title: joined.title,
        thumbnail: joined.thumbnail,
        duration: null,
        synopsis: null,
        videoUrl: firstPlayableVideoUrl,
        videoUrl2: null,
        videoUrl3: null,
        videoUrl4: null,
        videoUrl5: null,
        hikariPlayerEpisodeId: joined.hikariPlayerEpisodeId,
        audio: joined.audio ?? null,
        hasValidDubSource: Boolean(joined.hasValidDubSource),
        published: true,
        publishedAt: joined.publishedAt,
        createdAt: joined.createdAt,
        updatedAt: joined.updatedAt,
        badgeLancamento: Boolean(joined.badgeLancamento),
        badgeNovo: Boolean(joined.badgeNovo),
        badgeFinal: Boolean(joined.badgeFinal),
        animeTitle: joined.animeTitle,
        animeTitleRomaji: joined.animeTitleRomaji,
        animeTitleEnglish: joined.animeTitleEnglish,
        animeTitleNative: joined.animeTitleNative,
        animeCover: joined.animeCover,
        animeBanner: joined.animeBanner,
        animeStatus: joined.animeStatus,
        animeEpisodesCount: joined.animeEpisodesCount,
        animeCreatedAt: null,
        animeUpdatedAt: null,
        animeAnilistId: joined.animeAnilistId,
        animeMalId: joined.animeMalId,
        animeKitsuId: joined.animeKitsuId,
        animeCountryOfOrigin: joined.animeCountryOfOrigin,
        animeDuplicateOfId: joined.animeDuplicateOfId,
        seasonTitle: joined.seasonTitle,
      };

      candidates.push({
        row,
        groupKey: `${canonicalGroup}::${joined.seasonNumber}::${dubbed ? "dub" : "sub"}`,
        seasonNumber: joined.seasonNumber,
        number: joined.number,
        publishedAtMs: toTimestampMs(joined.publishedAt),
        createdAtMs: toTimestampMs(joined.createdAt),
        dubbed,
      });
    }

    const byGroup = new Map<string, CandidateItem[]>();
    for (const c of candidates) {
      const list = byGroup.get(c.groupKey) ?? [];
      list.push(c);
      byGroup.set(c.groupKey, list);
    }

    const picked = new Map<string, CandidateItem>();
    const compareTie = (a: CandidateItem, b: CandidateItem) => {
      if (b.publishedAtMs !== a.publishedAtMs) return b.publishedAtMs - a.publishedAtMs;
      if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
      return a.row.id.localeCompare(b.row.id);
    };

    for (const groupItems of byGroup.values()) {
      const firstSorted = [...groupItems].sort((a, b) => {
        if (a.number !== b.number) return a.number - b.number;
        return compareTie(a, b);
      });
      const lastSorted = [...groupItems].sort((a, b) => {
        if (b.number !== a.number) return b.number - a.number;
        return compareTie(a, b);
      });
      if (firstSorted[0]) picked.set(firstSorted[0].row.id, firstSorted[0]);
      if (lastSorted[0]) picked.set(lastSorted[0].row.id, lastSorted[0]);
    }

    const ordered = Array.from(picked.values())
      .sort((a, b) => {
        if (b.publishedAtMs !== a.publishedAtMs) return b.publishedAtMs - a.publishedAtMs;
        if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
        if (b.seasonNumber !== a.seasonNumber) return b.seasonNumber - a.seasonNumber;
        return b.number - a.number;
      })
      .slice(offset, offset + limit)
      .map((c) => c.row);

    return {
      status: ordered.length > 0 ? "success" : "empty",
      episodes: ordered,
      total: ordered.length,
    };
  } catch (err) {
    const sanitized = sanitizeTursoErrorMessage(err);
    return {
      status: "error",
      episodes: [],
      total: 0,
      error: sanitized.errorMessage,
    };
  }
}

type MappedTursoSourceInternal = EpisodeSourceItem & {
  pageUrl: string | null;
  directUrl: string | null;
  resolvedAt: string | null;
};

function normalizeTursoSourceStatus(raw: unknown): SourceStatus {
  const s = toStringOrEmpty(raw).trim().toLowerCase();
  if (s === "broken") return "broken";
  if (s === "incomplete") return "incomplete";
  return "active";
}

function mapTursoSourceRowInternal(
  row: RawTursoEpisodeSourceRow,
): MappedTursoSourceInternal {
  const provider = toStringOrEmpty(row.provider) || ANITUBE22_PROVIDER;
  const namePath = toNullableString(row.name_path);
  const urlPath = toNullableString(row.url_path);
  const imgUrl = toNullableString(row.img_url);

  let directUrl = toNullableString(row.direct_url);
  if (directUrl && provider === ANITUBE22_PROVIDER) {
    directUrl = stripTimeQueryParam(directUrl) || directUrl;
  }

  let pageUrl = toNullableString(row.page_url);
  if (provider === ANITUBE22_PROVIDER && namePath && urlPath) {
    pageUrl = buildAnitube22PlayerUrlFromParts({
      namePath,
      urlPath,
      imgUrl: imgUrl || "",
    });
  }

  return {
    id: toStringOrEmpty(row.id),
    episodeId: toStringOrEmpty(row.episode_id),
    provider,
    externalId: toStringOrEmpty(row.external_id),
    lang: normalizeSourceLang(toNullableString(row.lang)),
    quality: toNullableString(row.quality),
    priority: toNumberOr(row.priority, 0),
    status: normalizeTursoSourceStatus(row.status),
    failCount: toNumberOr(row.fail_count, 0),
    lastCheckedAt: toNullableString(row.last_checked_at),
    namePath,
    urlPath,
    imgUrl,
    pageUrl,
    directUrl,
    resolvedAt: toNullableString(row.resolved_at),
  };
}

function toPublicEpisodeSourceItem(
  item: MappedTursoSourceInternal,
): EpisodeSourceItem {
  return {
    id: item.id,
    episodeId: item.episodeId,
    provider: item.provider,
    externalId: item.externalId,
    lang: item.lang,
    quality: item.quality,
    priority: item.priority,
    status: item.status,
    failCount: item.failCount,
    lastCheckedAt: item.lastCheckedAt,
    namePath: item.namePath,
    urlPath: item.urlPath,
    imgUrl: item.imgUrl,
  };
}

async function queryTursoEpisodeSourcesInternal(
  episodeId: string,
  filters?: { includeBroken?: boolean; lang?: SourceLang },
  options?: TursoCatalogReadOptions,
): Promise<MappedTursoSourceInternal[]> {
  await assertTursoCatalogReadAdapterReady(options);
  const cleanEpId = episodeId?.trim();
  if (!cleanEpId) return [];

  const includeBlocked = Boolean(options?.includeBlocked);
  const visCtx = includeBlocked ? null : await resolveTursoVisibilityContext(options);

  const conds: string[] = [
    `es."episode_id" = ?`,
    `e."published" = 1`,
    `a."archived_at" IS NULL`,
  ];
  const args: InValue[] = [cleanEpId];

  if (!includeBlocked) {
    conds.push(`COALESCE(a."hidden", 0) = 0`);
    conds.push(`UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`);
  }

  if (!filters?.includeBroken) {
    conds.push(`COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')`);
    conds.push(
      `(es."provider" <> ? OR (COALESCE(es."name_path", '') <> '' AND COALESCE(es."url_path", '') <> ''))`,
    );
    args.push(ANITUBE22_PROVIDER);
  }

  if (filters?.lang) {
    conds.push(`COALESCE(es."lang", 'sub') = ?`);
    args.push(normalizeSourceLang(filters.lang));
  }

  const res = await executeTursoQuery(
    `SELECT
       es."id", es."episode_id", es."provider", es."external_id", es."lang", es."quality",
       es."priority", es."status", es."fail_count", es."last_checked_at",
       es."name_path", es."url_path", es."img_url", es."page_url", es."direct_url", es."resolved_at",
       a."id" AS "animeId",
       a."anilistId" AS "animeAnilistId",
       a."malId" AS "animeMalId",
       a."kitsuId" AS "animeKitsuId",
       a."country_of_origin" AS "animeCountryOfOrigin",
       a."duplicate_of_id" AS "animeDuplicateOfId"
     FROM "episode_sources" es
     INNER JOIN "catalog_episode" e ON e."id" = es."episode_id"
     INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
     WHERE ${conds.join(" AND ")}
     ORDER BY es."priority" ASC, es."created_at" ASC`,
    args,
    toQueryOpts(options),
  );

  const out: MappedTursoSourceInternal[] = [];
  for (const raw of res.rows) {
    const row = raw as unknown as RawTursoEpisodeSourceRow & {
      animeId?: unknown;
      animeAnilistId?: unknown;
      animeMalId?: unknown;
      animeKitsuId?: unknown;
      animeCountryOfOrigin?: unknown;
      animeDuplicateOfId?: unknown;
    };
    if (visCtx) {
      const animeId = toStringOrEmpty(row.animeId);
      if (
        isPubliclyBlockedAnime(
          {
            id: animeId,
            animeId,
            animeAnilistId: toNullableInt(row.animeAnilistId),
            animeMalId: toNullableInt(row.animeMalId),
            animeKitsuId: toNullableInt(row.animeKitsuId),
            countryOfOrigin: normalizeCountryOfOrigin(
              toNullableString(row.animeCountryOfOrigin),
            ),
            duplicateOfId: toNullableString(row.animeDuplicateOfId),
          },
          visCtx,
        )
      ) {
        continue;
      }
    }
    out.push(mapTursoSourceRowInternal(row));
  }

  return out;
}

/**
 * Lista fontes públicas de episódio (`episode_sources`) exclusivamente no Turso.
 */
export async function listTursoEpisodeSources(
  episodeId: string,
  filters?: { includeBroken?: boolean; lang?: SourceLang },
  options?: TursoCatalogReadOptions,
): Promise<EpisodeSourceItem[]> {
  const rows = await queryTursoEpisodeSourcesInternal(episodeId, filters, options);
  return rows.map(toPublicEpisodeSourceItem);
}

/**
 * Resolve fonte principal reproduzível de um episódio exclusivamente no Turso (somente leitura).
 */
export async function resolveTursoEpisodeSource(
  episodeId: string,
  fallbackIframeUrl?: string | null,
  options?: TursoCatalogReadOptions,
): Promise<ResolvedEpisodeSource> {
  await assertTursoCatalogReadAdapterReady(options);
  const iframeUrl = fallbackIframeUrl ?? null;
  const cleanEpId = episodeId?.trim();
  if (!cleanEpId) {
    return { directUrl: null, iframeUrl, unavailable: true };
  }

  const sources = await queryTursoEpisodeSourcesInternal(
    cleanEpId,
    { includeBroken: false },
    options,
  );
  const primary = sources[0];
  if (primary) {
    if (
      primary.provider === ANITUBE22_PROVIDER &&
      primary.namePath &&
      primary.urlPath
    ) {
      return {
        directUrl: null,
        iframeUrl: buildAnitube22PlayerUrlFromParts({
          namePath: primary.namePath,
          urlPath: primary.urlPath,
          imgUrl: primary.imgUrl || "",
        }),
        provider: ANITUBE22_PROVIDER,
        unavailable: false,
      };
    }
    return {
      directUrl: primary.directUrl ?? null,
      iframeUrl: primary.pageUrl ?? iframeUrl,
      provider: primary.provider,
      unavailable: false,
    };
  }

  return {
    directUrl: null,
    iframeUrl,
    unavailable: !iframeUrl,
  };
}

function isAdultGenreList(genres: readonly string[]): boolean {
  return genres.some((genre) => {
    const g = String(genre ?? "").trim().toLowerCase();
    return (
      g === "hentai" ||
      g === "eroge" ||
      g === "+18" ||
      g === "adult" ||
      g === "rx"
    );
  });
}

function parseExternalTargetIds(targetIds: readonly string[]): {
  rawIds: string[];
  anilistIds: number[];
  malIds: number[];
  kitsuIds: number[];
} {
  const rawSet = new Set<string>();
  const anilistSet = new Set<number>();
  const malSet = new Set<number>();
  const kitsuSet = new Set<number>();

  for (const raw of targetIds) {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (!clean) continue;
    rawSet.add(clean);
    if (/^\d+$/.test(clean)) {
      const n = Number(clean);
      if (Number.isSafeInteger(n) && n > 0) anilistSet.add(n);
    } else if (/^mal-(\d+)$/i.test(clean)) {
      const n = Number(clean.slice(4));
      if (Number.isSafeInteger(n) && n > 0) malSet.add(n);
    } else if (/^kitsu-(\d+)$/i.test(clean)) {
      const n = Number(clean.slice(6));
      if (Number.isSafeInteger(n) && n > 0) kitsuSet.add(n);
    }
  }

  return {
    rawIds: Array.from(rawSet),
    anilistIds: Array.from(anilistSet),
    malIds: Array.from(malSet),
    kitsuIds: Array.from(kitsuSet),
  };
}

async function resolveAliasTargetsInTurso(
  rawIds: readonly string[],
  options?: TursoCatalogReadOptions,
): Promise<{
  resolvedCatalogIds: string[];
  anilistIds: number[];
  malIds: number[];
  kitsuIds: number[];
}> {
  if (rawIds.length === 0) {
    return { resolvedCatalogIds: [], anilistIds: [], malIds: [], kitsuIds: [] };
  }
  const queryOpts = toQueryOpts(options);
  const resolvedCatalogSet = new Set<string>(rawIds);
  const anilistSet = new Set<number>();
  const malSet = new Set<number>();
  const kitsuSet = new Set<number>();
  let frontier = [...rawIds];
  const visited = new Set<string>();

  for (let hop = 0; hop < 8 && frontier.length > 0; hop++) {
    const batch = frontier.filter((id) => !visited.has(id));
    if (batch.length === 0) break;
    for (const id of batch) visited.add(id);

    const nextFrontier: string[] = [];
    for (const chunk of chunkArray(batch, SQLITE_IN_CHUNK_SIZE)) {
      const { sql: inSql, args } = buildInClause(`"old_id"`, chunk);
      const res = await executeTursoQuery(
        `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id"
         FROM "catalog_anime_id_alias"
         WHERE ${inSql}`,
        args,
        queryOpts,
      );
      for (const r of res.rows) {
        const row = r as Record<string, unknown>;
        const cur = toNullableString(row.current_id);
        if (cur) {
          resolvedCatalogSet.add(cur);
          if (!visited.has(cur)) nextFrontier.push(cur);
        }
        const ani = toNullableInt(row.anilist_id);
        const mal = toNullableInt(row.mal_id);
        const kitsu = toNullableInt(row.kitsu_id);
        if (ani && ani > 0) anilistSet.add(ani);
        if (mal && mal > 0) malSet.add(mal);
        if (kitsu && kitsu > 0) kitsuSet.add(kitsu);
      }
    }
    frontier = nextFrontier;
  }

  return {
    resolvedCatalogIds: Array.from(resolvedCatalogSet),
    anilistIds: Array.from(anilistSet),
    malIds: Array.from(malSet),
    kitsuIds: Array.from(kitsuSet),
  };
}

async function fetchTursoPublicAnimesMatchingTargets(
  targetIds: readonly string[],
  options?: TursoCatalogReadOptions,
): Promise<RawTursoAnimeRow[]> {
  if (targetIds.length === 0) return [];
  const parsed = parseExternalTargetIds(targetIds);
  const aliasResolved = await resolveAliasTargetsInTurso(parsed.rawIds, options);
  const allIds = Array.from(new Set([...parsed.rawIds, ...aliasResolved.resolvedCatalogIds]));
  const allAnilistIds = Array.from(new Set([...parsed.anilistIds, ...aliasResolved.anilistIds]));
  const allMalIds = Array.from(new Set([...parsed.malIds, ...aliasResolved.malIds]));
  const allKitsuIds = Array.from(new Set([...parsed.kitsuIds, ...aliasResolved.kitsuIds]));

  const queryOpts = toQueryOpts(options);
  const rowMap = new Map<string, RawTursoAnimeRow>();

  const runChunkedLookup = async (colSql: string, values: readonly InValue[]) => {
    for (const chunk of chunkArray(values, SQLITE_IN_CHUNK_SIZE)) {
      const { sql: inSql, args } = buildInClause(colSql, chunk);
      const res = await executeTursoQuery(
        `SELECT ${TURSO_PUBLIC_ANIME_COLUMNS}
         FROM "catalog_anime" a
         WHERE a."archived_at" IS NULL
           AND COALESCE(a."hidden", 0) = 0
           AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'
           AND ${inSql}`,
        args,
        queryOpts,
      );
      for (const raw of res.rows as unknown as RawTursoAnimeRow[]) {
        const id = toStringOrEmpty(raw.id);
        if (id && !rowMap.has(id)) {
          rowMap.set(id, raw);
        }
      }
    }
  };

  await runChunkedLookup(`a."id"`, allIds);
  if (allAnilistIds.length > 0) await runChunkedLookup(`a."anilistId"`, allAnilistIds);
  if (allMalIds.length > 0) await runChunkedLookup(`a."malId"`, allMalIds);
  if (allKitsuIds.length > 0) await runChunkedLookup(`a."kitsuId"`, allKitsuIds);

  return Array.from(rowMap.values());
}

function filterVisibleTursoCandidateRows(
  rawRows: readonly RawTursoAnimeRow[],
  visCtx: VisibilityIndexContext,
): RawTursoAnimeRow[] {
  const out: RawTursoAnimeRow[] = [];
  const seenIds = new Set<string>();
  for (const r of rawRows) {
    const id = toStringOrEmpty(r.id);
    if (!id || seenIds.has(id)) continue;
    if (toBool(r.hidden) || toNullableString(r.archived_at)) continue;
    const origin = normalizeCountryOfOrigin(toNullableString(r.country_of_origin));
    if (isConfirmedDonghuaOrigin(origin)) continue;
    const genres = parseJsonStringArray(r.genres);
    if (isAdultGenreList(genres)) continue;
    if (
      isPubliclyBlockedAnime(
        {
          id,
          anilistId: toNullableInt(r.anilistId),
          malId: toNullableInt(r.malId),
          kitsuId: toNullableInt(r.kitsuId),
          countryOfOrigin: origin,
          duplicateOfId: toNullableString(r.duplicate_of_id),
        },
        visCtx,
      )
    ) {
      continue;
    }
    seenIds.add(id);
    out.push(r);
  }
  return out;
}

interface TursoCandidateEpisodeSummary {
  publishedEpisodeCount: number;
  hasDubbedEpisode: boolean;
  firstEpisodePublishedAt: string | null;
  latestEpisodePublishedAt: string | null;
  heroEpSources: PublicHeroEpisodeSourceCacheRow[];
  trendingEpSources: PublicTrendingEpisodeSourceCacheRow[];
}

async function computePublicEpisodeSummariesForCandidates(
  animeRows: readonly RawTursoAnimeRow[],
  options?: TursoCatalogReadOptions,
): Promise<Map<string, TursoCandidateEpisodeSummary>> {
  const result = new Map<string, TursoCandidateEpisodeSummary>();
  if (animeRows.length === 0) return result;

  const animeById = new Map<string, RawTursoAnimeRow>();
  for (const r of animeRows) {
    const id = toStringOrEmpty(r.id);
    if (!id) continue;
    animeById.set(id, r);
    result.set(id, {
      publishedEpisodeCount: 0,
      hasDubbedEpisode: false,
      firstEpisodePublishedAt: null,
      latestEpisodePublishedAt: null,
      heroEpSources: [],
      trendingEpSources: [],
    });
  }

  const queryOpts = toQueryOpts(options);
  const animeIds = Array.from(animeById.keys());

  for (const chunk of chunkArray(animeIds, SQLITE_IN_CHUNK_SIZE)) {
    const { sql: inSql, args } = buildInClause(`e."animeId"`, chunk);
    const epRes = await executeTursoQuery(
      `SELECT
         e."id",
         e."animeId",
         e."seasonNumber",
         e."number",
         e."title",
         e."videoUrl",
         e."videoUrl2",
         e."videoUrl3",
         e."videoUrl4",
         e."videoUrl5",
         e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
         e."audio",
         e."publishedAt",
         e."createdAt",
         cs."title" AS "seasonTitle",
         EXISTS (
           SELECT 1
           FROM "episode_sources" es
           WHERE es."episode_id" = e."id"
             AND es."lang" = 'dub'
             AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
         ) AS "hasValidDubSource"
       FROM "catalog_episode" e
       LEFT JOIN "catalog_season" cs
         ON cs."animeId" = e."animeId"
        AND cs."number" = e."seasonNumber"
       WHERE ${inSql}
         AND e."published" = 1
       ORDER BY e."animeId" ASC, e."seasonNumber" ASC, e."number" ASC`,
      args,
      queryOpts,
    );

    const firstMsByAnime = new Map<string, number>();
    const latestMsByAnime = new Map<string, number>();

    for (const raw of epRes.rows) {
      const r = raw as Record<string, unknown>;
      const animeId = toStringOrEmpty(r.animeId);
      const summary = result.get(animeId);
      if (!summary) continue;

      const slotRow: PublicHeroEpisodeSourceCacheRow = {
        number: toNullableInt(r.number),
        seasonNumber: toNullableInt(r.seasonNumber),
        videoUrl: toNullableString(r.videoUrl),
        videoUrl2: toNullableString(r.videoUrl2),
        videoUrl3: toNullableString(r.videoUrl3),
        videoUrl4: toNullableString(r.videoUrl4),
        videoUrl5: toNullableString(r.videoUrl5),
        hikariPlayerEpisodeId: toNullableString(r.hikariPlayerEpisodeId),
      };

      if (!hasAnyPlayableSlot(slotRow)) continue;

      summary.publishedEpisodeCount += 1;

      const effectiveIso =
        toNullableString(r.publishedAt) ?? toNullableString(r.createdAt);
      const effectiveMs = toTimestampMs(effectiveIso);
      if (effectiveIso && effectiveMs > 0) {
        const curFirst = firstMsByAnime.get(animeId);
        if (curFirst === undefined || effectiveMs < curFirst) {
          firstMsByAnime.set(animeId, effectiveMs);
          summary.firstEpisodePublishedAt = effectiveIso;
        }
        const curLatest = latestMsByAnime.get(animeId);
        if (curLatest === undefined || effectiveMs > curLatest) {
          latestMsByAnime.set(animeId, effectiveMs);
          summary.latestEpisodePublishedAt = effectiveIso;
        }
      }

      if (!summary.hasDubbedEpisode) {
        const animeRow = animeById.get(animeId);
        const dubbed = evaluateRowIsDubbed({
          audio: toNullableString(r.audio),
          hasValidDubSource: toBool(r.hasValidDubSource),
          episodeTitle: toNullableString(r.title),
          seasonTitle: toNullableString(r.seasonTitle),
          animeTitle: animeRow ? toNullableString(animeRow.title) : null,
          animeTitleRomaji: animeRow ? toNullableString(animeRow.titleRomaji) : null,
          animeTitleEnglish: animeRow ? toNullableString(animeRow.titleEnglish) : null,
          animeTitleNative: animeRow ? toNullableString(animeRow.titleNative) : null,
        });
        if (dubbed) {
          summary.hasDubbedEpisode = true;
        }
      }

      if (summary.heroEpSources.length < 10) {
        summary.heroEpSources.push(slotRow);
      }
      if (summary.trendingEpSources.length < 5) {
        summary.trendingEpSources.push({
          videoUrl: slotRow.videoUrl,
          videoUrl2: slotRow.videoUrl2,
          videoUrl3: slotRow.videoUrl3,
          videoUrl4: slotRow.videoUrl4,
          videoUrl5: slotRow.videoUrl5,
          hikariPlayerEpisodeId: slotRow.hikariPlayerEpisodeId,
        });
      }
    }
  }

  return result;
}

function mapRawRowsToTrendingCandidates(
  visibleRows: readonly RawTursoAnimeRow[],
  summaries: Map<string, TursoCandidateEpisodeSummary>,
): PublicTrendingCatalogCandidateCacheRow[] {
  return visibleRows.map((r) => {
    const id = toStringOrEmpty(r.id);
    const summary = summaries.get(id);
    const genres = parseJsonStringArray(r.genres);
    return {
      id,
      title: toStringOrEmpty(r.title),
      anilistId: toNullableInt(r.anilistId),
      malId: toNullableInt(r.malId),
      kitsuId: toNullableInt(r.kitsuId),
      titleRomaji: toNullableString(r.titleRomaji),
      titleEnglish: toNullableString(r.titleEnglish),
      titleNative: toNullableString(r.titleNative),
      cover: toNullableString(r.cover),
      format: toNullableString(r.format),
      status: toNullableString(r.status),
      episodesCount: toNullableInt(r.episodesCount),
      year: toNullableInt(r.year),
      season: toNullableString(r.season),
      genres,
      countryOfOrigin: normalizeCountryOfOrigin(toNullableString(r.country_of_origin)),
      duplicateOfId: toNullableString(r.duplicate_of_id),
      hidden: toBool(r.hidden),
      score: toNullableInt(r.score),
      popularity: toNullableInt(r.popularity),
      trending: toNullableInt(r.trending),
      updatedAt: toNullableString(r.updatedAt),
      publishedEpisodeCount: summary?.publishedEpisodeCount ?? 0,
      hasDubbedEpisode: summary?.hasDubbedEpisode ?? false,
      latestEpisodePublishedAt: summary?.latestEpisodePublishedAt ?? null,
      epSources: summary?.trendingEpSources ?? [],
    };
  });
}

function mapRawRowsToHeroCandidates(
  visibleRows: readonly RawTursoAnimeRow[],
  summaries: Map<string, TursoCandidateEpisodeSummary>,
): PublicHeroCatalogCandidateCacheRow[] {
  return visibleRows.map((r) => {
    const id = toStringOrEmpty(r.id);
    const summary = summaries.get(id);
    const genres = parseJsonStringArray(r.genres);
    return {
      id,
      title: toStringOrEmpty(r.title),
      anilistId: toNullableInt(r.anilistId),
      malId: toNullableInt(r.malId),
      kitsuId: toNullableInt(r.kitsuId),
      titleRomaji: toNullableString(r.titleRomaji),
      titleEnglish: toNullableString(r.titleEnglish),
      titleNative: toNullableString(r.titleNative),
      cover: toNullableString(r.cover),
      banner: toNullableString(r.banner),
      synopsis: toNullableString(r.synopsis),
      format: toNullableString(r.format),
      status: toNullableString(r.status),
      episodesCount: toNullableInt(r.episodesCount),
      year: toNullableInt(r.year),
      season: toNullableString(r.season),
      genres,
      countryOfOrigin: normalizeCountryOfOrigin(toNullableString(r.country_of_origin)),
      duplicateOfId: toNullableString(r.duplicate_of_id),
      trailerId: toNullableString(r.trailerId),
      hidden: toBool(r.hidden),
      archivedAt: toNullableString(r.archived_at),
      score: toNullableInt(r.score),
      popularity: toNullableInt(r.popularity),
      trending: toNullableInt(r.trending),
      createdAt: toNullableString(r.createdAt),
      updatedAt: toNullableString(r.updatedAt),
      publishedEpisodeCount: summary?.publishedEpisodeCount ?? 0,
      firstEpisodePublishedAt: summary?.firstEpisodePublishedAt ?? null,
      latestEpisodePublishedAt: summary?.latestEpisodePublishedAt ?? null,
      epSources: summary?.heroEpSources ?? [],
    };
  });
}

/**
 * Busca candidatos públicos de Em Alta exclusivamente no Turso:
 * - Episódios publicados e reproduzíveis nos últimos 21 dias
 * - Animes da temporada atual com relevância (popularity >= 3000, trending >= 10 ou score >= 72)
 * - Alvos adicionais opcionais vindos do calendário ou sinais agregados de audiência do Neon
 * Nunca inclui animes ocultos, arquivados, CN, Hentai/adultos, blocklist ou dados privados.
 */
export async function getTursoHomeTrendingCatalogCandidates(
  params: {
    currentSeason: string;
    currentYear: number;
    nowMs?: number;
    extraTargetIds?: readonly string[];
    onlyBasePool?: boolean;
  },
  options?: TursoCatalogReadOptions,
): Promise<PublicTrendingCatalogCandidateCacheRow[]> {
  await assertTursoCatalogReadAdapterReady(options);
  const visCtx = await resolveTursoVisibilityContext(options);
  const queryOpts = toQueryOpts(options);
  const nowMs = params.nowMs ?? Date.now();
  const cutoff21dIso = new Date(nowMs - 21 * 24 * 60 * 60 * 1000).toISOString();

  const baseRes = await executeTursoQuery(
    `SELECT ${TURSO_PUBLIC_ANIME_COLUMNS}
     FROM "catalog_anime" a
     WHERE a."archived_at" IS NULL
       AND COALESCE(a."hidden", 0) = 0
       AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'
       AND (
         EXISTS (
           SELECT 1
           FROM "catalog_episode" e
           WHERE e."animeId" = a."id"
             AND e."published" = 1
             AND (
               NULLIF(TRIM(COALESCE(e."videoUrl", '')), '') IS NOT NULL
               OR NULLIF(TRIM(COALESCE(e."videoUrl2", '')), '') IS NOT NULL
               OR NULLIF(TRIM(COALESCE(e."videoUrl3", '')), '') IS NOT NULL
               OR NULLIF(TRIM(COALESCE(e."videoUrl4", '')), '') IS NOT NULL
               OR NULLIF(TRIM(COALESCE(e."videoUrl5", '')), '') IS NOT NULL
               OR NULLIF(TRIM(COALESCE(e."hikari_player_episode_id", '')), '') IS NOT NULL
             )
             AND julianday(COALESCE(e."publishedAt", e."createdAt")) >= julianday(?)
         )
         OR (
           a."season" IS NOT NULL
           AND UPPER(TRIM(a."season")) = ?
           AND a."year" = ?
           AND (
             COALESCE(a."popularity", 0) >= 3000
             OR COALESCE(a."trending", 0) >= 10
             OR COALESCE(a."score", 0) >= 72
           )
         )
       )`,
    [cutoff21dIso, params.currentSeason.trim().toUpperCase(), Math.trunc(params.currentYear)],
    queryOpts,
  );

  const combinedRaw = [...(baseRes.rows as unknown as RawTursoAnimeRow[])];
  if (!params.onlyBasePool && params.extraTargetIds && params.extraTargetIds.length > 0) {
    const extraRaw = await fetchTursoPublicAnimesMatchingTargets(
      params.extraTargetIds,
      options,
    );
    combinedRaw.push(...extraRaw);
  }

  const visibleRows = filterVisibleTursoCandidateRows(combinedRaw, visCtx);
  const summaries = await computePublicEpisodeSummariesForCandidates(visibleRows, options);
  return mapRawRowsToTrendingCandidates(visibleRows, summaries);
}

/**
 * Complementa candidatos públicos de Em Alta no Turso apenas para IDs específicos
 * (ex.: alvos vindos do calendário ou audiência do Neon que não estavam no lote base).
 */
export async function getTursoHomeTrendingCatalogCandidatesByIds(
  targetIds: readonly string[],
  options?: TursoCatalogReadOptions,
): Promise<PublicTrendingCatalogCandidateCacheRow[]> {
  await assertTursoCatalogReadAdapterReady(options);
  if (targetIds.length === 0) return [];
  const visCtx = await resolveTursoVisibilityContext(options);
  const rawRows = await fetchTursoPublicAnimesMatchingTargets(targetIds, options);
  const visibleRows = filterVisibleTursoCandidateRows(rawRows, visCtx);
  if (visibleRows.length === 0) return [];
  const summaries = await computePublicEpisodeSummariesForCandidates(visibleRows, options);
  return mapRawRowsToTrendingCandidates(visibleRows, summaries);
}

/**
 * Busca candidatos públicos do Hero exclusivamente no Turso pelos IDs do Calendário de hoje
 * e pelos itens de Em Alta, aplicando todas as regras de visibilidade pública e episódios publicados.
 */
export async function getTursoHomeHeroCatalogCandidates(
  params: {
    targetIds: readonly string[];
  },
  options?: TursoCatalogReadOptions,
): Promise<PublicHeroCatalogCandidateCacheRow[]> {
  await assertTursoCatalogReadAdapterReady(options);
  if (params.targetIds.length === 0) return [];
  const visCtx = await resolveTursoVisibilityContext(options);
  const rawRows = await fetchTursoPublicAnimesMatchingTargets(params.targetIds, options);
  const visibleRows = filterVisibleTursoCandidateRows(rawRows, visCtx);
  if (visibleRows.length === 0) return [];
  const summaries = await computePublicEpisodeSummariesForCandidates(visibleRows, options);
  return mapRawRowsToHeroCandidates(visibleRows, summaries);
}


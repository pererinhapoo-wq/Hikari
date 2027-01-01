import type { Client, InArgs, InValue, ResultSet } from "@libsql/client/web";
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
import type { HomeRecentlyAddedResult } from "@/lib/home-recently-added.server";
import { stripCatalogImageVersion } from "@/lib/image-utils";
import { resolveDuplicateOfInheritance } from "@/lib/duplicate-metadata-inheritance";
import {
  BLOCKED_ANILIST_IDS,
  buildServerVisibilityContextFromRows,
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  filterPublicAnimes,
  isConfirmedDonghuaOrigin,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
  normalizeCountryOfOrigin,
  parseVisibilityIdentifier,
  type VisibilityDbAliasRow,
  type VisibilityDbCatalogRow,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";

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
  executeTursoCatalogPrimaryQuery as executeProductionTursoCatalogPrimaryQuery,
  executeTursoCatalogQuery as executeProductionTursoCatalogQuery,
  executeTursoEpisodesQuery as executeProductionTursoEpisodesQuery,
  executeTursoPublicReadQuery as executeProductionTursoPublicReadQuery,
  sanitizeTursoCatalogErrorMessage,
  TursoError,
} from "@/lib/turso-catalog";
import {
  findPublicAnimeAliasesByExternalId,
  getPublicAnimeProjectionById,
  getPublicAnimeProjectionsByIds,
  getPublicEpisodeProjectionsByAnime,
  resolvePublicAnimeAliasProjection,
  type PublicAnimeProjectionRow,
  type PublicEpisodeProjectionRow,
  type TursoPublicReadOptions,
} from "@/lib/turso-public-read.server";
import { executeTursoStagingQuery } from "@/lib/turso-staging.server";
import {
  assertTursoCatalogPrimaryReadReady,
  assertTursoCatalogSchemaAndReady,
  assertTursoEpisodesReadReady,
  getConfiguredTursoSearchMode,
  isTursoCatalogPrimarySplitEnabled,
  isTursoEpisodesSplitEnabled,
  isTursoPublicReadSplitEnabled,
  isTursoSchemaNotReadyError,
  resolveTursoConnectionProfile,
  verifyTursoCatalogPrimaryReadiness,
  verifyTursoEpisodesReadiness,
  verifyTursoPublicReadReadiness,
  type CatalogFeatureFlagEnv,
  type TursoConnectionProfile,
  type TursoSearchMode,
} from "@/lib/turso-catalog-config";
import {
  normalizeAnimeRecentBadges,
  normalizeEpisodeAudio,
  type Anime,
  type Season,
  type SlimAnime,
} from "@/lib/types";

export const MAX_HOME_RECENTLY_ADDED_ITEMS = 18;
export const TURSO_READ_DEFAULT_PAGE_SIZE = 24;
export const TURSO_READ_MAX_PAGE_SIZE = 100;
export const TURSO_READ_MAX_SEARCH_LIMIT = 50;
export const TURSO_READ_MAX_EPISODES_LIMIT = 10_000;
const SQLITE_IN_CHUNK_SIZE = 400;

export interface TursoCatalogReadOptions {
  clientOverride?: Client | null;
  catalogClientOverride?: Client | null;
  episodesClientOverride?: Client | null;
  publicReadClientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  timeoutMs?: number;
  bypassCache?: boolean;
  includeBlocked?: boolean;
  visCtx?: VisibilityIndexContext;
  searchModeOverride?: TursoSearchMode;
  connectionProfile?: TursoConnectionProfile;
  visitedDuplicateIds?: Set<string>;
  resolveExternalSource?: ((externalId: string) => Promise<Anime | null>) | null;
  allowedAnimeIds?: ReadonlyArray<string>;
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
  show_in_recent?: unknown;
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
  a."show_in_recent",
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

/**
 * Colunas de catálogo para o banco split "hikari-catalog" (v1..v5),
 * que não contém a coluna `show_in_recent` (propriedade do Neon Episode Storage).
 */
const TURSO_CATALOG_PRIMARY_ANIME_COLUMNS = TURSO_PUBLIC_ANIME_COLUMNS.replace(
  '  a."show_in_recent",',
  '  NULL AS "show_in_recent",',
);

const TURSO_TRENDING_ANIME_COLUMNS = `
  a."id",
  a."title",
  a."anilistId",
  a."malId",
  a."kitsuId",
  a."titleRomaji",
  a."titleEnglish",
  a."titleNative",
  a."cover",
  NULL AS "banner",
  NULL AS "synopsis",
  a."format",
  a."status",
  a."episodesCount",
  a."year",
  a."season",
  a."genres",
  NULL AS "trailerId",
  NULL AS "title_norm",
  NULL AS "search_blob",
  a."hidden",
  NULL AS "show_in_recent",
  a."score",
  a."popularity",
  a."trending",
  NULL AS "archived_at",
  NULL AS "episode_history",
  a."country_of_origin",
  a."duplicate_of_id",
  NULL AS "createdAt",
  a."updatedAt"
`;

const TURSO_HERO_ANIME_COLUMNS = `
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
  NULL AS "title_norm",
  NULL AS "search_blob",
  a."hidden",
  NULL AS "show_in_recent",
  a."score",
  a."popularity",
  a."trending",
  a."archived_at",
  NULL AS "episode_history",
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

function shouldUsePrimaryCatalogSplit(options?: {
  clientOverride?: Client | null;
  catalogClientOverride?: Client | null;
  episodesClientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  connectionProfile?: TursoConnectionProfile;
}): boolean {
  const connectionProfile = resolveTursoConnectionProfile(
    options?.connectionProfile,
  );
  if (connectionProfile === "staging") {
    return false;
  }
  if (options?.catalogClientOverride !== undefined) {
    return true;
  }
  if (options?.clientOverride !== undefined) {
    return false;
  }
  return isTursoCatalogPrimarySplitEnabled(options?.envOverride);
}

function shouldUseEpisodesSplit(options?: {
  clientOverride?: Client | null;
  catalogClientOverride?: Client | null;
  episodesClientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  connectionProfile?: TursoConnectionProfile;
}): boolean {
  const connectionProfile = resolveTursoConnectionProfile(
    options?.connectionProfile,
  );
  if (connectionProfile === "staging") {
    return false;
  }
  if (options?.episodesClientOverride !== undefined) {
    return true;
  }
  if (options?.clientOverride !== undefined) {
    return false;
  }
  return isTursoEpisodesSplitEnabled(options?.envOverride);
}

function shouldUsePublicReadSplit(options?: {
  clientOverride?: Client | null;
  catalogClientOverride?: Client | null;
  episodesClientOverride?: Client | null;
  publicReadClientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  connectionProfile?: TursoConnectionProfile;
}): boolean {
  const connectionProfile = resolveTursoConnectionProfile(
    options?.connectionProfile,
  );
  if (connectionProfile === "staging") {
    return false;
  }
  if (options?.publicReadClientOverride !== undefined) {
    return true;
  }
  if (
    options?.clientOverride !== undefined ||
    options?.catalogClientOverride !== undefined ||
    options?.episodesClientOverride !== undefined
  ) {
    return false;
  }
  return isTursoPublicReadSplitEnabled(options?.envOverride);
}

function toPublicReadOpts(
  options?: TursoCatalogReadOptions,
): TursoPublicReadOptions {
  return {
    publicReadClientOverride: options?.publicReadClientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
    bypassReadinessCache: options?.bypassCache,
  };
}

function toPublicReadQueryOpts(options?: TursoCatalogReadOptions) {
  return {
    clientOverride: options?.publicReadClientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
  };
}

async function assertTursoPublicReadAdapterReady(
  options?: TursoCatalogReadOptions,
): Promise<void> {
  assertServerOnly("assertTursoPublicReadAdapterReady");
  if (options?.publicReadClientOverride === null) {
    throw new TursoError(
      "Turso hikari-public-read client is explicitly disabled",
      {
        code: "CONFIG_ERROR",
        reason: "missing_both",
        statusCode: 503,
      },
    );
  }
  const readiness = await verifyTursoPublicReadReadiness({
    clientOverride: options?.publicReadClientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
    bypassCache: options?.bypassCache,
  });
  if (!readiness.ready) {
    throw new TursoError(
      readiness.errorMessage || "Turso hikari-public-read schema is not ready",
      {
        code: readiness.configured ? "SCHEMA_NOT_READY" : "CONFIG_ERROR",
        detailCode: readiness.errorCode || "SCHEMA_NOT_READY",
        statusCode: 503,
      },
    );
  }
}

function mapPublicAnimeProjectionToRawRow(
  proj: PublicAnimeProjectionRow,
): RawTursoAnimeRow {
  return {
    id: proj.animeId,
    title: proj.title,
    anilistId: null,
    malId: null,
    kitsuId: null,
    titleRomaji: proj.titleRomaji,
    titleEnglish: proj.titleEnglish,
    titleNative: proj.titleNative,
    cover: proj.cover,
    banner: proj.banner,
    synopsis: proj.synopsis,
    format: proj.format,
    status: proj.status,
    episodesCount: proj.episodesCount,
    year: proj.year,
    season: proj.season,
    genres: JSON.stringify(proj.genres),
    trailerId: null,
    title_norm: null,
    search_blob: null,
    hidden: proj.hidden ? 1 : 0,
    show_in_recent: null,
    score: proj.score,
    popularity: proj.popularity,
    trending: proj.trending,
    archived_at: proj.archivedAt,
    episode_history: "[]",
    country_of_origin: proj.countryOfOrigin,
    duplicate_of_id: proj.duplicateOfId,
    createdAt: null,
    updatedAt: proj.updatedAt,
  };
}

function mapRawProjectionSqlRowToPublicAnime(
  raw: Record<string, unknown>,
): PublicAnimeProjectionRow {
  return {
    animeId: toStringOrEmpty(raw.anime_id),
    title: toStringOrEmpty(raw.title),
    titleRomaji: toNullableString(raw.title_romaji),
    titleEnglish: toNullableString(raw.title_english),
    titleNative: toNullableString(raw.title_native),
    cover: toNullableString(raw.cover),
    banner: toNullableString(raw.banner),
    synopsis: toNullableString(raw.synopsis),
    format: toNullableString(raw.format),
    status: toNullableString(raw.status),
    episodesCount: toNullableInt(raw.episodes_count),
    year: toNullableInt(raw.year),
    season: toNullableString(raw.season),
    genres: parseJsonStringArray(raw.genres),
    score: toNullableInt(raw.score),
    popularity: toNullableInt(raw.popularity),
    trending: toNullableInt(raw.trending),
    hidden: toBool(raw.hidden),
    archivedAt: toNullableString(raw.archived_at),
    countryOfOrigin: toNullableString(raw.country_of_origin),
    duplicateOfId: toNullableString(raw.duplicate_of_id),
    publishedEpisodeCount: toNumberOr(raw.published_episode_count, 0),
    firstEpisodePublishedAt: toNullableString(raw.first_episode_published_at),
    latestEpisodePublishedAt: toNullableString(raw.latest_episode_published_at),
    updatedAt: toNullableString(raw.updated_at),
  };
}

function mapPublicEpisodeProjectionToCatalogItem(
  ep: PublicEpisodeProjectionRow,
): CatalogEpisodeItem {
  return {
    id: ep.episodeId,
    animeId: ep.animeId,
    seasonNumber: ep.seasonNumber,
    number: ep.episodeNumber,
    title: ep.title,
    thumbnail: null,
    duration: null,
    synopsis: null,
    videoUrl: null,
    videoUrl2: null,
    videoUrl3: null,
    videoUrl4: null,
    videoUrl5: null,
    hikariPlayerEpisodeId: null,
    audio: ep.audio,
    hasValidDubSource: false,
    openingStartSeconds: null,
    openingEndSeconds: null,
    published: ep.published,
    publishedAt: ep.publishedAt,
    createdAt: undefined,
    updatedAt: ep.updatedAt ?? undefined,
    badgeLancamento: ep.badgeLancamento,
    badgeNovo: ep.badgeNovo,
    badgeFinal: ep.badgeFinal,
  };
}

function mapPublicEpisodeProjectionToPublicRow(
  ep: PublicEpisodeProjectionRow,
  anime: PublicAnimeProjectionRow,
): PublicEpisodeRow {
  return {
    id: ep.episodeId,
    animeId: ep.animeId,
    seasonNumber: ep.seasonNumber,
    number: ep.episodeNumber,
    title: ep.title,
    thumbnail: null,
    duration: null,
    synopsis: null,
    videoUrl: null,
    videoUrl2: null,
    videoUrl3: null,
    videoUrl4: null,
    videoUrl5: null,
    hikariPlayerEpisodeId: null,
    audio: ep.audio,
    hasValidDubSource: false,
    openingStartSeconds: null,
    openingEndSeconds: null,
    published: ep.published,
    publishedAt: ep.publishedAt,
    createdAt: "",
    updatedAt: ep.updatedAt ?? "",
    badgeLancamento: ep.badgeLancamento,
    badgeNovo: ep.badgeNovo,
    badgeFinal: ep.badgeFinal,
    animeTitle: anime.title || anime.titleRomaji || anime.titleEnglish || "Anime",
    animeTitleRomaji: anime.titleRomaji,
    animeTitleEnglish: anime.titleEnglish,
    animeTitleNative: anime.titleNative,
    animeCover: anime.cover,
    animeBanner: anime.banner,
    animeStatus: anime.status,
    animeEpisodesCount: anime.episodesCount,
    animeCreatedAt: null,
    animeUpdatedAt: anime.updatedAt,
    animeAnilistId: null,
    animeMalId: null,
    animeKitsuId: null,
    animeCountryOfOrigin: normalizeCountryOfOrigin(anime.countryOfOrigin),
    animeDuplicateOfId: anime.duplicateOfId,
    seasonTitle: null,
  };
}

const PUBLIC_ANIME_PROJ_SQL_COLUMNS = `
  a."anime_id", a."title", a."title_romaji", a."title_english", a."title_native",
  a."cover", a."banner", a."synopsis", a."format", a."status", a."episodes_count",
  a."year", a."season", a."genres", a."score", a."popularity", a."trending",
  a."hidden", a."archived_at", a."country_of_origin", a."duplicate_of_id",
  a."published_episode_count", a."first_episode_published_at",
  a."latest_episode_published_at", a."updated_at"
`;

const PUBLIC_EPISODE_PROJ_SQL_COLUMNS = `
  e."episode_id", e."anime_id", e."season_number", e."episode_number",
  e."title", e."audio", e."published", e."published_at",
  e."badge_lancamento", e."badge_novo", e."badge_final",
  e."source_count", e."has_playable_source", e."updated_at"
`;

function mapRawProjectionSqlRowToPublicEpisode(
  raw: Record<string, unknown>,
): PublicEpisodeProjectionRow {
  const audioRaw = toNullableString(raw.audio)?.toLowerCase();
  return {
    episodeId: toStringOrEmpty(raw.episode_id),
    animeId: toStringOrEmpty(raw.anime_id),
    seasonNumber: toNumberOr(raw.season_number, 1),
    episodeNumber: toNumberOr(raw.episode_number, 0),
    title: toNullableString(raw.title),
    audio: audioRaw === "sub" || audioRaw === "dub" ? audioRaw : null,
    published: toBool(raw.published),
    publishedAt: toNullableString(raw.published_at),
    badgeLancamento: toBool(raw.badge_lancamento),
    badgeNovo: toBool(raw.badge_novo),
    badgeFinal: toBool(raw.badge_final),
    sourceCount: toNumberOr(raw.source_count, 0),
    hasPlayableSource: toBool(raw.has_playable_source),
    updatedAt: toNullableString(raw.updated_at),
  };
}

function getCatalogAnimeColumnsForQuery(options?: {
  clientOverride?: Client | null;
  catalogClientOverride?: Client | null;
  episodesClientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  connectionProfile?: TursoConnectionProfile;
}): string {
  return shouldUsePrimaryCatalogSplit(options)
    ? TURSO_CATALOG_PRIMARY_ANIME_COLUMNS
    : TURSO_PUBLIC_ANIME_COLUMNS;
}

function toQueryOpts(options?: TursoCatalogReadOptions) {
  return {
    clientOverride: options?.clientOverride,
    catalogClientOverride: options?.catalogClientOverride,
    episodesClientOverride: options?.episodesClientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
    connectionProfile: resolveTursoConnectionProfile(options?.connectionProfile),
  };
}

async function executeTursoCatalogQuery(
  sql: string,
  args: InArgs = [],
  options?: {
    envOverride?: CatalogFeatureFlagEnv;
    clientOverride?: Client | null;
    catalogClientOverride?: Client | null;
    episodesClientOverride?: Client | null;
    timeoutMs?: number;
    connectionProfile?: TursoConnectionProfile;
  },
): Promise<ResultSet> {
  const connectionProfile = resolveTursoConnectionProfile(
    options?.connectionProfile,
  );
  if (connectionProfile === "staging") {
    return executeTursoStagingQuery(sql, args, {
      clientOverride: options?.clientOverride,
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
      connectionProfile: "staging",
    });
  }
  return executeProductionTursoCatalogQuery(sql, args, {
    clientOverride: options?.clientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
  });
}

async function executeTursoCatalogPrimaryReadQuery(
  sql: string,
  args: InArgs = [],
  options?: {
    envOverride?: CatalogFeatureFlagEnv;
    clientOverride?: Client | null;
    catalogClientOverride?: Client | null;
    episodesClientOverride?: Client | null;
    timeoutMs?: number;
    connectionProfile?: TursoConnectionProfile;
  },
): Promise<ResultSet> {
  const connectionProfile = resolveTursoConnectionProfile(
    options?.connectionProfile,
  );
  if (connectionProfile === "staging") {
    return executeTursoStagingQuery(sql, args, {
      clientOverride: options?.clientOverride,
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
      connectionProfile: "staging",
    });
  }
  if (options?.catalogClientOverride !== undefined) {
    return executeProductionTursoCatalogPrimaryQuery(sql, args, {
      clientOverride: options.catalogClientOverride,
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
    });
  }
  if (options?.clientOverride !== undefined) {
    return executeProductionTursoCatalogQuery(sql, args, {
      clientOverride: options.clientOverride,
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
    });
  }
  if (!shouldUsePrimaryCatalogSplit(options)) {
    return executeProductionTursoCatalogQuery(sql, args, {
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
    });
  }
  return executeProductionTursoCatalogPrimaryQuery(sql, args, {
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
  });
}

async function executeTursoEpisodesReadQuery(
  sql: string,
  args: InArgs = [],
  options?: {
    envOverride?: CatalogFeatureFlagEnv;
    clientOverride?: Client | null;
    catalogClientOverride?: Client | null;
    episodesClientOverride?: Client | null;
    timeoutMs?: number;
    connectionProfile?: TursoConnectionProfile;
  },
): Promise<ResultSet> {
  const connectionProfile = resolveTursoConnectionProfile(
    options?.connectionProfile,
  );
  if (connectionProfile === "staging") {
    return executeTursoStagingQuery(sql, args, {
      clientOverride: options?.clientOverride,
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
      connectionProfile: "staging",
    });
  }
  if (options?.episodesClientOverride !== undefined) {
    return executeProductionTursoEpisodesQuery(sql, args, {
      clientOverride: options.episodesClientOverride,
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
    });
  }
  if (options?.clientOverride !== undefined) {
    return executeProductionTursoCatalogQuery(sql, args, {
      clientOverride: options.clientOverride,
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
    });
  }
  if (!shouldUseEpisodesSplit(options)) {
    return executeProductionTursoCatalogQuery(sql, args, {
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
    });
  }
  return executeProductionTursoEpisodesQuery(sql, args, {
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
  });
}

async function assertTursoEpisodesReadAdapterReady(
  options?: TursoCatalogReadOptions,
): Promise<void> {
  assertServerOnly("assertTursoEpisodesReadAdapterReady");
  if (!shouldUseEpisodesSplit(options)) {
    await assertTursoCatalogReadAdapterReady(options);
    return;
  }
  if (options?.episodesClientOverride === undefined) {
    assertTursoEpisodesReadReady(options?.envOverride);
  }
  const readiness = await verifyTursoEpisodesReadiness({
    clientOverride: options?.episodesClientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
    bypassCache: options?.bypassCache,
  });
  if (!readiness.ready) {
    throw new TursoError(
      readiness.errorMessage || "Turso hikari-episodes schema is not ready",
      {
        code: "CONFIG_ERROR",
        detailCode: readiness.errorCode || "SCHEMA_NOT_READY",
        statusCode: 503,
      },
    );
  }
}

async function assertTursoCatalogPrimaryReadAdapterReady(
  options?: TursoCatalogReadOptions,
): Promise<void> {
  assertServerOnly("assertTursoCatalogPrimaryReadAdapterReady");
  if (!shouldUsePrimaryCatalogSplit(options)) {
    await assertTursoCatalogReadAdapterReady(options);
    return;
  }
  if (options?.catalogClientOverride === undefined) {
    assertTursoCatalogPrimaryReadReady(options?.envOverride);
  }
  const readiness = await verifyTursoCatalogPrimaryReadiness({
    clientOverride: options?.catalogClientOverride,
    envOverride: options?.envOverride,
    searchModeOverride: options?.searchModeOverride,
    timeoutMs: options?.timeoutMs,
    bypassCache: options?.bypassCache,
  });
  if (!readiness.ready) {
    throw new TursoError(
      readiness.errorMessage || "Turso hikari-catalog schema is not ready",
      {
        code: "CONFIG_ERROR",
        detailCode: readiness.errorCode || "SCHEMA_NOT_READY",
        statusCode: 503,
      },
    );
  }
}

export async function assertTursoCatalogReadAdapterReady(
  options?: TursoCatalogReadOptions,
): Promise<void> {
  assertServerOnly("assertTursoCatalogReadAdapterReady");
  await assertTursoCatalogSchemaAndReady({
    clientOverride: options?.clientOverride,
    envOverride: options?.envOverride,
    searchModeOverride: options?.searchModeOverride,
    connectionProfile: options?.connectionProfile,
    timeoutMs: options?.timeoutMs,
    bypassCache: options?.bypassCache,
  });
}

function toBool(val: unknown): boolean {
  if (val === true || val === 1 || val === "1") return true;
  if (typeof val === "string") {
    return val.trim().toLowerCase() === "true";
  }
  return false;
}

function toOptionalBool(val: unknown): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (val === 1 || val === "1") return true;
  if (val === 0 || val === "0") return false;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (normalized === "true" || normalized === "t") return true;
    if (normalized === "false" || normalized === "f") return false;
  }
  return undefined;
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

/**
 * Espelho de `BLOCKED_STREAMING_HOSTS` (`src/lib/published-episodes.ts`) para pré-filtragem SQLite.
 */
const TURSO_BLOCKED_STREAMING_HOSTS = [
  "crunchyroll.com",
  "funimation.com",
  "vrv.co",
  "netflix.com",
  "hidive.com",
  "hulu.com",
  "tubitv.com",
  "bilibili.tv",
  "iq.com",
  "iqiyi.com",
  "disneyplus.com",
  "primevideo.com",
  "amazon.com",
  "viz.com",
  "adultswim.com",
  "retrocrush.tv",
  "starplus.com",
  "max.com",
  "hbomax.com",
  "dailymotion.com",
  "anilist.co",
  "myanimelist.net",
  "kitsu.io",
  "youtu.be",
  "youtube.com",
  "youtube-nocookie.com",
  "vimeo.com",
] as const;

function buildSqliteValidSlotsSubquery(episodeAlias = "e"): string {
  const hostDomainChecks = TURSO_BLOCKED_STREAMING_HOSTS.map(
    (d) => `"host" NOT LIKE '%.${d}'`,
  ).join(" AND ");
  const exactHostList = TURSO_BLOCKED_STREAMING_HOSTS.map((d) => `'${d}'`).join(
    ", ",
  );
  const trimWs = `' ' || CHAR(9) || CHAR(10) || CHAR(13)`;

  return `
    SELECT "ord", "orig_u", "host", "auth_raw"
    FROM (
      SELECT
        "ord",
        "orig_u",
        "auth_raw",
        CASE
          WHEN "auth" LIKE '[%' THEN LOWER(
            CASE
              WHEN INSTR("auth", ']') > 0 THEN SUBSTR("auth", 1, INSTR("auth", ']'))
              ELSE "auth"
            END
          )
          WHEN INSTR("auth", ':') > 0 THEN LOWER(SUBSTR("auth", 1, INSTR("auth", ':') - 1))
          ELSE LOWER("auth")
        END AS "host"
      FROM (
        SELECT
          "ord",
          "orig_u",
          "auth_raw",
          CASE
            WHEN INSTR("auth_raw", '@') > 0 THEN SUBSTR("auth_raw", INSTR("auth_raw", '@') + 1)
            ELSE "auth_raw"
          END AS "auth"
        FROM (
          SELECT
            "ord",
            "orig_u",
            CASE
              WHEN INSTR("no_q", '#') > 0 THEN SUBSTR("no_q", 1, INSTR("no_q", '#') - 1)
              ELSE "no_q"
            END AS "auth_raw"
          FROM (
            SELECT
              "ord",
              "orig_u",
              CASE
                WHEN INSTR("no_path", '?') > 0 THEN SUBSTR("no_path", 1, INSTR("no_path", '?') - 1)
                ELSE "no_path"
              END AS "no_q"
            FROM (
              SELECT
                "ord",
                "orig_u",
                CASE
                  WHEN INSTR("rest", '/') > 0 THEN SUBSTR("rest", 1, INSTR("rest", '/') - 1)
                  ELSE "rest"
                END AS "no_path"
              FROM (
                SELECT
                  "ord",
                  "orig_u",
                  SUBSTR("orig_u", INSTR("orig_u", '://') + 3) AS "rest"
                FROM (
                  SELECT 1 AS "ord", TRIM(COALESCE(${episodeAlias}."videoUrl", ''), ${trimWs}) AS "orig_u"
                  UNION ALL SELECT 2, TRIM(COALESCE(${episodeAlias}."videoUrl2", ''), ${trimWs})
                  UNION ALL SELECT 3, TRIM(COALESCE(${episodeAlias}."videoUrl3", ''), ${trimWs})
                  UNION ALL SELECT 4, TRIM(COALESCE(${episodeAlias}."videoUrl4", ''), ${trimWs})
                  UNION ALL SELECT 5, TRIM(COALESCE(${episodeAlias}."videoUrl5", ''), ${trimWs})
                ) AS "_slot_raw"
                WHERE "orig_u" <> ''
                  AND "orig_u" <> '#'
                  AND (LOWER("orig_u") LIKE 'https://%' OR LOWER("orig_u") LIKE 'http://%')
                LIMIT 5
              ) AS "_slot_rest"
              LIMIT 5
            ) AS "_slot_nopath"
            LIMIT 5
          ) AS "_slot_noq"
          LIMIT 5
        ) AS "_slot_authraw"
        LIMIT 5
      ) AS "_slot_auth"
      LIMIT 5
    ) AS "_slot_host"
    WHERE "host" <> ''
      AND INSTR("host", ' ') = 0
      AND "host" NOT IN (${exactHostList})
      AND ${hostDomainChecks}
      AND (
        LOWER("orig_u") NOT LIKE '%playerricas.php%'
        OR (
          "host" IN ('anitube22.vip', 'www.anitube22.vip')
          AND INSTR("auth_raw", '@') = 0
          AND INSTR("auth_raw", ':') = 0
          AND LOWER("orig_u") LIKE '%name=%'
          AND LOWER("orig_u") LIKE '%url=%'
          AND LOWER("orig_u") LIKE '%.mp4%'
        )
      )
  `;
}

function buildSqlitePlayableEpisodeCondition(
  episodeAlias = "e",
  includeHikariPlayerId = true,
): string {
  const validSlotsCond = `(
      (
        ${episodeAlias}."videoUrl" IS NOT NULL
        OR ${episodeAlias}."videoUrl2" IS NOT NULL
        OR ${episodeAlias}."videoUrl3" IS NOT NULL
        OR ${episodeAlias}."videoUrl4" IS NOT NULL
        OR ${episodeAlias}."videoUrl5" IS NOT NULL
      )
      AND EXISTS (${buildSqliteValidSlotsSubquery(episodeAlias)})
    )`;
  if (!includeHikariPlayerId) {
    return validSlotsCond;
  }

  const trimWs = `' ' || CHAR(9) || CHAR(10) || CHAR(13)`;
  const cleanHikariId = `TRIM(COALESCE(${episodeAlias}."hikari_player_episode_id", ''), ${trimWs})`;

  return `(
    ${validSlotsCond}
    OR (
      ${episodeAlias}."hikari_player_episode_id" IS NOT NULL
      AND ${cleanHikariId} <> ''
      AND LENGTH(${cleanHikariId}) <= 128
      AND ${cleanHikariId} NOT GLOB '*[^A-Za-z0-9._-]*'
      AND ${cleanHikariId} NOT IN ('.', '..')
      AND ${cleanHikariId} NOT LIKE '%..%'
      AND LOWER(${cleanHikariId}) NOT LIKE '%hikari-player%'
      AND LOWER(${cleanHikariId}) NOT LIKE '%hikariplayer%'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.vercel.app'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.cc.cd'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.com'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.net'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.org'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.io'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.dev'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.app'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.tv'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.br'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.me'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.co'
      AND LOWER(${cleanHikariId}) NOT LIKE '%.xyz'
    )
  )`;
}

const SQLITE_PLAYABLE_EPISODE_CONDITION = buildSqlitePlayableEpisodeCondition("e", true);
const SQLITE_PLAYABLE_EPISODE_CONDITION_SPLIT = buildSqlitePlayableEpisodeCondition("e", false);

function getPlayableEpisodeCondition(isEpisodesSplit: boolean): string {
  return isEpisodesSplit
    ? SQLITE_PLAYABLE_EPISODE_CONDITION_SPLIT
    : SQLITE_PLAYABLE_EPISODE_CONDITION;
}

function getEpisodeThumbnailSelect(alias: string, isEpisodesSplit: boolean): string {
  return isEpisodesSplit ? `NULL AS "thumbnail"` : `${alias}."thumbnail"`;
}

function getEpisodeHikariIdSelect(alias: string, isEpisodesSplit: boolean): string {
  return isEpisodesSplit
    ? `NULL AS "hikariPlayerEpisodeId"`
    : `${alias}."hikari_player_episode_id" AS "hikariPlayerEpisodeId"`;
}

function isSplitMode(options?: {
  clientOverride?: Client | null;
  catalogClientOverride?: Client | null;
  episodesClientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  connectionProfile?: TursoConnectionProfile;
}): boolean {
  return (
    shouldUsePrimaryCatalogSplit(options) || shouldUseEpisodesSplit(options)
  );
}

async function assertTursoSplitAdaptersReady(
  options?: TursoCatalogReadOptions,
): Promise<void> {
  if (!isSplitMode(options)) {
    await assertTursoCatalogReadAdapterReady(options);
    return;
  }
  await Promise.all([
    shouldUsePrimaryCatalogSplit(options)
      ? assertTursoCatalogPrimaryReadAdapterReady(options)
      : Promise.resolve(),
    shouldUseEpisodesSplit(options)
      ? assertTursoEpisodesReadAdapterReady(options)
      : Promise.resolve(),
  ]);
}

async function loadPublicAnimeMapByIds(
  animeIds: ReadonlyArray<string>,
  options?: TursoCatalogReadOptions,
  columnsSql?: string,
): Promise<Map<string, RawTursoAnimeRow>> {
  const uniqueIds = Array.from(new Set(animeIds.filter(Boolean)));
  const map = new Map<string, RawTursoAnimeRow>();
  if (uniqueIds.length === 0) return map;
  const queryOpts = toQueryOpts(options);
  const cols = columnsSql ?? getCatalogAnimeColumnsForQuery(queryOpts);
  const results = await Promise.all(
    chunkArray(uniqueIds, SQLITE_IN_CHUNK_SIZE).map((chunk) => {
      const { sql: inSql, args } = buildInClause(`a."id"`, chunk);
      return executeTursoCatalogPrimaryReadQuery(
        `SELECT ${cols} FROM "catalog_anime" a WHERE ${inSql}`,
        args,
        queryOpts,
      );
    }),
  );
  for (const res of results) {
    for (const raw of res.rows as unknown as RawTursoAnimeRow[]) {
      const id = toStringOrEmpty(raw.id);
      if (id && !map.has(id)) {
        map.set(id, raw);
      }
    }
  }
  return map;
}

async function loadPublicSeasonTitleMap(
  animeIds: ReadonlyArray<string>,
  options?: TursoCatalogReadOptions,
): Promise<Map<string, string | null>> {
  const uniqueIds = Array.from(new Set(animeIds.filter(Boolean)));
  const map = new Map<string, string | null>();
  if (uniqueIds.length === 0) return map;
  const queryOpts = toQueryOpts(options);
  const results = await Promise.all(
    chunkArray(uniqueIds, SQLITE_IN_CHUNK_SIZE).map((chunk) => {
      const { sql: inSql, args } = buildInClause(`"animeId"`, chunk);
      return executeTursoEpisodesReadQuery(
        `SELECT "animeId", "number", "title" FROM "catalog_season" WHERE ${inSql}`,
        args,
        queryOpts,
      );
    }),
  );
  for (const res of results) {
    for (const raw of res.rows) {
      const r = raw as Record<string, unknown>;
      const aid = toStringOrEmpty(r.animeId);
      const num = toNumberOr(r.number, 1);
      if (aid) {
        map.set(`${aid}::${num}`, toNullableString(r.title));
      }
    }
  }
  return map;
}

function buildSqliteGlobTokensCondition(
  rawExpr: string,
  globTokens: readonly string[],
): string {
  const padded = `(' ' || LOWER(COALESCE(${rawExpr}, '')) || ' ')`;
  return `(${globTokens
    .map((tok) => `${padded} GLOB '*[^a-z0-9]${tok}[^a-z0-9]*'`)
    .join(" OR ")})`;
}

/**
 * Expressão SQLite equivalente a `isPublishedEpisodeDubbed` (`src/lib/published-episodes.ts`)
 * usando delimitadores `GLOB` rasos (sem cadeias profundas de `REPLACE` que estouram o parser SQLite)
 * e evitando falsos positivos por substring (ex.: "Dublin", "Subway").
 */
function buildSqliteEpisodeDubbedExpr(
  episodeAlias = "e",
  seasonAlias = "s",
  animeAlias = "a",
): string {
  const audioCol = `${episodeAlias}."audio"`;
  const epTitleCol = `${episodeAlias}."title"`;
  const seasonTitleCol = `${seasonAlias}."title"`;
  const animeTitlesExpr = `(COALESCE(${animeAlias}."title", '') || ' ' || COALESCE(${animeAlias}."titleRomaji", '') || ' ' || COALESCE(${animeAlias}."titleEnglish", '') || ' ' || COALESCE(${animeAlias}."titleNative", ''))`;

  const audioSubTokens = [
    "sub",
    "subbed",
    "legendado",
    "legendada",
    "leg",
    "original",
    "jp",
    "jpn",
    "japanese",
    "japon[eêÊ]s",
    "[aáÁ]udio original",
    "[aáÁ]udiooriginal",
  ];
  const audioDubTokens = [
    "dub",
    "dubbed",
    "dublado",
    "dublada",
    "dublagem",
    "pt-br dub",
    "pt-brdub",
    "dub pt-br",
    "dubpt-br",
    "pt-br",
    "portugu[eêÊ]s",
  ];

  const textSubTokens = [
    "leg",
    "legendado",
    "legendada",
    "sub",
    "subbed",
    "english sub",
    "englishsub",
    "pt-br leg",
    "pt-brleg",
    "[aáÁ]udio original",
    "[aáÁ]udiooriginal",
    "japon[eêÊ]s",
  ];
  const textDubTokens = [
    "dub",
    "dubbed",
    "dublado",
    "dublada",
    "dublagem",
    "pt-br dub",
    "pt-brdub",
    "dub pt-br",
    "dubpt-br",
    "[aáÁ]udio pt-br",
    "[aáÁ]udiopt-br",
  ];

  return `(
    CASE
      WHEN TRIM(COALESCE(${audioCol}, '')) <> '' AND ${buildSqliteGlobTokensCondition(audioCol, audioSubTokens)} THEN 0
      WHEN TRIM(COALESCE(${audioCol}, '')) <> '' AND ${buildSqliteGlobTokensCondition(audioCol, audioDubTokens)} THEN 1
      WHEN EXISTS (
        SELECT 1
        FROM "episode_sources" es
        WHERE es."episode_id" = ${episodeAlias}."id"
          AND es."lang" = 'dub'
          AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
      ) THEN 1
      WHEN TRIM(COALESCE(${epTitleCol}, '')) <> '' AND ${buildSqliteGlobTokensCondition(epTitleCol, textSubTokens)} THEN 0
      WHEN TRIM(COALESCE(${epTitleCol}, '')) <> '' AND ${buildSqliteGlobTokensCondition(epTitleCol, textDubTokens)} THEN 1
      WHEN TRIM(COALESCE(${seasonTitleCol}, '')) <> '' AND ${buildSqliteGlobTokensCondition(seasonTitleCol, textSubTokens)} THEN 0
      WHEN TRIM(COALESCE(${seasonTitleCol}, '')) <> '' AND ${buildSqliteGlobTokensCondition(seasonTitleCol, textDubTokens)} THEN 1
      WHEN TRIM(${animeTitlesExpr}) <> '' AND ${buildSqliteGlobTokensCondition(animeTitlesExpr, textSubTokens)} THEN 0
      WHEN TRIM(${animeTitlesExpr}) <> '' AND ${buildSqliteGlobTokensCondition(animeTitlesExpr, textDubTokens)} THEN 1
      ELSE 0
    END
  )`;
}

const SQLITE_EPISODE_DUBBED_EXPR = buildSqliteEpisodeDubbedExpr("e", "s", "a");

function extractEffectiveVisibilityBlocklists(visCtx: VisibilityIndexContext): {
  loweredBlockedIds: string[];
  blockedAnilistIds: number[];
  blockedMalIds: number[];
  blockedKitsuIds: number[];
} {
  const loweredIds = new Set<string>();
  const anilistIds = new Set<number>(BLOCKED_ANILIST_IDS);
  const malIds = new Set<number>();
  const kitsuIds = new Set<number>();

  const addCatalogId = (rawId: string | null | undefined) => {
    const clean = typeof rawId === "string" ? rawId.trim() : "";
    if (!clean) return;
    loweredIds.add(clean.toLowerCase());
    const parsed = parseVisibilityIdentifier(clean);
    if (parsed) {
      loweredIds.add(parsed.normalized.toLowerCase());
      if (parsed.anilistId) {
        anilistIds.add(parsed.anilistId);
      }
      if (parsed.malId) {
        malIds.add(parsed.malId);
      }
      if (parsed.kitsuId) {
        kitsuIds.add(parsed.kitsuId);
      }
    }
  };

  for (const id of visCtx.blockedCatalogIds) {
    addCatalogId(id);
  }
  for (const ani of visCtx.blockedAnilistIds) {
    if (typeof ani === "number" && Number.isInteger(ani) && ani > 0) {
      anilistIds.add(ani);
    }
  }
  for (const mal of visCtx.blockedMalIds) {
    if (typeof mal === "number" && Number.isInteger(mal) && mal > 0) {
      malIds.add(mal);
    }
  }
  for (const kitsu of visCtx.blockedKitsuIds) {
    if (typeof kitsu === "number" && Number.isInteger(kitsu) && kitsu > 0) {
      kitsuIds.add(kitsu);
    }
  }

  if (visCtx.countryByCatalogId) {
    for (const [cid, country] of visCtx.countryByCatalogId.entries()) {
      if (isConfirmedDonghuaOrigin(country)) {
        addCatalogId(cid);
      }
    }
  }
  if (visCtx.countryByAnilistId) {
    for (const [ani, country] of visCtx.countryByAnilistId.entries()) {
      if (isConfirmedDonghuaOrigin(country) && ani > 0) {
        anilistIds.add(ani);
      }
    }
  }
  if (visCtx.aliasToCanonicalId) {
    for (const [oldId, targetId] of visCtx.aliasToCanonicalId.entries()) {
      if (
        isPubliclyBlockedId(targetId, visCtx) ||
        isPubliclyBlockedId(oldId, visCtx)
      ) {
        addCatalogId(oldId);
        addCatalogId(targetId);
      }
    }
  }

  for (const ani of anilistIds) {
    loweredIds.add(String(ani));
    loweredIds.add(`anilist-${ani}`);
  }
  for (const mal of malIds) {
    loweredIds.add(`mal-${mal}`);
  }
  for (const kitsu of kitsuIds) {
    loweredIds.add(`kitsu-${kitsu}`);
  }

  return {
    loweredBlockedIds: Array.from(loweredIds),
    blockedAnilistIds: Array.from(anilistIds),
    blockedMalIds: Array.from(malIds),
    blockedKitsuIds: Array.from(kitsuIds),
  };
}

function buildValuesCteClause(
  cteName: string,
  colName: string,
  values: readonly InValue[],
): { clause: string; args: InValue[] } {
  const placeholders = values.map(() => "(?)").join(", ");
  return {
    clause: `${cteName}("${colName}") AS (VALUES ${placeholders})`,
    args: [...values],
  };
}

/**
 * Constrói CTEs + condições SQLite de visibilidade pública consistentes com
 * `isPubliclyBlockedAnime` (incluindo BLOCKED_ANILIST_IDS, malId, kitsuId,
 * CN e `duplicate_of_id` apontando para registro bloqueado/CN).
 */
function buildTursoVisibilitySqlFilter(
  visCtx: VisibilityIndexContext,
  opts?: {
    animeAlias?: string;
    episodeAlias?: string;
    aliasIdAlias?: string;
    targetAnimeAlias?: string;
    includeOriginCol?: boolean;
    checkDuplicateTarget?: boolean;
  },
): {
  cteClauses: string[];
  ctePrefix: string;
  cteArgs: InValue[];
  conditions: string[];
  animeConditions: string[];
  episodeAndAliasConditions: string[];
  hasBlockedLists: boolean;
} {
  const aAlias = opts?.animeAlias ?? "a";
  const eAlias = opts?.episodeAlias;
  const aliasIdAlias = opts?.aliasIdAlias;
  const targetAnimeAlias = opts?.targetAnimeAlias;
  const includeOriginCol = opts?.includeOriginCol !== false;
  const checkDuplicateTarget = opts?.checkDuplicateTarget !== false;

  const {
    loweredBlockedIds,
    blockedAnilistIds,
    blockedMalIds,
    blockedKitsuIds,
  } = extractEffectiveVisibilityBlocklists(visCtx);

  const cteClauses: string[] = [];
  const cteArgs: InValue[] = [];
  const animeConditions: string[] = [];
  const episodeAndAliasConditions: string[] = [];

  if (includeOriginCol) {
    animeConditions.push(
      `UPPER(TRIM(COALESCE(${aAlias}."country_of_origin", ''))) <> 'CN'`,
    );
    if (checkDuplicateTarget) {
      animeConditions.push(
        `(NULLIF(TRIM(COALESCE(${aAlias}."duplicate_of_id", '')), '') IS NULL OR NOT EXISTS (SELECT 1 FROM "catalog_anime" "_vis_dup" WHERE "_vis_dup"."id" = TRIM(${aAlias}."duplicate_of_id") AND UPPER(TRIM(COALESCE("_vis_dup"."country_of_origin", ''))) = 'CN'))`,
      );
    }
  }

  if (loweredBlockedIds.length > 0) {
    const { clause, args } = buildValuesCteClause(
      "_vis_blocked_ids",
      "id",
      loweredBlockedIds,
    );
    cteClauses.push(clause);
    cteArgs.push(...args);

    animeConditions.push(
      `LOWER(${aAlias}."id") NOT IN (SELECT "id" FROM _vis_blocked_ids)`,
    );
    if (eAlias) {
      episodeAndAliasConditions.push(
        `LOWER(${eAlias}."animeId") NOT IN (SELECT "id" FROM _vis_blocked_ids)`,
      );
    }
    if (aliasIdAlias) {
      episodeAndAliasConditions.push(
        `(NULLIF(TRIM(COALESCE(${aliasIdAlias}."current_id", '')), '') IS NULL OR LOWER(TRIM(${aliasIdAlias}."current_id")) NOT IN (SELECT "id" FROM _vis_blocked_ids))`,
      );
    }
    if (checkDuplicateTarget) {
      animeConditions.push(
        `(NULLIF(TRIM(COALESCE(${aAlias}."duplicate_of_id", '')), '') IS NULL OR LOWER(TRIM(${aAlias}."duplicate_of_id")) NOT IN (SELECT "id" FROM _vis_blocked_ids))`,
      );
    }
  }

  if (blockedAnilistIds.length > 0) {
    const { clause, args } = buildValuesCteClause(
      "_vis_blocked_anilist",
      "id",
      blockedAnilistIds,
    );
    cteClauses.push(clause);
    cteArgs.push(...args);

    animeConditions.push(
      `(${aAlias}."anilistId" IS NULL OR ${aAlias}."anilistId" NOT IN (SELECT "id" FROM _vis_blocked_anilist))`,
    );
    if (aliasIdAlias) {
      episodeAndAliasConditions.push(
        `(${aliasIdAlias}."anilist_id" IS NULL OR ${aliasIdAlias}."anilist_id" NOT IN (SELECT "id" FROM _vis_blocked_anilist))`,
      );
    }
    if (targetAnimeAlias) {
      episodeAndAliasConditions.push(
        `(${targetAnimeAlias}."anilistId" IS NULL OR ${targetAnimeAlias}."anilistId" NOT IN (SELECT "id" FROM _vis_blocked_anilist))`,
      );
    }
  }

  if (blockedMalIds.length > 0) {
    const { clause, args } = buildValuesCteClause(
      "_vis_blocked_mal",
      "id",
      blockedMalIds,
    );
    cteClauses.push(clause);
    cteArgs.push(...args);

    animeConditions.push(
      `(${aAlias}."malId" IS NULL OR ${aAlias}."malId" NOT IN (SELECT "id" FROM _vis_blocked_mal))`,
    );
  }

  if (blockedKitsuIds.length > 0) {
    const { clause, args } = buildValuesCteClause(
      "_vis_blocked_kitsu",
      "id",
      blockedKitsuIds,
    );
    cteClauses.push(clause);
    cteArgs.push(...args);

    animeConditions.push(
      `(${aAlias}."kitsuId" IS NULL OR ${aAlias}."kitsuId" NOT IN (SELECT "id" FROM _vis_blocked_kitsu))`,
    );
  }

  const conditions = [...animeConditions, ...episodeAndAliasConditions];

  return {
    cteClauses,
    ctePrefix: cteClauses.length > 0 ? `WITH ${cteClauses.join(",\n")}\n` : "",
    cteArgs,
    conditions,
    animeConditions,
    episodeAndAliasConditions,
    hasBlockedLists: loweredBlockedIds.length > 0 || blockedAnilistIds.length > 0,
  };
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
  const showInRecent = toOptionalBool(row.show_in_recent);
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
    ...(typeof showInRecent === "boolean" ? { showInRecent } : {}),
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
  const showInRecent = toOptionalBool(row.show_in_recent);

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
    ...(typeof showInRecent === "boolean" ? { showInRecent } : {}),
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
  if (shouldUsePublicReadSplit(options)) {
    await assertTursoPublicReadAdapterReady(options);
    const pubQueryOpts = toPublicReadQueryOpts(options);
    const [catalogRes, aliasRes] = await Promise.all([
      executeProductionTursoPublicReadQuery(
        `SELECT
           "anime_id" AS "id",
           "country_of_origin" AS "countryOfOrigin",
           "duplicate_of_id" AS "duplicateOfId"
         FROM "public_anime_projection"`,
        [],
        pubQueryOpts,
      ),
      executeProductionTursoPublicReadQuery(
        `SELECT
           "old_id" AS "oldId",
           "current_id" AS "currentId",
           "anilist_id" AS "anilistId",
           "mal_id" AS "malId",
           "kitsu_id" AS "kitsuId"
         FROM "public_anime_alias_projection"`,
        [],
        pubQueryOpts,
      ),
    ]);

    const catalogRows: VisibilityDbCatalogRow[] = catalogRes.rows.map((r) => {
      const row = r as Record<string, unknown>;
      return {
        id: toStringOrEmpty(row.id),
        anilistId: null,
        malId: null,
        kitsuId: null,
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

  await assertTursoCatalogPrimaryReadAdapterReady(options);
  const queryOpts = toQueryOpts(options);

  const [catalogRes, aliasRes] = await Promise.all([
    executeTursoCatalogPrimaryReadQuery(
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
    executeTursoCatalogPrimaryReadQuery(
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
  const connectionProfile = resolveTursoConnectionProfile(
    options?.connectionProfile,
  );
  if (
    connectionProfile !== "staging" &&
    !options?.clientOverride &&
    !options?.catalogClientOverride &&
    !options?.episodesClientOverride &&
    options?.publicReadClientOverride === undefined &&
    !options?.envOverride &&
    !options?.bypassCache
  ) {
    const { getServerPublicVisibilityContext } = await import(
      "@/lib/public-visibility-server"
    );
    return getServerPublicVisibilityContext(undefined, {
      sourceOverride: "turso",
    });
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

    const aliasRes = await executeTursoCatalogPrimaryReadQuery(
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

    const activeRes = await executeTursoCatalogPrimaryReadQuery(
      `SELECT ${getCatalogAnimeColumnsForQuery(queryOpts)}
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
      const res = await executeTursoCatalogPrimaryReadQuery(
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
async function getPublicReadAllAliasIdsForCanonical(
  canonicalId: string,
  options?: TursoCatalogReadOptions,
): Promise<string[]> {
  const clean = canonicalId.trim();
  if (!clean) return [];
  const pubQueryOpts = toPublicReadQueryOpts(options);
  const found = new Set<string>();
  const frontier = [clean];

  for (let hop = 0; hop < 10 && frontier.length > 0; hop++) {
    const batch = frontier.splice(0, frontier.length);
    for (const chunk of chunkArray(batch, SQLITE_IN_CHUNK_SIZE)) {
      const { sql, args } = buildInClause(`"current_id"`, chunk);
      const res = await executeProductionTursoPublicReadQuery(
        `SELECT "old_id" FROM "public_anime_alias_projection" WHERE ${sql}`,
        args,
        pubQueryOpts,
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

async function computePublicReadDubFlagsByAnimeIds(
  animes: ReadonlyArray<PublicAnimeProjectionRow>,
  options?: TursoCatalogReadOptions,
): Promise<Map<string, { hasEpisode: boolean; hasDubbedEpisode: boolean }>> {
  const result = new Map<
    string,
    { hasEpisode: boolean; hasDubbedEpisode: boolean }
  >();
  if (animes.length === 0) return result;

  const animeById = new Map<string, PublicAnimeProjectionRow>();
  for (const a of animes) {
    animeById.set(a.animeId, a);
    result.set(a.animeId, {
      hasEpisode: a.publishedEpisodeCount > 0,
      hasDubbedEpisode: false,
    });
  }

  const pubQueryOpts = toPublicReadQueryOpts(options);
  const animeIds = Array.from(animeById.keys());
  const chunks = await Promise.all(
    chunkArray(animeIds, SQLITE_IN_CHUNK_SIZE).map((chunk) => {
      const { sql: inSql, args } = buildInClause(`"anime_id"`, chunk);
      return executeProductionTursoPublicReadQuery(
        `SELECT "anime_id", "title", "audio"
         FROM "public_episode_projection"
         WHERE "published" = 1
           AND ${inSql}`,
        args,
        pubQueryOpts,
      );
    }),
  );

  for (const res of chunks) {
    for (const raw of res.rows) {
      const r = raw as Record<string, unknown>;
      const animeId = toStringOrEmpty(r.anime_id);
      const entry = result.get(animeId);
      const anime = animeById.get(animeId);
      if (!entry || !anime) continue;
      entry.hasEpisode = true;
      if (!entry.hasDubbedEpisode) {
        entry.hasDubbedEpisode = evaluateRowIsDubbed({
          audio: toNullableString(r.audio),
          hasValidDubSource: false,
          episodeTitle: toNullableString(r.title),
          seasonTitle: null,
          animeTitle: anime.title,
          animeTitleRomaji: anime.titleRomaji,
          animeTitleEnglish: anime.titleEnglish,
          animeTitleNative: anime.titleNative,
        });
      }
    }
  }
  return result;
}

async function resolvePublicReadAnimeCandidateIds(
  cleanId: string,
  options?: TursoCatalogReadOptions,
): Promise<{
  canonicalId: string;
  candidateIds: string[];
  resolvedFromAliasId?: string;
  row: RawTursoAnimeRow | null;
}> {
  await assertTursoPublicReadAdapterReady(options);
  const pubOpts = toPublicReadOpts(options);
  const ids = new Set<string>([cleanId]);

  // 1. Direct active match in public_anime_projection
  const directProj = await getPublicAnimeProjectionById(cleanId, pubOpts);
  if (directProj && !directProj.archivedAt) {
    const aliases = await getPublicReadAllAliasIdsForCanonical(
      directProj.animeId,
      options,
    );
    for (const a of aliases) ids.add(a);
    return {
      canonicalId: directProj.animeId,
      candidateIds: Array.from(ids),
      row: mapPublicAnimeProjectionToRawRow(directProj),
    };
  }

  // 2. Multi-hop alias chain in public_anime_alias_projection
  const visited = new Set<string>();
  let cursor: string | null = cleanId;
  for (let hop = 0; hop < 20 && cursor; hop++) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    ids.add(cursor);

    const aliasRow = await resolvePublicAnimeAliasProjection(cursor, pubOpts);
    if (!aliasRow) break;
    if (aliasRow.anilistId) ids.add(String(aliasRow.anilistId));
    if (aliasRow.malId) ids.add(`mal-${aliasRow.malId}`);
    if (aliasRow.kitsuId) ids.add(`kitsu-${aliasRow.kitsuId}`);
    if (!aliasRow.currentId) break;

    const targetProj = await getPublicAnimeProjectionById(
      aliasRow.currentId,
      pubOpts,
    );
    if (targetProj && !targetProj.archivedAt) {
      const reverseAliases = await getPublicReadAllAliasIdsForCanonical(
        targetProj.animeId,
        options,
      );
      ids.add(targetProj.animeId);
      for (const a of reverseAliases) ids.add(a);
      return {
        canonicalId: targetProj.animeId,
        candidateIds: Array.from(ids),
        resolvedFromAliasId:
          targetProj.animeId !== cleanId ? cleanId : undefined,
        row: mapPublicAnimeProjectionToRawRow(targetProj),
      };
    }
    cursor = aliasRow.currentId;
  }

  return {
    canonicalId: cleanId,
    candidateIds: Array.from(ids),
    row: null,
  };
}

export async function resolveTursoAnimeCandidateIds(
  inputId: string,
  options?: TursoCatalogReadOptions,
): Promise<{
  canonicalId: string;
  candidateIds: string[];
  resolvedFromAliasId?: string;
  row: RawTursoAnimeRow | null;
}> {
  const cleanId = inputId?.trim() ?? "";
  if (!cleanId) {
    return { canonicalId: "", candidateIds: [], row: null };
  }
  if (shouldUsePublicReadSplit(options)) {
    return resolvePublicReadAnimeCandidateIds(cleanId, options);
  }
  await assertTursoCatalogPrimaryReadAdapterReady(options);

  const queryOpts = toQueryOpts(options);
  const animeCols = getCatalogAnimeColumnsForQuery(queryOpts);
  const ids = new Set<string>([cleanId]);

  const fetchRawById = async (
    id: string,
    onlyActive = true,
  ): Promise<RawTursoAnimeRow | null> => {
    const res = await executeTursoCatalogPrimaryReadQuery(
      `SELECT ${animeCols}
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

    const extRes = await executeTursoCatalogPrimaryReadQuery(
      `SELECT ${animeCols}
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

    const pureNumericRouteLookup =
      meta.isDubbed === null &&
      parsePositiveIntId(cleanId) !== null &&
      meta.titles.length === 0;
    const resolvedCompatible =
      compatible.length > 1 && pureNumericRouteLookup
        ? (() => {
            const nonDubbed = compatible.filter(
              (r) => !rowIsDubbed(mapRawAnimeRowToIdentity(r)),
            );
            return nonDubbed.length === 1 ? nonDubbed : compatible;
          })()
        : compatible;

    if (resolvedCompatible.length === 1) {
      const target = resolvedCompatible[0];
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
      const candRes = await executeTursoCatalogPrimaryReadQuery(
        `SELECT ${animeCols}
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
  animeRows: ReadonlyArray<Pick<RawTursoAnimeRow, "id" | "title" | "titleRomaji" | "titleEnglish" | "titleNative">>,
  options?: TursoCatalogReadOptions,
  requirePlayable = false,
): Promise<Map<string, { hasEpisode: boolean; hasDubbedEpisode: boolean }>> {
  const result = new Map<
    string,
    { hasEpisode: boolean; hasDubbedEpisode: boolean }
  >();
  if (animeRows.length === 0) return result;

  const animeById = new Map<string, Pick<RawTursoAnimeRow, "id" | "title" | "titleRomaji" | "titleEnglish" | "titleNative">>();
  for (const a of animeRows) {
    const id = toStringOrEmpty(a.id);
    if (id) {
      animeById.set(id, a);
      result.set(id, { hasEpisode: false, hasDubbedEpisode: false });
    }
  }

  const queryOpts = toQueryOpts(options);
  const animeIds = Array.from(animeById.keys());
  const useEpSplit = shouldUseEpisodesSplit(queryOpts);
  const useSplitForFlags = isSplitMode(queryOpts);

  if (!requirePlayable) {
    if (useSplitForFlags) {
      const splitResults = await Promise.all(
        chunkArray(animeIds, SQLITE_IN_CHUNK_SIZE).map(async (chunk) => {
          const { sql: inSql, args } = buildInClause(`e."animeId"`, chunk);
          return executeTursoEpisodesReadQuery(
            `SELECT
               e."animeId" AS "animeId",
               e."title" AS "title",
               e."audio" AS "audio",
               cs."title" AS "seasonTitle",
               CASE
                 WHEN LOWER(TRIM(COALESCE(e."audio", ''))) NOT IN ('sub', 'dub') THEN EXISTS (
                   SELECT 1
                   FROM "episode_sources" es
                   WHERE es."episode_id" = e."id"
                     AND es."lang" = 'dub'
                     AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
                 )
                 ELSE 0
               END AS "hasValidDubSource"
             FROM "catalog_episode" e
             LEFT JOIN "catalog_season" cs
               ON cs."animeId" = e."animeId"
              AND cs."number" = e."seasonNumber"
             WHERE e."published" = 1
               AND ${inSql}`,
            args,
            queryOpts,
          );
        }),
      );

      for (const epRes of splitResults) {
        for (const raw of epRes.rows) {
          const r = raw as Record<string, unknown>;
          const animeId = toStringOrEmpty(r.animeId);
          const entry = result.get(animeId);
          if (!entry) continue;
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

    const dubbedExpr = buildSqliteEpisodeDubbedExpr("e", "cs", "a");
    const aggResults = await Promise.all(
      chunkArray(animeIds, SQLITE_IN_CHUNK_SIZE).map(async (chunk) => {
        const { sql: inSql, args } = buildInClause(`e."animeId"`, chunk);
        return executeTursoCatalogQuery(
          `SELECT
             e."animeId" AS "animeId",
             1 AS "hasEpisode",
             MAX(${dubbedExpr}) AS "hasDubbedEpisode"
           FROM "catalog_episode" e
           INNER JOIN "catalog_anime" a
             ON a."id" = e."animeId"
           LEFT JOIN "catalog_season" cs
             ON cs."animeId" = e."animeId"
            AND cs."number" = e."seasonNumber"
           WHERE e."published" = 1
             AND ${inSql}
           GROUP BY e."animeId"`,
          args,
          queryOpts,
        );
      }),
    );

    for (const epRes of aggResults) {
      for (const raw of epRes.rows) {
        const r = raw as Record<string, unknown>;
        const animeId = toStringOrEmpty(r.animeId);
        const entry = result.get(animeId);
        if (!entry) continue;
        entry.hasEpisode = toBool(r.hasEpisode);
        entry.hasDubbedEpisode = toBool(r.hasDubbedEpisode);
      }
    }

    return result;
  }

  const chunkResults = await Promise.all(
    chunkArray(animeIds, SQLITE_IN_CHUNK_SIZE).map(async (chunk) => {
      const { sql: inSql, args } = buildInClause(`e."animeId"`, chunk);
      return executeTursoEpisodesReadQuery(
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
           ${getEpisodeHikariIdSelect("e", useEpSplit)},
           cs."title" AS "seasonTitle",
           CASE
             WHEN LOWER(TRIM(COALESCE(e."audio", ''))) NOT IN ('sub', 'dub') THEN EXISTS (
               SELECT 1
               FROM "episode_sources" es
               WHERE es."episode_id" = e."id"
                 AND es."lang" = 'dub'
                 AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
             )
             ELSE 0
           END AS "hasValidDubSource"
         FROM "catalog_episode" e
         LEFT JOIN "catalog_season" cs
           ON cs."animeId" = e."animeId"
          AND cs."number" = e."seasonNumber"
         WHERE e."published" = 1
           AND ${inSql}`,
        args,
        queryOpts,
      );
    }),
  );

  for (const epRes of chunkResults) {
    for (const raw of epRes.rows) {
      const r = raw as Record<string, unknown>;
      const animeId = toStringOrEmpty(r.animeId);
      const entry = result.get(animeId);
      if (!entry) continue;

      const playable = hasAnyPlayableSlot({
        videoUrl: toNullableString(r.videoUrl),
        videoUrl2: toNullableString(r.videoUrl2),
        videoUrl3: toNullableString(r.videoUrl3),
        videoUrl4: toNullableString(r.videoUrl4),
        videoUrl5: toNullableString(r.videoUrl5),
        hikariPlayerEpisodeId: toNullableString(r.hikariPlayerEpisodeId),
      });
      if (!playable) continue;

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
 * Resolve flags de episódios publicados e dublados no Turso de episódios
 * usando apenas os IDs e títulos dos animes já carregados pelo catálogo Neon.
 */
export async function getTursoEpisodeFlagsByAnime(
  animeRows: ReadonlyArray<Pick<RawTursoAnimeRow, "id" | "title" | "titleRomaji" | "titleEnglish" | "titleNative">>,
  options?: TursoCatalogReadOptions,
): Promise<Map<string, { hasEpisode: boolean; hasDubbedEpisode: boolean }>> {
  return computeEpisodeFlagsByAnimeIds(animeRows, options, false);
}

/**
 * Carrega linhas de índice de catálogo no Turso compatíveis com `loadCatalogIndex`.
 */
export async function loadTursoCatalogIndexRows(
  options?: TursoCatalogReadOptions,
): Promise<DbCatalogAnimeRow[]> {
  if (shouldUsePublicReadSplit(options)) {
    await assertTursoPublicReadAdapterReady(options);
    const res = await executeProductionTursoPublicReadQuery(
      `SELECT ${PUBLIC_ANIME_PROJ_SQL_COLUMNS}
       FROM "public_anime_projection" a
       WHERE a."archived_at" IS NULL
       ORDER BY CASE WHEN a."updated_at" IS NULL THEN 1 ELSE 0 END ASC,
                a."updated_at" DESC,
                a."anime_id" ASC`,
      [],
      toPublicReadQueryOpts(options),
    );
    const projections = res.rows.map((r) =>
      mapRawProjectionSqlRowToPublicAnime(r as Record<string, unknown>),
    );
    const flagsById = await computePublicReadDubFlagsByAnimeIds(
      projections,
      options,
    );
    return projections.map((proj) => {
      const flags = flagsById.get(proj.animeId) ?? {
        hasEpisode: proj.publishedEpisodeCount > 0,
        hasDubbedEpisode: false,
      };
      return mapRawAnimeRowToDbCatalogRow(
        mapPublicAnimeProjectionToRawRow(proj),
        flags,
      );
    });
  }

  await assertTursoCatalogPrimaryReadAdapterReady(options);
  const queryOpts = toQueryOpts(options);
  const res = await executeTursoCatalogPrimaryReadQuery(
    `SELECT ${getCatalogAnimeColumnsForQuery(queryOpts)}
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
  if (shouldUsePublicReadSplit(options)) {
    await assertTursoPublicReadAdapterReady(options);
    const page = clampInt(input?.page, 1, 1, 100_000);
    const pageSize = clampInt(
      input?.pageSize,
      TURSO_READ_DEFAULT_PAGE_SIZE,
      1,
      TURSO_READ_MAX_PAGE_SIZE,
    );
    const visCtx = await resolveTursoVisibilityContext(options);
    const pubQueryOpts = toPublicReadQueryOpts(options);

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
      conds.push(`a."published_episode_count" > 0`);
    }
    const genreFilter = input?.genre?.trim().toLowerCase();
    if (genreFilter) {
      conds.push(`LOWER(COALESCE(a."genres", '')) LIKE ? ESCAPE '\\'`);
      args.push(`%${escapeSqlLike(genreFilter)}%`);
    }

    const res = await executeProductionTursoPublicReadQuery(
      `SELECT ${PUBLIC_ANIME_PROJ_SQL_COLUMNS}
       FROM "public_anime_projection" a
       WHERE ${conds.join(" AND ")}
       ORDER BY COALESCE(a."popularity", 0) DESC,
                CASE WHEN a."updated_at" IS NULL THEN 1 ELSE 0 END ASC,
                a."updated_at" DESC,
                a."anime_id" ASC`,
      args,
      pubQueryOpts,
    );

    const visibleProjections = res.rows
      .map((r) =>
        mapRawProjectionSqlRowToPublicAnime(r as Record<string, unknown>),
      )
      .filter((proj) => {
        const origin = normalizeCountryOfOrigin(proj.countryOfOrigin);
        if (isConfirmedDonghuaOrigin(origin)) return false;
        return !isPubliclyBlockedAnime(
          {
            id: proj.animeId,
            countryOfOrigin: origin,
            duplicateOfId: proj.duplicateOfId,
          },
          visCtx,
        );
      });

    const totalCount = visibleProjections.length;
    const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 1;
    const offset = (page - 1) * pageSize;
    const pageProjections = visibleProjections.slice(offset, offset + pageSize);
    const flagsById = await computePublicReadDubFlagsByAnimeIds(
      pageProjections,
      options,
    );

    const items = pageProjections.map((proj) => {
      const flags = flagsById.get(proj.animeId) ?? {
        hasEpisode: proj.publishedEpisodeCount > 0,
        hasDubbedEpisode: false,
      };
      return mapRawAnimeRowToSlim(mapPublicAnimeProjectionToRawRow(proj), {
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

  await assertTursoCatalogPrimaryReadAdapterReady(options);
  const page = clampInt(input?.page, 1, 1, 100_000);
  const pageSize = clampInt(
    input?.pageSize,
    TURSO_READ_DEFAULT_PAGE_SIZE,
    1,
    TURSO_READ_MAX_PAGE_SIZE,
  );
  const queryOpts = toQueryOpts(options);
  const usePrimarySplit = shouldUsePrimaryCatalogSplit(queryOpts);
  const visCtx = await resolveTursoVisibilityContext(options);

  const visFilter = buildTursoVisibilitySqlFilter(visCtx, {
    animeAlias: "a",
    includeOriginCol: true,
    checkDuplicateTarget: true,
  });

  const conds: string[] = [
    `a."archived_at" IS NULL`,
    `COALESCE(a."hidden", 0) = 0`,
    ...visFilter.conditions,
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
    if (usePrimarySplit || shouldUseEpisodesSplit(queryOpts)) {
      // Split mode: resolve animeIds com episódio publicado no banco hikari-episodes
      // sem referenciar "catalog_episode" dentro de "hikari-catalog".
      const epIdsRes = await executeTursoEpisodesReadQuery(
        `SELECT DISTINCT "animeId" FROM "catalog_episode" WHERE "published" = 1`,
        [],
        queryOpts,
      );
      const publishedAnimeIds = epIdsRes.rows
        .map((r) => toStringOrEmpty((r as Record<string, unknown>).animeId))
        .filter(Boolean);
      if (publishedAnimeIds.length === 0) {
        return {
          items: [],
          totalCount: 0,
          page,
          pageSize,
          totalPages: 1,
        };
      }
      if (publishedAnimeIds.length <= SQLITE_IN_CHUNK_SIZE) {
        const { sql: inSql, args: inArgs } = buildInClause(`a."id"`, publishedAnimeIds);
        conds.push(inSql);
        args.push(...inArgs);
      } else {
        const epOrParts: string[] = [];
        for (const chunk of chunkArray(publishedAnimeIds, SQLITE_IN_CHUNK_SIZE)) {
          const { sql: inSql, args: inArgs } = buildInClause(`a."id"`, chunk);
          epOrParts.push(inSql);
          args.push(...inArgs);
        }
        conds.push(`(${epOrParts.join(" OR ")})`);
      }
    } else {
      conds.push(
        `EXISTS (SELECT 1 FROM "catalog_episode" e WHERE e."animeId" = a."id" AND e."published" = 1)`,
      );
    }
  }
  const genreFilter = input?.genre?.trim().toLowerCase();
  if (genreFilter) {
    conds.push(`LOWER(COALESCE(a."genres", '')) LIKE ? ESCAPE '\\'`);
    args.push(`%${escapeSqlLike(genreFilter)}%`);
  }

  const baseParams = [...visFilter.cteArgs, ...args];
  const whereClause = conds.join(" AND ");
  const listSql = `${visFilter.ctePrefix}SELECT ${getCatalogAnimeColumnsForQuery(queryOpts)}
     FROM "catalog_anime" a
     WHERE ${whereClause}
     ORDER BY COALESCE(a."popularity", 0) DESC,
              CASE WHEN a."updatedAt" IS NULL THEN 1 ELSE 0 END ASC,
              a."updatedAt" DESC,
              a."id" ASC
     LIMIT ? OFFSET ?`;

  const offset = (page - 1) * pageSize;
  const [countRes, res] = await Promise.all([
    executeTursoCatalogPrimaryReadQuery(
      `${visFilter.ctePrefix}SELECT COUNT(*) AS cnt FROM "catalog_anime" a WHERE ${whereClause}`,
      baseParams,
      queryOpts,
    ),
    executeTursoCatalogPrimaryReadQuery(
      listSql,
      [...baseParams, pageSize, offset],
      queryOpts,
    ),
  ]);

  const rawTotalCount =
    Math.max(
      0,
      Number((countRes.rows[0] as Record<string, unknown>)?.cnt ?? 0) || 0,
    );

  const isRowVisible = (r: RawTursoAnimeRow): boolean => {
    const id = toStringOrEmpty(r.id);
    const origin = normalizeCountryOfOrigin(
      toNullableString(r.country_of_origin),
    );
    if (isConfirmedDonghuaOrigin(origin)) return false;
    return !isPubliclyBlockedAnime(
      {
        id,
        anilistId: toNullableInt(r.anilistId),
        malId: toNullableInt(r.malId),
        kitsuId: toNullableInt(r.kitsuId),
        countryOfOrigin: origin,
        duplicateOfId: toNullableString(r.duplicate_of_id),
      },
      visCtx,
    );
  };

  const initialRawRows = res.rows as unknown as RawTursoAnimeRow[];
  const pageRows: RawTursoAnimeRow[] = [];
  let jsDroppedCount = 0;

  for (const r of initialRawRows) {
    if (isRowVisible(r)) {
      pageRows.push(r);
    } else {
      jsDroppedCount += 1;
    }
  }

  let nextLookaheadOffset = offset + initialRawRows.length;
  let lastBatchLength = initialRawRows.length;
  let lastFetchLimit = pageSize;
  let lookaheadAttempts = 0;

  while (
    pageRows.length < pageSize &&
    lastBatchLength === lastFetchLimit &&
    lookaheadAttempts < 2
  ) {
    lookaheadAttempts += 1;
    const missingCount = pageSize - pageRows.length;
    lastFetchLimit = missingCount;
    const extraRes = await executeTursoCatalogPrimaryReadQuery(
      listSql,
      [...baseParams, missingCount, nextLookaheadOffset],
      queryOpts,
    );
    const extraRows = extraRes.rows as unknown as RawTursoAnimeRow[];
    lastBatchLength = extraRows.length;
    nextLookaheadOffset += lastBatchLength;
    if (lastBatchLength === 0) break;

    for (const r of extraRows) {
      if (isRowVisible(r)) {
        pageRows.push(r);
      } else {
        jsDroppedCount += 1;
      }
    }
  }

  const totalCount = Math.max(0, rawTotalCount - jsDroppedCount);
  const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 1;

  const flagsById = await computeEpisodeFlagsByAnimeIds(pageRows, options, false);
  const items = pageRows.slice(0, pageSize).map((r) => {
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
  const usePublicRead = shouldUsePublicReadSplit(options);
  if (usePublicRead) {
    await assertTursoPublicReadAdapterReady(options);
  } else {
    await assertTursoSplitAdaptersReady(options);
  }
  const cleanId = animeId?.trim();
  if (!cleanId) return null;
  if (options?.visitedDuplicateIds?.has(cleanId)) {
    return null;
  }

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

  if (usePublicRead) {
    const pubEpisodes = await getPublicEpisodeProjectionsByAnime(
      canonicalId,
      toPublicReadOpts(options),
    );
    const seasonOrder: number[] = [];
    const seasonMap = new Map<number, Season>();
    for (const ep of pubEpisodes) {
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
        id: ep.episodeId,
        number: ep.episodeNumber,
        title: ep.title?.trim() || `Episódio ${ep.episodeNumber}`,
        audio: normalizeEpisodeAudio(ep.audio) ?? undefined,
        published: true,
        publishedAt: ep.publishedAt ?? null,
        createdAt: null,
        recentBadges: normalizeAnimeRecentBadges({
          lancamento: ep.badgeLancamento,
          novo: ep.badgeNovo,
          final: ep.badgeFinal,
        }),
        aired: ep.publishedAt
          ? new Date(ep.publishedAt).toLocaleDateString("pt-BR")
          : undefined,
      });
    }

    const orderedSeasons = seasonOrder
      .sort((a, b) => a - b)
      .map((num) => seasonMap.get(num))
      .filter((s): s is Season => Boolean(s));

    const slim = mapRawAnimeRowToSlim(row, {
      hasEpisode: pubEpisodes.length > 0,
      isDubbed: pubEpisodes.some((ep) =>
        evaluateRowIsDubbed({
          audio: ep.audio,
          hasValidDubSource: false,
          episodeTitle: ep.title,
          seasonTitle: null,
          animeTitle: toNullableString(row.title),
          animeTitleRomaji: toNullableString(row.titleRomaji),
          animeTitleEnglish: toNullableString(row.titleEnglish),
          animeTitleNative: toNullableString(row.titleNative),
        }),
      ),
    });

    const cleanLocalBanner = slim.banner?.trim() || "";
    const rawFormat = toNullableString(row.format) || "";
    const rawStatus = toNullableString(row.status) || "";

    const rawAnimeResult: Anime = {
      ...slim,
      format: rawFormat,
      status: rawStatus,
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
      ...(cleanLocalBanner
        ? {
            resolvedMobileBanner: {
              url: cleanLocalBanner,
              isAlternative: false,
              source: "admin" as const,
              initialObjectPosition: "50% 24%",
            },
          }
        : {}),
    };

    const resolvedAnime = rawAnimeResult.duplicateOfId?.trim()
      ? await resolveDuplicateOfInheritance(rawAnimeResult, {
          visitedDuplicateIds: options?.visitedDuplicateIds,
          readLocalById: (dupId, nextVisited) =>
            buildTursoLocalAnimeById(dupId, {
              ...options,
              visitedDuplicateIds: nextVisited,
            }),
          resolveExternalById:
            options?.resolveExternalSource !== undefined
              ? options.resolveExternalSource
              : async (externalId) => {
                  const { executeFetchAnimeDetail } = await import("@/lib/api");
                  return await executeFetchAnimeDetail(externalId, {
                    allowBlocked: Boolean(options?.includeBlocked),
                    skipLocalDbFallback: true,
                  });
                },
        })
      : rawAnimeResult;

    return {
      ...resolvedAnime,
      format: resolvedAnime.format?.trim() || "TV",
      status: resolvedAnime.status?.trim() || "FINISHED",
    };
  }

  const queryOpts = toQueryOpts(options);
  const useEpSplit = shouldUseEpisodesSplit(queryOpts);
  const [seasonRes, episodeRes] = await Promise.all([
    executeTursoEpisodesReadQuery(
      `SELECT "number", "title", "position"
       FROM "catalog_season"
       WHERE "animeId" = ?
       ORDER BY "position" ASC, "number" ASC`,
      [canonicalId],
      queryOpts,
    ),
    executeTursoEpisodesReadQuery(
      `SELECT
         "id", "animeId", "seasonNumber", "number", "title",
         ${getEpisodeThumbnailSelect(`"catalog_episode"`, useEpSplit)},
         "duration", "synopsis", "videoUrl", "videoUrl2",
         "videoUrl3", "videoUrl4", "videoUrl5",
         ${getEpisodeHikariIdSelect(`"catalog_episode"`, useEpSplit)},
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
      publishedAt: ep.publishedAt ?? null,
      createdAt: ep.createdAt ?? null,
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

  const cleanLocalBanner = slim.banner?.trim() || "";

  const rawFormat = toNullableString(row.format) || "";
  const rawStatus = toNullableString(row.status) || "";

  const rawAnimeResult: Anime = {
    ...slim,
    format: rawFormat,
    status: rawStatus,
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
    ...(cleanLocalBanner
      ? {
          resolvedMobileBanner: {
            url: cleanLocalBanner,
            isAlternative: false,
            source: "admin" as const,
            initialObjectPosition: "50% 24%",
          },
        }
      : {}),
  };

  const resolvedAnime = rawAnimeResult.duplicateOfId?.trim()
    ? await resolveDuplicateOfInheritance(rawAnimeResult, {
        visitedDuplicateIds: options?.visitedDuplicateIds,
        readLocalById: (dupId, nextVisited) =>
          buildTursoLocalAnimeById(dupId, {
            ...options,
            visitedDuplicateIds: nextVisited,
          }),
        resolveExternalById:
          options?.resolveExternalSource !== undefined
            ? options.resolveExternalSource
            : async (externalId) => {
                const { executeFetchAnimeDetail } = await import("@/lib/api");
                return await executeFetchAnimeDetail(externalId, {
                  allowBlocked: Boolean(options?.includeBlocked),
                  skipLocalDbFallback: true,
                });
              },
      })
    : rawAnimeResult;

  return {
    ...resolvedAnime,
    format: resolvedAnime.format?.trim() || "TV",
    status: resolvedAnime.status?.trim() || "FINISHED",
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
  const ani = parsePositiveIntId(externalIds.anilistId);
  const mal = parsePositiveIntId(externalIds.malId);
  const kitsu = parsePositiveIntId(externalIds.kitsuId);
  if (!ani && !mal && !kitsu) return null;

  if (shouldUsePublicReadSplit(options)) {
    await assertTursoPublicReadAdapterReady(options);
    const aliases = await findPublicAnimeAliasesByExternalId(
      { anilistId: ani, malId: mal, kitsuId: kitsu },
      toPublicReadOpts(options),
    );
    const checked = new Set<string>();
    for (const alias of aliases) {
      const targetId = alias.currentId?.trim();
      if (!targetId || checked.has(targetId)) continue;
      checked.add(targetId);
      const anime = await buildTursoLocalAnimeById(targetId, options);
      if (anime) return anime;
    }
    return null;
  }

  if (shouldUsePrimaryCatalogSplit(options)) {
    await assertTursoCatalogPrimaryReadAdapterReady(options);
  } else {
    await assertTursoCatalogReadAdapterReady(options);
  }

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

  const res = await executeTursoCatalogPrimaryReadQuery(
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
  const usePublicRead = shouldUsePublicReadSplit(options);
  if (usePublicRead) {
    await assertTursoPublicReadAdapterReady(options);
  } else {
    await assertTursoSplitAdaptersReady(options);
  }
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

  if (usePublicRead) {
    if (!candidateInfo.row) {
      return [];
    }
    const canonicalId = toStringOrEmpty(candidateInfo.row.id);
    const episodes = await getPublicEpisodeProjectionsByAnime(
      canonicalId,
      toPublicReadOpts(options),
    );
    const seasonNumbers = Array.from(
      new Set(episodes.map((ep) => ep.seasonNumber)),
    ).sort((a, b) => a - b);
    return seasonNumbers.map((num, idx) => ({
      animeId: canonicalId,
      number: num,
      title: `Temporada ${num}`,
      position: idx,
    }));
  }

  const queryOpts = toQueryOpts(options);
  const useSplit = isSplitMode(queryOpts);
  let res: ResultSet;
  if (useSplit) {
    if (!candidateInfo.row) {
      return [];
    }
    const { sql: inSql, args } = buildInClause(`s."animeId"`, candidateIds);
    res = await executeTursoEpisodesReadQuery(
      `SELECT s."animeId", s."number", s."title", s."position", s."createdAt"
       FROM "catalog_season" s
       WHERE ${inSql}
       ORDER BY s."position" ASC, s."number" ASC`,
      args,
      queryOpts,
    );
  } else {
    const { sql: inSql, args } = buildInClause(`s."animeId"`, candidateIds);
    res = await executeTursoCatalogQuery(
      `SELECT s."animeId", s."number", s."title", s."position", s."createdAt"
       FROM "catalog_season" s
       INNER JOIN "catalog_anime" a ON a."id" = s."animeId"
       WHERE ${inSql}
         AND a."archived_at" IS NULL
         ${options?.includeBlocked ? "" : `AND COALESCE(a."hidden", 0) = 0`}
       ORDER BY s."position" ASC, s."number" ASC`,
      args,
      queryOpts,
    );
  }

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
 * Busca temporadas e episódios publicados pelo ID canônico já resolvido no Neon.
 * Não consulta o catálogo primário Turso para resolver identidade/aliases: o chamador
 * já validou o anime e sua visibilidade usando os metadados do catálogo.
 */
export async function getTursoPublishedEpisodesByCanonicalAnimeId(
  animeId: string,
  options?: TursoCatalogReadOptions,
): Promise<CatalogEpisodesResult> {
  const cleanId = animeId?.trim();
  if (!cleanId) return { animeId: "", seasons: [], episodes: [] };

  if (shouldUsePublicReadSplit(options)) {
    await assertTursoPublicReadAdapterReady(options);
    const projections = await getPublicEpisodeProjectionsByAnime(
      cleanId,
      toPublicReadOpts(options),
    );
    const seasonNumbers = Array.from(
      new Set(projections.map((episode) => episode.seasonNumber)),
    ).sort((a, b) => a - b);
    return {
      animeId: cleanId,
      seasons: seasonNumbers.map((number, position) => ({
        animeId: cleanId,
        number,
        title: `Temporada ${number}`,
        position,
      })),
      episodes: projections.map(mapPublicEpisodeProjectionToCatalogItem),
    };
  }

  await assertTursoEpisodesReadAdapterReady(options);
  const queryOpts = toQueryOpts(options);
  const useEpisodesSplit = shouldUseEpisodesSplit(queryOpts);
  const [episodeResult, seasonResult] = await Promise.all([
    executeTursoEpisodesReadQuery(
      `SELECT
         e."id", e."animeId", e."seasonNumber", e."number", e."title",
         ${getEpisodeThumbnailSelect("e", useEpisodesSplit)},
         e."duration", e."synopsis", e."videoUrl", e."videoUrl2",
         e."videoUrl3", e."videoUrl4", e."videoUrl5",
         ${getEpisodeHikariIdSelect("e", useEpisodesSplit)},
         e."audio",
         EXISTS (
           SELECT 1 FROM "episode_sources" es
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
       WHERE e."animeId" = $1 AND e."published" = 1
       ORDER BY e."seasonNumber" ASC, e."number" ASC`,
      [cleanId],
      queryOpts,
    ),
    executeTursoEpisodesReadQuery(
      `SELECT s."animeId", s."number", s."title", s."position", s."createdAt"
       FROM "catalog_season" s
       WHERE s."animeId" = $1
       ORDER BY s."position" ASC, s."number" ASC`,
      [cleanId],
      queryOpts,
    ),
  ]);

  return {
    animeId: cleanId,
    seasons: seasonResult.rows.map((value) => {
      const row = value as Record<string, unknown>;
      return {
        animeId: toStringOrEmpty(row.animeId),
        number: toNumberOr(row.number, 1),
        title: toNullableString(row.title),
        position: toNumberOr(row.position, 0),
        createdAt: toNullableString(row.createdAt) ?? undefined,
      };
    }),
    episodes: (episodeResult.rows as unknown as RawTursoEpisodeRow[]).map(
      mapRawEpisodeRowToCatalogItem,
    ),
  };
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

  const usePublicRead = shouldUsePublicReadSplit(options);
  if (usePublicRead) {
    await assertTursoPublicReadAdapterReady(options);
  } else {
    await assertTursoSplitAdaptersReady(options);
  }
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

  if (usePublicRead) {
    if (!candidateInfo.row) {
      return { animeId: cleanId, seasons: [], episodes: [] };
    }
    const canonicalId = toStringOrEmpty(candidateInfo.row.id);
    const pubEpisodes = await getPublicEpisodeProjectionsByAnime(
      canonicalId,
      toPublicReadOpts(options),
    );
    const seasonNumbers = Array.from(
      new Set(pubEpisodes.map((ep) => ep.seasonNumber)),
    ).sort((a, b) => a - b);
    return {
      animeId: cleanId,
      seasons: seasonNumbers.map((num, idx) => ({
        animeId: canonicalId,
        number: num,
        title: `Temporada ${num}`,
        position: idx,
      })),
      episodes: pubEpisodes.map(mapPublicEpisodeProjectionToCatalogItem),
    };
  }

  const queryOpts = toQueryOpts(options);
  const useSplit = isSplitMode(queryOpts);
  const useEpSplit = shouldUseEpisodesSplit(queryOpts);
  const { sql: epInSql, args: epArgs } = buildInClause(`e."animeId"`, candidateIds);
  const { sql: seasonInSql, args: seasonArgs } = buildInClause(
    `s."animeId"`,
    candidateIds,
  );
  const hiddenFilter = options?.includeBlocked
    ? ""
    : `AND COALESCE(a."hidden", 0) = 0`;

  let epRes: ResultSet;
  let seasonRes: ResultSet;

  if (useSplit) {
    if (!candidateInfo.row) {
      return { animeId: cleanId, seasons: [], episodes: [] };
    }
    const visibleAnimeIds = Array.from(
      new Set([toStringOrEmpty(candidateInfo.row.id), ...candidateIds]),
    ).filter(Boolean);
    const animeMap = await loadPublicAnimeMapByIds(
      visibleAnimeIds,
      options,
      `a."id", a."archived_at", a."hidden"`,
    );
    const allowedIds = visibleAnimeIds.filter((id) => {
      const a = animeMap.get(id);
      if (!a) return false;
      if (toNullableString(a.archived_at)) return false;
      if (!options?.includeBlocked && toBool(a.hidden)) return false;
      return true;
    });
    if (allowedIds.length === 0) {
      return { animeId: cleanId, seasons: [], episodes: [] };
    }
    const { sql: epAllowedSql, args: epAllowedArgs } = buildInClause(
      `e."animeId"`,
      allowedIds,
    );
    const { sql: seasonAllowedSql, args: seasonAllowedArgs } = buildInClause(
      `s."animeId"`,
      allowedIds,
    );
    [epRes, seasonRes] = await Promise.all([
      executeTursoEpisodesReadQuery(
        `SELECT
           e."id", e."animeId", e."seasonNumber", e."number", e."title",
           ${getEpisodeThumbnailSelect("e", useEpSplit)},
           e."duration", e."synopsis", e."videoUrl", e."videoUrl2",
           e."videoUrl3", e."videoUrl4", e."videoUrl5",
           ${getEpisodeHikariIdSelect("e", useEpSplit)},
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
         WHERE ${epAllowedSql}
           AND e."published" = 1
         ORDER BY e."seasonNumber" ASC, e."number" ASC`,
        epAllowedArgs,
        queryOpts,
      ),
      executeTursoEpisodesReadQuery(
        `SELECT s."animeId", s."number", s."title", s."position", s."createdAt"
         FROM "catalog_season" s
         WHERE ${seasonAllowedSql}
         ORDER BY s."position" ASC, s."number" ASC`,
        seasonAllowedArgs,
        queryOpts,
      ),
    ]);
  } else {
    [epRes, seasonRes] = await Promise.all([
      executeTursoCatalogQuery(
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
      executeTursoCatalogQuery(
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
  }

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
  if (shouldUsePublicReadSplit(options)) {
    await assertTursoPublicReadAdapterReady(options);
    const limit = clampInt(
      params?.limit,
      TURSO_READ_MAX_EPISODES_LIMIT,
      1,
      TURSO_READ_MAX_EPISODES_LIMIT,
    );
    const offset = clampInt(params?.offset, 0, 0, 1_000_000);
    const visCtx = await resolveTursoVisibilityContext(options);
    const pubQueryOpts = toPublicReadQueryOpts(options);

    const [epRes, animeRes] = await Promise.all([
      executeProductionTursoPublicReadQuery(
        `SELECT ${PUBLIC_EPISODE_PROJ_SQL_COLUMNS}
         FROM "public_episode_projection" e
         WHERE e."published" = 1
         ORDER BY CASE WHEN e."published_at" IS NULL THEN 1 ELSE 0 END ASC,
                  e."published_at" DESC,
                  e."season_number" DESC,
                  e."episode_number" DESC,
                  e."episode_id" ASC`,
        [],
        pubQueryOpts,
      ),
      executeProductionTursoPublicReadQuery(
        `SELECT ${PUBLIC_ANIME_PROJ_SQL_COLUMNS}
         FROM "public_anime_projection" a
         WHERE a."archived_at" IS NULL
           AND COALESCE(a."hidden", 0) = 0
           AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`,
        [],
        pubQueryOpts,
      ),
    ]);

    const animeById = new Map<string, PublicAnimeProjectionRow>();
    for (const raw of animeRes.rows) {
      const anime = mapRawProjectionSqlRowToPublicAnime(
        raw as Record<string, unknown>,
      );
      if (!anime.animeId) continue;
      const origin = normalizeCountryOfOrigin(anime.countryOfOrigin);
      if (isConfirmedDonghuaOrigin(origin)) continue;
      if (
        isPubliclyBlockedAnime(
          {
            id: anime.animeId,
            animeId: anime.animeId,
            animeCountryOfOrigin: origin,
            duplicateOfId: anime.duplicateOfId,
          },
          visCtx,
        )
      ) {
        continue;
      }
      animeById.set(anime.animeId, anime);
    }

    const visibleRows: PublicEpisodeRow[] = [];
    for (const raw of epRes.rows) {
      const ep = mapRawProjectionSqlRowToPublicEpisode(
        raw as Record<string, unknown>,
      );
      const anime = animeById.get(ep.animeId);
      if (!anime) continue;
      visibleRows.push(mapPublicEpisodeProjectionToPublicRow(ep, anime));
    }

    const episodes = visibleRows.slice(offset, offset + limit);
    return {
      status: episodes.length > 0 ? "success" : "empty",
      episodes,
      total: episodes.length,
    };
  }

  await assertTursoSplitAdaptersReady(options);
  const limit = clampInt(
    params?.limit,
    TURSO_READ_MAX_EPISODES_LIMIT,
    1,
    TURSO_READ_MAX_EPISODES_LIMIT,
  );
  const offset = clampInt(params?.offset, 0, 0, 1_000_000);
  const visCtx = await resolveTursoVisibilityContext(options);
  const queryOpts = toQueryOpts(options);
  const useSplit = isSplitMode(queryOpts);
  const useEpSplit = shouldUseEpisodesSplit(queryOpts);

  if (useSplit) {
    const [epRes, animeRes] = await Promise.all([
      executeTursoEpisodesReadQuery(
        `SELECT
           e."id",
           e."animeId",
           e."seasonNumber",
           e."number",
           e."title",
           ${getEpisodeThumbnailSelect("e", useEpSplit)},
           e."duration",
           e."synopsis",
           e."videoUrl",
           e."videoUrl2",
           e."videoUrl3",
           e."videoUrl4",
           e."videoUrl5",
           ${getEpisodeHikariIdSelect("e", useEpSplit)},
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
           s."title" AS "seasonTitle"
         FROM "catalog_episode" e
         LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
         WHERE e."published" = 1
         ORDER BY CASE WHEN e."publishedAt" IS NULL THEN 1 ELSE 0 END ASC,
                  e."publishedAt" DESC,
                  e."createdAt" DESC,
                  e."seasonNumber" DESC,
                  e."number" DESC`,
        [],
        queryOpts,
      ),
      executeTursoCatalogPrimaryReadQuery(
        `SELECT
           a."id", a."title", a."titleRomaji", a."titleEnglish", a."titleNative",
           a."cover", a."banner", a."status", a."episodesCount", a."createdAt", a."updatedAt",
           a."anilistId", a."malId", a."kitsuId", a."country_of_origin", a."duplicate_of_id"
         FROM "catalog_anime" a
         WHERE a."archived_at" IS NULL
           AND COALESCE(a."hidden", 0) = 0
           AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`,
        [],
        queryOpts,
      ),
    ]);

    const animeById = new Map<string, RawTursoAnimeRow>();
    for (const raw of animeRes.rows as unknown as RawTursoAnimeRow[]) {
      const id = toStringOrEmpty(raw.id);
      if (id) animeById.set(id, raw);
    }

    const joinedRows: RawTursoJoinedEpisodeRow[] = [];
    for (const raw of epRes.rows) {
      const r = raw as Record<string, unknown>;
      const animeId = toStringOrEmpty(r.animeId);
      const a = animeById.get(animeId);
      if (!a) continue;
      joinedRows.push({
        ...(r as unknown as RawTursoEpisodeRow),
        animeTitle: a.title,
        animeTitleRomaji: a.titleRomaji,
        animeTitleEnglish: a.titleEnglish,
        animeTitleNative: a.titleNative,
        animeCover: a.cover,
        animeBanner: a.banner,
        animeStatus: a.status,
        animeEpisodesCount: a.episodesCount,
        animeCreatedAt: a.createdAt,
        animeUpdatedAt: a.updatedAt,
        animeAnilistId: a.anilistId,
        animeMalId: a.malId,
        animeKitsuId: a.kitsuId,
        animeCountryOfOrigin: a.country_of_origin,
        animeDuplicateOfId: a.duplicate_of_id,
        seasonTitle: r.seasonTitle,
      });
    }

    const episodes = joinedRows
      .slice(offset, offset + limit)
      .map(mapRawJoinedEpisodeRowToPublicRow)
      .filter(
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

  const res = await executeTursoCatalogQuery(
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

  if (shouldUsePublicReadSplit(options)) {
    await assertTursoPublicReadAdapterReady(options);
    const visCtx = await resolveTursoVisibilityContext(options);
    const pubQueryOpts = toPublicReadQueryOpts(options);
    const cleanAnimeId =
      typeof input?.animeId === "string" ? input.animeId.trim() : "";
    const parsedSearch = parseEpisodeSearchQuery(input?.q);

    // Caminho sem busca: pagina no próprio public_episode_projection.
    // Evita materializar todo o catálogo de animes e todos os episódios a cada página.
    if (!parsedSearch.hasQuery) {
      const blockedIds = extractEffectiveVisibilityBlocklists(visCtx).loweredBlockedIds;
      const conditions = [
        `e."published" = 1`,
        `e."has_playable_source" = 1`,
        `a."archived_at" IS NULL`,
        `COALESCE(a."hidden", 0) = 0`,
        `UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`,
        `(NULLIF(TRIM(COALESCE(a."duplicate_of_id", '')), '') IS NULL OR UPPER(TRIM(COALESCE((SELECT "_dup"."country_of_origin" FROM "public_anime_projection" "_dup" WHERE "_dup"."anime_id" = TRIM(a."duplicate_of_id") LIMIT 1), ''))) <> 'CN')`,
      ];
      const args: InValue[] = [];
      if (cleanAnimeId && cleanAnimeId.toLowerCase() !== "all") {
        conditions.push(`e."anime_id" = ?`);
        args.push(cleanAnimeId);
      }
      if (blockedIds.length > 0) {
        conditions.push(`LOWER(e."anime_id") NOT IN (${blockedIds.map(() => "?").join(", ")})`);
        args.push(...blockedIds);
        conditions.push(`(a."duplicate_of_id" IS NULL OR LOWER(TRIM(a."duplicate_of_id")) NOT IN (${blockedIds.map(() => "?").join(", ")}))`);
        args.push(...blockedIds);
      }
      const whereSql = conditions.join(" AND ");
      const countRes = await executeProductionTursoPublicReadQuery(
        `SELECT COUNT(*) AS "total"
         FROM "public_episode_projection" e
         INNER JOIN "public_anime_projection" a ON a."anime_id" = e."anime_id"
         WHERE ${whereSql}`,
        args,
        pubQueryOpts,
      );
      const totalCount = toNumberOr(
        (countRes.rows[0] as Record<string, unknown> | undefined)?.total,
        0,
      );
      const pageRes = await executeProductionTursoPublicReadQuery(
        `SELECT ${PUBLIC_EPISODE_PROJ_SQL_COLUMNS}
         FROM "public_episode_projection" e
         INNER JOIN "public_anime_projection" a ON a."anime_id" = e."anime_id"
         WHERE ${whereSql}
         ORDER BY CASE WHEN e."published_at" IS NULL THEN 1 ELSE 0 END ASC,
                  e."published_at" DESC,
                  e."season_number" DESC,
                  e."episode_number" DESC,
                  e."episode_id" DESC
         LIMIT ? OFFSET ?`,
        [...args, pageSize, (page - 1) * pageSize],
        pubQueryOpts,
      );
      const pageRows = pageRes.rows.map((raw) =>
        mapRawProjectionSqlRowToPublicEpisode(raw as Record<string, unknown>),
      );
      const animeById = await getPublicAnimeProjectionsByIds(
        Array.from(new Set(pageRows.map((ep) => ep.animeId))),
        toPublicReadOpts(options),
      );
      const episodes = pageRows.flatMap((ep) => {
        const anime = animeById.get(ep.animeId);
        if (!anime || isPubliclyBlockedAnime({
          id: anime.animeId,
          countryOfOrigin: anime.countryOfOrigin,
          duplicateOfId: anime.duplicateOfId,
        }, visCtx)) return [];
        return [mapPublicEpisodeProjectionToPublicRow(ep, anime)];
      });
      return {
        status: episodes.length > 0 ? "success" : "empty",
        episodes,
        totalCount,
        page,
        pageSize,
        totalPages: totalCount > 0 ? Math.ceil(totalCount / pageSize) : 0,
      };
    }

    const animeConds: string[] = [
      `a."archived_at" IS NULL`,
      `COALESCE(a."hidden", 0) = 0`,
      `UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`,
    ];
    const animeArgs: InValue[] = [];
    if (cleanAnimeId && cleanAnimeId.toLowerCase() !== "all") {
      animeConds.push(`a."anime_id" = ?`);
      animeArgs.push(cleanAnimeId);
    }

    const animeRes = await executeProductionTursoPublicReadQuery(
      `SELECT ${PUBLIC_ANIME_PROJ_SQL_COLUMNS}
       FROM "public_anime_projection" a
       WHERE ${animeConds.join(" AND ")}`,
      animeArgs,
      pubQueryOpts,
    );

    const visibleAnimeById = new Map<string, PublicAnimeProjectionRow>();
    for (const raw of animeRes.rows) {
      const anime = mapRawProjectionSqlRowToPublicAnime(
        raw as Record<string, unknown>,
      );
      if (!anime.animeId) continue;
      const origin = normalizeCountryOfOrigin(anime.countryOfOrigin);
      if (isConfirmedDonghuaOrigin(origin)) continue;
      if (
        isPubliclyBlockedAnime(
          {
            id: anime.animeId,
            animeId: anime.animeId,
            animeCountryOfOrigin: origin,
            duplicateOfId: anime.duplicateOfId,
          },
          visCtx,
        )
      ) {
        continue;
      }
      visibleAnimeById.set(anime.animeId, anime);
    }

    if (visibleAnimeById.size === 0) {
      return {
        status: "empty",
        episodes: [],
        totalCount: 0,
        page,
        pageSize,
        totalPages: 0,
      };
    }

    let matchedAnimeIdsBySearch: Set<string> | null = null;
    if (parsedSearch.hasQuery && parsedSearch.likePattern) {
      const needle = parsedSearch.likePattern.replace(/^%|%$/g, "").toLowerCase();
      matchedAnimeIdsBySearch = new Set<string>();
      for (const [id, a] of visibleAnimeById.entries()) {
        const fields = [a.title, a.titleRomaji, a.titleEnglish, a.titleNative];
        if (fields.some((f) => (f ?? "").toLowerCase().includes(needle))) {
          matchedAnimeIdsBySearch.add(id);
        }
      }
      const aliasRes = await executeProductionTursoPublicReadQuery(
        `SELECT DISTINCT "current_id"
         FROM "public_anime_alias_projection"
         WHERE "current_id" IS NOT NULL
           AND LOWER(COALESCE("title_norm", '')) LIKE ? ESCAPE '\\'`,
        [parsedSearch.likePattern.toLowerCase()],
        pubQueryOpts,
      );
      const visitedAliasIds = new Set<string>();
      let frontier = aliasRes.rows
        .map((r) => toNullableString((r as Record<string, unknown>).current_id))
        .filter((id): id is string => Boolean(id));
      for (let hop = 0; hop < 10 && frontier.length > 0; hop++) {
        const pending = frontier.filter((id) => !visitedAliasIds.has(id));
        if (pending.length === 0) break;
        const unresolved: string[] = [];
        for (const id of pending) {
          visitedAliasIds.add(id);
          if (visibleAnimeById.has(id)) {
            matchedAnimeIdsBySearch.add(id);
          } else {
            unresolved.push(id);
          }
        }
        const nextFrontier: string[] = [];
        for (const chunk of chunkArray(unresolved, SQLITE_IN_CHUNK_SIZE)) {
          const { sql: inSql, args } = buildInClause(`"old_id"`, chunk);
          const nextRes = await executeProductionTursoPublicReadQuery(
            `SELECT "current_id"
             FROM "public_anime_alias_projection"
             WHERE ${inSql}
               AND "current_id" IS NOT NULL`,
            args,
            pubQueryOpts,
          );
          for (const nr of nextRes.rows) {
            const nextId = toNullableString(
              (nr as Record<string, unknown>).current_id,
            );
            if (nextId && !visitedAliasIds.has(nextId)) {
              nextFrontier.push(nextId);
            }
          }
        }
        frontier = nextFrontier;
      }
    }

    const epConds: string[] = [
      `e."published" = 1`,
      `e."has_playable_source" = 1`,
    ];
    const epArgs: InValue[] = [];
    if (cleanAnimeId && cleanAnimeId.toLowerCase() !== "all") {
      epConds.push(`e."anime_id" = ?`);
      epArgs.push(cleanAnimeId);
    }

    const epRes = await executeProductionTursoPublicReadQuery(
      `SELECT ${PUBLIC_EPISODE_PROJ_SQL_COLUMNS}
       FROM "public_episode_projection" e
       WHERE ${epConds.join(" AND ")}
       ORDER BY CASE WHEN e."published_at" IS NULL THEN 1 ELSE 0 END ASC,
                e."published_at" DESC,
                e."season_number" DESC,
                e."episode_number" DESC,
                e."episode_id" DESC`,
      epArgs,
      pubQueryOpts,
    );

    const searchNeedle =
      parsedSearch.hasQuery && parsedSearch.likePattern
        ? parsedSearch.likePattern.replace(/^%|%$/g, "").toLowerCase()
        : null;

    const allMatched: PublicEpisodeRow[] = [];
    for (const raw of epRes.rows) {
      const ep = mapRawProjectionSqlRowToPublicEpisode(
        raw as Record<string, unknown>,
      );
      const anime = visibleAnimeById.get(ep.animeId);
      if (!anime) continue;

      if (searchNeedle !== null) {
        const epTitleMatches = (ep.title ?? "").toLowerCase().includes(searchNeedle);
        const epNumMatches =
          parsedSearch.exactEpisodeNumber !== null &&
          ep.episodeNumber === parsedSearch.exactEpisodeNumber;
        const animeMatches = matchedAnimeIdsBySearch?.has(ep.animeId) ?? false;
        if (!animeMatches && !epTitleMatches && !epNumMatches) {
          continue;
        }
      }

      allMatched.push(mapPublicEpisodeProjectionToPublicRow(ep, anime));
    }

    const totalCount = allMatched.length;
    const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 0;
    const start = (page - 1) * pageSize;
    const episodes = allMatched.slice(start, start + pageSize);

    return {
      status: episodes.length > 0 ? "success" : "empty",
      episodes,
      totalCount,
      page,
      pageSize,
      totalPages,
    };
  }

  await assertTursoSplitAdaptersReady(options);
  const visCtx = await resolveTursoVisibilityContext(options);
  const queryOpts = toQueryOpts(options);
  const useSplit = isSplitMode(queryOpts);
  const useEpSplit = shouldUseEpisodesSplit(queryOpts);

  const cleanAnimeId =
    typeof input?.animeId === "string" ? input.animeId.trim() : "";
  const parsedSearch = parseEpisodeSearchQuery(input?.q);

  if (useSplit) {
    const animeVisFilter = buildTursoVisibilitySqlFilter(visCtx, {
      animeAlias: "a",
      includeOriginCol: true,
      checkDuplicateTarget: true,
    });
    const animeConds: string[] = [
      `a."archived_at" IS NULL`,
      `COALESCE(a."hidden", 0) = 0`,
      ...animeVisFilter.conditions,
    ];
    const animeArgs: InValue[] = [...animeVisFilter.cteArgs];
    if (cleanAnimeId && cleanAnimeId.toLowerCase() !== "all") {
      animeConds.push(`a."id" = ?`);
      animeArgs.push(cleanAnimeId);
    }

    const animeRes = await executeTursoCatalogPrimaryReadQuery(
      `${animeVisFilter.ctePrefix}SELECT
         a."id", a."title", a."titleRomaji", a."titleEnglish", a."titleNative",
         a."title_norm", a."search_blob", a."cover", a."banner", a."status",
         a."episodesCount", a."createdAt", a."updatedAt",
         a."anilistId", a."malId", a."kitsuId", a."country_of_origin", a."duplicate_of_id"
       FROM "catalog_anime" a
       WHERE ${animeConds.join(" AND ")}`,
      animeArgs,
      queryOpts,
    );

    const visibleAnimeById = new Map<string, RawTursoAnimeRow>();
    for (const raw of animeRes.rows as unknown as RawTursoAnimeRow[]) {
      const id = toStringOrEmpty(raw.id);
      if (!id) continue;
      if (
        isPubliclyBlockedAnime(
          {
            id,
            animeId: id,
            animeAnilistId: toNullableInt(raw.anilistId),
            animeMalId: toNullableInt(raw.malId),
            animeKitsuId: toNullableInt(raw.kitsuId),
            animeCountryOfOrigin: normalizeCountryOfOrigin(
              toNullableString(raw.country_of_origin),
            ),
            duplicateOfId: toNullableString(raw.duplicate_of_id),
          },
          visCtx,
        )
      ) {
        continue;
      }
      visibleAnimeById.set(id, raw);
    }

    if (visibleAnimeById.size === 0) {
      return {
        status: "empty",
        episodes: [],
        totalCount: 0,
        page,
        pageSize,
        totalPages: 0,
      };
    }

    let matchedAnimeIdsBySearch: Set<string> | null = null;
    if (parsedSearch.hasQuery && parsedSearch.likePattern) {
      const visibleIds = Array.from(visibleAnimeById.keys());
      const needle = parsedSearch.likePattern.replace(/^%|%$/g, "").toLowerCase();
      matchedAnimeIdsBySearch = new Set<string>();
      for (const [id, a] of visibleAnimeById.entries()) {
        const fields = [
          a.title,
          a.titleRomaji,
          a.titleEnglish,
          a.titleNative,
          a.title_norm,
          a.search_blob,
        ];
        if (fields.some((f) => toStringOrEmpty(f).toLowerCase().includes(needle))) {
          matchedAnimeIdsBySearch.add(id);
        }
      }
      const aliasResults = await Promise.all(
        chunkArray(visibleIds, SQLITE_IN_CHUNK_SIZE).map((chunk) => {
          const { sql: inSql, args } = buildInClause(`aa."anime_id"`, chunk);
          return executeTursoCatalogPrimaryReadQuery(
            `SELECT DISTINCT aa."anime_id"
             FROM "anime_alias" aa
             WHERE ${inSql}
               AND COALESCE(aa."alias_norm", '') LIKE ? ESCAPE '\\'`,
            [...args, parsedSearch.likePattern!],
            queryOpts,
          );
        }),
      );
      for (const res of aliasResults) {
        for (const r of res.rows) {
          const aid = toStringOrEmpty((r as Record<string, unknown>).anime_id);
          if (aid) matchedAnimeIdsBySearch.add(aid);
        }
      }
    }

    const epConds: string[] = [
      `e."published" = 1`,
      getPlayableEpisodeCondition(useEpSplit),
    ];
    const epArgs: InValue[] = [];
    if (cleanAnimeId && cleanAnimeId.toLowerCase() !== "all") {
      epConds.push(`e."animeId" = ?`);
      epArgs.push(cleanAnimeId);
    }

    const epRes = await executeTursoEpisodesReadQuery(
      `SELECT
         e."id",
         e."animeId",
         e."seasonNumber",
         e."number",
         e."title",
         ${getEpisodeThumbnailSelect("e", useEpSplit)},
         e."duration",
         e."synopsis",
         e."videoUrl",
         e."videoUrl2",
         e."videoUrl3",
         e."videoUrl4",
         e."videoUrl5",
         ${getEpisodeHikariIdSelect("e", useEpSplit)},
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
         s."title" AS "seasonTitle"
       FROM "catalog_episode" e
       LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
       WHERE ${epConds.join(" AND ")}
       ORDER BY CASE WHEN e."publishedAt" IS NULL THEN 1 ELSE 0 END ASC,
                e."publishedAt" DESC,
                e."createdAt" DESC,
                e."seasonNumber" DESC,
                e."number" DESC,
                e."id" DESC`,
      epArgs,
      queryOpts,
    );

    const searchNeedle =
      parsedSearch.hasQuery && parsedSearch.likePattern
        ? parsedSearch.likePattern.replace(/^%|%$/g, "").toLowerCase()
        : null;

    const allMatched: PublicEpisodeRow[] = [];
    for (const raw of epRes.rows) {
      const r = raw as Record<string, unknown>;
      const animeId = toStringOrEmpty(r.animeId);
      const a = visibleAnimeById.get(animeId);
      if (!a) continue;

      if (searchNeedle !== null) {
        const epTitleMatches = toStringOrEmpty(r.title)
          .toLowerCase()
          .includes(searchNeedle);
        const epNumMatches =
          parsedSearch.exactEpisodeNumber !== null &&
          toNumberOr(r.number, -1) === parsedSearch.exactEpisodeNumber;
        const animeMatches = matchedAnimeIdsBySearch?.has(animeId) ?? false;
        if (!animeMatches && !epTitleMatches && !epNumMatches) {
          continue;
        }
      }

      const mapped = mapRawJoinedEpisodeRowToPublicRow({
        ...(r as unknown as RawTursoEpisodeRow),
        animeTitle: a.title,
        animeTitleRomaji: a.titleRomaji,
        animeTitleEnglish: a.titleEnglish,
        animeTitleNative: a.titleNative,
        animeCover: a.cover,
        animeBanner: a.banner,
        animeStatus: a.status,
        animeEpisodesCount: a.episodesCount,
        animeCreatedAt: a.createdAt,
        animeUpdatedAt: a.updatedAt,
        animeAnilistId: a.anilistId,
        animeMalId: a.malId,
        animeKitsuId: a.kitsuId,
        animeCountryOfOrigin: a.country_of_origin,
        animeDuplicateOfId: a.duplicate_of_id,
        seasonTitle: r.seasonTitle,
      });

      if (!hasAnyPlayableSlot(mapped)) continue;
      allMatched.push(mapped);
    }

    const totalCount = allMatched.length;
    const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 0;
    const start = (page - 1) * pageSize;
    const episodes = allMatched.slice(start, start + pageSize);

    return {
      status: episodes.length > 0 ? "success" : "empty",
      episodes,
      totalCount,
      page,
      pageSize,
      totalPages,
    };
  }

  const visFilter = buildTursoVisibilitySqlFilter(visCtx, {
    animeAlias: "a",
    episodeAlias: "e",
    includeOriginCol: true,
    checkDuplicateTarget: true,
  });

  const conds: string[] = [
    `e."published" = 1`,
    `a."archived_at" IS NULL`,
    `COALESCE(a."hidden", 0) = 0`,
    SQLITE_PLAYABLE_EPISODE_CONDITION,
    ...visFilter.conditions,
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

  const whereClause = conds.join(" AND ");
  const baseParams = [...visFilter.cteArgs, ...args];
  const targetSkip = (page - 1) * pageSize;

  const orderByClause = `ORDER BY CASE WHEN e."publishedAt" IS NULL THEN 1 ELSE 0 END ASC,
              e."publishedAt" DESC,
              e."createdAt" DESC,
              e."seasonNumber" DESC,
              e."number" DESC,
              e."id" DESC`;

  const listSql = `${visFilter.ctePrefix}SELECT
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
     WHERE ${whereClause}
     ${orderByClause}
     LIMIT ? OFFSET ?`;

  const isAllowedRow = (row: {
    animeId: string;
    videoUrl?: string | null;
    videoUrl2?: string | null;
    videoUrl3?: string | null;
    videoUrl4?: string | null;
    videoUrl5?: string | null;
    hikariPlayerEpisodeId?: string | null;
    animeAnilistId?: number | null;
    animeMalId?: number | null;
    animeKitsuId?: number | null;
    animeCountryOfOrigin?: string | null;
    animeDuplicateOfId?: string | null;
  }): boolean =>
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
    );

  let effectiveOffset = targetSkip;
  let priorJsDroppedCount = 0;

  if (targetSkip > 0 && targetSkip <= 500) {
    const prefixSql = `${visFilter.ctePrefix}SELECT
       e."animeId" AS "animeId",
       e."videoUrl",
       e."videoUrl2",
       e."videoUrl3",
       e."videoUrl4",
       e."videoUrl5",
       e."hikari_player_episode_id" AS "hikariPlayerEpisodeId",
       a."anilistId" AS "animeAnilistId",
       a."malId" AS "animeMalId",
       a."kitsuId" AS "animeKitsuId",
       a."country_of_origin" AS "animeCountryOfOrigin",
       a."duplicate_of_id" AS "animeDuplicateOfId"
     FROM "catalog_episode" e
     INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
     WHERE ${whereClause}
     ${orderByClause}
     LIMIT ? OFFSET ?`;

    let validSkipped = 0;
    let scanOffset = 0;
    let prefixAttempts = 0;
    while (validSkipped < targetSkip && prefixAttempts < 10) {
      prefixAttempts += 1;
      const needed = targetSkip - validSkipped;
      const prefixRes = await executeTursoCatalogQuery(
        prefixSql,
        [...baseParams, needed, scanOffset],
        queryOpts,
      );
      const batch = prefixRes.rows as Array<Record<string, unknown>>;
      if (batch.length === 0) break;
      scanOffset += batch.length;
      for (const r of batch) {
        const candidate = {
          animeId: toStringOrEmpty(r.animeId),
          videoUrl: toNullableString(r.videoUrl),
          videoUrl2: toNullableString(r.videoUrl2),
          videoUrl3: toNullableString(r.videoUrl3),
          videoUrl4: toNullableString(r.videoUrl4),
          videoUrl5: toNullableString(r.videoUrl5),
          hikariPlayerEpisodeId: toNullableString(r.hikariPlayerEpisodeId),
          animeAnilistId: toNullableInt(r.animeAnilistId),
          animeMalId: toNullableInt(r.animeMalId),
          animeKitsuId: toNullableInt(r.animeKitsuId),
          animeCountryOfOrigin: normalizeCountryOfOrigin(
            toNullableString(r.animeCountryOfOrigin),
          ),
          animeDuplicateOfId: toNullableString(r.animeDuplicateOfId),
        };
        if (isAllowedRow(candidate)) {
          validSkipped += 1;
        } else {
          priorJsDroppedCount += 1;
        }
      }
      if (batch.length < needed) break;
    }
    effectiveOffset = scanOffset;
  }

  const [countRes, res] = await Promise.all([
    executeTursoCatalogQuery(
      `${visFilter.ctePrefix}SELECT COUNT(*) AS "totalCount"
       FROM "catalog_episode" e
       INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
       WHERE ${whereClause}`,
      baseParams,
      queryOpts,
    ),
    executeTursoCatalogQuery(
      listSql,
      [...baseParams, pageSize, effectiveOffset],
      queryOpts,
    ),
  ]);

  const rawTotalCount = Math.max(
    0,
    Number((countRes.rows[0] as Record<string, unknown>)?.totalCount ?? 0) || 0,
  );

  const initialMapped = (
    res.rows as unknown as RawTursoJoinedEpisodeRow[]
  ).map(mapRawJoinedEpisodeRowToPublicRow);

  const verifiedRows: PublicEpisodeRow[] = [];
  let jsDroppedCount = 0;

  for (const row of initialMapped) {
    if (isAllowedRow(row)) {
      verifiedRows.push(row);
    } else {
      jsDroppedCount += 1;
    }
  }

  let nextLookaheadOffset = effectiveOffset + initialMapped.length;
  let lastBatchLength = initialMapped.length;
  let lastFetchLimit = pageSize;
  let lookaheadAttempts = 0;

  while (
    verifiedRows.length < pageSize &&
    lastBatchLength === lastFetchLimit &&
    lookaheadAttempts < 2
  ) {
    lookaheadAttempts += 1;
    const missingCount = pageSize - verifiedRows.length;
    lastFetchLimit = missingCount;
    const extraRes = await executeTursoCatalogQuery(
      listSql,
      [...baseParams, missingCount, nextLookaheadOffset],
      queryOpts,
    );
    const extraMapped = (
      extraRes.rows as unknown as RawTursoJoinedEpisodeRow[]
    ).map(mapRawJoinedEpisodeRowToPublicRow);
    lastBatchLength = extraMapped.length;
    nextLookaheadOffset += lastBatchLength;
    if (lastBatchLength === 0) break;

    for (const row of extraMapped) {
      if (isAllowedRow(row)) {
        verifiedRows.push(row);
      } else {
        jsDroppedCount += 1;
      }
    }
  }

  const episodes = verifiedRows.slice(0, pageSize);
  const totalCount = Math.max(
    0,
    rawTotalCount - priorJsDroppedCount - jsDroppedCount,
  );
  const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 0;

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
  if (shouldUsePublicReadSplit(options)) {
    await assertTursoPublicReadAdapterReady(options);
    const visCtx = await resolveTursoVisibilityContext(options);
    const pubQueryOpts = toPublicReadQueryOpts(options);
    const resolvedTitleSql = `COALESCE(
      NULLIF(TRIM(a."title"), ''),
      NULLIF(TRIM(a."title_romaji"), ''),
      NULLIF(TRIM(a."title_english"), ''),
      NULLIF(TRIM(a."title_native"), ''),
      'Anime'
    )`;
    const res = await executeProductionTursoPublicReadQuery(
      `SELECT
         a."anime_id" AS "id",
         a."country_of_origin" AS "countryOfOrigin",
         a."duplicate_of_id" AS "duplicateOfId",
         ${resolvedTitleSql} AS "resolvedTitle"
       FROM "public_anime_projection" a
       WHERE a."archived_at" IS NULL
         AND COALESCE(a."hidden", 0) = 0
         AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'
         AND a."published_episode_count" > 0
         AND EXISTS (
           SELECT 1
           FROM "public_episode_projection" e
           WHERE e."anime_id" = a."anime_id"
             AND e."published" = 1
             AND e."has_playable_source" = 1
         )
       ORDER BY LOWER(${resolvedTitleSql}) ASC, a."anime_id" ASC`,
      [],
      pubQueryOpts,
    );

    const optionsList: PublicCatalogAnimeOption[] = [];
    const seenIds = new Set<string>();
    for (const raw of res.rows) {
      const r = raw as Record<string, unknown>;
      const id = toStringOrEmpty(r.id);
      if (!id || seenIds.has(id)) continue;
      if (
        isPubliclyBlockedAnime(
          {
            id,
            countryOfOrigin: toNullableString(r.countryOfOrigin),
            duplicateOfId: toNullableString(r.duplicateOfId),
          },
          visCtx,
        )
      ) {
        continue;
      }
      seenIds.add(id);
      optionsList.push({
        id,
        title: toNullableString(r.resolvedTitle) || "Anime",
      });
    }
    return optionsList.sort((a, b) => {
      const cmp = a.title.toLowerCase().localeCompare(b.title.toLowerCase());
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });
  }

  await assertTursoSplitAdaptersReady(options);
  const visCtx = await resolveTursoVisibilityContext(options);
  const queryOpts = toQueryOpts(options);
  const useSplit = isSplitMode(queryOpts);
  const useEpSplit = shouldUseEpisodesSplit(queryOpts);

  const visFilter = buildTursoVisibilitySqlFilter(visCtx, {
    animeAlias: "a",
    includeOriginCol: true,
    checkDuplicateTarget: true,
  });

  const resolvedTitleSql = `COALESCE(
    NULLIF(TRIM(a."title"), ''),
    NULLIF(TRIM(a."titleRomaji"), ''),
    NULLIF(TRIM(a."titleEnglish"), ''),
    NULLIF(TRIM(a."titleNative"), ''),
    'Anime'
  )`;

  let res: ResultSet;
  if (useSplit) {
    const epIdsRes = await executeTursoEpisodesReadQuery(
      `SELECT DISTINCT e."animeId"
       FROM "catalog_episode" e
       WHERE e."published" = 1
         AND ${getPlayableEpisodeCondition(useEpSplit)}`,
      [],
      queryOpts,
    );
    const playableAnimeIds = epIdsRes.rows
      .map((r) => toStringOrEmpty((r as Record<string, unknown>).animeId))
      .filter(Boolean);
    if (playableAnimeIds.length === 0) {
      return [];
    }
    const animeRows: Record<string, unknown>[] = [];
    const chunkResults = await Promise.all(
      chunkArray(playableAnimeIds, SQLITE_IN_CHUNK_SIZE).map((chunk) => {
        const { sql: inSql, args } = buildInClause(`a."id"`, chunk);
        return executeTursoCatalogPrimaryReadQuery(
          `${visFilter.ctePrefix}SELECT
             a."id",
             a."anilistId",
             a."malId",
             a."kitsuId",
             a."country_of_origin" AS "countryOfOrigin",
             a."duplicate_of_id" AS "duplicateOfId",
             ${resolvedTitleSql} AS "resolvedTitle"
           FROM "catalog_anime" a
           WHERE a."archived_at" IS NULL
             AND COALESCE(a."hidden", 0) = 0
             AND ${visFilter.conditions.join(" AND ")}
             AND ${inSql}`,
          [...visFilter.cteArgs, ...args],
          queryOpts,
        );
      }),
    );
    for (const chunkRes of chunkResults) {
      for (const raw of chunkRes.rows) {
        animeRows.push(raw as Record<string, unknown>);
      }
    }
    res = { rows: animeRows } as unknown as ResultSet;
  } else {
    res = await executeTursoCatalogQuery(
      `${visFilter.ctePrefix}SELECT
         a."id",
         a."anilistId",
         a."malId",
         a."kitsuId",
         a."country_of_origin" AS "countryOfOrigin",
         a."duplicate_of_id" AS "duplicateOfId",
         ${resolvedTitleSql} AS "resolvedTitle"
       FROM "catalog_anime" a
       WHERE a."archived_at" IS NULL
         AND COALESCE(a."hidden", 0) = 0
         AND ${visFilter.conditions.join(" AND ")}
         AND EXISTS (
           SELECT 1
           FROM "catalog_episode" e
           WHERE e."animeId" = a."id"
             AND e."published" = 1
             AND ${SQLITE_PLAYABLE_EPISODE_CONDITION}
         )
       ORDER BY LOWER(${resolvedTitleSql}) ASC, a."id" ASC`,
      visFilter.cteArgs,
      queryOpts,
    );
  }

  const optionsList: PublicCatalogAnimeOption[] = [];
  const seenIds = new Set<string>();
  for (const raw of res.rows) {
    const r = raw as Record<string, unknown>;
    const id = toStringOrEmpty(r.id);
    if (!id || seenIds.has(id)) continue;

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

    seenIds.add(id);
    optionsList.push({
      id,
      title: toNullableString(r.resolvedTitle) || "Anime",
    });
  }

  return optionsList.sort((a, b) => {
    const cmp = a.title.toLowerCase().localeCompare(b.title.toLowerCase());
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
}

/**
 * Envolve a consulta já normalizada em aspas duplas para impedir que operadores FTS5
 * (`AND`, `OR`, `NOT`, `NEAR`, `*`, `:`, `-`, etc.) alterem a semântica da busca.
 */
export function quoteTursoFts5Phrase(cleanNormalizedQuery: string): string {
  return `"${cleanNormalizedQuery.replace(/"/g, '""')}"`;
}

async function queryTursoCatalogAnimesLegacyLike(
  rawQuery: string,
  clean: string,
  safeLimit: number,
  includeBlocked: boolean,
  visFilter: ReturnType<typeof buildTursoVisibilitySqlFilter> | null,
  queryOpts: ReturnType<typeof toQueryOpts>,
): Promise<RawTursoAnimeRow[]> {
  const likeRaw = `%${escapeSqlLike(rawQuery.trim())}%`;
  const likeNorm = `%${escapeSqlLike(clean)}%`;
  const ctePrefix = !includeBlocked && visFilter ? visFilter.ctePrefix : "";
  const cteArgs = !includeBlocked && visFilter ? visFilter.cteArgs : [];
  const visConditions =
    !includeBlocked && visFilter && visFilter.animeConditions.length > 0
      ? `COALESCE(a."hidden", 0) = 0 AND ${visFilter.animeConditions.join(" AND ")} AND `
      : !includeBlocked
        ? `COALESCE(a."hidden", 0) = 0 AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN' AND `
        : "";

  const usePrimarySplit = shouldUsePrimaryCatalogSplit(queryOpts);
  const candidateLimit = usePrimarySplit
    ? Math.max(safeLimit * 4, 100)
    : safeLimit * 2;
  const orderByEpisodeSql = usePrimarySplit
    ? ""
    : `(
       CASE WHEN EXISTS (
         SELECT 1 FROM "catalog_episode" e
         WHERE e."animeId" = a."id" AND e."published" = 1
       ) THEN 1 ELSE 0 END
     ) DESC,
     `;

  const res = await executeTursoCatalogPrimaryReadQuery(
    `${ctePrefix}SELECT DISTINCT ${getCatalogAnimeColumnsForQuery(queryOpts)}
     FROM "catalog_anime" a
     LEFT JOIN "anime_alias" aa ON aa."anime_id" = a."id"
     WHERE ${visConditions}a."archived_at" IS NULL
       AND (
         LOWER(COALESCE(a."search_blob", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(a."title_norm", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(a."title", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(a."titleRomaji", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(a."titleEnglish", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(aa."alias_norm", '')) LIKE ? ESCAPE '\\'
         OR LOWER(COALESCE(aa."alias", '')) LIKE ? ESCAPE '\\'
       )
     ORDER BY ${orderByEpisodeSql}CASE WHEN a."updatedAt" IS NULL THEN 1 ELSE 0 END ASC,
     a."updatedAt" DESC,
     a."id" ASC
     LIMIT ?`,
    [
      ...cteArgs,
      likeNorm,
      likeNorm,
      likeRaw,
      likeRaw,
      likeRaw,
      likeNorm,
      likeRaw,
      candidateLimit,
    ],
    queryOpts,
  );

  return res.rows as unknown as RawTursoAnimeRow[];
}

async function queryTursoCatalogAnimesFts5Trigram(
  clean: string,
  safeLimit: number,
  includeBlocked: boolean,
  visFilter: ReturnType<typeof buildTursoVisibilitySqlFilter> | null,
  queryOpts: ReturnType<typeof toQueryOpts>,
): Promise<RawTursoAnimeRow[]> {
  const matchPhrase = quoteTursoFts5Phrase(clean);
  const ctePrefix = !includeBlocked && visFilter ? visFilter.ctePrefix : "";
  const cteArgs = !includeBlocked && visFilter ? visFilter.cteArgs : [];
  const visConditions =
    !includeBlocked && visFilter && visFilter.animeConditions.length > 0
      ? ` AND COALESCE(a."hidden", 0) = 0 AND ${visFilter.animeConditions.join(" AND ")}`
      : !includeBlocked
        ? ` AND COALESCE(a."hidden", 0) = 0 AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`
        : "";
  const usePrimarySplit = shouldUsePrimaryCatalogSplit(queryOpts);
  const candidateLimit = usePrimarySplit
    ? Math.max(safeLimit * 4, 100)
    : safeLimit * 2;
  const orderByEpisodeSql = usePrimarySplit
    ? ""
    : `(
       CASE WHEN EXISTS (
         SELECT 1 FROM "catalog_episode" e
         WHERE e."animeId" = a."id" AND e."published" = 1
       ) THEN 1 ELSE 0 END
     ) DESC,
     `;

  const res = await executeTursoCatalogPrimaryReadQuery(
    `${ctePrefix}SELECT ${getCatalogAnimeColumnsForQuery(queryOpts)}
     FROM "catalog_anime_fts" f
     INNER JOIN "catalog_anime" a ON a."id" = f."anime_id"
     WHERE "catalog_anime_fts" MATCH ?${visConditions}
       AND a."archived_at" IS NULL
     ORDER BY ${orderByEpisodeSql}CASE WHEN a."updatedAt" IS NULL THEN 1 ELSE 0 END ASC,
     a."updatedAt" DESC,
     a."id" ASC
     LIMIT ?`,
    [...cteArgs, matchPhrase, candidateLimit],
    queryOpts,
  );

  return res.rows as unknown as RawTursoAnimeRow[];
}

/**
 * Busca pública no Turso por `title_norm`, `search_blob`, títulos e `anime_alias.alias_norm`.
 * Suporta modo `legacy` (padrão) e modo híbrido `fts5_hybrid` (FTS5 trigram >= 3 chars Unicode + LIKE legado em 2 chars).
 * Parametrizada, determinística (`hasEpisode DESC, updatedAt DESC, id ASC`) e limitada a no máximo 50 itens.
 */
export async function searchTursoCatalogAnimes(
  query: string,
  limit = 12,
  options?: TursoCatalogReadOptions,
): Promise<SlimAnime[]> {
  if (shouldUsePublicReadSplit(options)) {
    await assertTursoPublicReadAdapterReady(options);
    const clean = normalizeSearchText(query);
    const unicodeCharCount = Array.from(clean).length;
    if (!clean || unicodeCharCount < 2) return [];

    const safeLimit = clampInt(limit, 12, 1, TURSO_READ_MAX_SEARCH_LIMIT);
    const includeBlocked = Boolean(options?.includeBlocked);
    const visCtx = await resolveTursoVisibilityContext(options);
    const pubQueryOpts = toPublicReadQueryOpts(options);
    const likeRaw = `%${escapeSqlLike(query.trim())}%`;
    const likeNorm = `%${escapeSqlLike(clean)}%`;
    const candidateLimit = Math.max(safeLimit * 4, 100);

    const visCond = includeBlocked
      ? ""
      : `COALESCE(a."hidden", 0) = 0 AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN' AND `;

    const [directRes, aliasRes] = await Promise.all([
      executeProductionTursoPublicReadQuery(
        `SELECT ${PUBLIC_ANIME_PROJ_SQL_COLUMNS}
         FROM "public_anime_projection" a
         WHERE ${visCond}a."archived_at" IS NULL
           AND (
             LOWER(COALESCE(a."title", '')) LIKE ? ESCAPE '\\'
             OR LOWER(COALESCE(a."title_romaji", '')) LIKE ? ESCAPE '\\'
             OR LOWER(COALESCE(a."title_english", '')) LIKE ? ESCAPE '\\'
             OR LOWER(COALESCE(a."title_native", '')) LIKE ? ESCAPE '\\'
           )
         ORDER BY (CASE WHEN a."published_episode_count" > 0 THEN 1 ELSE 0 END) DESC,
                  CASE WHEN a."updated_at" IS NULL THEN 1 ELSE 0 END ASC,
                  a."updated_at" DESC,
                  a."anime_id" ASC
         LIMIT ?`,
        [likeRaw.toLowerCase(), likeRaw.toLowerCase(), likeRaw.toLowerCase(), likeRaw.toLowerCase(), candidateLimit],
        pubQueryOpts,
      ),
      executeProductionTursoPublicReadQuery(
        `SELECT DISTINCT "current_id"
         FROM "public_anime_alias_projection"
         WHERE "current_id" IS NOT NULL
           AND LOWER(COALESCE("title_norm", '')) LIKE ? ESCAPE '\\'
         LIMIT ?`,
        [likeNorm, candidateLimit],
        pubQueryOpts,
      ),
    ]);

    const byId = new Map<string, PublicAnimeProjectionRow>();
    for (const raw of directRes.rows) {
      const proj = mapRawProjectionSqlRowToPublicAnime(
        raw as Record<string, unknown>,
      );
      if (proj.animeId) byId.set(proj.animeId, proj);
    }

    const missingAliasTargetIds = aliasRes.rows
      .map((r) => toNullableString((r as Record<string, unknown>).current_id))
      .filter((id): id is string => Boolean(id && !byId.has(id)));

    if (missingAliasTargetIds.length > 0) {
      const pubOpts = toPublicReadOpts(options);
      const visitedAliasIds = new Set<string>();
      let frontier = [...missingAliasTargetIds];
      for (let hop = 0; hop < 10 && frontier.length > 0; hop++) {
        const pending = frontier.filter(
          (id) => !byId.has(id) && !visitedAliasIds.has(id),
        );
        if (pending.length === 0) break;
        for (const id of pending) visitedAliasIds.add(id);

        const extraMap = await getPublicAnimeProjectionsByIds(pending, pubOpts);
        const unresolved: string[] = [];
        for (const id of pending) {
          const proj = extraMap.get(id);
          if (!proj) {
            unresolved.push(id);
            continue;
          }
          if (proj.archivedAt) continue;
          if (!includeBlocked) {
            if (proj.hidden) continue;
            if (
              isConfirmedDonghuaOrigin(
                normalizeCountryOfOrigin(proj.countryOfOrigin),
              )
            ) {
              continue;
            }
          }
          byId.set(proj.animeId, proj);
        }

        const nextFrontier: string[] = [];
        for (const chunk of chunkArray(unresolved, SQLITE_IN_CHUNK_SIZE)) {
          const { sql: inSql, args } = buildInClause(`"old_id"`, chunk);
          const nextRes = await executeProductionTursoPublicReadQuery(
            `SELECT "current_id" FROM "public_anime_alias_projection" WHERE ${inSql} AND "current_id" IS NOT NULL`,
            args,
            pubQueryOpts,
          );
          for (const nr of nextRes.rows) {
            const nextId = toNullableString(
              (nr as Record<string, unknown>).current_id,
            );
            if (nextId && !byId.has(nextId) && !visitedAliasIds.has(nextId)) {
              nextFrontier.push(nextId);
            }
          }
        }
        frontier = nextFrontier;
      }
    }

    const orderedCandidates = Array.from(byId.values()).sort((a, b) => {
      const aHas = a.publishedEpisodeCount > 0 ? 1 : 0;
      const bHas = b.publishedEpisodeCount > 0 ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
      if (a.updatedAt && b.updatedAt && a.updatedAt !== b.updatedAt) {
        return b.updatedAt.localeCompare(a.updatedAt);
      }
      if (a.updatedAt && !b.updatedAt) return -1;
      if (!a.updatedAt && b.updatedAt) return 1;
      return a.animeId.localeCompare(b.animeId);
    });

    const flagsById = await computePublicReadDubFlagsByAnimeIds(
      orderedCandidates,
      options,
    );

    const slimList = orderedCandidates.map((proj) => {
      const flags = flagsById.get(proj.animeId) ?? {
        hasEpisode: proj.publishedEpisodeCount > 0,
        hasDubbedEpisode: false,
      };
      return mapRawAnimeRowToSlim(mapPublicAnimeProjectionToRawRow(proj), {
        hasEpisode: flags.hasEpisode,
        isDubbed: flags.hasDubbedEpisode,
      });
    });

    if (includeBlocked) {
      return slimList.slice(0, safeLimit);
    }
    return filterPublicAnimes(slimList, visCtx).slice(0, safeLimit);
  }

  await assertTursoCatalogPrimaryReadAdapterReady(options);
  const clean = normalizeSearchText(query);
  const unicodeCharCount = Array.from(clean).length;
  if (!clean || unicodeCharCount < 2) return [];

  const safeLimit = clampInt(limit, 12, 1, TURSO_READ_MAX_SEARCH_LIMIT);
  const includeBlocked = Boolean(options?.includeBlocked);
  const visCtx = await resolveTursoVisibilityContext(options);
  const visFilter = includeBlocked
    ? null
    : buildTursoVisibilitySqlFilter(visCtx, {
        animeAlias: "a",
        includeOriginCol: true,
        checkDuplicateTarget: true,
      });
  const queryOpts = toQueryOpts(options);
  const usePrimarySplit = shouldUsePrimaryCatalogSplit(queryOpts);
  const searchMode =
    options?.searchModeOverride ??
    getConfiguredTursoSearchMode(options?.envOverride);

  const candidateRows =
    searchMode === "fts5_hybrid" && unicodeCharCount >= 3
      ? await queryTursoCatalogAnimesFts5Trigram(
          clean,
          safeLimit,
          includeBlocked,
          visFilter,
          queryOpts,
        )
      : await queryTursoCatalogAnimesLegacyLike(
          query,
          clean,
          safeLimit,
          includeBlocked,
          visFilter,
          queryOpts,
        );

  const flagsById = await computeEpisodeFlagsByAnimeIds(
    candidateRows,
    options,
    false,
  );

  const orderedCandidateRows = usePrimarySplit
    ? [...candidateRows].sort((a, b) => {
        const aId = toStringOrEmpty(a.id);
        const bId = toStringOrEmpty(b.id);
        const aHas = flagsById.get(aId)?.hasEpisode ? 1 : 0;
        const bHas = flagsById.get(bId)?.hasEpisode ? 1 : 0;
        if (aHas !== bHas) return bHas - aHas;
        const aUp = toNullableString(a.updatedAt);
        const bUp = toNullableString(b.updatedAt);
        if (aUp && bUp && aUp !== bUp) return bUp.localeCompare(aUp);
        if (aUp && !bUp) return -1;
        if (!aUp && bUp) return 1;
        return aId.localeCompare(bId);
      })
    : candidateRows;

  const slimList = orderedCandidateRows.map((r) => {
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
 * inclui exclusivamente animes públicos ativos com pelo menos 1 episódio publicado e reproduzível,
 * agrupados por identidade canônica + modo de áudio (Legendado vs Dublado) e ordenados pela
 * data efetiva mais recente de publicação de episódio (`COALESCE(publishedAt, createdAt) DESC`).
 */
export async function getTursoHomeRecentlyAdded(
  options?: TursoCatalogReadOptions,
): Promise<HomeRecentlyAddedResult> {
  try {
    await assertTursoSplitAdaptersReady(options);
    const visCtx = await resolveTursoVisibilityContext(options);
    const queryOpts = toQueryOpts(options);
    const useSplit = isSplitMode(queryOpts);
    const useEpSplit = shouldUseEpisodesSplit(queryOpts);
    const visFilter = buildTursoVisibilitySqlFilter(visCtx, {
      animeAlias: "a",
      episodeAlias: "e",
      aliasIdAlias: "alias_id",
      targetAnimeAlias: "a_alias",
      includeOriginCol: true,
      checkDuplicateTarget: true,
    });
    const animeVisSql =
      visFilter.animeConditions.length > 0
        ? `AND ${visFilter.animeConditions.join(" AND ")}`
        : "";
    const epAliasVisSql =
      visFilter.episodeAndAliasConditions.length > 0
        ? `AND ${visFilter.episodeAndAliasConditions.join(" AND ")}`
        : "";

    const hasAllowedAnimeIds = Array.isArray(options?.allowedAnimeIds);
    const normalizedAllowedIds = hasAllowedAnimeIds
      ? Array.from(
          new Set(
            (options?.allowedAnimeIds ?? [])
              .map((id) => (typeof id === "string" ? id.trim() : ""))
              .filter(Boolean),
          ),
        )
      : [];
    if (hasAllowedAnimeIds && normalizedAllowedIds.length === 0) {
      return {
        status: "empty",
        items: [],
        total: 0,
      };
    }

    const allowedAnimeIdsSql =
      hasAllowedAnimeIds && normalizedAllowedIds.length <= SQLITE_IN_CHUNK_SIZE
        ? `AND a."id" IN (${normalizedAllowedIds.map(() => "?").join(", ")})`
        : "";
    const allowedAnimeIdsArgs =
      hasAllowedAnimeIds && normalizedAllowedIds.length <= SQLITE_IN_CHUNK_SIZE
        ? normalizedAllowedIds
        : [];
    const allowedAnimeSet = hasAllowedAnimeIds
      ? new Set(normalizedAllowedIds)
      : null;

    if (useSplit) {
      const animeCols = getCatalogAnimeColumnsForQuery(queryOpts);
      const [animeRes, aliasRes, epRes] = await Promise.all([
        executeTursoCatalogPrimaryReadQuery(
          `SELECT ${animeCols}
           FROM "catalog_anime" a
           WHERE a."archived_at" IS NULL
             AND COALESCE(a."hidden", 0) = 0`,
          [],
          queryOpts,
        ),
        executeTursoCatalogPrimaryReadQuery(
          `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id"
           FROM "catalog_anime_id_alias"`,
          [],
          queryOpts,
        ),
        executeTursoEpisodesReadQuery(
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
             ${getEpisodeHikariIdSelect("e", useEpSplit)},
             e."publishedAt",
             e."createdAt",
             cs."title" AS "seasonTitle",
             CASE
               WHEN LOWER(TRIM(COALESCE(e."audio", ''))) NOT IN ('sub', 'dub') THEN EXISTS (
                 SELECT 1
                 FROM "episode_sources" es
                 WHERE es."episode_id" = e."id"
                   AND es."lang" = 'dub'
                   AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
               )
               ELSE 0
             END AS "hasValidDubSource"
           FROM "catalog_episode" e
           LEFT JOIN "catalog_season" cs
             ON cs."animeId" = e."animeId"
            AND cs."number" = e."seasonNumber"
           WHERE e."published" = 1
             AND ${getPlayableEpisodeCondition(useEpSplit)}`,
          [],
          queryOpts,
        ),
      ]);

      const allAnimesById = new Map<string, RawTursoAnimeRow>();
      for (const raw of animeRes.rows as unknown as RawTursoAnimeRow[]) {
        const id = toStringOrEmpty(raw.id);
        if (id) allAnimesById.set(id, raw);
      }

      // Episode Storage may still authorize an older catalog ID. Resolve the
      // complete alias chain before filtering so its canonical anime remains eligible.
      const aliasCurrentByOldId = new Map<string, string>();
      for (const raw of aliasRes.rows) {
        const r = raw as Record<string, unknown>;
        const oldId = toStringOrEmpty(r.old_id);
        const currentId = toNullableString(r.current_id);
        if (oldId && currentId) aliasCurrentByOldId.set(oldId, currentId);
      }
      const splitAllowedAnimeSet = allowedAnimeSet
        ? new Set(
            Array.from(allowedAnimeSet, (requestedId) => {
              let currentId = requestedId;
              const visited = new Set<string>([currentId]);
              for (let depth = 0; depth < 50; depth += 1) {
                const nextId = aliasCurrentByOldId.get(currentId);
                if (!nextId || visited.has(nextId)) break;
                currentId = nextId;
                visited.add(currentId);
              }
              return currentId;
            }),
          )
        : null;

      const publicAnimesById = new Map<string, RawTursoAnimeRow>();
      const canonicalKeyByAnimeId = new Map<string, string>();
      for (const [id, a] of allAnimesById.entries()) {
        if (splitAllowedAnimeSet && !splitAllowedAnimeSet.has(id)) continue;
        const dupId = toNullableString(a.duplicate_of_id);
        const dupRow = dupId ? allAnimesById.get(dupId) : undefined;
        if (dupId && dupRow && (toBool(dupRow.hidden) || toNullableString(dupRow.archived_at))) {
          continue;
        }
        const origin = normalizeCountryOfOrigin(toNullableString(a.country_of_origin));
        if (isConfirmedDonghuaOrigin(origin)) continue;
        if (isAdultGenreList(parseJsonStringArray(a.genres))) continue;
        if (
          isPubliclyBlockedAnime(
            {
              id,
              anilistId: toNullableInt(a.anilistId),
              malId: toNullableInt(a.malId),
              kitsuId: toNullableInt(a.kitsuId),
              countryOfOrigin: origin,
              duplicateOfId: dupId,
            },
            visCtx,
          )
        ) {
          continue;
        }
        publicAnimesById.set(id, a);
        const ani = toNullableInt(a.anilistId);
        const mal = toNullableInt(a.malId);
        const kitsu = toNullableInt(a.kitsuId);
        const dupAni = dupRow ? toNullableInt(dupRow.anilistId) : null;
        const dupMal = dupRow ? toNullableInt(dupRow.malId) : null;
        const dupKitsu = dupRow ? toNullableInt(dupRow.kitsuId) : null;
        const canonicalKey = ani
          ? `anilist:${ani}`
          : mal
            ? `mal:${mal}`
            : kitsu
              ? `kitsu:${kitsu}`
              : dupAni
                ? `anilist:${dupAni}`
                : dupMal
                  ? `mal:${dupMal}`
                  : dupKitsu
                    ? `kitsu:${dupKitsu}`
                    : dupId || id;
        canonicalKeyByAnimeId.set(id, canonicalKey);
      }

      const aliasTargetsByOldId = new Map<string, string[]>();
      for (const raw of aliasRes.rows) {
        const r = raw as Record<string, unknown>;
        const oldId = toStringOrEmpty(r.old_id);
        let curId = toNullableString(r.current_id);
        if (!oldId || !curId) continue;
        const visited = new Set<string>([oldId]);
        for (let depth = 0; depth < 50; depth += 1) {
          const nextId = aliasCurrentByOldId.get(curId);
          if (!nextId || visited.has(nextId)) break;
          curId = nextId;
          visited.add(curId);
        }
        if (!publicAnimesById.has(curId)) continue;
        const list = aliasTargetsByOldId.get(oldId) ?? [];
        list.push(curId);
        aliasTargetsByOldId.set(oldId, list);
      }

      const grouped = new Map<
        string,
        { lastPublishedAt: string; hasDubbedEpisode: boolean; hasDirectEpisode: boolean }
      >();
      const recordGroup = (
        animeRowId: string,
        effectivePublishedAt: string,
        isDubbed: boolean,
        isDirect: boolean,
      ) => {
        const existing = grouped.get(animeRowId);
        if (!existing) {
          grouped.set(animeRowId, {
            lastPublishedAt: effectivePublishedAt,
            hasDubbedEpisode: isDubbed,
            hasDirectEpisode: isDirect,
          });
          return;
        }
        if (effectivePublishedAt > existing.lastPublishedAt) {
          existing.lastPublishedAt = effectivePublishedAt;
        }
        if (isDubbed) existing.hasDubbedEpisode = true;
        if (isDirect) existing.hasDirectEpisode = true;
      };

      for (const raw of epRes.rows) {
        const r = raw as Record<string, unknown>;
        if (
          !hasAnyPlayableSlot({
            videoUrl: toNullableString(r.videoUrl),
            videoUrl2: toNullableString(r.videoUrl2),
            videoUrl3: toNullableString(r.videoUrl3),
            videoUrl4: toNullableString(r.videoUrl4),
            videoUrl5: toNullableString(r.videoUrl5),
            hikariPlayerEpisodeId: toNullableString(r.hikariPlayerEpisodeId),
          })
        ) {
          continue;
        }
        const epAnimeId = toStringOrEmpty(r.animeId);
        const effectivePublishedAt =
          toNullableString(r.publishedAt) || toNullableString(r.createdAt) || "";
        const directAnime = publicAnimesById.get(epAnimeId);
        if (directAnime) {
          const isDubbed = evaluateRowIsDubbed({
            audio: toNullableString(r.audio),
            hasValidDubSource: toBool(r.hasValidDubSource),
            episodeTitle: toNullableString(r.title),
            seasonTitle: toNullableString(r.seasonTitle),
            animeTitle: toNullableString(directAnime.title),
            animeTitleRomaji: toNullableString(directAnime.titleRomaji),
            animeTitleEnglish: toNullableString(directAnime.titleEnglish),
            animeTitleNative: toNullableString(directAnime.titleNative),
          });
          recordGroup(epAnimeId, effectivePublishedAt, isDubbed, true);
        } else if (!allAnimesById.has(epAnimeId)) {
          const targetIds = aliasTargetsByOldId.get(epAnimeId);
          if (targetIds) {
            for (const targetId of targetIds) {
              const targetAnime = publicAnimesById.get(targetId);
              if (!targetAnime) continue;
              const isDubbed = evaluateRowIsDubbed({
                audio: toNullableString(r.audio),
                hasValidDubSource: toBool(r.hasValidDubSource),
                episodeTitle: toNullableString(r.title),
                seasonTitle: toNullableString(r.seasonTitle),
                animeTitle: toNullableString(targetAnime.title),
                animeTitleRomaji: toNullableString(targetAnime.titleRomaji),
                animeTitleEnglish: toNullableString(targetAnime.titleEnglish),
                animeTitleNative: toNullableString(targetAnime.titleNative),
              });
              recordGroup(targetId, effectivePublishedAt, isDubbed, false);
            }
          }
        }
      }

      const bestByCanonical = new Map<
        string,
        { animeRowId: string; lastPublishedAt: string; updatedAt: string; hasDubbedEpisode: boolean }
      >();
      for (const [animeRowId, g] of grouped.entries()) {
        const a = publicAnimesById.get(animeRowId);
        if (!a) continue;
        const cKey = `${canonicalKeyByAnimeId.get(animeRowId) ?? animeRowId}::${g.hasDubbedEpisode ? 1 : 0}`;
        const updatedAt = toNullableString(a.updatedAt) ?? "";
        const cur = bestByCanonical.get(cKey);
        const cmp =
          !cur ||
          (g.lastPublishedAt !== cur.lastPublishedAt
            ? g.lastPublishedAt > cur.lastPublishedAt
            : updatedAt !== cur.updatedAt
              ? updatedAt > cur.updatedAt
              : animeRowId < cur.animeRowId);
        if (cmp) {
          bestByCanonical.set(cKey, {
            animeRowId,
            lastPublishedAt: g.lastPublishedAt,
            updatedAt,
            hasDubbedEpisode: g.hasDubbedEpisode,
          });
        }
      }

      const ranked = Array.from(bestByCanonical.values()).sort((x, y) => {
        if (x.lastPublishedAt !== y.lastPublishedAt) {
          return y.lastPublishedAt.localeCompare(x.lastPublishedAt);
        }
        if (x.updatedAt !== y.updatedAt) {
          return y.updatedAt.localeCompare(x.updatedAt);
        }
        return x.animeRowId.localeCompare(y.animeRowId);
      });

      const mapped: SlimAnime[] = [];
      for (const entry of ranked) {
        const a = publicAnimesById.get(entry.animeRowId);
        if (!a) continue;
        const slim = mapRawAnimeRowToSlim(a, {
          hasEpisode: true,
          isDubbed: entry.hasDubbedEpisode,
        });
        if (splitAllowedAnimeSet) {
          slim.showInRecent = true;
        }
        const lastMs = toTimestampMs(entry.lastPublishedAt);
        if (lastMs > 0) {
          slim.catalogUpdatedAt = lastMs;
        }
        mapped.push(slim);
      }

      const seenIds = new Set<string>();
      const items: SlimAnime[] = [];
      for (const item of filterPublicAnimes(mapped, visCtx)) {
        if (!item?.id || seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        items.push(item);
        if (items.length >= MAX_HOME_RECENTLY_ADDED_ITEMS) break;
      }

      return {
        status: items.length > 0 ? "success" : "empty",
        items,
        total: items.length,
      };
    }

    const buildPublicAnimesCte = (includeShowInRecent: boolean) => `public_animes AS MATERIALIZED (
      SELECT
        a."id",
        a."title",
        a."titleRomaji",
        a."titleEnglish",
        a."titleNative",
        a."updatedAt",
        COALESCE(
          CASE WHEN a."anilistId" IS NOT NULL THEN 'anilist:' || CAST(a."anilistId" AS TEXT) END,
          CASE WHEN a."malId" IS NOT NULL THEN 'mal:' || CAST(a."malId" AS TEXT) END,
          CASE WHEN a."kitsuId" IS NOT NULL THEN 'kitsu:' || CAST(a."kitsuId" AS TEXT) END,
          CASE WHEN dup_a."anilistId" IS NOT NULL THEN 'anilist:' || CAST(dup_a."anilistId" AS TEXT) END,
          CASE WHEN dup_a."malId" IS NOT NULL THEN 'mal:' || CAST(dup_a."malId" AS TEXT) END,
          CASE WHEN dup_a."kitsuId" IS NOT NULL THEN 'kitsu:' || CAST(dup_a."kitsuId" AS TEXT) END,
          NULLIF(TRIM(COALESCE(a."duplicate_of_id", '')), ''),
          a."id"
        ) AS "canonicalKey"
      FROM "catalog_anime" a
      LEFT JOIN "catalog_anime" dup_a
        ON NULLIF(TRIM(COALESCE(a."duplicate_of_id", '')), '') IS NOT NULL
       AND dup_a."id" = TRIM(a."duplicate_of_id")
      WHERE a."archived_at" IS NULL
        AND COALESCE(a."hidden", 0) = 0
        ${hasAllowedAnimeIds ? allowedAnimeIdsSql : includeShowInRecent ? 'AND a."show_in_recent" = 1' : ""}
        AND (dup_a."id" IS NULL OR (dup_a."archived_at" IS NULL AND COALESCE(dup_a."hidden", 0) = 0))
        ${animeVisSql}
    )`;

    const directAliasJoinSql = visFilter.hasBlockedLists
      ? `LEFT JOIN "catalog_anime_id_alias" alias_id
           ON alias_id."old_id" = e."animeId"
         LEFT JOIN "catalog_anime" a_alias
           ON alias_id."current_id" IS NOT NULL
          AND a_alias."id" = alias_id."current_id"`
      : "";

    const resolvedEpisodesCte = `resolved_episodes AS (
      SELECT
        a."id" AS "animeRowId",
        COALESCE(NULLIF(TRIM(COALESCE(e."publishedAt", '')), ''), e."createdAt") AS "effectivePublishedAt",
        ${SQLITE_EPISODE_DUBBED_EXPR} AS "epIsDubbed",
        1 AS "isDirectEp"
      FROM public_animes a
      INNER JOIN "catalog_episode" e
        ON e."animeId" = a."id"
      LEFT JOIN "catalog_season" s
        ON s."animeId" = e."animeId"
       AND s."number" = e."seasonNumber"
      ${directAliasJoinSql}
      WHERE e."published" = 1
        AND ${SQLITE_PLAYABLE_EPISODE_CONDITION}
        ${epAliasVisSql}
      UNION ALL
      SELECT
        a."id" AS "animeRowId",
        COALESCE(NULLIF(TRIM(COALESCE(e."publishedAt", '')), ''), e."createdAt") AS "effectivePublishedAt",
        ${SQLITE_EPISODE_DUBBED_EXPR} AS "epIsDubbed",
        0 AS "isDirectEp"
      FROM "catalog_anime_id_alias" alias_id
      INNER JOIN public_animes a
        ON a."id" = alias_id."current_id"
      CROSS JOIN "catalog_episode" e
        ON e."animeId" = alias_id."old_id"
      LEFT JOIN "catalog_anime" direct_a
        ON direct_a."id" = e."animeId"
      LEFT JOIN "catalog_season" s
        ON s."animeId" = e."animeId"
       AND s."number" = e."seasonNumber"
      WHERE alias_id."current_id" IS NOT NULL
        AND (direct_a."id" IS NULL OR direct_a."archived_at" IS NOT NULL)
        AND e."published" = 1
        AND ${SQLITE_PLAYABLE_EPISODE_CONDITION}
        ${visFilter.episodeAndAliasConditions
          .filter((c) => !c.includes("a_alias."))
          .map((c) => `AND ${c}`)
          .join(" ")}
    )`;

    const groupedByAnimeCte = `grouped_by_anime AS (
      SELECT
        "animeRowId",
        MAX("effectivePublishedAt") AS "lastPublishedAt",
        MAX("epIsDubbed") AS "hasDubbedEpisode",
        MAX("isDirectEp") AS "hasDirectEpisode"
      FROM resolved_episodes
      GROUP BY "animeRowId"
    )`;

    const canonicalRankedCte = `canonical_ranked AS (
      SELECT
        pa."id" AS "animeRowId",
        pa."updatedAt" AS "animeUpdatedAt",
        g."lastPublishedAt",
        g."hasDubbedEpisode",
        g."hasDirectEpisode",
        ROW_NUMBER() OVER (
          PARTITION BY pa."canonicalKey", g."hasDubbedEpisode"
          ORDER BY
            CASE WHEN g."lastPublishedAt" IS NULL OR TRIM(g."lastPublishedAt") = '' THEN 1 ELSE 0 END ASC,
            g."lastPublishedAt" DESC,
            CASE WHEN pa."updatedAt" IS NULL OR TRIM(pa."updatedAt") = '' THEN 1 ELSE 0 END ASC,
            pa."updatedAt" DESC,
            pa."id" ASC
        ) AS "canonical_rn"
      FROM grouped_by_anime g
      INNER JOIN public_animes pa
        ON pa."id" = g."animeRowId"
    )`;

    const selectedAnimesCte = `selected_animes AS (
      SELECT
        "animeRowId",
        "lastPublishedAt",
        "hasDubbedEpisode",
        "hasDirectEpisode"
      FROM canonical_ranked
      WHERE "canonical_rn" = 1
      ORDER BY CASE WHEN "lastPublishedAt" IS NULL OR TRIM("lastPublishedAt") = '' THEN 1 ELSE 0 END ASC,
               "lastPublishedAt" DESC,
               CASE WHEN "animeUpdatedAt" IS NULL OR TRIM("animeUpdatedAt") = '' THEN 1 ELSE 0 END ASC,
               "animeUpdatedAt" DESC,
               "animeRowId" ASC
      LIMIT ?
    )`;

    const publicAnimesCte = buildPublicAnimesCte(true);
    // When the episode database supplies the authoritative allowed IDs, the
    // Turso catalog column is not required and may be absent in older schemas.
    const selectedAnimeColumns = hasAllowedAnimeIds
      ? TURSO_PUBLIC_ANIME_COLUMNS.replace('  a."show_in_recent",\n', '  NULL AS "show_in_recent",\n')
      : TURSO_PUBLIC_ANIME_COLUMNS;
    const allCtes = [
      ...visFilter.cteClauses,
      publicAnimesCte,
      resolvedEpisodesCte,
      groupedByAnimeCte,
      canonicalRankedCte,
      selectedAnimesCte,
    ];
    const res = await executeTursoCatalogQuery(
      `WITH ${allCtes.join(",\n")}
       SELECT
         ${selectedAnimeColumns},
         sel."lastPublishedAt",
         sel."hasDubbedEpisode",
         sel."hasDirectEpisode"
       FROM selected_animes sel
       INNER JOIN "catalog_anime" a
         ON a."id" = sel."animeRowId"
       ORDER BY CASE WHEN sel."lastPublishedAt" IS NULL OR TRIM(sel."lastPublishedAt") = '' THEN 1 ELSE 0 END ASC,
                sel."lastPublishedAt" DESC,
                CASE WHEN a."updatedAt" IS NULL OR TRIM(a."updatedAt") = '' THEN 1 ELSE 0 END ASC,
                a."updatedAt" DESC,
                a."id" ASC`,
      [
        ...visFilter.cteArgs,
        ...allowedAnimeIdsArgs,
        hasAllowedAnimeIds && normalizedAllowedIds.length > SQLITE_IN_CHUNK_SIZE
          ? Math.max(MAX_HOME_RECENTLY_ADDED_ITEMS * 3, 500)
          : MAX_HOME_RECENTLY_ADDED_ITEMS * 3,
      ],
      queryOpts,
    );
    const rawRows = res.rows as unknown as RawTursoAnimeRow[];
    const flagsById = await computeEpisodeFlagsByAnimeIds(rawRows, options, true);

    const mapped: SlimAnime[] = [];
    for (const r of rawRows) {
      const extRow = r as RawTursoAnimeRow & {
        lastPublishedAt?: unknown;
        hasDubbedEpisode?: unknown;
        hasDirectEpisode?: unknown;
      };
      const id = toStringOrEmpty(r.id);
      if (allowedAnimeSet && !allowedAnimeSet.has(id)) {
        continue;
      }
      const flags = flagsById.get(id);
      const hasDirectEpisode = Number(extRow.hasDirectEpisode ?? 0) === 1;
      if (hasDirectEpisode && !flags?.hasEpisode) {
        continue;
      }
      const slim = mapRawAnimeRowToSlim(r, {
        hasEpisode: true,
        isDubbed: Boolean(flags?.hasDubbedEpisode) || toBool(extRow.hasDubbedEpisode),
      });
      if (allowedAnimeSet) {
        slim.showInRecent = true;
      }
      const lastPublishedMs = toTimestampMs(extRow.lastPublishedAt);
      if (lastPublishedMs > 0) {
        slim.catalogUpdatedAt = lastPublishedMs;
      }
      mapped.push(slim);
    }

    const seenIds = new Set<string>();
    const items: SlimAnime[] = [];
    for (const item of filterPublicAnimes(mapped, visCtx)) {
      if (!item?.id || seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      items.push(item);
      if (items.length >= MAX_HOME_RECENTLY_ADDED_ITEMS) break;
    }

    return {
      status: items.length > 0 ? "success" : "empty",
      items,
      total: items.length,
    };
  } catch (err) {
    const sanitized = sanitizeTursoCatalogErrorMessage(err);
    return {
      status: "error",
      items: [],
      total: 0,
      errorCode: isTursoSchemaNotReadyError(err)
        ? "SCHEMA_NOT_READY"
        : "TURSO_QUERY_ERROR",
      error: sanitized.errorMessage,
    };
  }
}

/**
 * Consulta episódios públicos exibidos na Home no Turso:
 * seleciona somente o primeiro e o último episódio publicado e reproduzível
 * de cada anime (deduplicados por grupo canônico do anime, temporada, dubbed
 * e número do episódio, sem duplicar quando houver apenas 1 episódio),
 * ordenados cronologicamente por data efetiva de publicação.
 */
export async function getTursoHomePublicEpisodes(
  params?: { limit?: number; offset?: number },
  options?: TursoCatalogReadOptions,
): Promise<HomeEpisodesResult> {
  try {
    await assertTursoSplitAdaptersReady(options);
    const limit = clampInt(
      params?.limit,
      TURSO_READ_MAX_EPISODES_LIMIT,
      1,
      TURSO_READ_MAX_EPISODES_LIMIT,
    );
    const offset = clampInt(params?.offset, 0, 0, 1_000_000);
    const visCtx = await resolveTursoVisibilityContext(options);
    const queryOpts = toQueryOpts(options);
    const useSplit = isSplitMode(queryOpts);
    const useEpSplit = shouldUseEpisodesSplit(queryOpts);

    if (useSplit) {
      const [animeRes, aliasRes, epRes] = await Promise.all([
        executeTursoCatalogPrimaryReadQuery(
          `SELECT
             a."id", a."title", a."titleRomaji", a."titleEnglish", a."titleNative",
             a."cover", a."banner", a."status", a."episodesCount",
             a."anilistId", a."malId", a."kitsuId", a."country_of_origin", a."duplicate_of_id", a."genres"
           FROM "catalog_anime" a
           WHERE a."archived_at" IS NULL
             AND COALESCE(a."hidden", 0) = 0`,
          [],
          queryOpts,
        ),
        executeTursoCatalogPrimaryReadQuery(
          `SELECT "old_id", "current_id", "anilist_id"
           FROM "catalog_anime_id_alias"`,
          [],
          queryOpts,
        ),
        executeTursoEpisodesReadQuery(
          `SELECT
             e."id",
             e."animeId",
             CASE WHEN COALESCE(e."seasonNumber", 0) = 0 THEN 1 ELSE e."seasonNumber" END AS "seasonNumber",
             e."number",
             e."title",
             ${getEpisodeThumbnailSelect("e", useEpSplit)},
             e."duration",
             e."videoUrl",
             e."videoUrl2",
             e."videoUrl3",
             e."videoUrl4",
             e."videoUrl5",
             ${getEpisodeHikariIdSelect("e", useEpSplit)},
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
             s."title" AS "seasonTitle"
           FROM "catalog_episode" e
           LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
           WHERE e."published" = 1
             AND ${getPlayableEpisodeCondition(useEpSplit)}`,
          [],
          queryOpts,
        ),
      ]);

      const animeById = new Map<string, RawTursoAnimeRow>();
      for (const raw of animeRes.rows as unknown as RawTursoAnimeRow[]) {
        const id = toStringOrEmpty(raw.id);
        if (!id) continue;
        const origin = normalizeCountryOfOrigin(toNullableString(raw.country_of_origin));
        if (isConfirmedDonghuaOrigin(origin)) continue;
        if (isAdultGenreList(parseJsonStringArray(raw.genres))) continue;
        if (
          isPubliclyBlockedAnime(
            {
              id,
              animeId: id,
              animeAnilistId: toNullableInt(raw.anilistId),
              animeMalId: toNullableInt(raw.malId),
              animeKitsuId: toNullableInt(raw.kitsuId),
              countryOfOrigin: origin,
              duplicateOfId: toNullableString(raw.duplicate_of_id),
            },
            visCtx,
          )
        ) {
          continue;
        }
        animeById.set(id, raw);
      }

      const aliasByOldId = new Map<
        string,
        { currentId: string | null; anilistId: number | null }
      >();
      for (const raw of aliasRes.rows) {
        const r = raw as Record<string, unknown>;
        const oldId = toStringOrEmpty(r.old_id);
        if (oldId) {
          aliasByOldId.set(oldId, {
            currentId: toNullableString(r.current_id),
            anilistId: toNullableInt(r.anilist_id),
          });
        }
      }

      type PreparedHome = {
        row: HomeEpisodeRow;
        effectivePublishedAt: string;
        canonicalGroup: string;
        isDubbedGroup: number;
      };
      const prepared: PreparedHome[] = [];
      for (const raw of epRes.rows) {
        const r = raw as Record<string, unknown>;
        const animeId = toStringOrEmpty(r.animeId);
        const a = animeById.get(animeId);
        if (!a) continue;

        const joined = mapRawJoinedEpisodeRowToPublicRow({
          ...(r as unknown as RawTursoEpisodeRow),
          animeTitle:
            toNullableString(a.title) ||
            toNullableString(a.titleRomaji) ||
            toNullableString(a.titleEnglish) ||
            "Anime",
          animeTitleRomaji: a.titleRomaji,
          animeTitleEnglish: a.titleEnglish,
          animeTitleNative: a.titleNative,
          animeCover: a.cover,
          animeBanner: a.banner,
          animeStatus: a.status,
          animeEpisodesCount: a.episodesCount,
          animeCreatedAt: null,
          animeUpdatedAt: null,
          animeAnilistId: a.anilistId,
          animeMalId: a.malId,
          animeKitsuId: a.kitsuId,
          animeCountryOfOrigin: a.country_of_origin,
          animeDuplicateOfId: a.duplicate_of_id,
          seasonTitle: r.seasonTitle,
        });
        if (!hasAnyPlayableSlot(joined)) continue;

        const firstPlayableVideoUrl =
          [
            joined.videoUrl,
            joined.videoUrl2,
            joined.videoUrl3,
            joined.videoUrl4,
            joined.videoUrl5,
          ].find((u) => isHikariPlayableUrl(u)) ?? joined.videoUrl;

        const aliasInfo = aliasByOldId.get(animeId);
        const targetAnime = aliasInfo?.currentId
          ? animeById.get(aliasInfo.currentId)
          : undefined;
        const canonicalGroup =
          toNullableInt(a.anilistId) !== null
            ? `anilist:${toNullableInt(a.anilistId)}`
            : aliasInfo?.anilistId
              ? `anilist:${aliasInfo.anilistId}`
              : targetAnime && toNullableInt(targetAnime.anilistId) !== null
                ? `anilist:${toNullableInt(targetAnime.anilistId)}`
                : aliasInfo?.currentId ||
                  (/^\d+$/.test(animeId) ? `anilist:${animeId}` : animeId);

        const isDubbedGroup = evaluateRowIsDubbed({
          audio: joined.audio,
          hasValidDubSource: Boolean(joined.hasValidDubSource),
          episodeTitle: joined.title,
          seasonTitle: joined.seasonTitle,
          animeTitle: joined.animeTitle,
          animeTitleRomaji: joined.animeTitleRomaji,
          animeTitleEnglish: joined.animeTitleEnglish,
          animeTitleNative: joined.animeTitleNative,
        })
          ? 1
          : 0;

        const effectivePublishedAt =
          joined.publishedAt?.trim() || joined.createdAt || "";

        prepared.push({
          effectivePublishedAt,
          canonicalGroup,
          isDubbedGroup,
          row: {
            id: joined.id,
            animeId: joined.animeId,
            seasonNumber: joined.seasonNumber,
            number: joined.number,
            title: joined.title,
            thumbnail: joined.thumbnail,
            duration: joined.duration,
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
          },
        });
      }

      // Dedup by (canonicalGroup, seasonNumber, isDubbedGroup, number) keeping newest publishedAt
      prepared.sort((x, y) => {
        if (x.effectivePublishedAt !== y.effectivePublishedAt) {
          return y.effectivePublishedAt.localeCompare(x.effectivePublishedAt);
        }
        const xC = x.row.createdAt ?? "";
        const yC = y.row.createdAt ?? "";
        if (xC !== yC) return yC.localeCompare(xC);
        return x.row.id.localeCompare(y.row.id);
      });

      const dedupedByKey = new Map<string, PreparedHome>();
      for (const p of prepared) {
        const key = `${p.canonicalGroup}::${p.row.seasonNumber}::${p.isDubbedGroup}::${p.row.number}`;
        if (!dedupedByKey.has(key)) {
          dedupedByKey.set(key, p);
        }
      }

      const boundsByGroup = new Map<string, { min: number; max: number }>();
      for (const p of dedupedByKey.values()) {
        const gKey = `${p.canonicalGroup}::${p.row.seasonNumber}::${p.isDubbedGroup}`;
        const cur = boundsByGroup.get(gKey);
        if (!cur) {
          boundsByGroup.set(gKey, { min: p.row.number, max: p.row.number });
        } else {
          if (p.row.number < cur.min) cur.min = p.row.number;
          if (p.row.number > cur.max) cur.max = p.row.number;
        }
      }

      const selected = Array.from(dedupedByKey.values())
        .filter((p) => {
          const gKey = `${p.canonicalGroup}::${p.row.seasonNumber}::${p.isDubbedGroup}`;
          const b = boundsByGroup.get(gKey);
          return b && (p.row.number === b.min || p.row.number === b.max);
        })
        .sort((x, y) => {
          if (x.effectivePublishedAt !== y.effectivePublishedAt) {
            return y.effectivePublishedAt.localeCompare(x.effectivePublishedAt);
          }
          const xC = x.row.createdAt ?? "";
          const yC = y.row.createdAt ?? "";
          if (xC !== yC) return yC.localeCompare(xC);
          if (x.row.seasonNumber !== y.row.seasonNumber) {
            return y.row.seasonNumber - x.row.seasonNumber;
          }
          if (x.row.number !== y.row.number) {
            return y.row.number - x.row.number;
          }
          return x.row.id.localeCompare(y.row.id);
        });

      const finalEpisodes = selected.slice(offset, offset + limit).map((p) => p.row);
      return {
        status: finalEpisodes.length > 0 ? "success" : "empty",
        episodes: finalEpisodes,
        total: finalEpisodes.length,
      };
    }

    const visFilter = buildTursoVisibilitySqlFilter(visCtx, {
      animeAlias: "a",
      episodeAlias: "e",
      aliasIdAlias: "alias_id",
      targetAnimeAlias: "a_alias",
      includeOriginCol: true,
      checkDuplicateTarget: true,
    });

    const seasonExpr = `CASE WHEN COALESCE(e."seasonNumber", 0) = 0 THEN 1 ELSE e."seasonNumber" END`;
    const canonicalAnimeGroupExpr = `COALESCE(
      CASE WHEN a."anilistId" IS NOT NULL THEN 'anilist:' || CAST(a."anilistId" AS TEXT) END,
      CASE WHEN alias_id."anilist_id" IS NOT NULL THEN 'anilist:' || CAST(alias_id."anilist_id" AS TEXT) END,
      CASE WHEN a_alias."anilistId" IS NOT NULL THEN 'anilist:' || CAST(a_alias."anilistId" AS TEXT) END,
      NULLIF(TRIM(COALESCE(alias_id."current_id", '')), ''),
      CASE WHEN e."animeId" <> '' AND e."animeId" NOT GLOB '*[^0-9]*' THEN 'anilist:' || e."animeId" END,
      e."animeId"
    )`;

    const publicAnimesCte = `public_animes AS MATERIALIZED (
      SELECT
        a."id",
        a."title",
        a."titleRomaji",
        a."titleEnglish",
        a."titleNative",
        a."anilistId"
      FROM "catalog_anime" a
      WHERE a."archived_at" IS NULL
        AND COALESCE(a."hidden", 0) = 0
        ${visFilter.animeConditions.length > 0 ? `AND ${visFilter.animeConditions.join(" AND ")}` : ""}
    )`;

    const preparedCte = `prepared_episodes AS (
      SELECT
        e."id",
        ${seasonExpr} AS "seasonNumber",
        e."number",
        e."publishedAt",
        e."createdAt",
        COALESCE(NULLIF(TRIM(COALESCE(e."publishedAt", '')), ''), e."createdAt") AS "effectivePublishedAt",
        ${canonicalAnimeGroupExpr} AS "canonical_group",
        ${SQLITE_EPISODE_DUBBED_EXPR} AS "is_dubbed_group"
      FROM public_animes a
      INNER JOIN "catalog_episode" e ON e."animeId" = a."id"
      LEFT JOIN "catalog_anime_id_alias" alias_id ON alias_id."old_id" = e."animeId"
      LEFT JOIN "catalog_anime" a_alias ON alias_id."current_id" IS NOT NULL AND a_alias."id" = alias_id."current_id"
      LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
      WHERE e."published" = 1
        AND ${SQLITE_PLAYABLE_EPISODE_CONDITION}
        ${visFilter.episodeAndAliasConditions.length > 0 ? `AND ${visFilter.episodeAndAliasConditions.join(" AND ")}` : ""}
    )`;

    const rankedCte = `ranked_episodes AS (
      SELECT
        pe."id",
        pe."seasonNumber",
        pe."number",
        pe."publishedAt",
        pe."createdAt",
        pe."effectivePublishedAt",
        pe."canonical_group",
        pe."is_dubbed_group",
        ROW_NUMBER() OVER (
          PARTITION BY pe."canonical_group", pe."seasonNumber", pe."is_dubbed_group", pe."number"
          ORDER BY CASE WHEN pe."effectivePublishedAt" IS NULL THEN 1 ELSE 0 END ASC,
                   pe."effectivePublishedAt" DESC,
                   pe."createdAt" DESC,
                   pe."id" ASC
        ) AS "rn_ep"
      FROM prepared_episodes pe
    )`;

    const dedupedCte = `deduped_episodes AS (
      SELECT
        "id",
        "seasonNumber",
        "number",
        "publishedAt",
        "createdAt",
        "effectivePublishedAt",
        "canonical_group",
        "is_dubbed_group"
      FROM ranked_episodes
      WHERE "rn_ep" = 1
    )`;

    const boundsCte = `episode_bounds AS (
      SELECT
        "canonical_group",
        "seasonNumber",
        "is_dubbed_group",
        MIN("number") AS "min_num",
        MAX("number") AS "max_num"
      FROM deduped_episodes
      GROUP BY "canonical_group", "seasonNumber", "is_dubbed_group"
    )`;

    const selectedCte = `selected_episodes AS (
      SELECT
        de."id",
        de."seasonNumber",
        de."effectivePublishedAt"
      FROM deduped_episodes de
      INNER JOIN episode_bounds eb
        ON de."canonical_group" = eb."canonical_group"
       AND de."seasonNumber" = eb."seasonNumber"
       AND de."is_dubbed_group" = eb."is_dubbed_group"
      WHERE de."number" = eb."min_num" OR de."number" = eb."max_num"
      ORDER BY CASE WHEN de."effectivePublishedAt" IS NULL THEN 1 ELSE 0 END ASC,
               de."effectivePublishedAt" DESC,
               de."createdAt" DESC,
               de."seasonNumber" DESC,
               de."number" DESC,
               de."id" ASC
      LIMIT ? OFFSET ?
    )`;

    const allCtes = [
      ...visFilter.cteClauses,
      publicAnimesCte,
      preparedCte,
      rankedCte,
      dedupedCte,
      boundsCte,
      selectedCte,
    ];
    const homeSql = `WITH ${allCtes.join(",\n")}
      SELECT
        e."id",
        e."animeId",
        sel."seasonNumber",
        e."number",
        e."title",
        e."thumbnail",
        e."duration",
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
        COALESCE(NULLIF(a."title", ''), a."titleRomaji", a."titleEnglish", 'Anime') AS "animeTitle",
        a."titleRomaji" AS "animeTitleRomaji",
        a."titleEnglish" AS "animeTitleEnglish",
        a."titleNative" AS "animeTitleNative",
        a."cover" AS "animeCover",
        a."banner" AS "animeBanner",
        a."status" AS "animeStatus",
        a."episodesCount" AS "animeEpisodesCount",
        NULL AS "animeCreatedAt",
        NULL AS "animeUpdatedAt",
        a."anilistId" AS "animeAnilistId",
        a."malId" AS "animeMalId",
        a."kitsuId" AS "animeKitsuId",
        a."country_of_origin" AS "animeCountryOfOrigin",
        a."duplicate_of_id" AS "animeDuplicateOfId",
        s."title" AS "seasonTitle"
      FROM selected_episodes sel
      INNER JOIN "catalog_episode" e ON e."id" = sel."id"
      INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
      LEFT JOIN "catalog_season" s ON s."animeId" = e."animeId" AND s."number" = e."seasonNumber"
      ORDER BY CASE WHEN sel."effectivePublishedAt" IS NULL THEN 1 ELSE 0 END ASC,
               sel."effectivePublishedAt" DESC,
               e."createdAt" DESC,
               sel."seasonNumber" DESC,
               e."number" DESC,
               e."id" ASC`;

    const res = await executeTursoCatalogQuery(
      homeSql,
      [...visFilter.cteArgs, limit, offset],
      queryOpts,
    );

    const toHomeRow = (raw: unknown): HomeEpisodeRow => {
      const r = raw as RawTursoJoinedEpisodeRow;
      const joined = mapRawJoinedEpisodeRowToPublicRow(r);
      const firstPlayableVideoUrl =
        [
          joined.videoUrl,
          joined.videoUrl2,
          joined.videoUrl3,
          joined.videoUrl4,
          joined.videoUrl5,
        ].find((u) => isHikariPlayableUrl(u)) ?? joined.videoUrl;
      return {
        id: joined.id,
        animeId: joined.animeId,
        seasonNumber: joined.seasonNumber,
        number: joined.number,
        title: joined.title,
        thumbnail: joined.thumbnail,
        duration: joined.duration,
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
    };

    const isAllowedHomeRow = (row: HomeEpisodeRow): boolean =>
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
      );

    const initialMapped = res.rows.map(toHomeRow);
    const episodes: HomeEpisodeRow[] = initialMapped.filter(isAllowedHomeRow);

    let nextLookaheadOffset = offset + initialMapped.length;
    let lastBatchLength = initialMapped.length;
    let lastFetchLimit = limit;
    let lookaheadAttempts = 0;

    while (
      episodes.length < limit &&
      lastBatchLength === lastFetchLimit &&
      lookaheadAttempts < 2
    ) {
      lookaheadAttempts += 1;
      const missingCount = limit - episodes.length;
      lastFetchLimit = missingCount;
      const extraRes = await executeTursoCatalogQuery(
        homeSql,
        [...visFilter.cteArgs, missingCount, nextLookaheadOffset],
        queryOpts,
      );
      const extraMapped = extraRes.rows.map(toHomeRow);
      lastBatchLength = extraMapped.length;
      nextLookaheadOffset += lastBatchLength;
      if (lastBatchLength === 0) break;
      for (const row of extraMapped) {
        if (isAllowedHomeRow(row)) {
          episodes.push(row);
        }
      }
    }

    const finalEpisodes = episodes.slice(0, limit);

    return {
      status: finalEpisodes.length > 0 ? "success" : "empty",
      episodes: finalEpisodes,
      total: finalEpisodes.length,
    };
  } catch (err: unknown) {
    const sanitized = sanitizeTursoCatalogErrorMessage(err);
    return {
      status: "error",
      episodes: [],
      total: 0,
      errorCode: isTursoSchemaNotReadyError(err)
        ? "SCHEMA_NOT_READY"
        : "TURSO_QUERY_ERROR",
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
  await assertTursoSplitAdaptersReady(options);
  const cleanEpId = episodeId?.trim();
  if (!cleanEpId) return [];

  const includeBlocked = Boolean(options?.includeBlocked);
  const visCtx = includeBlocked ? null : await resolveTursoVisibilityContext(options);
  const queryOpts = toQueryOpts(options);
  const useSplit = isSplitMode(queryOpts);

  if (useSplit) {
    const conds: string[] = [`es."episode_id" = ?`, `e."published" = 1`];
    const args: InValue[] = [cleanEpId];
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
    const res = await executeTursoEpisodesReadQuery(
      `SELECT
         es."id", es."episode_id", es."provider", es."external_id", es."lang", es."quality",
         es."priority", es."status", es."fail_count", es."last_checked_at",
         es."name_path", es."url_path", es."img_url", es."page_url", es."direct_url", es."resolved_at",
         e."animeId" AS "animeId"
       FROM "episode_sources" es
       INNER JOIN "catalog_episode" e ON e."id" = es."episode_id"
       WHERE ${conds.join(" AND ")}
       ORDER BY es."priority" ASC, es."created_at" ASC`,
      args,
      queryOpts,
    );
    if (res.rows.length === 0) return [];
    const animeIds = res.rows
      .map((r) => toStringOrEmpty((r as Record<string, unknown>).animeId))
      .filter(Boolean);
    const animeMap = await loadPublicAnimeMapByIds(
      animeIds,
      options,
      `a."id", a."archived_at", a."hidden", a."anilistId", a."malId", a."kitsuId", a."country_of_origin", a."duplicate_of_id"`,
    );
    const out: MappedTursoSourceInternal[] = [];
    for (const raw of res.rows) {
      const row = raw as unknown as RawTursoEpisodeSourceRow & { animeId?: unknown };
      const animeId = toStringOrEmpty(row.animeId);
      const a = animeMap.get(animeId);
      if (!a || toNullableString(a.archived_at)) continue;
      if (!includeBlocked) {
        if (toBool(a.hidden)) continue;
        const origin = normalizeCountryOfOrigin(toNullableString(a.country_of_origin));
        if (isConfirmedDonghuaOrigin(origin)) continue;
        if (
          visCtx &&
          isPubliclyBlockedAnime(
            {
              id: animeId,
              animeId,
              animeAnilistId: toNullableInt(a.anilistId),
              animeMalId: toNullableInt(a.malId),
              animeKitsuId: toNullableInt(a.kitsuId),
              countryOfOrigin: origin,
              duplicateOfId: toNullableString(a.duplicate_of_id),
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

  const res = await executeTursoCatalogQuery(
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
    queryOpts,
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

export interface TursoEpisodeSourceResolutionCandidate {
  eligible: boolean;
  primary: {
    id: string;
    episodeId: string;
    provider: string;
    namePath: string | null;
    urlPath: string | null;
    imgUrl: string | null;
    pageUrl: string | null;
    directUrl: string | null;
    resolvedAt: string | null;
  } | null;
}

/**
 * Valida elegibilidade pública do episódio (published = 1, não hidden/archived/CN/bloqueado)
 * e retorna a fonte primária ativa em `episode_sources` em uma única consulta somente leitura.
 */
export async function resolveTursoEpisodeSourceCandidate(
  episodeId: string,
  options?: TursoCatalogReadOptions,
): Promise<TursoEpisodeSourceResolutionCandidate> {
  await assertTursoSplitAdaptersReady(options);
  const cleanEpId = episodeId?.trim();
  if (!cleanEpId) {
    return { eligible: false, primary: null };
  }

  const includeBlocked = Boolean(options?.includeBlocked);
  const visCtx = includeBlocked
    ? null
    : await resolveTursoVisibilityContext(options);
  const queryOpts = toQueryOpts(options);
  const useSplit = isSplitMode(queryOpts);

  if (useSplit) {
    const res = await executeTursoEpisodesReadQuery(
      `SELECT
         e."animeId" AS "animeId",
         es."id",
         es."episode_id",
         es."provider",
         es."external_id",
         es."lang",
         es."quality",
         es."priority",
         es."status",
         es."fail_count",
         es."last_checked_at",
         es."name_path",
         es."url_path",
         es."img_url",
         es."page_url",
         es."direct_url",
         es."resolved_at"
       FROM "catalog_episode" e
       LEFT JOIN "episode_sources" es
         ON es."episode_id" = e."id"
        AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
        AND (es."provider" <> ? OR (COALESCE(es."name_path", '') <> '' AND COALESCE(es."url_path", '') <> ''))
       WHERE e."id" = ?
         AND e."published" = 1
       ORDER BY es."priority" ASC, es."created_at" ASC
       LIMIT 1`,
      [ANITUBE22_PROVIDER, cleanEpId],
      queryOpts,
    );
    const row = res.rows[0] as unknown as
      | (Record<string, unknown> & RawTursoEpisodeSourceRow)
      | undefined;
    if (!row) {
      return { eligible: false, primary: null };
    }
    const animeId = toStringOrEmpty(row.animeId);
    const animeMap = await loadPublicAnimeMapByIds(
      [animeId],
      options,
      `a."id", a."archived_at", a."hidden", a."anilistId", a."malId", a."kitsuId", a."country_of_origin", a."duplicate_of_id"`,
    );
    const a = animeMap.get(animeId);
    if (!a || toNullableString(a.archived_at)) {
      return { eligible: false, primary: null };
    }
    if (!includeBlocked) {
      if (toBool(a.hidden)) {
        return { eligible: false, primary: null };
      }
      const origin = normalizeCountryOfOrigin(toNullableString(a.country_of_origin));
      if (isConfirmedDonghuaOrigin(origin)) {
        return { eligible: false, primary: null };
      }
      if (
        visCtx &&
        isPubliclyBlockedAnime(
          {
            id: animeId,
            animeId,
            animeAnilistId: toNullableInt(a.anilistId),
            animeMalId: toNullableInt(a.malId),
            animeKitsuId: toNullableInt(a.kitsuId),
            countryOfOrigin: origin,
            duplicateOfId: toNullableString(a.duplicate_of_id),
          },
          visCtx,
        )
      ) {
        return { eligible: false, primary: null };
      }
    }
    const sourceId = toNullableString(row.id);
    if (!sourceId) {
      return { eligible: true, primary: null };
    }
    const mapped = mapTursoSourceRowInternal(row);
    return {
      eligible: true,
      primary: {
        id: mapped.id,
        episodeId: mapped.episodeId,
        provider: mapped.provider,
        namePath: mapped.namePath ?? null,
        urlPath: mapped.urlPath ?? null,
        imgUrl: mapped.imgUrl ?? null,
        pageUrl: mapped.pageUrl,
        directUrl: mapped.directUrl,
        resolvedAt: mapped.resolvedAt,
      },
    };
  }

  const conds: string[] = [
    `e."id" = ?`,
    `e."published" = 1`,
    `a."archived_at" IS NULL`,
  ];
  if (!includeBlocked) {
    conds.push(`COALESCE(a."hidden", 0) = 0`);
    conds.push(`UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`);
  }

  const res = await executeTursoCatalogQuery(
    `SELECT
       a."id" AS "animeId",
       a."anilistId" AS "animeAnilistId",
       a."malId" AS "animeMalId",
       a."kitsuId" AS "animeKitsuId",
       a."country_of_origin" AS "animeCountryOfOrigin",
       a."duplicate_of_id" AS "animeDuplicateOfId",
       es."id",
       es."episode_id",
       es."provider",
       es."external_id",
       es."lang",
       es."quality",
       es."priority",
       es."status",
       es."fail_count",
       es."last_checked_at",
       es."name_path",
       es."url_path",
       es."img_url",
       es."page_url",
       es."direct_url",
       es."resolved_at"
     FROM "catalog_episode" e
     INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
     LEFT JOIN "episode_sources" es
       ON es."episode_id" = e."id"
      AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
      AND (es."provider" <> ? OR (COALESCE(es."name_path", '') <> '' AND COALESCE(es."url_path", '') <> ''))
     WHERE ${conds.join(" AND ")}
     ORDER BY es."priority" ASC, es."created_at" ASC
     LIMIT 1`,
    [ANITUBE22_PROVIDER, cleanEpId],
    queryOpts,
  );

  const row = res.rows[0] as unknown as
    | (Record<string, unknown> & RawTursoEpisodeSourceRow)
    | undefined;
  if (!row) {
    return { eligible: false, primary: null };
  }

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
      return { eligible: false, primary: null };
    }
  }

  const sourceId = toNullableString(row.id);
  if (!sourceId) {
    return { eligible: true, primary: null };
  }

  const mapped = mapTursoSourceRowInternal(row);
  return {
    eligible: true,
    primary: {
      id: mapped.id,
      episodeId: mapped.episodeId,
      provider: mapped.provider,
      namePath: mapped.namePath ?? null,
      urlPath: mapped.urlPath ?? null,
      imgUrl: mapped.imgUrl ?? null,
      pageUrl: mapped.pageUrl,
      directUrl: mapped.directUrl,
      resolvedAt: mapped.resolvedAt,
    },
  };
}

/**
 * Resolve fonte principal reproduzível de um episódio exclusivamente no Turso (somente leitura).
 */
export async function resolveTursoEpisodeSource(
  episodeId: string,
  fallbackIframeUrl?: string | null,
  options?: TursoCatalogReadOptions,
): Promise<ResolvedEpisodeSource> {
  await assertTursoSplitAdaptersReady(options);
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
    const chunkResponses = await Promise.all(
      chunkArray(batch, SQLITE_IN_CHUNK_SIZE).map((chunk) => {
        const { sql: inSql, args } = buildInClause(`"old_id"`, chunk);
        return executeTursoCatalogPrimaryReadQuery(
          `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id"
           FROM "catalog_anime_id_alias"
           WHERE ${inSql}`,
          args,
          queryOpts,
        );
      }),
    );

    for (const res of chunkResponses) {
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
  options?: TursoCatalogReadOptions & { columnsSql?: string },
): Promise<RawTursoAnimeRow[]> {
  if (targetIds.length === 0) return [];
  const queryOptsForCols = toQueryOpts(options);
  const columnsSql =
    options?.columnsSql ?? getCatalogAnimeColumnsForQuery(queryOptsForCols);
  const parsed = parseExternalTargetIds(targetIds);
  const aliasResolved = await resolveAliasTargetsInTurso(parsed.rawIds, options);
  const allIds = Array.from(new Set([...parsed.rawIds, ...aliasResolved.resolvedCatalogIds]));
  const allAnilistIds = Array.from(new Set([...parsed.anilistIds, ...aliasResolved.anilistIds]));
  const allMalIds = Array.from(new Set([...parsed.malIds, ...aliasResolved.malIds]));
  const allKitsuIds = Array.from(new Set([...parsed.kitsuIds, ...aliasResolved.kitsuIds]));

  const queryOpts = toQueryOpts(options);
  const totalArgs =
    allIds.length + allAnilistIds.length + allMalIds.length + allKitsuIds.length;

  if (totalArgs === 0) return [];

  if (totalArgs <= SQLITE_IN_CHUNK_SIZE) {
    const unionParts: string[] = [];
    const args: InValue[] = [];
    if (allIds.length > 0) {
      const { sql: inSql, args: a } = buildInClause(`a1."id"`, allIds);
      unionParts.push(`SELECT a1."id" FROM "catalog_anime" a1 WHERE ${inSql}`);
      args.push(...a);
    }
    if (allAnilistIds.length > 0) {
      const { sql: inSql, args: a } = buildInClause(`a2."anilistId"`, allAnilistIds);
      unionParts.push(`SELECT a2."id" FROM "catalog_anime" a2 WHERE ${inSql}`);
      args.push(...a);
    }
    if (allMalIds.length > 0) {
      const { sql: inSql, args: a } = buildInClause(`a3."malId"`, allMalIds);
      unionParts.push(`SELECT a3."id" FROM "catalog_anime" a3 WHERE ${inSql}`);
      args.push(...a);
    }
    if (allKitsuIds.length > 0) {
      const { sql: inSql, args: a } = buildInClause(`a4."kitsuId"`, allKitsuIds);
      unionParts.push(`SELECT a4."id" FROM "catalog_anime" a4 WHERE ${inSql}`);
      args.push(...a);
    }

    const res = await executeTursoCatalogPrimaryReadQuery(
      `WITH matched_ids AS (
         ${unionParts.join("\n UNION \n")}
       )
       SELECT ${columnsSql}
       FROM matched_ids m
       INNER JOIN "catalog_anime" a ON a."id" = m."id"
       WHERE a."archived_at" IS NULL
         AND COALESCE(a."hidden", 0) = 0
         AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`,
      args,
      queryOpts,
    );
    return res.rows as unknown as RawTursoAnimeRow[];
  }

  const rowMap = new Map<string, RawTursoAnimeRow>();
  const lookupJobs: Array<Promise<void>> = [];

  const scheduleChunkedLookup = (colSql: string, values: readonly InValue[]) => {
    for (const chunk of chunkArray(values, SQLITE_IN_CHUNK_SIZE)) {
      const { sql: inSql, args } = buildInClause(colSql, chunk);
      lookupJobs.push(
        executeTursoCatalogPrimaryReadQuery(
          `SELECT ${columnsSql}
           FROM "catalog_anime" a
           WHERE a."archived_at" IS NULL
             AND COALESCE(a."hidden", 0) = 0
             AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'
             AND ${inSql}`,
          args,
          queryOpts,
        ).then((res) => {
          for (const raw of res.rows as unknown as RawTursoAnimeRow[]) {
            const id = toStringOrEmpty(raw.id);
            if (id && !rowMap.has(id)) {
              rowMap.set(id, raw);
            }
          }
        }),
      );
    }
  };

  if (allIds.length > 0) scheduleChunkedLookup(`a."id"`, allIds);
  if (allAnilistIds.length > 0) scheduleChunkedLookup(`a."anilistId"`, allAnilistIds);
  if (allMalIds.length > 0) scheduleChunkedLookup(`a."malId"`, allMalIds);
  if (allKitsuIds.length > 0) scheduleChunkedLookup(`a."kitsuId"`, allKitsuIds);

  await Promise.all(lookupJobs);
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
  options?: TursoCatalogReadOptions & { includeDubCheck?: boolean },
): Promise<Map<string, TursoCandidateEpisodeSummary>> {
  const result = new Map<string, TursoCandidateEpisodeSummary>();
  if (animeRows.length === 0) return result;

  const includeDubCheck = options?.includeDubCheck !== false;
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
  const useEpSplit = shouldUseEpisodesSplit(queryOpts);
  const animeIds = Array.from(animeById.keys());

  const chunkResults = await Promise.all(
    chunkArray(animeIds, SQLITE_IN_CHUNK_SIZE).map(async (chunk) => {
      const { sql: inSql, args } = buildInClause(`e."animeId"`, chunk);
      const sql = includeDubCheck
        ? `SELECT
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
             ${getEpisodeHikariIdSelect("e", useEpSplit)},
             e."audio",
             e."publishedAt",
             e."createdAt",
             cs."title" AS "seasonTitle",
             CASE
               WHEN LOWER(TRIM(COALESCE(e."audio", ''))) NOT IN ('sub', 'dub') THEN EXISTS (
                 SELECT 1
                 FROM "episode_sources" es
                 WHERE es."episode_id" = e."id"
                   AND es."lang" = 'dub'
                   AND COALESCE(es."status", 'active') NOT IN ('broken', 'incomplete')
               )
               ELSE 0
             END AS "hasValidDubSource"
           FROM "catalog_episode" e
           LEFT JOIN "catalog_season" cs
             ON cs."animeId" = e."animeId"
            AND cs."number" = e."seasonNumber"
           WHERE e."published" = 1
             AND ${inSql}
           ORDER BY e."animeId" ASC, e."seasonNumber" ASC, e."number" ASC`
        : `SELECT
             e."animeId",
             e."seasonNumber",
             e."number",
             e."videoUrl",
             e."videoUrl2",
             e."videoUrl3",
             e."videoUrl4",
             e."videoUrl5",
             ${getEpisodeHikariIdSelect("e", useEpSplit)},
             e."publishedAt",
             e."createdAt"
           FROM "catalog_episode" e
           WHERE e."published" = 1
             AND ${inSql}
           ORDER BY e."animeId" ASC, e."seasonNumber" ASC, e."number" ASC`;
      return executeTursoEpisodesReadQuery(sql, args, queryOpts);
    }),
  );

  for (const epRes of chunkResults) {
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

      if (includeDubCheck && !summary.hasDubbedEpisode) {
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
  await assertTursoSplitAdaptersReady(options);
  const visCtx = await resolveTursoVisibilityContext(options);
  const queryOpts = toQueryOpts(options);
  const useSplit = isSplitMode(queryOpts);
  const useEpSplit = shouldUseEpisodesSplit(queryOpts);
  const nowMs = params.nowMs ?? Date.now();
  const cutoff21dIso = new Date(nowMs - 21 * 24 * 60 * 60 * 1000).toISOString();

  const hasExtraTargets =
    !params.onlyBasePool &&
    Boolean(params.extraTargetIds && params.extraTargetIds.length > 0);

  let baseRows: RawTursoAnimeRow[];
  let extraRaw: RawTursoAnimeRow[];

  if (useSplit) {
    const [recentEpIdsRes, seasonalAnimeRes, extraFetched] = await Promise.all([
      executeTursoEpisodesReadQuery(
        `SELECT DISTINCT e."animeId" AS "id"
         FROM "catalog_episode" e
         WHERE e."published" = 1
           AND julianday(COALESCE(e."publishedAt", e."createdAt")) >= julianday(?)
           AND ${getPlayableEpisodeCondition(useEpSplit)}`,
        [cutoff21dIso],
        queryOpts,
      ),
      executeTursoCatalogPrimaryReadQuery(
        `SELECT ${TURSO_TRENDING_ANIME_COLUMNS}
         FROM "catalog_anime" a
         WHERE a."year" = ?
           AND UPPER(TRIM(a."season")) = ?
           AND a."archived_at" IS NULL
           AND COALESCE(a."hidden", 0) = 0
           AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'
           AND (
             COALESCE(a."popularity", 0) >= 3000
             OR COALESCE(a."trending", 0) >= 10
             OR COALESCE(a."score", 0) >= 72
           )`,
        [Math.trunc(params.currentYear), params.currentSeason.trim().toUpperCase()],
        queryOpts,
      ),
      hasExtraTargets
        ? fetchTursoPublicAnimesMatchingTargets(params.extraTargetIds!, {
            ...options,
            columnsSql: TURSO_TRENDING_ANIME_COLUMNS,
          })
        : Promise.resolve([] as RawTursoAnimeRow[]),
    ]);

    const seasonalRows = seasonalAnimeRes.rows as unknown as RawTursoAnimeRow[];
    const seenBase = new Set<string>(seasonalRows.map((r) => toStringOrEmpty(r.id)));
    const missingEpAnimeIds = recentEpIdsRes.rows
      .map((r) => toStringOrEmpty((r as Record<string, unknown>).id))
      .filter((id) => id && !seenBase.has(id));

    let epAnimeRows: RawTursoAnimeRow[] = [];
    if (missingEpAnimeIds.length > 0) {
      const epMap = await loadPublicAnimeMapByIds(
        missingEpAnimeIds,
        options,
        TURSO_TRENDING_ANIME_COLUMNS,
      );
      epAnimeRows = Array.from(epMap.values()).filter(
        (a) =>
          !toNullableString(a.archived_at) &&
          !toBool(a.hidden) &&
          !isConfirmedDonghuaOrigin(
            normalizeCountryOfOrigin(toNullableString(a.country_of_origin)),
          ),
      );
    }

    baseRows = [...seasonalRows, ...epAnimeRows];
    extraRaw = extraFetched;
  } else {
    const baseQueryPromise = executeTursoCatalogQuery(
      `WITH candidate_ids AS (
         SELECT e."animeId" AS "id"
         FROM "catalog_episode" e
         WHERE e."published" = 1
           AND julianday(COALESCE(e."publishedAt", e."createdAt")) >= julianday(?)
           AND (
             NULLIF(TRIM(COALESCE(e."videoUrl", '')), '') IS NOT NULL
             OR NULLIF(TRIM(COALESCE(e."videoUrl2", '')), '') IS NOT NULL
             OR NULLIF(TRIM(COALESCE(e."videoUrl3", '')), '') IS NOT NULL
             OR NULLIF(TRIM(COALESCE(e."videoUrl4", '')), '') IS NOT NULL
             OR NULLIF(TRIM(COALESCE(e."videoUrl5", '')), '') IS NOT NULL
             OR NULLIF(TRIM(COALESCE(e."hikari_player_episode_id", '')), '') IS NOT NULL
           )
         UNION
         SELECT a2."id"
         FROM "catalog_anime" a2
         WHERE a2."year" = ?
           AND UPPER(TRIM(a2."season")) = ?
           AND a2."archived_at" IS NULL
           AND COALESCE(a2."hidden", 0) = 0
           AND (
             COALESCE(a2."popularity", 0) >= 3000
             OR COALESCE(a2."trending", 0) >= 10
             OR COALESCE(a2."score", 0) >= 72
           )
       )
       SELECT ${TURSO_TRENDING_ANIME_COLUMNS}
       FROM candidate_ids c
       INNER JOIN "catalog_anime" a ON a."id" = c."id"
       WHERE a."archived_at" IS NULL
         AND COALESCE(a."hidden", 0) = 0
         AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'`,
      [cutoff21dIso, Math.trunc(params.currentYear), params.currentSeason.trim().toUpperCase()],
      queryOpts,
    );

    const [baseRes, extraFetched] = await Promise.all([
      baseQueryPromise,
      hasExtraTargets
        ? fetchTursoPublicAnimesMatchingTargets(params.extraTargetIds!, {
            ...options,
            columnsSql: TURSO_TRENDING_ANIME_COLUMNS,
          })
        : Promise.resolve([] as RawTursoAnimeRow[]),
    ]);
    baseRows = baseRes.rows as unknown as RawTursoAnimeRow[];
    extraRaw = extraFetched;
  }

  const combinedRaw = [...baseRows, ...extraRaw];

  const visibleRows = filterVisibleTursoCandidateRows(combinedRaw, visCtx);
  const summaries = await computePublicEpisodeSummariesForCandidates(visibleRows, {
    ...options,
    includeDubCheck: true,
  });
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
  await assertTursoSplitAdaptersReady(options);
  if (targetIds.length === 0) return [];
  const visCtx = await resolveTursoVisibilityContext(options);
  const rawRows = await fetchTursoPublicAnimesMatchingTargets(targetIds, {
    ...options,
    columnsSql: TURSO_TRENDING_ANIME_COLUMNS,
  });
  const visibleRows = filterVisibleTursoCandidateRows(rawRows, visCtx);
  if (visibleRows.length === 0) return [];
  const summaries = await computePublicEpisodeSummariesForCandidates(visibleRows, {
    ...options,
    includeDubCheck: true,
  });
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
  await assertTursoSplitAdaptersReady(options);
  if (params.targetIds.length === 0) return [];
  const visCtx = await resolveTursoVisibilityContext(options);
  const rawRows = await fetchTursoPublicAnimesMatchingTargets(params.targetIds, {
    ...options,
    columnsSql: TURSO_HERO_ANIME_COLUMNS,
  });
  const visibleRows = filterVisibleTursoCandidateRows(rawRows, visCtx);
  if (visibleRows.length === 0) return [];
  const summaries = await computePublicEpisodeSummariesForCandidates(visibleRows, {
    ...options,
    includeDubCheck: false,
  });
  return mapRawRowsToHeroCandidates(visibleRows, summaries);
}


import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";
import { z } from "zod";
import { traceServerFn } from "@/lib/telemetry";

import {
  currentAnimeSeason,
  matchesAnimeSeasonYear,
  stripHtml,
  youtubeIdFrom,
} from "@/lib/utils";

import { seasonLabel, genreLabel } from "@/lib/labels";
import {
  DEFAULT_GENRE_LIST,
  getCuratedGenreEntries,
  resolveCuratedGenresCatalog,
  type CuratedGenreMediaRow,
  type GenreCatalogItem,
} from "@/lib/genre-catalog-curated";

export type { GenreCatalogItem };

import {
  displayTitle,
  type Anime,
  type AnimeCharacter,
  type AnimeStaff,
  type Episode,
  type HomeCatalog,
  type ResolvedMobileBannerInfo,
  type SearchParams,
  type SearchResult,
  type Season,
  type SlimAnime,
  type StreamingLink,
} from "@/lib/types";

import {
  clearSeasonBannerCache,
  resolveSeasonMobileBanner,
  resolveSeasonMobileBannerSync,
  type SeasonBannerInput,
} from "@/lib/season-banner";

import { invalidateAnimeSearchCache } from "@/lib/search-client-cache";

import {
  getEmergencyFallbackCatalog,
  FALLBACK_ANIMES,
} from "@/lib/fallback-catalog";

import {
  CURATED_ALIASES,
  normalizeSearchText,
  rankSearchResults,
  searchScore,
  sortByHasEpisodeFirst,
} from "@/lib/anime-search-ranking";

import {
  getDayKeySaoPaulo,
  getTodayRangeSaoPaulo,
} from "@/lib/calendar-timezone";

import {
  buildCreditsRedisScopeKey,
  captureRedisAnimeDetailFence,
  collectCatalogInvalidationTargetIds,
  getActiveRedisCatalogSource,
  getRedisAnimeDetailWithFence,
  setRedisAnimeDetail,
  invalidateRedisAnimeDetail,
  updateRedisAnimeDetailAtomic,
  getRedisAnimeCreditsWithFence,
  setRedisAnimeCredits,
  invalidateRedisAnimeCredits,
  getRedisAnimeJikanEpisodesWithFence,
  setRedisAnimeJikanEpisodes,
  invalidateRedisAnimeJikanEpisodes,
  registerJikanEpisodesRamInvalidator,
  getRedisHomeCatalogWithStatus,
  setRedisHomeCatalog,
  getRedisHomeSeason,
  setRedisHomeSeason,
  invalidateRedisCalendar,
  invalidateRedisHeroBannerPool,
  invalidateRedisHomeCalendarSignals,
  invalidateRedisNewsCalendar,
  invalidateRedisHomeHeroCatalogCandidates,
  invalidateRedisHomeTrending,
  invalidateRedisHomeTrendingCatalogCandidates,
  invalidateRedisSitemap,
  invalidateRedisPublicVisibility,
  invalidateRedisPublicPaginatedEpisodes,
  invalidateRedisHomePublicEpisodes,
  invalidateRedisHomeRecentlyAdded,
  invalidateRedisPublicCatalogEpisodes,
  invalidateRedisPublicCatalogAnimeOptions,
  invalidateRedisCatalogIndex,
  invalidateRedisCatalogSearch,
  invalidateRedisBrowse,
  invalidateRedisPublicSearch,
  getRedisBrowseWithFence,
  setRedisBrowseWithFence,
  getRedisPublicSearchWithFence,
  setRedisPublicSearchWithFence,
  emitCacheDiagnostic,
  isRedisTimeoutError,
  resolveRedisReadDiagnosticStatus,
  ADULT_CATALOG_GEN_KEY,
  ADULT_CATALOG_L1_TTL_MS,
  ADULT_CATALOG_REDIS_TTL_SEC,
  ADULT_LOCK_TTL_SEC,
  ADULT_TAGS_GEN_KEY,
  ADULT_TAGS_L1_TTL_MS,
  ADULT_TAGS_LOCK_TTL_SEC,
  ADULT_TAGS_REDIS_KEY,
  ADULT_TAGS_REDIS_TTL_SEC,
  buildAdultCatalogRedisKey,
  buildAdultLockRedisKey,
  hashAdultScope,
  scheduleRedisBackgroundWrite,
  type AdultRedisCooldownState,
  type RedisAnimeDetailFence,
  type RedisEvalClient,
  type RedisInvalidationResult,
  type RedisScopedFence,
} from "@/lib/redis";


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
  EXTERNAL_ANILIST_DISABLED_MESSAGE,
  isExternalAniListEnabled,
} from "@/lib/anilist-mode";

const ANILIST = "https://graphql.anilist.co";
const JIKAN = "https://api.jikan.moe/v4";
const KITSU = "https://kitsu.io/api/edge";

const loadPublicVisibilityServer = createServerOnlyFn(() =>
  import("@/lib/public-visibility-server"),
);

const loadHomeEpisodesServer = createServerOnlyFn(() =>
  import("@/lib/home-episodes"),
);

async function getSafePublicVisibilityCtx(
  redisOverride?: RedisEvalClient | null,
): Promise<VisibilityIndexContext> {
  if (typeof window !== "undefined") {
    return EMPTY_PUBLIC_VISIBILITY_CONTEXT;
  }
  try {
    const { getServerPublicVisibilityContext } =
      await loadPublicVisibilityServer();
    return await getServerPublicVisibilityContext(undefined, { redisOverride });
  } catch {
    return EMPTY_PUBLIC_VISIBILITY_CONTEXT;
  }
}

async function getSafePublicVisibilityState(): Promise<{
  ctx: VisibilityIndexContext;
  healthy: boolean;
  epoch: number;
  getEpoch: () => number;
}> {
  if (typeof window !== "undefined") {
    return {
      ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      healthy: false,
      epoch: -1,
      getEpoch: () => -1,
    };
  }
  try {
    const {
      getPublicVisibilityEpoch,
      getServerPublicVisibilityContext,
    } = await loadPublicVisibilityServer();
    const epoch = getPublicVisibilityEpoch();
    const ctx = await getServerPublicVisibilityContext();
    return { ctx, healthy: true, epoch, getEpoch: getPublicVisibilityEpoch };
  } catch {
    return {
      ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT,
      healthy: false,
      epoch: -1,
      getEpoch: () => -1,
    };
  }
}

function filterSeasonNavigationByVisibility(
  navigation: SeasonNavigation | null | undefined,
  visCtx: VisibilityIndexContext,
): SeasonNavigation | undefined {
  if (!navigation) return undefined;
  const items = (navigation.items ?? []).filter(
    (item) => item?.id && !isPubliclyBlockedId(item.id, visCtx),
  );
  const previous =
    navigation.previous?.id && !isPubliclyBlockedId(navigation.previous.id, visCtx)
      ? navigation.previous
      : undefined;
  const next =
    navigation.next?.id && !isPubliclyBlockedId(navigation.next.id, visCtx)
      ? navigation.next
      : undefined;
  return {
    items,
    previous,
    next,
  };
}

function filterPublicAnimeDetail<
  T extends Anime & { seasonNavigation?: SeasonNavigation },
>(
  detail: T | null | undefined,
  visCtx: VisibilityIndexContext,
): T | null {
  if (!detail) return null;
  if (isPubliclyBlockedAnime(detail, visCtx)) return null;
  return {
    ...detail,
    recommendations: filterPublicAnimes(detail.recommendations, visCtx),
    ...(detail.seasonNavigation
      ? {
          seasonNavigation: filterSeasonNavigationByVisibility(
            detail.seasonNavigation,
            visCtx,
          ),
        }
      : {}),
  };
}

const CARD_FIELDS = `
  id
  idMal
  countryOfOrigin
  isAdult
  tags {
    name
    category
    rank
    isAdult
  }
  title {
    romaji
    english
    native
  }
  coverImage {
    extraLarge
    large
    color
  }
  bannerImage
  averageScore
  popularity
  favourites
  genres
  format
  status
  episodes
  season
  seasonYear
  description(asHtml: false)
  trailer {
    id
    site
    thumbnail
  }
`;

const ANI_CREDITS_FIELDS = `
  studios {
    edges {
      isMain
      node {
        name
        isAnimationStudio
      }
    }
    nodes {
      name
    }
  }
  characters(sort: [ROLE, RELEVANCE, ID], perPage: 25) {
    edges {
      role
      node {
        id
        name {
          full
          native
        }
        image {
          large
          medium
        }
      }
      voiceActors(sort: [RELEVANCE, ID]) {
        id
        name {
          full
          native
        }
        image {
          large
          medium
        }
        languageV2
      }
    }
  }
  staff(sort: [RELEVANCE, ID], perPage: 25) {
    edges {
      role
      node {
        id
        name {
          full
          native
        }
        image {
          large
          medium
        }
      }
    }
  }
`;

type AniTitle = {
  romaji?: string | null;
  english?: string | null;
  native?: string | null;
};

export type SeasonNavigationItem = {
  id: string;
  title?: string;
};

export type SeasonNavigation = {
  items: SeasonNavigationItem[];
  previous?: SeasonNavigationItem;
  next?: SeasonNavigationItem;
};

type AniMedia = {
  id: number;
  idMal?: number | null;
  isAdult?: boolean;

  tags?: {
    name: string;
    category?: string | null;
    rank?: number | null;
    isAdult?: boolean | null;
  }[] | null;

  title?: AniTitle | null;

  coverImage?: {
    extraLarge?: string | null;
    large?: string | null;
    color?: string | null;
  } | null;

  bannerImage?: string | null;

  averageScore?: number | null;
  popularity?: number | null;
  favourites?: number | null;

  genres?: string[] | null;

  format?: string | null;

  status?: string | null;

  episodes?: number | null;

  duration?: number | null;

  season?: string | null;

  seasonYear?: number | null;

  description?: string | null;

  trailer?: {
    id?: string | null;
    site?: string | null;
    thumbnail?: string | null;
  } | null;

  studios?: {
    edges?: {
      isMain?: boolean | null;
      node?: {
        name?: string | null;
        isAnimationStudio?: boolean | null;
      } | null;
    }[] | null;
    nodes?: {
      name: string;
    }[] | null;
  } | null;

  nextAiringEpisode?: {
    episode: number;
    airingAt: number;
  } | null;

  streamingEpisodes?: {
    title?: string;
    thumbnail?: string;
    url?: string;
    site?: string;
  }[] | null;

  recommendations?: {
    nodes?: {
      mediaRecommendation?: AniMedia | null;
    }[] | null;
  } | null;

  relations?: {
    edges?: {
      relationType?: string | null;
      node?: {
        id: number;
        idMal?: number | null;
        countryOfOrigin?: string | null;
        type?: string | null;
        format?: string | null;
        status?: string | null;
        episodes?: number | null;
        seasonYear?: number | null;
        startDate?: {
          year?: number | null;
          month?: number | null;
          day?: number | null;
        } | null;
        title?: AniTitle | null;
        coverImage?: {
          extraLarge?: string | null;
          large?: string | null;
        } | null;
        bannerImage?: string | null;
      } | null;
    }[] | null;
  } | null;

  source?: string | null;
  countryOfOrigin?: string | null;
  startDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
  endDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
  synonyms?: string[] | null;

  characters?: {
    edges?: {
      role?: string | null;
      node?: {
        id: number;
        name?: {
          full?: string | null;
          native?: string | null;
        } | null;
        image?: {
          large?: string | null;
          medium?: string | null;
        } | null;
      } | null;
      voiceActors?: {
        id: number;
        name?: {
          full?: string | null;
          native?: string | null;
        } | null;
        image?: {
          large?: string | null;
          medium?: string | null;
        } | null;
        languageV2?: string | null;
      }[] | null;
    }[] | null;
  } | null;

  staff?: {
    edges?: {
      role?: string | null;
      node?: {
        id: number;
        name?: {
          full?: string | null;
          native?: string | null;
        } | null;
        image?: {
          large?: string | null;
          medium?: string | null;
        } | null;
      } | null;
    }[] | null;
  } | null;
};

const FRESH_TTL = 5 * 60 * 1000;
const SWR_WINDOW = 60 * 60 * 1000;
const _MAX_CACHE_AGE = FRESH_TTL + SWR_WINDOW;
const MAX_DOMAIN_ENTRIES = 500;
const _TTL = FRESH_TTL;

// Configuração de TTL e janela SWR específica por domínio
export const DOMAIN_TTL_CONFIGS: Record<
  string,
  { freshTtl: number; swrWindow: number }
> = {
  calendar: {
    freshTtl: 15 * 60 * 1000, // 15 minutos fresco
    swrWindow: 3 * 60 * 60 * 1000, // +3 horas de janela SWR (total 3h15m)
  },
  "proxy-anilist": {
    freshTtl: 5 * 60 * 1000, // 5 minutos fresco
    swrWindow: 60 * 60 * 1000, // 60 minutos de janela SWR (total 65m)
  },
  detail: {
    freshTtl: 30 * 60 * 1000, // 30 minutos de cache fresco
    swrWindow: 24 * 60 * 60 * 1000, // 24 horas de janela SWR
  },
  "season-nav": {
    freshTtl: 2 * 60 * 60 * 1000, // 2 horas de cache fresco
    swrWindow: 48 * 60 * 60 * 1000, // 48 horas de janela SWR
  },
  credits: {
    freshTtl: 2 * 60 * 60 * 1000, // 2 horas de cache fresco
    swrWindow: 48 * 60 * 60 * 1000, // 48 horas de janela SWR
  },
  episodes: {
    freshTtl: 5 * 60 * 1000, // 5 minutos fresco (protege episódios semanais e lançamentos)
    swrWindow: 60 * 60 * 1000, // 60 minutos de janela SWR
  },
  "detail-releasing": {
    freshTtl: 5 * 60 * 1000, // 5 minutos fresco para animes em exibição/lançamento semanal
    swrWindow: 24 * 60 * 60 * 1000, // 24 horas de janela SWR
  },
};

export type CacheEntry<T = unknown> = {
  at: number;
  data: T;
};

export type CacheLookupResult<T> =
  | { status: "miss" }
  | { status: "fresh"; data: T; at: number }
  | { status: "stale"; data: T; at: number };

export type CacheFlightContext = {
  isCurrentFlight: () => boolean;
};

export type WithCacheOptions<T> = {
  shouldCache?: (freshData: T, staleData?: T) => boolean;
  fallback?: (error: unknown, ctx?: CacheFlightContext) => T | Promise<T>;
  cacheFallback?: boolean;
  freshTtl?: number;
  swrWindow?: number;
};

export const domainCaches = new Map<
  string,
  Map<string, CacheEntry>
>();

export const inFlight = new Map<
  string,
  Promise<unknown>
>();

export function isReleasingAnime(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const item = data as Record<string, unknown>;
  const status = typeof item.status === "string" ? item.status.toUpperCase() : "";
  if (
    status === "RELEASING" ||
    status === "CURRENTLY AIRING" ||
    status === "CURRENT" ||
    status === "AIRING"
  ) {
    return true;
  }
  if (item.nextEpisode || item.nextAiringEpisode || item.todayEpisode) {
    return true;
  }
  return false;
}

export function getCacheDomain(
  key: string,
): string {
  const colonIdx = key.indexOf(":");
  const prefix =
    colonIdx > 0
      ? key.slice(0, colonIdx)
      : key;

  switch (prefix) {
    case "calendar":
      return "calendar";
    case "proxy-anilist":
      return "proxy-anilist";
    case "home":
    case "today-raw":
    case "genres":
      return "home";
    case "browse":
      return "browse";
    case "search":
      return "search";
    case "detail":
      return "detail";
    case "season-nav":
      return "season-nav";
    case "media":
    case "mal-ani":
      return "media";
    case "credits":
      return "credits";
    case "jikan-episodes":
    case "episodes":
      return "episodes";
    case "jikan-pictures":
      return "jikan";
    case "kitsu-map":
    case "kitsu-rev":
      return "kitsu";
    case "adult-catalog":
    case "adult-tags":
      return "adult";
    default:
      return prefix || "default";
  }
}

export function getDomainCache(
  domain: string,
): Map<string, CacheEntry> {
  let domainMap =
    domainCaches.get(domain);

  if (!domainMap) {
    domainMap = new Map<
      string,
      CacheEntry
    >();
    domainCaches.set(
      domain,
      domainMap,
    );
  }

  return domainMap;
}

const MAX_ID_INDEX_ENTRIES = 500;
const animeCreditsRamKeys = new Map<string, Set<string>>();
const animeEpisodesRamKeys = new Map<string, Set<string>>();

function trackAnimeRamKey(
  indexMap: Map<string, Set<string>>,
  ids: Array<string | number | null | undefined>,
  cacheKey: string,
): void {
  for (const rawId of ids) {
    const id =
      typeof rawId === "number"
        ? Number.isFinite(rawId) && rawId > 0
          ? String(Math.floor(rawId))
          : ""
        : (rawId ?? "").trim();
    if (!id) continue;

    let set = indexMap.get(id);
    if (set) {
      indexMap.delete(id);
    } else {
      while (indexMap.size >= MAX_ID_INDEX_ENTRIES) {
        const oldest = indexMap.keys().next().value;
        if (oldest === undefined) break;
        indexMap.delete(oldest);
      }
      set = new Set<string>();
    }
    set.add(cacheKey);
    indexMap.set(id, set);
  }
}

function evictTrackedDomainKeys(
  domain: "credits" | "episodes",
  indexMap: Map<string, Set<string>>,
  targetIds: string[],
  directFallbackKeys?: string[],
): void {
  const domainMap = domainCaches.get(domain);
  if (targetIds.length === 0) {
    domainMap?.clear();
    indexMap.clear();
    const flightPrefix = domain === "credits" ? "credits:" : "jikan-episodes:";
    for (const fk of Array.from(inFlight.keys())) {
      if (fk.startsWith(flightPrefix) || (domain === "episodes" && fk.startsWith("episodes:"))) {
        inFlight.delete(fk);
      }
    }
    return;
  }

  const keysToEvict = new Set<string>(directFallbackKeys ?? []);
  for (const id of targetIds) {
    const tracked = indexMap.get(id);
    if (tracked) {
      for (const k of tracked) {
        keysToEvict.add(k);
      }
      indexMap.delete(id);
    }
  }

  for (const key of keysToEvict) {
    domainMap?.delete(key);
    inFlight.delete(key);
  }
}

export function evictLocalJikanEpisodesCacheByIds(ids: string[]): void {
  const cleanIds = ids.map((id) => id.trim()).filter(Boolean);
  const directKeys: string[] = [];
  for (const id of cleanIds) {
    const malMatch = /^mal-(\d+)$/.exec(id);
    if (malMatch) {
      directKeys.push(`jikan-episodes:v2:${malMatch[1]}`);
    }
  }
  evictTrackedDomainKeys("episodes", animeEpisodesRamKeys, cleanIds, directKeys);
}

registerJikanEpisodesRamInvalidator((ids) => {
  evictLocalJikanEpisodesCacheByIds(ids);
});

function evictMatchingL1DetailKeys(
  targetIds: string[],
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
  },
  evictLocal = true,
): string[] {
  const expanded = new Set<string>(targetIds);
  const detailCache = domainCaches.get("detail");

  if (targetIds.length === 0) {
    if (evictLocal) {
      detailCache?.clear();
      for (const flightKey of Array.from(inFlight.keys())) {
        if (flightKey.startsWith("detail:")) {
          inFlight.delete(flightKey);
        }
      }
    }
    return [];
  }

  const candidateDetailKeys = new Set<string>(
    targetIds.map((tid) => `detail:v7:${tid}`),
  );
  const targetAnilistId =
    typeof externalIds?.anilistId === "number" &&
    Number.isFinite(externalIds.anilistId) &&
    externalIds.anilistId > 0
      ? Math.floor(externalIds.anilistId)
      : 0;

  if (detailCache) {
    for (const [cacheKey, entry] of Array.from(detailCache.entries())) {
      let matches = candidateDetailKeys.has(cacheKey);
      const cachedDetail =
        entry?.data && typeof entry.data === "object"
          ? (entry.data as Partial<Anime>)
          : null;

      if (!matches && cachedDetail) {
        const cleanDetailId =
          typeof cachedDetail.id === "string" ? cachedDetail.id.trim() : "";
        const cleanServerCatalogId =
          typeof cachedDetail.serverCatalogId === "string"
            ? cachedDetail.serverCatalogId.trim()
            : "";
        const cleanFromAlias =
          typeof cachedDetail.resolvedFromAliasId === "string"
            ? cachedDetail.resolvedFromAliasId.trim()
            : "";
        const resolvedAliases = Array.isArray(cachedDetail.resolvedAliasIds)
          ? cachedDetail.resolvedAliasIds
          : [];

        if (
          (cleanServerCatalogId && expanded.has(cleanServerCatalogId)) ||
          (cleanDetailId && expanded.has(cleanDetailId)) ||
          (cleanFromAlias && expanded.has(cleanFromAlias)) ||
          resolvedAliases.some((a) => typeof a === "string" && expanded.has(a.trim()))
        ) {
          matches = true;
        } else if (!cleanServerCatalogId) {
          if (
            targetAnilistId > 0 &&
            typeof cachedDetail.anilistId === "number" &&
            cachedDetail.anilistId === targetAnilistId &&
            !cachedDetail.duplicateOfId
          ) {
            matches = true;
          } else if (
            typeof cachedDetail.malId === "number" &&
            cachedDetail.malId > 0 &&
            expanded.has(`mal-${Math.floor(cachedDetail.malId)}`)
          ) {
            matches = true;
          } else if (
            typeof cachedDetail.kitsuId === "number" &&
            cachedDetail.kitsuId > 0 &&
            expanded.has(`kitsu-${Math.floor(cachedDetail.kitsuId)}`)
          ) {
            matches = true;
          }
        }
      }

      if (matches) {
        if (evictLocal) {
          detailCache.delete(cacheKey);
          inFlight.delete(cacheKey);
        }
        if (cacheKey.startsWith("detail:v7:")) {
          const rawCacheId = cacheKey.slice("detail:v7:".length).trim();
          if (rawCacheId) expanded.add(rawCacheId);
        }
        if (cachedDetail) {
          if (typeof cachedDetail.id === "string" && cachedDetail.id.trim()) {
            expanded.add(cachedDetail.id.trim());
          }
          if (
            typeof cachedDetail.serverCatalogId === "string" &&
            cachedDetail.serverCatalogId.trim()
          ) {
            expanded.add(cachedDetail.serverCatalogId.trim());
          }
          if (
            typeof cachedDetail.resolvedFromAliasId === "string" &&
            cachedDetail.resolvedFromAliasId.trim()
          ) {
            expanded.add(cachedDetail.resolvedFromAliasId.trim());
          }
          if (Array.isArray(cachedDetail.resolvedAliasIds)) {
            for (const a of cachedDetail.resolvedAliasIds) {
              if (typeof a === "string" && a.trim()) expanded.add(a.trim());
            }
          }
          if (typeof cachedDetail.anilistId === "number" && cachedDetail.anilistId > 0) {
            const aniNum = Math.floor(cachedDetail.anilistId);
            expanded.add(String(aniNum));
            expanded.add(`anilist-${aniNum}`);
          }
          if (typeof cachedDetail.malId === "number" && cachedDetail.malId > 0) {
            expanded.add(`mal-${Math.floor(cachedDetail.malId)}`);
          }
          if (typeof cachedDetail.kitsuId === "number" && cachedDetail.kitsuId > 0) {
            expanded.add(`kitsu-${Math.floor(cachedDetail.kitsuId)}`);
          }
        }
      }
    }
  }

  return Array.from(expanded);
}

function applyLocalServerCatalogInvalidation(
  animeId?: string | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
): string[] {
  domainCaches.get("home")?.clear();
  domainCaches.get("calendar")?.clear();
  domainCaches.get("browse")?.clear();
  domainCaches.get("search")?.clear();
  domainCaches.get("adult")?.clear();
  domainCaches.get("episodes")?.clear();
  adultL1Meta.clear();
  adultCatalogInFlight.clear();
  adultTagsInFlight.clear();

  import("@/lib/catalog-server-overlay.server").then((m) => {
    m.invalidateCatalogIndex();
  }).catch(() => {});

  import("@/lib/calendar-schedule.server").then((m) => {
    m.invalidateLocalCalendarCaches();
  }).catch(() => {});

  import("@/lib/home-hero.server").then((m) => {
    m.invalidateHomeHeroLocalCache();
  }).catch(() => {});

  import("@/lib/home-trending.server").then((m) => {
    m.invalidateHomeTrendingLocalCache();
  }).catch(() => {});

  import("@/lib/home-recently-added.server").then((m) => {
    m.invalidateHomeRecentlyAddedLocalCache();
  }).catch(() => {});

  const baseTargetIds = collectCatalogInvalidationTargetIds(animeId, externalIds);

  for (const flightKey of Array.from(inFlight.keys())) {
    if (
      flightKey.startsWith("home:") ||
      flightKey.startsWith("calendar:") ||
      flightKey.startsWith("today-raw:") ||
      flightKey.startsWith("browse:") ||
      flightKey.startsWith("search:") ||
      flightKey.startsWith("adult-catalog:") ||
      flightKey.startsWith("adult-tags:") ||
      flightKey.startsWith("episodes:") ||
      flightKey.startsWith("jikan-episodes:")
    ) {
      inFlight.delete(flightKey);
    }
  }

  const targetIds = evictMatchingL1DetailKeys(baseTargetIds, externalIds, true);
  for (const tid of targetIds) {
    inFlight.delete(`detail:v7:${tid}`);
  }

  import("@/lib/catalog-episodes").then((m) => {
    m.invalidatePublicCatalogEpisodesLocalCache();
    m.invalidateCatalogEpisodesLocalCache(...targetIds);
  }).catch(() => {});

  if (typeof window === "undefined") {
    loadHomeEpisodesServer().then((m) => {
      m.invalidateHomePublicEpisodesLocalCache();
    }).catch(() => {});
  }

  import("@/lib/seo").then((m) => {
    m.invalidateSitemapCache();
  }).catch(() => {});

  if (typeof window === "undefined") {
    loadPublicVisibilityServer().then((m) => {
      m.invalidatePublicVisibilityCache();
    }).catch(() => {});
  }

  evictTrackedDomainKeys("credits", animeCreditsRamKeys, targetIds);
  evictTrackedDomainKeys("episodes", animeEpisodesRamKeys, targetIds);
  evictLocalJikanEpisodesCacheByIds(targetIds);

  return targetIds;
}

export function invalidateApiLocalDomainCachesForScope(
  sourceScope: "neon" | "turso" | "all",
  animeId?: string | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
  activeReadSourceOverride?: "neon" | "turso",
): string[] {
  const baseTargetIds = collectCatalogInvalidationTargetIds(animeId, externalIds);
  const activeSource = activeReadSourceOverride ?? getActiveRedisCatalogSource();
  const isActiveScope = sourceScope === "all" || sourceScope === activeSource;
  if (!isActiveScope) {
    return evictMatchingL1DetailKeys(baseTargetIds, externalIds, false);
  }

  domainCaches.get("home")?.clear();
  domainCaches.get("calendar")?.clear();
  domainCaches.get("browse")?.clear();
  domainCaches.get("search")?.clear();
  domainCaches.get("adult")?.clear();
  domainCaches.get("episodes")?.clear();
  adultL1Meta.clear();
  adultCatalogInFlight.clear();
  adultTagsInFlight.clear();

  for (const flightKey of Array.from(inFlight.keys())) {
    if (
      flightKey.startsWith("home:") ||
      flightKey.startsWith("calendar:") ||
      flightKey.startsWith("today-raw:") ||
      flightKey.startsWith("browse:") ||
      flightKey.startsWith("search:") ||
      flightKey.startsWith("adult-catalog:") ||
      flightKey.startsWith("adult-tags:") ||
      flightKey.startsWith("episodes:") ||
      flightKey.startsWith("jikan-episodes:")
    ) {
      inFlight.delete(flightKey);
    }
  }

  const targetIds = evictMatchingL1DetailKeys(baseTargetIds, externalIds, true);
  for (const tid of targetIds) {
    inFlight.delete(`detail:v7:${tid}`);
  }

  evictTrackedDomainKeys("credits", animeCreditsRamKeys, targetIds);
  evictTrackedDomainKeys("episodes", animeEpisodesRamKeys, targetIds);
  evictLocalJikanEpisodesCacheByIds(targetIds);

  return targetIds;
}

async function applyLocalServerCatalogInvalidationAsync(
  animeId?: string | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
  options?: { sourceScope?: "neon" | "turso" | "all" },
): Promise<string[]> {
  const scope = options?.sourceScope ?? "all";
  const activeSource = getActiveRedisCatalogSource();
  const targetIds = invalidateApiLocalDomainCachesForScope(
    scope,
    animeId,
    externalIds,
    activeSource,
  );
  const scopeOpt = scope === "all" ? undefined : { sourceScope: scope };
  const scopedSource = scope === "all" ? undefined : scope;
  const shouldClearActiveOnlySingletons =
    scope === "all" || scope === activeSource;

  await Promise.allSettled([
    import("@/lib/catalog-server-overlay.server").then((m) =>
      m.invalidateCatalogIndex(scopeOpt),
    ),
    ...(shouldClearActiveOnlySingletons
      ? [
          import("@/lib/calendar-schedule.server").then((m) =>
            m.invalidateLocalCalendarCaches(),
          ),
        ]
      : []),
    import("@/lib/home-hero.server").then((m) =>
      m.invalidateHomeHeroLocalCache(scopeOpt),
    ),
    import("@/lib/home-trending.server").then((m) =>
      m.invalidateHomeTrendingLocalCache(scopeOpt),
    ),
    import("@/lib/home-recently-added.server").then((m) =>
      m.invalidateHomeRecentlyAddedLocalCache(scopeOpt),
    ),
    import("@/lib/catalog-episodes").then((m) => {
      m.invalidatePublicCatalogEpisodesLocalCacheForScope(scopedSource);
      m.invalidateCatalogEpisodesLocalCacheForScope(scopedSource, ...targetIds);
    }),
    ...(typeof window === "undefined"
      ? [
          loadHomeEpisodesServer().then((m) =>
            m.invalidateHomePublicEpisodesLocalCache(scopeOpt),
          ),
        ]
      : []),
    ...(shouldClearActiveOnlySingletons
      ? [import("@/lib/seo").then((m) => m.invalidateSitemapCache())]
      : []),
    ...(typeof window === "undefined"
      ? [
          loadPublicVisibilityServer().then((m) =>
            m.invalidatePublicVisibilityCache(scopeOpt),
          ),
        ]
      : []),
  ]);

  return targetIds;
}

export function invalidateClientAnimeCaches(
  animeIds?: Array<string | null | undefined>,
): void {
  invalidateAnimeSearchCache();
  const cleanIds = Array.from(
    new Set(
      (animeIds ?? [])
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    ),
  );

  const detailCache = domainCaches.get("detail");
  if (detailCache) {
    if (cleanIds.length === 0) {
      detailCache.clear();
    } else {
      for (const id of cleanIds) {
        detailCache.delete(`detail:v7:${id}`);
      }
    }
  }

  for (const flightKey of Array.from(inFlight.keys())) {
    if (
      cleanIds.length === 0
        ? flightKey.startsWith("detail:")
        : cleanIds.some((id) => flightKey === `detail:v7:${id}`)
    ) {
      inFlight.delete(flightKey);
    }
  }

  clearSeasonBannerCache();

  if (typeof window !== "undefined") {
    const tokenSet = new Set<string>();
    for (const id of cleanIds) {
      tokenSet.add(id);
      const bare = id.replace(/^(anilist|mal|kitsu)-/, "").trim();
      if (bare) tokenSet.add(bare);
    }
    const tokens = Array.from(tokenSet);

    try {
      for (let i = window.sessionStorage.length - 1; i >= 0; i -= 1) {
        const key = window.sessionStorage.key(i);
        if (!key || !key.startsWith("hikari:season-banner:")) continue;
        if (
          tokens.length === 0 ||
          tokens.some(
            (token) =>
              key.startsWith(`hikari:season-banner:v7:${token}:`) ||
              key.includes(`:${token}:`),
          )
        ) {
          window.sessionStorage.removeItem(key);
        }
      }
    } catch {
      // ignore sessionStorage access errors
    }
  }
}

export function invalidateServerCatalogCaches(
  animeId?: string | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
): void {
  applyLocalServerCatalogInvalidation(animeId, externalIds);
  void invalidateRedisAnimeDetail(animeId, externalIds).catch(() => {});
  void invalidateRedisAnimeCredits(animeId, externalIds).catch(() => {});
  void invalidateRedisAnimeJikanEpisodes(animeId, externalIds).catch(() => {});
  void invalidateRedisCalendar().catch(() => {});
  void invalidateRedisHomeCalendarSignals().catch(() => {});
  void invalidateRedisHeroBannerPool(undefined, "neon").catch(() => {});
  void invalidateRedisHeroBannerPool(undefined, "turso").catch(() => {});
  void invalidateRedisHomeHeroCatalogCandidates(undefined, "neon").catch(() => {});
  void invalidateRedisHomeHeroCatalogCandidates(undefined, "turso").catch(() => {});
  scheduleRedisBackgroundWrite(
    invalidateRedisHomeTrending(undefined, "neon"),
    "invalidateRedisHomeTrending:neon",
  );
  scheduleRedisBackgroundWrite(
    invalidateRedisHomeTrending(undefined, "turso"),
    "invalidateRedisHomeTrending:turso",
  );
  scheduleRedisBackgroundWrite(
    invalidateRedisHomeTrendingCatalogCandidates(undefined, "neon"),
    "invalidateRedisHomeTrendingCatalogCandidates:neon",
  );
  scheduleRedisBackgroundWrite(
    invalidateRedisHomeTrendingCatalogCandidates(undefined, "turso"),
    "invalidateRedisHomeTrendingCatalogCandidates:turso",
  );
  scheduleRedisBackgroundWrite(
    invalidateRedisHomeRecentlyAdded(),
    "invalidateRedisHomeRecentlyAdded",
  );

}

export interface CacheInvalidationReport {
  ok: boolean;
  clearedLocal: boolean;
  failedDomains?: string[];
  retriedDomains?: string[];
  warnings?: string[];
}

export function mergeCacheInvalidationReports(
  base: CacheInvalidationReport | undefined,
  extras: Array<{
    domain: string;
    result?: { ok: boolean; error?: string } | CacheInvalidationReport | null;
  }>,
): CacheInvalidationReport {
  const failedSet = new Set<string>(base?.failedDomains ?? []);
  const retriedSet = new Set<string>(base?.retriedDomains ?? []);
  const warningList = [...(base?.warnings ?? [])];

  for (const extra of extras) {
    const res = extra.result;
    if (!res) continue;
    if ("failedDomains" in res) {
      for (const d of res.failedDomains ?? []) failedSet.add(d);
      for (const d of res.retriedDomains ?? []) retriedSet.add(d);
      for (const w of res.warnings ?? []) {
        if (!warningList.includes(w)) warningList.push(w);
      }
      if (!res.ok && (!res.failedDomains || res.failedDomains.length === 0)) {
        failedSet.add(extra.domain);
      }
    } else if (!res.ok) {
      failedSet.add(extra.domain);
      const extraError = (res as { error?: string }).error;
      const msg = extraError
        ? `Falha ao invalidar ${extra.domain}: ${extraError}`
        : `Falha ao invalidar ${extra.domain}`;
      if (!warningList.includes(msg)) warningList.push(msg);
    }
  }

  const failedDomains = Array.from(failedSet);
  const retriedDomains = Array.from(retriedSet);
  return {
    ok: failedDomains.length === 0,
    clearedLocal: base?.clearedLocal ?? true,
    ...(failedDomains.length > 0 ? { failedDomains } : {}),
    ...(retriedDomains.length > 0 ? { retriedDomains } : {}),
    ...(warningList.length > 0 ? { warnings: warningList } : {}),
  };
}

export type CatalogInvalidationScope = "calendar" | "episodes" | "catalog" | "all";

export async function invalidateSelectiveCatalogCachesAsync(
  scope: CatalogInvalidationScope,
  animeId?: string | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
  redisOverride?: RedisEvalClient | null,
  options?: { sourceScope?: "neon" | "turso" | "all" },
): Promise<CacheInvalidationReport> {
  const targetScope = options?.sourceScope ?? "all";
  const activeSource = getActiveRedisCatalogSource();
  const scopeOpt =
    targetScope === "all" ? undefined : { sourceScope: targetScope };
  const scopedSource = targetScope === "all" ? undefined : targetScope;
  const shouldClearActiveOnlySingletons =
    targetScope === "all" || targetScope === activeSource;
  const failedDomains: string[] = [];
  const retriedDomains: string[] = [];
  const warnings: string[] = [];

  const targetIds = collectCatalogInvalidationTargetIds(animeId, externalIds);

  const runDualScope = async (
    fn: (
      s: "neon" | "turso",
    ) => Promise<RedisInvalidationResult | unknown>,
  ) => {
    if (targetScope === "neon") {
      return fn("neon");
    }
    if (targetScope === "turso") {
      return fn("turso");
    }
    const [rNeon, rTurso] = await Promise.all([fn("neon"), fn("turso")]);
    if (
      rNeon &&
      typeof rNeon === "object" &&
      "ok" in rNeon &&
      !(rNeon as { ok: boolean }).ok
    ) {
      return rNeon;
    }
    return rTurso;
  };

  // 1. Invalida caches RAM locais de forma síncrona/aguardada antes de prosseguir
  if (scope === "calendar") {
    if (shouldClearActiveOnlySingletons) {
      domainCaches.get("calendar")?.clear();
      for (const fk of Array.from(inFlight.keys())) {
        if (fk.startsWith("calendar:") || fk.startsWith("today-raw:")) {
          inFlight.delete(fk);
        }
      }
    }
    await Promise.allSettled([
      ...(shouldClearActiveOnlySingletons
        ? [
            import("@/lib/calendar-schedule.server").then((m) =>
              m.invalidateLocalCalendarCaches(),
            ),
            import("@/lib/seo").then((m) => m.invalidateSitemapCache()),
          ]
        : []),
      import("@/lib/home-hero.server").then((m) =>
        m.invalidateHomeHeroLocalCache(scopeOpt),
      ),
      import("@/lib/home-trending.server").then((m) =>
        m.invalidateHomeTrendingLocalCache(scopeOpt),
      ),
    ]);
  } else if (scope === "episodes") {
    if (shouldClearActiveOnlySingletons) {
      domainCaches.get("episodes")?.clear();
      domainCaches.get("browse")?.clear();
      domainCaches.get("search")?.clear();
      for (const fk of Array.from(inFlight.keys())) {
        if (
          fk.startsWith("episodes:") ||
          fk.startsWith("jikan-episodes:") ||
          fk.startsWith("browse:") ||
          fk.startsWith("search:")
        ) {
          inFlight.delete(fk);
        }
      }
      evictTrackedDomainKeys("episodes", animeEpisodesRamKeys, targetIds);
      evictLocalJikanEpisodesCacheByIds(targetIds);
    }
    await Promise.allSettled([
      import("@/lib/catalog-episodes").then((m) => {
        m.invalidatePublicCatalogEpisodesLocalCacheForScope(scopedSource);
        m.invalidateCatalogEpisodesLocalCacheForScope(scopedSource, ...targetIds);
      }),
      ...(typeof window === "undefined"
        ? [
            loadHomeEpisodesServer().then((m) =>
              m.invalidateHomePublicEpisodesLocalCache(scopeOpt),
            ),
          ]
        : []),
      import("@/lib/home-recently-added.server").then((m) =>
        m.invalidateHomeRecentlyAddedLocalCache(scopeOpt),
      ),
      import("@/lib/home-hero.server").then((m) =>
        m.invalidateHomeHeroLocalCache(scopeOpt),
      ),
      import("@/lib/home-trending.server").then((m) =>
        m.invalidateHomeTrendingLocalCache(scopeOpt),
      ),
      import("@/lib/catalog-server-overlay.server").then((m) =>
        m.invalidateCatalogIndex(scopeOpt),
      ),
      ...(shouldClearActiveOnlySingletons
        ? [import("@/lib/seo").then((m) => m.invalidateSitemapCache())]
        : []),
    ]);
  }
  let effectiveExternalIds = externalIds;
  if (scope !== "calendar" && scope !== "episodes") {
    // "catalog" ou "all"
    const expandedTargetIds = await applyLocalServerCatalogInvalidationAsync(
      animeId,
      externalIds,
      {
        sourceScope: targetScope,
      },
    );
    if (expandedTargetIds.length > targetIds.length) {
      effectiveExternalIds = {
        ...externalIds,
        extraIds: Array.from(
          new Set([
            ...(externalIds?.extraIds ?? []),
            ...expandedTargetIds,
          ]),
        ),
      };
    }
  }

  // 2. Prepara tarefas de invalidação Redis correspondentes
  type InvalidationTask = {
    domain: string;
    execute: () => Promise<unknown>;
  };

  const tasks: InvalidationTask[] = [];

  if (scope === "calendar") {
    tasks.push(
      { domain: "calendar", execute: () => invalidateRedisCalendar(redisOverride) },
      { domain: "home_calendar_signals", execute: () => invalidateRedisHomeCalendarSignals(redisOverride) },
      { domain: "news_calendar", execute: () => invalidateRedisNewsCalendar(redisOverride) },
      {
        domain: "hero_banner",
        execute: () =>
          runDualScope((s) => invalidateRedisHeroBannerPool(redisOverride, s)),
      },
      {
        domain: "home_trending",
        execute: () =>
          runDualScope((s) => invalidateRedisHomeTrending(redisOverride, s)),
      },
      {
        domain: "sitemap",
        execute: () =>
          runDualScope((s) => invalidateRedisSitemap(redisOverride, s)),
      },
    );
  } else if (scope === "episodes") {
    tasks.push(
      {
        domain: "catalog_episodes",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisPublicCatalogEpisodes(redisOverride, s),
          ),
      },
      {
        domain: "home_episodes",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisHomePublicEpisodes(redisOverride, s),
          ),
      },
      {
        domain: "home_recently_added",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisHomeRecentlyAdded(redisOverride, s),
          ),
      },
      {
        domain: "paginated_episodes",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisPublicPaginatedEpisodes(redisOverride, s),
          ),
      },
      {
        domain: "public_catalog_anime_options",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisPublicCatalogAnimeOptions(redisOverride, s),
          ),
      },
      {
        domain: "anime_jikan_episodes",
        execute: () =>
          invalidateRedisAnimeJikanEpisodes(animeId, externalIds, redisOverride),
      },
      {
        domain: "catalog_index",
        execute: () =>
          runDualScope((s) => invalidateRedisCatalogIndex(redisOverride, s)),
      },
      {
        domain: "hero_banner",
        execute: () =>
          runDualScope(async (s) => {
            const r = await invalidateRedisHeroBannerPool(redisOverride, s);
            const rc = await invalidateRedisHomeHeroCatalogCandidates(
              redisOverride,
              s,
            );
            return !r.ok ? r : rc;
          }),
      },
      {
        domain: "home_trending",
        execute: () =>
          runDualScope(async (s) => {
            const r = await invalidateRedisHomeTrending(redisOverride, s);
            const rc = await invalidateRedisHomeTrendingCatalogCandidates(
              redisOverride,
              s,
            );
            return !r.ok ? r : rc;
          }),
      },
      {
        domain: "sitemap",
        execute: () =>
          runDualScope((s) => invalidateRedisSitemap(redisOverride, s)),
      },
    );
  } else {
    tasks.push(
      {
        domain: "anime_detail",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisAnimeDetail(
              animeId,
              effectiveExternalIds,
              redisOverride,
              s,
            ),
          ),
      },
      { domain: "anime_credits", execute: () => invalidateRedisAnimeCredits(animeId, effectiveExternalIds, redisOverride) },
      { domain: "anime_jikan_episodes", execute: () => invalidateRedisAnimeJikanEpisodes(animeId, effectiveExternalIds, redisOverride) },
      { domain: "calendar", execute: () => invalidateRedisCalendar(redisOverride) },
      { domain: "home_calendar_signals", execute: () => invalidateRedisHomeCalendarSignals(redisOverride) },
      {
        domain: "catalog_index",
        execute: () =>
          runDualScope((s) => invalidateRedisCatalogIndex(redisOverride, s)),
      },
      {
        domain: "catalog_search",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisCatalogSearch(undefined, redisOverride, s),
          ),
      },
      {
        domain: "browse",
        execute: () => runDualScope((s) => invalidateRedisBrowse(redisOverride, s)),
      },
      {
        domain: "public_search",
        execute: () =>
          runDualScope((s) => invalidateRedisPublicSearch(redisOverride, s)),
      },
      {
        domain: "hero_banner",
        execute: () =>
          runDualScope(async (s) => {
            const r = await invalidateRedisHeroBannerPool(redisOverride, s);
            const rc = await invalidateRedisHomeHeroCatalogCandidates(
              redisOverride,
              s,
            );
            return !r.ok ? r : rc;
          }),
      },
      {
        domain: "home_trending",
        execute: () =>
          runDualScope(async (s) => {
            const r = await invalidateRedisHomeTrending(redisOverride, s);
            const rc = await invalidateRedisHomeTrendingCatalogCandidates(
              redisOverride,
              s,
            );
            return !r.ok ? r : rc;
          }),
      },
      {
        domain: "catalog_episodes",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisPublicCatalogEpisodes(redisOverride, s),
          ),
      },
      {
        domain: "home_episodes",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisHomePublicEpisodes(redisOverride, s),
          ),
      },
      {
        domain: "home_recently_added",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisHomeRecentlyAdded(redisOverride, s),
          ),
      },
      {
        domain: "paginated_episodes",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisPublicPaginatedEpisodes(redisOverride, s),
          ),
      },
      {
        domain: "public_catalog_anime_options",
        execute: () =>
          runDualScope((s) =>
            invalidateRedisPublicCatalogAnimeOptions(redisOverride, s),
          ),
      },
      {
        domain: "sitemap",
        execute: () =>
          runDualScope((s) => invalidateRedisSitemap(redisOverride, s)),
      },
      {
        domain: "public_visibility",
        execute: () =>
          runDualScope((s) => invalidateRedisPublicVisibility(redisOverride, s)),
      },
    );
  }

  // 3. Execução concorrente com retentativa única por domínio com falha
  await Promise.allSettled(
    tasks.map(async (task) => {
      try {
        const res = await task.execute();
        if (res && typeof res === "object" && "ok" in res && (res as { ok: boolean }).ok === false) {
          throw new Error((res as { error?: string }).error || "Falha na invalidação Redis");
        }
        return { domain: task.domain, ok: true };
      } catch {
        // Tentativa de recuperação única
        try {
          const retryRes = await task.execute();
          if (retryRes && typeof retryRes === "object" && "ok" in retryRes && (retryRes as { ok: boolean }).ok === false) {
            throw new Error((retryRes as { error?: string }).error || "Falha na invalidação Redis no retry");
          }
          retriedDomains.push(task.domain);
          return { domain: task.domain, ok: true, retried: true };
        } catch (retryErr) {
          failedDomains.push(task.domain);
          const errMessage = retryErr instanceof Error ? retryErr.message : String(retryErr);
          emitCacheDiagnostic({
            domain: task.domain,
            event: "redis_failure",
            key: `invalidate:${task.domain}`,
            status: "invalidation_failed",
            error: errMessage,
          });
          warnings.push(`Falha ao invalidar ${task.domain}: ${errMessage}`);
          return { domain: task.domain, ok: false, error: errMessage };
        }
      }
    }),
  );

  emitCacheDiagnostic({
    domain: "invalidation",
    event: failedDomains.length === 0 ? "invalidation" : "redis_failure",
    status: failedDomains.length === 0 ? "ok" : "partial_failure",
    count: tasks.length,
    meta: {
      scope,
      failedCount: failedDomains.length,
      retriedCount: retriedDomains.length,
    },
  });

  return {
    ok: failedDomains.length === 0,
    clearedLocal: true,
    ...(failedDomains.length > 0 ? { failedDomains } : {}),
    ...(retriedDomains.length > 0 ? { retriedDomains } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function invalidateServerCatalogCachesAsync(
  animeId?: string | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
  redisOverride?: RedisEvalClient | null,
  options?: { sourceScope?: "neon" | "turso" | "all" },
): Promise<CacheInvalidationReport> {
  const targetScope = options?.sourceScope ?? "neon";
  return invalidateSelectiveCatalogCachesAsync("all", animeId, externalIds, redisOverride, { sourceScope: targetScope });
}

export function getDomainTtlConfig(
  domain: string,
  options?: { freshTtl?: number; swrWindow?: number },
): { freshTtl: number; swrWindow: number; maxAge: number } {
  const domainConfig = DOMAIN_TTL_CONFIGS[domain];
  const freshTtl =
    options?.freshTtl ?? domainConfig?.freshTtl ?? FRESH_TTL;
  const swrWindow =
    options?.swrWindow ?? domainConfig?.swrWindow ?? SWR_WINDOW;
  return {
    freshTtl,
    swrWindow,
    maxAge: freshTtl + swrWindow,
  };
}

export function inspectCache<T>(
  key: string,
  options?: WithCacheOptions<T>,
): CacheLookupResult<T> {
  const domain =
    getCacheDomain(key);
  const domainMap =
    getDomainCache(domain);
  const hit = domainMap.get(key);

  if (!hit) {
    return { status: "miss" };
  }

  let { freshTtl, maxAge } =
    getDomainTtlConfig(domain, options);

  // Proteção de dados que mudam frequentemente:
  // Animes em exibição/lançamento ("RELEASING", com próximo episódio semanal agendado, etc.)
  // não devem ficar congelados por 30 minutos sem revalidação.
  // Preserva o TTL fresco de 5 minutos específico de lançamento, permitindo revalidação em segundo plano (SWR).
  if (domain === "detail" && isReleasingAnime(hit.data)) {
    const releasingConfig = DOMAIN_TTL_CONFIGS["detail-releasing"] ?? {
      freshTtl: FRESH_TTL,
      swrWindow: 24 * 60 * 60 * 1000,
    };
    if (options?.freshTtl === undefined) {
      freshTtl = releasingConfig.freshTtl;
      maxAge = freshTtl + (options?.swrWindow ?? releasingConfig.swrWindow);
    }
  }

  const age = Date.now() - hit.at;

  if (age > maxAge) {
    domainMap.delete(key);
    return { status: "miss" };
  }

  // LRU: move a entrada acessada para o final do Map (mais recentemente utilizada)
  domainMap.delete(key);
  domainMap.set(key, hit);

  if (age <= freshTtl) {
    return {
      status: "fresh",
      data: hit.data as T,
      at: hit.at,
    };
  }

  return {
    status: "stale",
    data: hit.data as T,
    at: hit.at,
  };
}

export function toCache<T>(
  key: string,
  data: T,
): T {
  const domain =
    getCacheDomain(key);
  const domainMap =
    getDomainCache(domain);

  if (domainMap.has(key)) {
    domainMap.delete(key);
  } else {
    while (
      domainMap.size >=
      MAX_DOMAIN_ENTRIES
    ) {
      const oldestKey = domainMap
        .keys()
        .next().value;
      if (oldestKey === undefined) {
        break;
      }
      domainMap.delete(oldestKey);
    }
  }

  domainMap.set(key, {
    at: Date.now(),
    data,
  });

  return data;
}

export function triggerBackgroundRevalidation<T>(
  key: string,
  fetcher: (ctx?: CacheFlightContext) => Promise<T>,
  options?: WithCacheOptions<T>,
  staleData?: T,
): void {
  if (inFlight.has(key)) {
    return;
  }

  const bgRef: { current?: Promise<T> } = {};
  const bgCtx: CacheFlightContext = {
    isCurrentFlight: () =>
      bgRef.current !== undefined && inFlight.get(key) === bgRef.current,
  };
  const bgPromise = (async () => {
    try {
      const freshData =
        await fetcher(bgCtx);
      const canCache =
        options?.shouldCache
          ? options.shouldCache(
              freshData,
              staleData,
            )
          : freshData !== null &&
            freshData !== undefined;

      if (bgCtx.isCurrentFlight() && canCache) {
        toCache(key, freshData);
      }

      return freshData;
    } catch (err) {
      // Se a atualização em segundo plano falhar, preserva os dados antigos enquanto estiverem na janela SWR
      console.warn(
        `[Hikari Cache] Falha ao atualizar "${key}" em segundo plano (dados SWR preservados):`,
        err instanceof Error
          ? err.message
          : err,
      );
      return staleData as T;
    } finally {
      if (inFlight.get(key) === bgRef.current) {
        inFlight.delete(key);
      }
    }
  })();
  bgRef.current = bgPromise;

  inFlight.set(key, bgPromise);
}

export function fromCache<T>(
  key: string,
  revalidate?: (ctx?: CacheFlightContext) => Promise<T>,
  options?: WithCacheOptions<T>,
): T | null {
  const lookup =
    inspectCache<T>(key, options);

  if (lookup.status === "miss") {
    return null;
  }

  if (
    lookup.status === "stale" &&
    revalidate
  ) {
    const isValidStale = options?.shouldCache
      ? options.shouldCache(lookup.data, undefined)
      : lookup.data !== null && lookup.data !== undefined;
    if (!isValidStale) {
      return null;
    }
    triggerBackgroundRevalidation(
      key,
      revalidate,
      options,
      lookup.data,
    );
  }

  return lookup.data;
}

export async function withCache<T>(
  key: string,
  fetcher: (ctx?: CacheFlightContext) => Promise<T>,
  options?: WithCacheOptions<T>,
): Promise<T> {
  const lookup =
    inspectCache<T>(key, options);

  if (lookup.status === "fresh") {
    return lookup.data;
  }

  if (lookup.status === "stale") {
    const isValidStale = options?.shouldCache
      ? options.shouldCache(lookup.data, undefined)
      : lookup.data !== null && lookup.data !== undefined;
    if (isValidStale) {
      triggerBackgroundRevalidation(
        key,
        fetcher,
        options,
        lookup.data,
      );
      return lookup.data;
    }
  }

  const existingFlight =
    inFlight.get(key) as
      | Promise<T>
      | undefined;

  if (existingFlight) {
    return existingFlight;
  }

  const flightRef: { current?: Promise<T> } = {};
  const flightCtx: CacheFlightContext = {
    isCurrentFlight: () =>
      flightRef.current !== undefined && inFlight.get(key) === flightRef.current,
  };
  const flightPromise = (async (): Promise<T> => {
    try {
      const freshData =
        await fetcher(flightCtx);
      const canCache =
        options?.shouldCache
          ? options.shouldCache(
              freshData,
              undefined,
            )
          : freshData !== null &&
            freshData !== undefined;

      if (flightCtx.isCurrentFlight() && canCache) {
        toCache(key, freshData);
      }

      return freshData;
    } catch (err) {
      if (options?.fallback) {
        const fallbackData =
          await options.fallback(
            err,
            flightCtx,
          );
        if (
          flightCtx.isCurrentFlight() &&
          options.cacheFallback
        ) {
          toCache(
            key,
            fallbackData,
          );
        }
        return fallbackData;
      }
      throw err;
    } finally {
      if (inFlight.get(key) === flightRef.current) {
        inFlight.delete(key);
      }
    }
  })();
  flightRef.current = flightPromise;

  inFlight.set(
    key,
    flightPromise,
  );

  return flightPromise;
}

async function anilistGraphQL<T>(
  query: string,
  variables?: Record<
    string,
    unknown
  >,
): Promise<T> {
  if (!isExternalAniListEnabled()) {
    const disabledErr = new Error(EXTERNAL_ANILIST_DISABLED_MESSAGE);
    (disabledErr as unknown as { nonRetryable?: boolean }).nonRetryable = true;
    throw disabledErr;
  }
  let lastError: unknown;

  // O AniList pode ficar temporariamente lento ou retornar 5xx/429.
  // Fazemos até 3 tentativas, com espera progressiva, para evitar
  // que uma falha momentânea derrube a página inteira.
  for (
    let attempt = 0;
    attempt < 3;
    attempt++
  ) {
    try {
      const res = await fetch(
        ANILIST,
        {
          method: "POST",
          headers: {
            "Content-Type":
              "application/json",
            Accept:
              "application/json",
            "User-Agent":
              "Hikari/1.0 (anime streaming platform; +https://hikari.app)",
          },
          body: JSON.stringify({
            query,
            variables,
          }),
          signal:
            AbortSignal.timeout(
              6000,
            ),
        },
      );

      if (!res.ok) {
        if (
          res.status === 403 ||
          res.status === 401 ||
          res.status === 400 ||
          res.status === 404
        ) {
          const nonRetryErr = new Error(
            `AniList indisponível (${res.status})`,
          );
          (nonRetryErr as unknown as { nonRetryable?: boolean }).nonRetryable = true;
          throw nonRetryErr;
        }

        const retryable =
          res.status === 429 ||
          res.status === 500 ||
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504;

        if (
          retryable &&
          attempt < 2
        ) {
          const retryAfter = Number(
            res.headers.get(
              "Retry-After",
            ),
          );

          const waitMs =
            Number.isFinite(
              retryAfter,
            ) &&
            retryAfter > 0
              ? Math.min(
                  retryAfter * 1000,
                  6000,
                )
              : 800 *
                (attempt + 1);

          await new Promise(
            (resolve) =>
              setTimeout(
                resolve,
                waitMs,
              ),
          );

          continue;
        }

        throw new Error(
          `AniList indisponível (${res.status})`,
        );
      }

      const json =
        (await res.json()) as {
          data?: T;
          errors?: {
            message: string;
          }[];
        };

      const hasUsableData =
        json.data != null &&
        Object.values(
          json.data as Record<string, unknown>,
        ).some(
          (value) =>
            value !== null &&
            value !== undefined,
        );

      if (
        json.errors?.length &&
        !hasUsableData
      ) {
        throw new Error(
          json.errors[0]?.message ??
            "AniList error",
        );
      }

      if (!json.data || !hasUsableData) {
        throw new Error(
          "AniList sem dados",
        );
      }

      return json.data;
    } catch (error) {
      lastError = error;

      if ((error as unknown as { nonRetryable?: boolean })?.nonRetryable) {
        throw error;
      }

      if (attempt < 1) {
        await new Promise(
          (resolve) =>
            setTimeout(
              resolve,
              800 *
                (attempt + 1),
            ),
        );
        continue;
      }

      throw error;
    }
  }

  throw (
    lastError instanceof Error
      ? lastError
      : new Error(
          "AniList indisponível",
        )
  );
}

async function jikanFetch<T>(
  path: string,
  attempt = 0,
): Promise<T> {
  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };

    if (typeof window === "undefined") {
      headers["User-Agent"] = "Hikari/1.0 (anime catalog)";
    }

    const res = await fetch(
      `${JIKAN}${path}`,
      {
        headers,
        signal:
          AbortSignal.timeout(
            3500,
          ),
      },
    );

    const retryable =
      res.status === 429 ||
      res.status === 500 ||
      res.status === 502 ||
      res.status === 503 ||
      res.status === 504;

    if (
      retryable &&
      attempt < 1
    ) {
      await new Promise(
        (resolve) =>
          setTimeout(
            resolve,
            600 *
              (attempt + 1),
          ),
      );

      return jikanFetch<T>(
        path,
        attempt + 1,
      );
    }

    if (!res.ok) {
      throw new Error(
        `MyAnimeList indisponível (${res.status})`,
      );
    }

    return (await res.json()) as T;
  } catch (error) {
    throw error instanceof Error
      ? error
      : new Error("MyAnimeList indisponível");
  }
}

function isAdultAnime(
  media: AniMedia,
): boolean {
  return media.isAdult === true;
}

function isHentaiAnime(
  media: AniMedia,
): boolean {
  return (
    media.isAdult === true &&
    (media.genres ?? []).some(
      (genre) =>
        genre.trim().toLowerCase() ===
        "hentai",
    )
  );
}

function trailerFromAni(
  media: AniMedia,
): string | null {
  const trailer =
    media.trailer;

  if (!trailer?.id) {
    return null;
  }

  if (
    (
      trailer.site ??
      "youtube"
    ).toLowerCase() ===
    "youtube"
  ) {
    return trailer.id;
  }

  return youtubeIdFrom(
    trailer.id,
  );
}

function mapAniSlim(
  media: AniMedia,
): SlimAnime {
  return {
    id: String(media.id),

    anilistId: media.id,

    malId:
      media.idMal ??
      undefined,

    titles: {
      romaji:
        media.title?.romaji ??
        "",
      english:
        media.title?.english ??
        "",
      native:
        media.title?.native ??
        "",
    },

    cover:
      media.coverImage
        ?.extraLarge ||
      media.coverImage
        ?.large ||
      "",

    banner:
      media.bannerImage ||
      "",

    synopsis: stripHtml(
      media.description,
    ),

    score:
      media.averageScore ??
      null,

    popularity:
      media.popularity ??
      null,

    genres:
      media.genres ?? [],

    format:
      media.format ?? "",

    status:
      media.status ?? "",

    episodesCount:
      media.episodes ?? null,

    season:
      media.season ?? null,

    year:
      media.seasonYear ?? null,

    countryOfOrigin:
      normalizeCountryOfOrigin(
        media.countryOfOrigin,
      ),

    trailerId:
      trailerFromAni(
        media,
      ),

    color:
      media.coverImage
        ?.color ??
      undefined,

    source: "anilist",
  };
}

type JikanAnime = {
  mal_id: number;

  title?: string;

  title_english?:
    | string
    | null;

  title_japanese?:
    | string
    | null;

  synopsis?:
    | string
    | null;

  score?:
    | number
    | null;

  members?:
    | number
    | null;

  episodes?:
    | number
    | null;

  status?:
    | string
    | null;

  type?:
    | string
    | null;

  year?:
    | number
    | null;

  season?:
    | string
    | null;

  genres?: {
    name: string;
  }[];

  images?: {
    jpg?: {
      large_image_url?: string;
      image_url?: string;
    };
  };

  trailer?: {
    youtube_id?:
      | string
      | null;

    images?: {
      maximum_image_url?: string;
    };
  };

  studios?: {
    name: string;
  }[];

  duration?:
    | string
    | null;
};

function jikanStatus(
  status?: string | null,
): string {
  const value =
    (status ?? "").toLowerCase();

  if (
    value.includes("air")
  ) {
    return "RELEASING";
  }

  if (
    value.includes(
      "finish",
    ) ||
    value.includes(
      "complete",
    )
  ) {
    return "FINISHED";
  }

  if (
    value.includes(
      "not yet",
    ) ||
    value.includes(
      "upcoming",
    )
  ) {
    return "NOT_YET_RELEASED";
  }

  if (
    value.includes(
      "hiatus",
    )
  ) {
    return "HIATUS";
  }

  return (
    status
      ?.toUpperCase()
      .replace(
        /\s+/g,
        "_",
      ) ?? ""
  );
}

function jikanFormat(
  type?: string | null,
): string {
  const value =
    (
      type ?? ""
    ).toUpperCase();

  if (value === "TV") {
    return "TV";
  }

  if (
    value === "MOVIE"
  ) {
    return "MOVIE";
  }

  if (value === "OVA") {
    return "OVA";
  }

  if (value === "ONA") {
    return "ONA";
  }

  if (
    value === "SPECIAL"
  ) {
    return "SPECIAL";
  }

  if (
    value === "MUSIC"
  ) {
    return "MUSIC";
  }

  return value;
}

function mapJikanSlim(
  anime: JikanAnime,
): SlimAnime {
  return {
    id: `mal-${anime.mal_id}`,

    malId:
      anime.mal_id,

    titles: {
      romaji:
        anime.title ?? "",
      english:
        anime.title_english ??
        "",
      native:
        anime.title_japanese ??
        "",
    },

    cover:
      anime.images?.jpg
        ?.large_image_url ||
      anime.images?.jpg
        ?.image_url ||
      "",

    banner:
      anime.trailer?.images
        ?.maximum_image_url ||
      "",

    synopsis: stripHtml(
      anime.synopsis,
    ),

    score:
      anime.score != null
        ? Math.round(
            anime.score * 10,
          )
        : null,

    popularity:
      anime.members ?? null,

    genres:
      (
        anime.genres ?? []
      ).map(
        (genre) =>
          genre.name,
      ),

    format:
      jikanFormat(
        anime.type,
      ),

    status:
      jikanStatus(
        anime.status,
      ),

    episodesCount:
      anime.episodes ??
      null,

    season:
      anime.season
        ? anime.season.toUpperCase()
        : null,

    year:
      anime.year ?? null,

    trailerId:
      anime.trailer
        ?.youtube_id ??
      null,

    source: "jikan",
  };
}

export async function fetchCachedAnimeEpisodesWithDeps(
  malId: number,
  upstreamFetcher: () => Promise<Season[]>,
  options?: {
    animeId?: string;
    redis?: RedisEvalClient | null;
  },
): Promise<Season[]> {
  const cleanMalId = Number.isFinite(malId) && malId > 0 ? Math.floor(malId) : 0;
  if (cleanMalId <= 0) {
    return [];
  }

  const cacheKey = `jikan-episodes:v2:${cleanMalId}`;
  const cleanAnimeId = options?.animeId?.trim();
  const fenceAliasIds = Array.from(
    new Set([`mal-${cleanMalId}`, ...(cleanAnimeId ? [cleanAnimeId] : [])]),
  );
  trackAnimeRamKey(animeEpisodesRamKeys, fenceAliasIds, cacheKey);

  const flightState = { fenced: false };

  return withCache<Season[]>(
    cacheKey,
    async (ctx) => {
      const redisRead = await getRedisAnimeJikanEpisodesWithFence(
        cleanMalId,
        fenceAliasIds,
        options?.redis,
      );

      if (redisRead.status === "hit" && redisRead.seasons) {
        if (ctx && !ctx.isCurrentFlight()) {
          flightState.fenced = true;
          domainCaches.get("episodes")?.delete(cacheKey);
        }
        return redisRead.seasons;
      }

      const activeFence: RedisScopedFence | null | undefined =
        redisRead.status === "miss"
          ? redisRead.fence
          : redisRead.status === "failed"
            ? null
            : undefined;

      const seasons = await upstreamFetcher();
      if (!Array.isArray(seasons) || seasons.length === 0) {
        return [];
      }

      if (ctx && !ctx.isCurrentFlight()) {
        flightState.fenced = true;
        domainCaches.get("episodes")?.delete(cacheKey);
        return seasons;
      }

      const writeStatus = await setRedisAnimeJikanEpisodes(
        cleanMalId,
        seasons,
        activeFence,
        options?.redis,
      );
      if (writeStatus === "fenced" || (ctx && !ctx.isCurrentFlight())) {
        flightState.fenced = true;
        domainCaches.get("episodes")?.delete(cacheKey);
      }

      return seasons;
    },
    {
      shouldCache: (result) =>
        !flightState.fenced && result.length > 0,
      fallback: () => [],
    },
  );
}

async function fetchJikanEpisodesUpstream(
  malId: number,
): Promise<Season[]> {
  const episodes: Episode[] = [];

  let page = 1;
  let hasNext = true;
  let hadError = false;

  // Limita a até 2 páginas para não bloquear a resposta em animes longos
  while (
    hasNext &&
    page <= 2
  ) {
    type EpisodePage = {
      pagination?: {
        has_next_page?: boolean;
      };

      data?: {
        mal_id: number;
        title?: string;
        title_japanese?: string;
        aired?: string;
        filler?: boolean;
        recap?: boolean;
      }[];
    };

    try {
      const json =
        await jikanFetch<EpisodePage>(
          `/anime/${malId}/episodes?page=${page}`,
        );

      for (
        const episode of
          json.data ?? []
      ) {
        episodes.push({
          id: `mal-ep-${malId}-${episode.mal_id}`,

          number:
            episode.mal_id,

          title:
            episode.title ||
            episode.title_japanese ||
            `Episódio ${episode.mal_id}`,

          aired:
            episode.aired ??
            undefined,
        });
      }

      hasNext = Boolean(
        json.pagination
          ?.has_next_page,
      );

      page += 1;
    } catch {
      hadError = true;
      break;
    }
  }

  if (!episodes.length) {
    if (hadError) {
      throw new Error(
        `Jikan episodes indisponível para malId ${malId}`,
      );
    }
    return [];
  }

  return [
    {
      id: `mal-s1-${malId}`,

      number: 1,

      title:
        "Temporada 1",

      episodes,
    },
  ];
}

async function jikanEpisodes(
  malId: number,
  animeId?: string,
): Promise<Season[]> {
  return fetchCachedAnimeEpisodesWithDeps(
    malId,
    () => fetchJikanEpisodesUpstream(malId),
    { animeId },
  );
}

function isGenericAnimeEpisodeTitle(title: string | undefined, episodeNumber: number): boolean {
  const clean = title?.trim() ?? "";
  return !clean || clean === `Episódio ${episodeNumber}`;
}

function mergeEpisodeTitlesIntoAnime(
  target: Anime,
  titleMap: Map<number, { title: string; aired?: string }>,
): Anime | null {
  if (
    (target.streamingEpisodes && target.streamingEpisodes.length > 0) ||
    !target.seasons?.[0]?.episodes?.length
  ) {
    return null;
  }

  let changed = false;
  const updatedEpisodes = target.seasons[0].episodes.map((ep) => {
    const jikan = titleMap.get(ep.number);
    if (!jikan) return ep;

    const shouldUpdateTitle = isGenericAnimeEpisodeTitle(ep.title, ep.number);
    const nextTitle = shouldUpdateTitle ? jikan.title : ep.title;
    const nextAired = ep.aired ?? jikan.aired;

    if (nextTitle !== ep.title || nextAired !== ep.aired) {
      changed = true;
      return {
        ...ep,
        title: nextTitle,
        ...(nextAired !== undefined ? { aired: nextAired } : {}),
      };
    }

    return ep;
  });

  if (!changed) {
    return null;
  }

  return {
    ...target,
    seasons: [
      {
        ...target.seasons[0],
        episodes: updatedEpisodes,
      },
      ...target.seasons.slice(1),
    ],
  };
}

function mergeCreditsIntoAnime(
  target: Anime,
  credits: AnimeCreditsResult,
): Anime | null {
  // Limitação conhecida e intencional:
  // `Anime` e `AnimeCreditsResult` não registram a origem (AniList/Kitsu/Jikan/DB admin)
  // e cada provedor usa IDs numéricos incompatíveis e formatos distintos (ex.: Jikan omite
  // `name.native`, Kitsu filtra `voiceActors` por idioma e `studios` pode vir de edição manual
  // no overlay do PostgreSQL). Como não há critério verificável e seguro para ranquear qualidade
  // entre conjuntos não vazios sem risco de degradar dados completos ou sobrescrever curadoria,
  // arrays já preenchidos são preservados e apenas categorias vazias são completadas.
  const hasChar = (target.characters?.length ?? 0) > 0;
  const hasStf = (target.staff?.length ?? 0) > 0;
  const hasStd = (target.studios?.length ?? 0) > 0;

  const updateChar = !hasChar && credits.characters.length > 0;
  const updateStf = !hasStf && credits.staff.length > 0;
  const updateStd = !hasStd && credits.studios.length > 0;

  if (!updateChar && !updateStf && !updateStd) {
    return null;
  }

  return {
    ...target,
    characters: updateChar ? credits.characters : target.characters,
    staff: updateStf ? credits.staff : target.staff,
    studios: updateStd ? credits.studios : target.studios,
  };
}

function collectDetailAliasIds(
  primaryId: string,
  refs: {
    serverCatalogId?: string | null;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    resolvedFromAliasId?: string | null;
    resolvedAliasIds?: string[] | null;
    extraIds?: Array<string | number | null | undefined>;
  },
): string[] {
  const cleanPrimary = primaryId.trim();
  const seen = new Set<string>([cleanPrimary]);
  const aliases: string[] = [];

  const pushAlias = (candidate?: string | number | null) => {
    if (candidate === null || candidate === undefined) return;
    const clean = String(candidate).trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    aliases.push(clean);
  };

  const aniMatch = /^anilist-(\d+)$/.exec(cleanPrimary);
  if (aniMatch) {
    pushAlias(aniMatch[1]);
  }
  pushAlias(refs.serverCatalogId);
  pushAlias(refs.resolvedFromAliasId);
  if (Array.isArray(refs.resolvedAliasIds)) {
    for (const a of refs.resolvedAliasIds) pushAlias(a);
  }
  if (Array.isArray(refs.extraIds)) {
    for (const a of refs.extraIds) pushAlias(a);
  }
  if (typeof refs.anilistId === "number" && refs.anilistId > 0) {
    const aniNum = Math.floor(refs.anilistId);
    pushAlias(String(aniNum));
    pushAlias(`anilist-${aniNum}`);
  } else if (/^\d+$/.test(cleanPrimary)) {
    pushAlias(`anilist-${cleanPrimary}`);
  }
  if (typeof refs.malId === "number" && refs.malId > 0) {
    pushAlias(`mal-${Math.floor(refs.malId)}`);
  }
  if (typeof refs.kitsuId === "number" && refs.kitsuId > 0) {
    pushAlias(`kitsu-${Math.floor(refs.kitsuId)}`);
  }

  return aliases;
}

function syncLocalDetailCacheAliases(primaryId: string, detail: Anime): void {
  const cleanPrimary = primaryId.trim();
  if (!cleanPrimary) return;
  toCache(`detail:v7:${cleanPrimary}`, detail);

  const detailCache = domainCaches.get("detail");
  if (!detailCache) return;

  const aliases = collectDetailAliasIds(cleanPrimary, {
    serverCatalogId: detail.serverCatalogId,
    anilistId: detail.anilistId,
    malId: detail.malId,
    kitsuId: detail.kitsuId,
    resolvedFromAliasId: detail.resolvedFromAliasId,
    resolvedAliasIds: detail.resolvedAliasIds,
  });

  for (const aliasId of aliases) {
    const aliasKey = `detail:v7:${aliasId}`;
    if (detailCache.has(aliasKey)) {
      toCache(aliasKey, detail);
    }
  }
}

function evictLocalDetailCacheAliases(primaryId: string, detail?: Anime | null): void {
  const detailCache = domainCaches.get("detail");
  if (!detailCache) return;

  const cleanPrimary = primaryId.trim();
  if (cleanPrimary) {
    detailCache.delete(`detail:v7:${cleanPrimary}`);
  }

  if (detail) {
    const aliases = collectDetailAliasIds(cleanPrimary, {
      serverCatalogId: detail.serverCatalogId,
      anilistId: detail.anilistId,
      malId: detail.malId,
      kitsuId: detail.kitsuId,
      resolvedFromAliasId: detail.resolvedFromAliasId,
      resolvedAliasIds: detail.resolvedAliasIds,
    });
    for (const aliasId of aliases) {
      detailCache.delete(`detail:v7:${aliasId}`);
    }
  }
}

export const fetchAnimeEpisodes = createServerFn({
  method: "GET",
})
  .validator(
    z.object({
      malId: z.number(),
      animeId: z.string().optional(),
    }),
  )
  .handler(async ({ data }) =>
    traceServerFn("fetchAnimeEpisodes", async () => {
      const { malId, animeId } = data;
      if (!malId || !Number.isFinite(malId)) {
        return [];
      }

      try {
        const seasons = await jikanEpisodes(malId, animeId);
        const cleanAnimeId = animeId?.trim();
        if (cleanAnimeId && seasons.length > 0 && seasons[0]?.episodes?.length) {
          const titleMap = new Map<number, { title: string; aired?: string }>();
          for (const ep of seasons[0].episodes) {
            const cleanTitle = ep.title?.trim();
            if (cleanTitle && cleanTitle !== `Episódio ${ep.number}`) {
              titleMap.set(ep.number, { title: cleanTitle, aired: ep.aired });
            }
          }

          if (titleMap.size > 0) {
            const detailKey = `detail:v7:${cleanAnimeId}`;
            const localCached = fromCache<Anime>(detailKey);

            const redisRes = await updateRedisAnimeDetailAtomic(
              cleanAnimeId,
              (current) => mergeEpisodeTitlesIntoAnime(current, titleMap),
            );

            if (redisRes.status === "fenced") {
              evictLocalDetailCacheAliases(cleanAnimeId, localCached);
            } else if (redisRes.status === "updated" || redisRes.status === "unchanged") {
              const refDetail = redisRes.detail ?? localCached;
              if (refDetail) {
                syncLocalDetailCacheAliases(cleanAnimeId, refDetail);
              }

              const aliasIds = collectDetailAliasIds(cleanAnimeId, {
                serverCatalogId: refDetail?.serverCatalogId,
                anilistId: refDetail?.anilistId,
                malId: refDetail?.malId ?? malId,
                kitsuId: refDetail?.kitsuId,
              });

              if (aliasIds.length > 0) {
                await Promise.all(
                  aliasIds.map(async (aliasId) => {
                    const aliasRes = await updateRedisAnimeDetailAtomic(
                      aliasId,
                      (current) => mergeEpisodeTitlesIntoAnime(current, titleMap),
                    );
                    if (aliasRes.status === "fenced") {
                      domainCaches.get("detail")?.delete(`detail:v7:${aliasId}`);
                    } else if (
                      aliasRes.detail &&
                      (aliasRes.status === "updated" || aliasRes.status === "unchanged")
                    ) {
                      syncLocalDetailCacheAliases(aliasId, aliasRes.detail);
                    }
                  }),
                );
              }
            } else if (localCached) {
              const mergedLocal = mergeEpisodeTitlesIntoAnime(localCached, titleMap);
              if (mergedLocal) {
                toCache(detailKey, mergedLocal);
              }
            }
          }
        }
        return seasons;
      } catch {
        return [];
      }
    }),
  );

type JikanPictureItem = {
  jpg?: {
    image_url?: string | null;
    small_image_url?: string | null;
    large_image_url?: string | null;
  } | null;
  webp?: {
    image_url?: string | null;
    small_image_url?: string | null;
    large_image_url?: string | null;
  } | null;
};

/**
 * Consulta a galeria de fotos e artes promocionais oficiais do anime no MyAnimeList via Jikan API.
 * Retorna as URLs em alta resolução (large_image_url), com cache em memória e tratamento de erros.
 */
export async function fetchJikanPictures(malId: number): Promise<string[]> {
  if (!malId || !Number.isFinite(malId)) {
    return [];
  }

  const cacheKey = `jikan-pictures:v1:${malId}`;

  return withCache<string[]>(
    cacheKey,
    async () => {
      const json = await jikanFetch<{ data: JikanPictureItem[] }>(
        `/anime/${malId}/pictures`,
      );

      const urls: string[] = [];
      const seen = new Set<string>();

      for (const item of json.data ?? []) {
        // Prioriza a imagem em maior resolução disponível
        const best =
          item.jpg?.large_image_url ||
          item.webp?.large_image_url ||
          item.jpg?.image_url ||
          item.webp?.image_url;

        if (best && typeof best === "string" && best.trim().length > 0) {
          const clean = best.trim();
          const normKey = clean.replace(/^https?:\/\//i, "").split("?")[0].toLowerCase();
          if (!seen.has(normKey)) {
            seen.add(normKey);
            urls.push(clean);
          }
        }
      }

      return urls;
    },
    {
      shouldCache: (urls, staleUrls) =>
        urls.length > 0 ||
        !staleUrls ||
        staleUrls.length === 0,
      fallback: (error) => {
        console.warn(`[Hikari] Jikan pictures indisponível para malId ${malId}:`, error);
        return [];
      },
      cacheFallback: true,
    },
  );
}

export const fetchAnimePictures = createServerFn({
  method: "GET",
})
  .validator(
    z.object({
      malId: z.number(),
    }),
  )
  .handler(async ({ data }) => {
    return fetchJikanPictures(data.malId);
  });

function streamingFromAni(
  media: AniMedia,
): StreamingLink[] {
  return (
    media.streamingEpisodes ??
    []
  )
    .filter(
      (episode) =>
        Boolean(
          episode.url,
        ),
    )
    .map(
      (episode) => ({
        title:
          episode.title ??
          "Episódio",

        thumbnail:
          episode.thumbnail ??
          "",

        url:
          episode.url ?? "",

        site:
          episode.site ?? "",
      }),
    );
}

function extractAniStudios(
  studios: AniMedia["studios"],
): string[] {
  const uniqueNames = (names: (string | null | undefined)[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of names) {
      const clean = raw?.trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(clean);
      }
    }
    return out;
  };

  const edges = studios?.edges ?? [];
  const mainFromEdges = uniqueNames(
    edges
      .filter((edge) => edge?.isMain)
      .map((edge) => edge?.node?.name),
  );
  if (mainFromEdges.length > 0) {
    return mainFromEdges;
  }

  const animFromEdges = uniqueNames(
    edges
      .filter((edge) => edge?.node?.isAnimationStudio)
      .map((edge) => edge?.node?.name),
  );
  if (animFromEdges.length > 0) {
    return animFromEdges;
  }

  return uniqueNames((studios?.nodes ?? []).map((s) => s?.name));
}

function extractAniCharacters(
  characters: AniMedia["characters"],
): AnimeCharacter[] {
  const seenCharIds = new Set<string>();
  const out: AnimeCharacter[] = [];

  for (const edge of characters?.edges ?? []) {
    const fullName = (
      edge?.node?.name?.full ||
      edge?.node?.name?.native ||
      ""
    ).trim();
    if (!fullName) continue;

    const id = edge?.node?.id ?? 0;
    const dedupKey = id > 0 ? `id:${id}` : `name:${fullName.toLowerCase()}`;
    if (seenCharIds.has(dedupKey)) continue;
    seenCharIds.add(dedupKey);

    const seenVaIds = new Set<string>();
    const voiceActors = (edge?.voiceActors ?? [])
      .map((va) => {
        const vaFull = (va?.name?.full || va?.name?.native || "").trim();
        if (!vaFull) return null;
        const lang = (va?.languageV2 ?? "Japanese").trim() || "Japanese";
        const vaKey = `${va.id || vaFull.toLowerCase()}:${lang.toLowerCase()}`;
        if (seenVaIds.has(vaKey)) return null;
        seenVaIds.add(vaKey);
        return {
          id: va.id ?? 0,
          name: {
            full: vaFull,
            native: va?.name?.native?.trim() || undefined,
          },
          image: va?.image?.large || va?.image?.medium || undefined,
          language: lang,
        };
      })
      .filter((va): va is NonNullable<typeof va> => va !== null);

    out.push({
      id,
      name: {
        full: fullName,
        native: edge?.node?.name?.native?.trim() || undefined,
      },
      image: edge?.node?.image?.large || edge?.node?.image?.medium || undefined,
      role: (edge?.role ?? "SUPPORTING").toUpperCase() === "MAIN" ? "MAIN" : "SUPPORTING",
      voiceActors,
    });
  }

  return out;
}

function extractAniStaff(
  staff: AniMedia["staff"],
): AnimeStaff[] {
  const seen = new Set<string>();
  const out: AnimeStaff[] = [];

  for (const edge of staff?.edges ?? []) {
    const name = (
      edge?.node?.name?.full ||
      edge?.node?.name?.native ||
      ""
    ).trim();
    if (!name) continue;

    const role = (edge?.role ?? "").trim() || "Equipe técnica";
    const id = edge?.node?.id ?? 0;
    const key = `${id || name.toLowerCase()}::${role.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      id,
      name,
      role,
      image: edge?.node?.image?.large || edge?.node?.image?.medium || undefined,
    });
  }

  return out;
}

function normalizePersonName(raw?: string | null): string {
  const clean = (raw ?? "").trim();
  if (!clean) return "";
  // Jikan/MAL frequentemente formata nomes como "Sobrenome, Nome"
  const parts = clean.split(",");
  if (parts.length === 2) {
    const last = parts[0].trim();
    const first = parts[1].trim();
    if (first && last) {
      return `${first} ${last}`;
    }
  }
  return clean;
}

function cleanExternalPersonImage(url?: string | null): string | undefined {
  const clean = (url ?? "").trim();
  if (!clean) return undefined;
  if (clean.includes("questionmark_") || clean.endsWith("/na.gif")) {
    return undefined;
  }
  return clean;
}

export type AnimeCreditsResult = {
  studios: string[];
  characters: AnimeCharacter[];
  staff: AnimeStaff[];
  anilistId?: number;
  malId?: number;
  kitsuId?: number;
};

async function fetchAniCreditsById(
  anilistId: number,
): Promise<AnimeCreditsResult | null> {
  if (!Number.isFinite(anilistId) || anilistId <= 0) {
    return null;
  }
  try {
    const res = await anilistGraphQL<{ Media: AniMedia | null }>(
      `
      query MediaCreditsById($id: Int) {
        Media(id: $id, type: ANIME) {
          id
          idMal
          ${ANI_CREDITS_FIELDS}
        }
      }
      `,
      { id: anilistId },
    );
    if (!res.Media) return null;
    return {
      anilistId: res.Media.id,
      malId: res.Media.idMal ?? undefined,
      studios: extractAniStudios(res.Media.studios),
      characters: extractAniCharacters(res.Media.characters),
      staff: extractAniStaff(res.Media.staff),
    };
  } catch {
    return null;
  }
}

async function fetchAniCreditsByMalId(
  malId: number,
): Promise<AnimeCreditsResult | null> {
  if (!Number.isFinite(malId) || malId <= 0) {
    return null;
  }
  try {
    const res = await anilistGraphQL<{ Media: AniMedia | null }>(
      `
      query MediaCreditsByMalId($malId: Int) {
        Media(idMal: $malId, type: ANIME) {
          id
          idMal
          ${ANI_CREDITS_FIELDS}
        }
      }
      `,
      { malId },
    );
    if (!res.Media) return null;
    return {
      anilistId: res.Media.id,
      malId: res.Media.idMal ?? malId,
      studios: extractAniStudios(res.Media.studios),
      characters: extractAniCharacters(res.Media.characters),
      staff: extractAniStaff(res.Media.staff),
    };
  } catch {
    return null;
  }
}

function scoreTitleCandidate(
  candidateTitles: (string | null | undefined)[],
  targetTitles: string[],
  candidateYear?: number | null,
  targetYear?: number | null,
  candidateFormat?: string | null,
  targetFormat?: string | null,
): number {
  const normTargets = targetTitles
    .map((t) => normalizeSearchText(t))
    .filter((t) => t.length >= 2);
  const normCandidates = candidateTitles
    .filter((t): t is string => Boolean(t && t.trim()))
    .map((t) => normalizeSearchText(t))
    .filter((t) => t.length >= 2);

  if (normTargets.length === 0 || normCandidates.length === 0) {
    return 0;
  }

  let best = 0;
  for (const target of normTargets) {
    const compactTarget = target.replace(/\s/g, "");
    for (const cand of normCandidates) {
      const compactCand = cand.replace(/\s/g, "");
      if (cand === target || compactCand === compactTarget) {
        best = Math.max(best, 1000);
      } else if (
        cand.startsWith(`${target} `) ||
        target.startsWith(`${cand} `)
      ) {
        // Prefixo de título (ex.: subtítulo), pontuação menor para nunca ganhar do título exato
        const lenDiff = Math.abs(cand.length - target.length);
        best = Math.max(best, Math.max(700, 860 - lenDiff * 4));
      }
    }
  }

  if (best < 750) {
    return 0;
  }

  if (targetYear && candidateYear) {
    if (targetYear === candidateYear) {
      best += 60;
    } else if (Math.abs(targetYear - candidateYear) <= 1) {
      best += 25;
    } else {
      best -= 40;
    }
  }

  if (targetFormat && candidateFormat) {
    if (targetFormat.toUpperCase() === candidateFormat.toUpperCase()) {
      best += 30;
    } else {
      best -= 20;
    }
  }

  return best;
}

async function fetchAniCreditsByTitle(
  titles: string[],
  year?: number | null,
  format?: string | null,
): Promise<AnimeCreditsResult | null> {
  const cleanTitles = titles
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  if (cleanTitles.length === 0) {
    return null;
  }

  try {
    const res = await anilistGraphQL<{
      Page?: {
        media?: AniMedia[] | null;
      } | null;
    }>(
      `
      query SearchCreditsByTitle($search: String) {
        Page(page: 1, perPage: 8) {
          media(
            type: ANIME,
            search: $search,
            sort: [SEARCH_MATCH, POPULARITY_DESC]
          ) {
            id
            idMal
            format
            seasonYear
            title {
              romaji
              english
              native
            }
            synonyms
            ${ANI_CREDITS_FIELDS}
          }
        }
      }
      `,
      { search: cleanTitles[0] },
    );

    const candidates = res.Page?.media ?? [];
    let bestMedia: AniMedia | null = null;
    let bestScore = 0;

    for (const media of candidates) {
      if (!media?.id) continue;
      const score = scoreTitleCandidate(
        [
          media.title?.romaji,
          media.title?.english,
          media.title?.native,
          ...(media.synonyms ?? []),
        ],
        cleanTitles,
        media.seasonYear,
        year,
        media.format,
        format,
      );
      if (score > bestScore) {
        bestScore = score;
        bestMedia = media;
      }
    }

    if (!bestMedia || bestScore < 750) {
      return null;
    }

    return {
      anilistId: bestMedia.id,
      malId: bestMedia.idMal ?? undefined,
      studios: extractAniStudios(bestMedia.studios),
      characters: extractAniCharacters(bestMedia.characters),
      staff: extractAniStaff(bestMedia.staff),
    };
  } catch {
    return null;
  }
}

async function fetchKitsuMappings(
  kitsuId: number,
): Promise<{ anilistId?: number; malId?: number }> {
  if (!Number.isFinite(kitsuId) || kitsuId <= 0) {
    return {};
  }

  const cacheKey = `kitsu-map:v1:${kitsuId}`;

  return withCache<{ anilistId?: number; malId?: number }>(
    cacheKey,
    async () => {
      const json = await kitsuFetch<{
        data?: {
          attributes?: {
            externalSite?: string | null;
            externalId?: string | null;
          };
        }[];
      }>(`/anime/${kitsuId}/mappings`);

      let anilistId: number | undefined;
      let malId: number | undefined;

      for (const item of json.data ?? []) {
        const site = (item.attributes?.externalSite ?? "").toLowerCase();
        const rawId = String(item.attributes?.externalId ?? "").trim();
        const match = rawId.match(/(\d+)$/);
        const numId = match ? Number(match[1]) : NaN;
        if (!Number.isFinite(numId) || numId <= 0) continue;

        if (site === "anilist/anime" || site === "anilist") {
          anilistId = anilistId ?? numId;
        } else if (site === "myanimelist/anime") {
          malId = malId ?? numId;
        }
      }

      return { anilistId, malId };
    },
    {
      shouldCache: (mapped) =>
        Boolean(mapped.anilistId || mapped.malId),
      fallback: () => ({}),
    },
  );
}

async function fetchKitsuIdByExternal(
  externalSite: "anilist/anime" | "myanimelist/anime",
  externalId: number,
): Promise<number | undefined> {
  if (!Number.isFinite(externalId) || externalId <= 0) {
    return undefined;
  }
  const cacheKey = `kitsu-rev:v1:${externalSite}:${externalId}`;

  return withCache<number | undefined>(
    cacheKey,
    async () => {
      const json = await kitsuFetch<{
        data?: {
          relationships?: {
            item?: {
              data?: { type?: string; id?: string } | null;
            };
          };
        }[];
      }>(
        `/mappings?filter[externalSite]=${encodeURIComponent(externalSite)}&filter[externalId]=${externalId}&include=item`,
      );
      const ref = json.data?.find(
        (entry) => entry.relationships?.item?.data?.type === "anime",
      )?.relationships?.item?.data;
      const kitsuId = ref?.id ? Number(ref.id) : NaN;
      if (Number.isFinite(kitsuId) && kitsuId > 0) {
        return kitsuId;
      }
      return undefined;
    },
    {
      shouldCache: (id): id is number =>
        typeof id === "number" &&
        Number.isFinite(id) &&
        id > 0,
      fallback: () => undefined,
    },
  );
}

async function fetchKitsuIdByTitle(
  titles: string[],
  year?: number | null,
  format?: string | null,
): Promise<number | undefined> {
  const cleanTitles = titles
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  if (cleanTitles.length === 0) {
    return undefined;
  }

  try {
    const json = await kitsuFetch<{ data?: KitsuAnimeItem[] }>(
      `/anime?filter[text]=${encodeURIComponent(cleanTitles[0])}&page[limit]=8`,
    );
    let bestId: number | undefined;
    let bestScore = 0;

    for (const item of json.data ?? []) {
      const slim = mapKitsuSlim(item);
      const score = scoreTitleCandidate(
        [
          slim.titles.romaji,
          slim.titles.english,
          slim.titles.native,
          item.attributes?.canonicalTitle,
        ],
        cleanTitles,
        slim.year,
        year,
        slim.format,
        format,
      );
      if (score > bestScore && slim.kitsuId) {
        bestScore = score;
        bestId = slim.kitsuId;
      }
    }

    return bestScore >= 750 ? bestId : undefined;
  } catch {
    return undefined;
  }
}

async function fetchKitsuEpisodesByKitsuId(
  kitsuId: number,
  expectedCount?: number | null,
): Promise<Episode[]> {
  if (!Number.isFinite(kitsuId) || kitsuId <= 0) {
    return [];
  }

  const cacheKey = `kitsu-episodes:v1:${kitsuId}:${expectedCount ?? 0}`;

  return withCache<Episode[]>(
    cacheKey,
    async () => {
      type KitsuEpisodePage = {
        meta?: { count?: number };
        data?: {
          id: string;
          attributes?: {
            number?: number;
            canonicalTitle?: string;
            titles?: { en_jp?: string; en_us?: string; ja_jp?: string };
            synopsis?: string;
            thumbnail?: { original?: string };
            airdate?: string;
            length?: number;
          };
        }[];
      };

      const pageLimit = 20;
      const firstPage = await kitsuFetch<KitsuEpisodePage>(
        `/anime/${kitsuId}/episodes?page[limit]=${pageLimit}&page[offset]=0&sort=number`,
      );

      const firstItems = firstPage.data ?? [];
      if (firstItems.length === 0) {
        return [];
      }

      const totalCount =
        typeof firstPage.meta?.count === "number" && firstPage.meta.count > 0
          ? firstPage.meta.count
          : (expectedCount ?? firstItems.length);
      const maxPages = Math.min(5, Math.ceil(totalCount / pageLimit));

      let allItems = [...firstItems];
      if (maxPages > 1) {
        const extraOffsets = Array.from(
          { length: maxPages - 1 },
          (_, i) => (i + 1) * pageLimit,
        );
        const extraResults = await Promise.allSettled(
          extraOffsets.map((offset) =>
            kitsuFetch<KitsuEpisodePage>(
              `/anime/${kitsuId}/episodes?page[limit]=${pageLimit}&page[offset]=${offset}&sort=number`,
            ),
          ),
        );
        for (const res of extraResults) {
          if (res.status === "fulfilled" && Array.isArray(res.value.data)) {
            allItems = allItems.concat(res.value.data);
          }
        }
      }

      const byNumber = new Map<number, Episode>();
      allItems.forEach((ep, idx) => {
        const epNum = ep.attributes?.number ?? idx + 1;
        if (!Number.isFinite(epNum) || epNum <= 0 || byNumber.has(epNum)) {
          return;
        }
        const rawTitle =
          ep.attributes?.canonicalTitle?.trim() ||
          ep.attributes?.titles?.en_us?.trim() ||
          ep.attributes?.titles?.en_jp?.trim();
        byNumber.set(epNum, {
          id: `kitsu-ep-${kitsuId}-${epNum}`,
          number: epNum,
          title: rawTitle || `Episódio ${epNum}`,
          thumbnail: ep.attributes?.thumbnail?.original?.trim() || undefined,
          duration: ep.attributes?.length ? `${ep.attributes.length} min` : undefined,
          synopsis: ep.attributes?.synopsis?.trim() || undefined,
          aired: ep.attributes?.airdate || undefined,
        });
      });

      return Array.from(byNumber.values()).sort((a, b) => a.number - b.number);
    },
    {
      shouldCache: (eps) => eps.length > 0,
      fallback: () => [],
    },
  );
}

function extractStreamEpisodeNumber(title?: string | null): number | null {
  if (!title) return null;
  const match =
    title.match(/(?:Episode|Episódio|Ep\.?)\s*(\d+)\b/i) ??
    title.match(/^(\d+)\s*[-–—:.]/);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function hasValidSeasonStreamingEpisodes(media: AniMedia): boolean {
  const streams = media.streamingEpisodes ?? [];
  if (streams.length === 0) {
    return false;
  }

  const hasSeriesPrequel = (media.relations?.edges ?? []).some(
    (edge) =>
      edge?.relationType === "PREQUEL" &&
      edge?.node?.type === "ANIME" &&
      edge?.node?.format !== "MUSIC" &&
      edge?.node?.format !== "SPECIAL" &&
      edge?.node?.format !== "CM" &&
      edge?.node?.format !== "PV",
  );
  if (hasSeriesPrequel) {
    return false;
  }

  if (
    typeof media.episodes === "number" &&
    media.episodes > 0 &&
    streams.length > media.episodes
  ) {
    return false;
  }

  const parsedNums = streams
    .map((ep) => extractStreamEpisodeNumber(ep.title))
    .filter((n): n is number => n !== null);

  if (parsedNums.length >= 2) {
    const first = parsedNums[0];
    const last = parsedNums[parsedNums.length - 1];
    if (first > 1 || last < first) {
      return false;
    }
  } else if (parsedNums.length === 1 && parsedNums[0] > 1) {
    return false;
  }

  return true;
}

async function fetchKitsuEpisodesForAniMedia(
  media: AniMedia,
): Promise<Episode[]> {
  try {
    let kitsuId = media.idMal
      ? await fetchKitsuIdByExternal("myanimelist/anime", media.idMal)
      : undefined;

    if (!kitsuId) {
      kitsuId = await fetchKitsuIdByExternal("anilist/anime", media.id);
    }

    if (!kitsuId) {
      return [];
    }

    return await fetchKitsuEpisodesByKitsuId(kitsuId, media.episodes);
  } catch {
    return [];
  }
}

async function fetchKitsuCreditsDirect(
  kitsuId: number,
): Promise<AnimeCreditsResult | null> {
  if (!Number.isFinite(kitsuId) || kitsuId <= 0) {
    return null;
  }

  type KitsuIncludedEntity = {
    id: string;
    type: string;
    attributes?: {
      name?: string | null;
      canonicalName?: string | null;
      names?: { en?: string | null; ja_jp?: string | null } | null;
      locale?: string | null;
      role?: string | null;
      image?: {
        large?: string | null;
        medium?: string | null;
        original?: string | null;
        small?: string | null;
      } | null;
    };
    relationships?: Record<
      string,
      {
        data?:
          | { id: string; type: string }
          | { id: string; type: string }[]
          | null;
      }
    >;
  };

  type KitsuResourceResponse = {
    data?: KitsuIncludedEntity[];
    included?: KitsuIncludedEntity[];
  };

  const [charsSettled, staffSettled, prodSettled] = await Promise.allSettled([
    kitsuFetch<KitsuResourceResponse>(
      `/anime/${kitsuId}/characters?sort=role&page[limit]=25&include=character,voices.person`,
    ),
    kitsuFetch<KitsuResourceResponse>(
      `/anime/${kitsuId}/staff?page[limit]=25&include=person`,
    ),
    kitsuFetch<KitsuResourceResponse>(
      `/anime/${kitsuId}/productions?page[limit]=20&include=company`,
    ),
  ]);

  const characters: AnimeCharacter[] = [];
  if (charsSettled.status === "fulfilled") {
    const body = charsSettled.value;
    const inc = new Map<string, KitsuIncludedEntity>(
      (body.included ?? []).map((item) => [`${item.type}:${item.id}`, item]),
    );
    const seenChar = new Set<string>();

    for (const mc of body.data ?? []) {
      const charRef = mc.relationships?.character?.data;
      if (!charRef || Array.isArray(charRef)) continue;
      const ch = inc.get(`${charRef.type}:${charRef.id}`);
      const fullName = stripHtml(
        ch?.attributes?.canonicalName ||
          ch?.attributes?.name ||
          ch?.attributes?.names?.en ||
          "",
      ).trim();
      if (!fullName) continue;

      const charId = Number(ch?.id ?? 0);
      const dedupKey = charId > 0 ? `id:${charId}` : `name:${fullName.toLowerCase()}`;
      if (seenChar.has(dedupKey)) continue;
      seenChar.add(dedupKey);

      const voiceRefsRaw = mc.relationships?.voices?.data;
      const voiceRefs = Array.isArray(voiceRefsRaw) ? voiceRefsRaw : [];
      const voiceActors: AnimeCharacter["voiceActors"] = [];
      const seenVa = new Set<string>();

      for (const vr of voiceRefs) {
        const voice = inc.get(`${vr.type}:${vr.id}`);
        const personRef = voice?.relationships?.person?.data;
        if (!personRef || Array.isArray(personRef)) continue;
        const person = inc.get(`${personRef.type}:${personRef.id}`);
        const vaName = stripHtml(
          person?.attributes?.name || person?.attributes?.canonicalName || "",
        ).trim();
        if (!vaName) continue;

        const locale = (voice?.attributes?.locale ?? "").toLowerCase();
        let language = "";
        if (locale === "ja_jp" || locale === "ja") {
          language = "Japanese";
        } else if (locale === "pt_br" || locale === "pt-br") {
          language = "Portuguese (Brazil)";
        } else if (locale === "pt") {
          language = "Portuguese";
        } else {
          continue;
        }

        const vaId = Number(person?.id ?? 0);
        const vaKey = `${vaId || vaName.toLowerCase()}:${language}`;
        if (seenVa.has(vaKey)) continue;
        seenVa.add(vaKey);

        voiceActors.push({
          id: vaId,
          name: { full: vaName },
          image: cleanExternalPersonImage(
            person?.attributes?.image?.large ||
              person?.attributes?.image?.original ||
              person?.attributes?.image?.medium,
          ),
          language,
        });
      }

      const isMain = (mc.attributes?.role ?? "").toLowerCase() === "main";
      characters.push({
        id: charId,
        name: {
          full: fullName,
          native: ch?.attributes?.names?.ja_jp?.trim() || undefined,
        },
        image: cleanExternalPersonImage(
          ch?.attributes?.image?.large ||
            ch?.attributes?.image?.original ||
            ch?.attributes?.image?.medium,
        ),
        role: isMain ? "MAIN" : "SUPPORTING",
        voiceActors,
      });
    }

    characters.sort((a, b) =>
      a.role === b.role ? 0 : a.role === "MAIN" ? -1 : 1,
    );
  }

  const staff: AnimeStaff[] = [];
  if (staffSettled.status === "fulfilled") {
    const body = staffSettled.value;
    const inc = new Map<string, KitsuIncludedEntity>(
      (body.included ?? []).map((item) => [`${item.type}:${item.id}`, item]),
    );
    const seenStaff = new Set<string>();

    for (const st of body.data ?? []) {
      const personRef = st.relationships?.person?.data;
      if (!personRef || Array.isArray(personRef)) continue;
      const person = inc.get(`${personRef.type}:${personRef.id}`);
      const name = stripHtml(
        person?.attributes?.name || person?.attributes?.canonicalName || "",
      ).trim();
      if (!name) continue;

      const role = (st.attributes?.role ?? "").trim() || "Equipe técnica";
      const personId = Number(person?.id ?? 0);
      const key = `${personId || name.toLowerCase()}::${role.toLowerCase()}`;
      if (seenStaff.has(key)) continue;
      seenStaff.add(key);

      staff.push({
        id: personId,
        name,
        role,
        image: cleanExternalPersonImage(
          person?.attributes?.image?.large ||
            person?.attributes?.image?.original ||
            person?.attributes?.image?.medium,
        ),
      });
    }
  }

  const studios: string[] = [];
  if (prodSettled.status === "fulfilled") {
    const body = prodSettled.value;
    const inc = new Map<string, KitsuIncludedEntity>(
      (body.included ?? []).map((item) => [`${item.type}:${item.id}`, item]),
    );
    const studioExplicit: string[] = [];
    const studioHeuristic: string[] = [];
    const studioPattern =
      /\b(animation|studio|studios|bones|madhouse|mappa|ufotable|wit|trigger|sunrise|pierrot|gainax|shaft|cloverworks|a-1 pictures|j\.c\.staff|tms|olm|gonzo|deen|silver link|white fox|lerche|p\.a\. works|kinema citrus|david production|science saru|kyoto animation|production i\.g)\b/i;

    for (const pr of body.data ?? []) {
      const compRef = pr.relationships?.company?.data;
      if (!compRef || Array.isArray(compRef)) continue;
      const comp = inc.get(`${compRef.type}:${compRef.id}`);
      const compName = (comp?.attributes?.name ?? "").trim();
      if (!compName) continue;

      const role = (pr.attributes?.role ?? "").toLowerCase();
      if (role === "studio") {
        studioExplicit.push(compName);
      } else if (studioPattern.test(compName)) {
        studioHeuristic.push(compName);
      }
    }

    const picked = studioExplicit.length > 0 ? studioExplicit : studioHeuristic;
    const seenS = new Set<string>();
    for (const name of picked) {
      const k = name.toLowerCase();
      if (!seenS.has(k)) {
        seenS.add(k);
        studios.push(name);
      }
    }
  }

  if (characters.length === 0 && staff.length === 0 && studios.length === 0) {
    return null;
  }

  return {
    kitsuId,
    studios,
    characters,
    staff,
  };
}

async function fetchJikanCredits(
  malId: number,
): Promise<AnimeCreditsResult | null> {
  if (!Number.isFinite(malId) || malId <= 0) {
    return null;
  }

  type JikanCharItem = {
    character?: {
      mal_id?: number;
      name?: string;
      images?: {
        jpg?: { image_url?: string };
        webp?: { image_url?: string };
      };
    };
    role?: string;
    voice_actors?: {
      person?: {
        mal_id?: number;
        name?: string;
        images?: {
          jpg?: { image_url?: string };
        };
      };
      language?: string;
    }[];
  };

  type JikanStaffItem = {
    person?: {
      mal_id?: number;
      name?: string;
      images?: {
        jpg?: { image_url?: string };
      };
    };
    positions?: string[];
  };

  const [charsRes, staffRes] = await Promise.allSettled([
    jikanFetch<{ data?: JikanCharItem[] }>(`/anime/${malId}/characters`),
    jikanFetch<{ data?: JikanStaffItem[] }>(`/anime/${malId}/staff`),
  ]);

  const characters: AnimeCharacter[] = [];
  if (charsRes.status === "fulfilled") {
    for (const item of (charsRes.value.data ?? []).slice(0, 25)) {
      const fullName = normalizePersonName(item.character?.name);
      if (!fullName) continue;

      const voiceActors = (item.voice_actors ?? [])
        .map((va) => {
          const vaName = normalizePersonName(va.person?.name);
          if (!vaName) return null;
          const rawLang = (va.language ?? "").trim();
          const low = rawLang.toLowerCase();
          const language =
            low.includes("portuguese") || low.includes("brazil")
              ? "Portuguese (Brazil)"
              : rawLang || "Japanese";
          return {
            id: va.person?.mal_id ?? 0,
            name: { full: vaName },
            image: cleanExternalPersonImage(va.person?.images?.jpg?.image_url),
            language,
          };
        })
        .filter((va): va is NonNullable<typeof va> => va !== null);

      characters.push({
        id: item.character?.mal_id ?? 0,
        name: { full: fullName },
        image: cleanExternalPersonImage(
          item.character?.images?.jpg?.image_url ||
            item.character?.images?.webp?.image_url,
        ),
        role: (item.role ?? "").toUpperCase() === "MAIN" ? "MAIN" : "SUPPORTING",
        voiceActors,
      });
    }
  }

  const staff: AnimeStaff[] = [];
  if (staffRes.status === "fulfilled") {
    for (const item of (staffRes.value.data ?? []).slice(0, 25)) {
      const name = normalizePersonName(item.person?.name);
      if (!name) continue;
      const role =
        (item.positions ?? []).map((p) => p.trim()).filter(Boolean).join(", ") ||
        "Equipe técnica";
      staff.push({
        id: item.person?.mal_id ?? 0,
        name,
        role,
        image: cleanExternalPersonImage(item.person?.images?.jpg?.image_url),
      });
    }
  }

  if (characters.length === 0 && staff.length === 0) {
    return null;
  }

  return {
    malId,
    studios: [],
    characters,
    staff,
  };
}

export async function fetchCachedAnimeCreditsWithDeps(
  input: {
    anilistId?: number;
    malId?: number;
    kitsuId?: number;
    titles?: string[];
    year?: number | null;
    format?: string | null;
    skipAnilist?: boolean;
    animeId?: string;
  },
  upstreamFetcher: (markProviderSucceeded: () => void) => Promise<AnimeCreditsResult>,
  options?: {
    redis?: RedisEvalClient | null;
  },
): Promise<AnimeCreditsResult> {
  const cleanTitles = (input.titles ?? [])
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);

  const cacheKey = `credits:v1:${input.anilistId ?? 0}:${input.malId ?? 0}:${input.kitsuId ?? 0}:${input.skipAnilist ? 1 : 0}:${normalizeSearchText(cleanTitles[0] ?? "")}:${input.year ?? 0}`;
  const redisScopeKey = buildCreditsRedisScopeKey(input);
  const fenceAliasIds = collectCatalogInvalidationTargetIds(input.animeId, {
    anilistId: input.anilistId,
    malId: input.malId,
    kitsuId: input.kitsuId,
  });

  trackAnimeRamKey(animeCreditsRamKeys, fenceAliasIds, cacheKey);

  let anyProviderSucceeded = false;
  const flightState = { fenced: false };

  return withCache<AnimeCreditsResult>(
    cacheKey,
    async (ctx) => {
      const redisRead = await getRedisAnimeCreditsWithFence(
        redisScopeKey,
        fenceAliasIds,
        options?.redis,
      );

      if (redisRead.status === "hit" && redisRead.credits) {
        if (ctx && !ctx.isCurrentFlight()) {
          flightState.fenced = true;
          domainCaches.get("credits")?.delete(cacheKey);
        }
        anyProviderSucceeded = true;
        return redisRead.credits;
      }

      const activeFence: RedisScopedFence | null | undefined =
        redisRead.status === "miss"
          ? redisRead.fence
          : redisRead.status === "failed"
            ? null
            : undefined;

      const result = await upstreamFetcher(() => {
        anyProviderSucceeded = true;
      });

      const resolvedIds = collectCatalogInvalidationTargetIds(input.animeId, {
        anilistId: result.anilistId ?? input.anilistId,
        malId: result.malId ?? input.malId,
        kitsuId: result.kitsuId ?? input.kitsuId,
      });
      trackAnimeRamKey(animeCreditsRamKeys, resolvedIds, cacheKey);

      const canCache =
        result.characters.length > 0 ||
        result.staff.length > 0 ||
        result.studios.length > 0 ||
        anyProviderSucceeded;

      if (canCache) {
        if (ctx && !ctx.isCurrentFlight()) {
          flightState.fenced = true;
          domainCaches.get("credits")?.delete(cacheKey);
          return result;
        }

        const writeStatus = await setRedisAnimeCredits(
          redisScopeKey,
          result,
          activeFence,
          options?.redis,
        );
        if (writeStatus === "fenced" || (ctx && !ctx.isCurrentFlight())) {
          flightState.fenced = true;
          domainCaches.get("credits")?.delete(cacheKey);
        }
      }

      return result;
    },
    {
      shouldCache: (result) =>
        !flightState.fenced &&
        (result.characters.length > 0 ||
          result.staff.length > 0 ||
          result.studios.length > 0 ||
          anyProviderSucceeded),
    },
  );
}

async function resolveAnimeCredits(input: {
  anilistId?: number;
  malId?: number;
  kitsuId?: number;
  titles?: string[];
  year?: number | null;
  format?: string | null;
  skipAnilist?: boolean;
  animeId?: string;
}): Promise<AnimeCreditsResult> {
  const cleanTitles = (input.titles ?? [])
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);

  return fetchCachedAnimeCreditsWithDeps(
    input,
    async (markProviderSucceeded) => {
      let studios: string[] = [];
      let characters: AnimeCharacter[] = [];
      let staff: AnimeStaff[] = [];
      let resolvedAniId =
        input.anilistId && Number.isFinite(input.anilistId) && input.anilistId > 0
          ? input.anilistId
          : undefined;
      let resolvedMalId =
        input.malId && Number.isFinite(input.malId) && input.malId > 0
          ? input.malId
          : undefined;
      let resolvedKitsuId =
        input.kitsuId && Number.isFinite(input.kitsuId) && input.kitsuId > 0
          ? input.kitsuId
          : undefined;

      const mergePart = (part: AnimeCreditsResult | null) => {
        if (!part) return;
        markProviderSucceeded();
        if (studios.length === 0 && part.studios.length > 0) {
          studios = part.studios;
        }
        if (characters.length === 0 && part.characters.length > 0) {
          characters = part.characters;
        }
        if (staff.length === 0 && part.staff.length > 0) {
          staff = part.staff;
        }
        if (!resolvedAniId && part.anilistId) {
          resolvedAniId = part.anilistId;
        }
        if (!resolvedMalId && part.malId) {
          resolvedMalId = part.malId;
        }
        if (!resolvedKitsuId && part.kitsuId) {
          resolvedKitsuId = part.kitsuId;
        }
      };

      const skipAnilist = Boolean(input.skipAnilist) || !isExternalAniListEnabled();
      let triedAniById: number | undefined;

      // 0. Banco local primeiro (Neon ou Turso, respeitando HIKARI_CATALOG_READ_SOURCE)
      if (typeof window === "undefined") {
        try {
          const { buildLocalAnimeFromDb } = await import(
            "@/lib/catalog-server-overlay.server"
          );
          const lookupIds = [
            input.animeId?.trim(),
            resolvedAniId ? String(resolvedAniId) : undefined,
            resolvedMalId ? `mal-${resolvedMalId}` : undefined,
            resolvedKitsuId ? `kitsu-${resolvedKitsuId}` : undefined,
          ].filter((v): v is string => Boolean(v));
          for (const lookupId of lookupIds) {
            const localAnime = await buildLocalAnimeFromDb(lookupId).catch(() => null);
            if (!localAnime) continue;
            const localHasAnyCredits =
              (localAnime.studios?.length ?? 0) > 0 ||
              (localAnime.characters?.length ?? 0) > 0 ||
              (localAnime.staff?.length ?? 0) > 0;
            if (localHasAnyCredits) {
              mergePart({
                studios: localAnime.studios ?? [],
                characters: localAnime.characters ?? [],
                staff: localAnime.staff ?? [],
                anilistId: localAnime.anilistId,
                malId: localAnime.malId,
                kitsuId: localAnime.kitsuId,
              });
              if (studios.length > 0 && characters.length > 0 && staff.length > 0) {
                break;
              }
            }
          }
        } catch {
          // fail-open para fallback
        }
      }

      // 1. AniList por ID direto
      if (!skipAnilist && resolvedAniId && (characters.length === 0 || staff.length === 0 || studios.length === 0)) {
        triedAniById = resolvedAniId;
        mergePart(await fetchAniCreditsById(resolvedAniId));
      }

      // 2. Se possui kitsuId e ainda faltam créditos, descobre IDs mapeados (AniList / MAL)
      if (
        resolvedKitsuId &&
        (characters.length === 0 || staff.length === 0 || studios.length === 0)
      ) {
        const mapped = await fetchKitsuMappings(resolvedKitsuId);
        if (!resolvedAniId && mapped.anilistId) {
          resolvedAniId = mapped.anilistId;
        }
        if (!resolvedMalId && mapped.malId) {
          resolvedMalId = mapped.malId;
        }
        if (
          !skipAnilist &&
          resolvedAniId &&
          resolvedAniId !== triedAniById
        ) {
          triedAniById = resolvedAniId;
          mergePart(await fetchAniCreditsById(resolvedAniId));
        }
      }

      // 3. AniList por malId
      if (
        !skipAnilist &&
        resolvedMalId &&
        !triedAniById &&
        (characters.length === 0 || staff.length === 0 || studios.length === 0)
      ) {
        mergePart(await fetchAniCreditsByMalId(resolvedMalId));
        if (resolvedAniId) {
          triedAniById = resolvedAniId;
        }
      }

      // 4. AniList por correspondência estrita de título (para animes locais sem ID externo)
      if (
        !skipAnilist &&
        !triedAniById &&
        cleanTitles.length > 0 &&
        (characters.length === 0 || staff.length === 0)
      ) {
        mergePart(await fetchAniCreditsByTitle(cleanTitles, input.year, input.format));
      }

      // 5. Kitsu direto (resiliente quando AniList está indisponível ou incompleto)
      if (characters.length === 0 || staff.length === 0 || studios.length === 0) {
        if (!resolvedKitsuId && resolvedAniId) {
          resolvedKitsuId = await fetchKitsuIdByExternal(
            "anilist/anime",
            resolvedAniId,
          );
        }
        if (!resolvedKitsuId && resolvedMalId) {
          resolvedKitsuId = await fetchKitsuIdByExternal(
            "myanimelist/anime",
            resolvedMalId,
          );
        }
        if (!resolvedKitsuId && cleanTitles.length > 0) {
          resolvedKitsuId = await fetchKitsuIdByTitle(
            cleanTitles,
            input.year,
            input.format,
          );
        }
        if (resolvedKitsuId) {
          mergePart(await fetchKitsuCreditsDirect(resolvedKitsuId));
        }
      }

      // 6. Jikan / MyAnimeList direto como reserva complementar
      if ((characters.length === 0 || staff.length === 0) && resolvedMalId) {
        mergePart(await fetchJikanCredits(resolvedMalId));
      }

      return {
        studios,
        characters,
        staff,
        anilistId: resolvedAniId,
        malId: resolvedMalId,
        kitsuId: resolvedKitsuId,
      };
    },
  );
}

export const fetchAnimeCredits = createServerFn({
  method: "GET",
})
  .validator(
    z.object({
      anilistId: z.number().optional(),
      malId: z.number().optional(),
      kitsuId: z.number().optional(),
      titles: z.array(z.string()).optional(),
      year: z.number().nullable().optional(),
      format: z.string().nullable().optional(),
      animeId: z.string().optional(),
    }),
  )
  .handler(async ({ data }) =>
    traceServerFn("fetchAnimeCredits", async () => {
      const credits = await resolveAnimeCredits(data);
      const cleanAnimeId = data.animeId?.trim();
      if (
        cleanAnimeId &&
        credits &&
        (credits.characters.length > 0 ||
          credits.staff.length > 0 ||
          credits.studios.length > 0)
      ) {
        const detailKey = `detail:v7:${cleanAnimeId}`;
        const localCached = fromCache<Anime>(detailKey);

        const redisRes = await updateRedisAnimeDetailAtomic(
          cleanAnimeId,
          (current) => mergeCreditsIntoAnime(current, credits),
        );

        if (redisRes.status === "fenced") {
          evictLocalDetailCacheAliases(cleanAnimeId, localCached);
        } else if (redisRes.status === "updated" || redisRes.status === "unchanged") {
          const refDetail = redisRes.detail ?? localCached;
          if (refDetail) {
            syncLocalDetailCacheAliases(cleanAnimeId, refDetail);
          }

          const aliasIds = collectDetailAliasIds(cleanAnimeId, {
            serverCatalogId: refDetail?.serverCatalogId,
            anilistId: refDetail?.anilistId ?? credits.anilistId ?? data.anilistId,
            malId: refDetail?.malId ?? credits.malId ?? data.malId,
            kitsuId: refDetail?.kitsuId ?? credits.kitsuId ?? data.kitsuId,
          });

          if (aliasIds.length > 0) {
            await Promise.all(
              aliasIds.map(async (aliasId) => {
                const aliasRes = await updateRedisAnimeDetailAtomic(
                  aliasId,
                  (current) => mergeCreditsIntoAnime(current, credits),
                );
                if (aliasRes.status === "fenced") {
                  domainCaches.get("detail")?.delete(`detail:v7:${aliasId}`);
                } else if (
                  aliasRes.detail &&
                  (aliasRes.status === "updated" || aliasRes.status === "unchanged")
                ) {
                  syncLocalDetailCacheAliases(aliasId, aliasRes.detail);
                }
              }),
            );
          }
        } else if (localCached) {
          const mergedLocal = mergeCreditsIntoAnime(localCached, credits);
          if (mergedLocal) {
            toCache(detailKey, mergedLocal);
          }
        }
      }
      return credits;
    }),
  );

async function fetchAniMediaByMalId(
  malId: number,
): Promise<AniMedia | null> {
  const result =
    await anilistGraphQL<{
      Media: AniMedia | null;
    }>(
      `
      query MediaByMalId($malId: Int) {
        Media(
          idMal: $malId,
          type: ANIME
        ) {
          ${CARD_FIELDS}
          duration
          source
          countryOfOrigin
          startDate {
            year
            month
            day
          }
          endDate {
            year
            month
            day
          }
          ${ANI_CREDITS_FIELDS}
          synonyms
          relations {
            edges {
              relationType
              node {
                id
                idMal
                countryOfOrigin
                type
                format
                status
                episodes
                seasonYear
                startDate {
                  year
                  month
                  day
                }
                title {
                  romaji
                  english
                }
                coverImage {
                  extraLarge
                  large
                }
                bannerImage
              }
            }
          }
        }
      }
      `,
      { malId },
    );

  return result.Media;
}

const SEASON_NAV_SERIES_FORMATS = new Set(["TV", "TV_SHORT", "ONA"]);

type SeasonGraphEdge = {
  relationType?: string | null;
  node?: {
    id: number;
    idMal?: number | null;
    countryOfOrigin?: string | null;
    type?: string | null;
    format?: string | null;
    status?: string | null;
    episodes?: number | null;
    seasonYear?: number | null;
    startDate?: {
      year?: number | null;
      month?: number | null;
      day?: number | null;
    } | null;
    title?: AniTitle | null;
  } | null;
};

type SeasonGraphNode = {
  id: number;
  countryOfOrigin?: string | null;
  type?: string | null;
  format?: string | null;
  status?: string | null;
  episodes?: number | null;
  seasonYear?: number | null;
  startDate?: {
    year?: number | null;
    month?: number | null;
    day?: number | null;
  } | null;
  title?: AniTitle | null;
  edges: SeasonGraphEdge[];
};

function isChronologicalAnimeEdge(
  edge: SeasonGraphEdge | null | undefined,
): edge is {
  relationType: "PREQUEL" | "SEQUEL" | "PARENT";
  node: NonNullable<SeasonGraphEdge["node"]>;
} {
  if (!edge || !edge.node?.id || !Number.isFinite(edge.node.id)) {
    return false;
  }
  if (
    edge.relationType !== "PREQUEL" &&
    edge.relationType !== "SEQUEL" &&
    edge.relationType !== "PARENT"
  ) {
    return false;
  }
  if (edge.node.type && edge.node.type !== "ANIME") {
    return false;
  }
  return true;
}

function getSeasonNodeDateKey(node: SeasonGraphNode): number {
  const year = node.startDate?.year ?? node.seasonYear ?? null;
  if (!year || !Number.isFinite(year)) {
    return 99999999;
  }
  const month =
    node.startDate?.month &&
    node.startDate.month >= 1 &&
    node.startDate.month <= 12
      ? node.startDate.month
      : 13;
  const day =
    node.startDate?.day && node.startDate.day >= 1 && node.startDate.day <= 31
      ? node.startDate.day
      : 32;
  return year * 10000 + month * 100 + day;
}

function edgeContradictsReleaseDate(
  earlier: SeasonGraphNode,
  later: SeasonGraphNode,
): boolean {
  const earlierYear = earlier.startDate?.year ?? earlier.seasonYear ?? null;
  const laterYear = later.startDate?.year ?? later.seasonYear ?? null;
  if (!earlierYear || !laterYear) return false;
  if (earlierYear !== laterYear) return earlierYear > laterYear;

  const earlierMonth = earlier.startDate?.month ?? null;
  const laterMonth = later.startDate?.month ?? null;
  if (!earlierMonth || !laterMonth) return false;
  if (earlierMonth !== laterMonth) return earlierMonth > laterMonth;

  const earlierDay = earlier.startDate?.day ?? null;
  const laterDay = later.startDate?.day ?? null;
  if (!earlierDay || !laterDay) return false;
  return earlierDay > laterDay;
}

function canReachSeasonNode(
  startId: number,
  goalId: number,
  adj: Map<number, Set<number>>,
): boolean {
  if (startId === goalId) return true;
  const visited = new Set<number>([startId]);
  const queue = [startId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = adj.get(current);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (next === goalId) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

async function fetchAniSeasonNodesBatch(
  ids: number[],
): Promise<SeasonGraphNode[]> {
  const validIds = Array.from(
    new Set(ids.filter((id) => Number.isInteger(id) && id > 0)),
  );
  if (validIds.length === 0) return [];

  const chunks: number[][] = [];
  for (let i = 0; i < validIds.length; i += 10) {
    chunks.push(validIds.slice(i, i + 10));
  }

  const collected: SeasonGraphNode[] = [];

  for (const chunk of chunks) {
    const selections = chunk
      .map(
        (id, idx) => `
        m${idx}: Media(id: ${id}, type: ANIME) {
          id
          countryOfOrigin
          type
          format
          status
          episodes
          seasonYear
          startDate {
            year
            month
            day
          }
          title {
            romaji
            english
          }
          relations {
            edges {
              relationType
              node {
                id
                countryOfOrigin
                type
                format
                status
                episodes
                seasonYear
                startDate {
                  year
                  month
                  day
                }
                title {
                  romaji
                  english
                }
              }
            }
          }
        }`,
      )
      .join("\n");

    const response = await anilistGraphQL<
      Record<
        string,
        | {
            id: number;
            countryOfOrigin?: string | null;
            type?: string | null;
            format?: string | null;
            status?: string | null;
            episodes?: number | null;
            seasonYear?: number | null;
            startDate?: {
              year?: number | null;
              month?: number | null;
              day?: number | null;
            } | null;
            title?: AniTitle | null;
            relations?: { edges?: SeasonGraphEdge[] | null } | null;
          }
        | null
      >
    >(`query SeasonGraphBatch {\n${selections}\n}`);

    for (let idx = 0; idx < chunk.length; idx += 1) {
      const entry = response[`m${idx}`];
      if (!entry?.id) continue;
      collected.push({
        id: entry.id,
        countryOfOrigin: entry.countryOfOrigin ?? null,
        type: entry.type,
        format: entry.format,
        status: entry.status,
        episodes: entry.episodes,
        seasonYear: entry.seasonYear,
        startDate: entry.startDate,
        title: entry.title,
        edges: (entry.relations?.edges ?? []).filter(Boolean) as SeasonGraphEdge[],
      });
    }
  }

  return collected;
}

function orderFranchiseSeasonNodes(
  allNodes: Map<number, SeasonGraphNode>,
  keptNodes: SeasonGraphNode[],
): SeasonGraphNode[] {
  if (keptNodes.length <= 1) return keptNodes;

  const fullAdj = new Map<number, Set<number>>();
  for (const id of allNodes.keys()) {
    fullAdj.set(id, new Set());
  }

  const candidateEdges: Array<[number, number]> = [];
  for (const source of allNodes.values()) {
    for (const edge of source.edges) {
      if (!isChronologicalAnimeEdge(edge)) continue;
      const targetId = edge.node.id;
      if (!allNodes.has(targetId) || targetId === source.id) continue;

      if (edge.relationType === "SEQUEL") {
        candidateEdges.push([source.id, targetId]);
      } else if (edge.relationType === "PREQUEL") {
        candidateEdges.push([targetId, source.id]);
      } else if (edge.relationType === "PARENT") {
        const targetNode = allNodes.get(targetId);
        if (targetNode && edgeContradictsReleaseDate(targetNode, source)) {
          candidateEdges.push([source.id, targetId]);
        } else if (targetNode && edgeContradictsReleaseDate(source, targetNode)) {
          candidateEdges.push([targetId, source.id]);
        }
      }
    }
  }

  for (const [fromId, toId] of candidateEdges) {
    const fromNode = allNodes.get(fromId);
    const toNode = allNodes.get(toId);
    if (!fromNode || !toNode) continue;
    if (edgeContradictsReleaseDate(fromNode, toNode)) continue;
    if (canReachSeasonNode(toId, fromId, fullAdj)) continue;
    fullAdj.get(fromId)!.add(toId);
  }

  const keptIds = new Set(keptNodes.map((n) => n.id));
  const keptAdj = new Map<number, Set<number>>();
  const inDegree = new Map<number, number>();
  for (const node of keptNodes) {
    keptAdj.set(node.id, new Set());
    inDegree.set(node.id, 0);
  }

  for (const node of keptNodes) {
    const visited = new Set<number>([node.id]);
    const queue = [node.id];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const next of fullAdj.get(curr) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
        if (keptIds.has(next) && next !== node.id) {
          const neighbors = keptAdj.get(node.id)!;
          if (!neighbors.has(next)) {
            neighbors.add(next);
            inDegree.set(next, (inDegree.get(next) ?? 0) + 1);
          }
        }
      }
    }
  }

  const compareNodes = (a: SeasonGraphNode, b: SeasonGraphNode) =>
    getSeasonNodeDateKey(a) - getSeasonNodeDateKey(b) || a.id - b.id;

  const ready = keptNodes
    .filter((node) => (inDegree.get(node.id) ?? 0) === 0)
    .sort(compareNodes);

  const ordered: SeasonGraphNode[] = [];
  const placed = new Set<number>();

  while (ready.length > 0) {
    const current = ready.shift()!;
    if (placed.has(current.id)) continue;
    placed.add(current.id);
    ordered.push(current);

    for (const neighborId of keptAdj.get(current.id) ?? []) {
      const nextDeg = (inDegree.get(neighborId) ?? 0) - 1;
      inDegree.set(neighborId, nextDeg);
      if (nextDeg === 0 && !placed.has(neighborId)) {
        const neighborNode = allNodes.get(neighborId);
        if (neighborNode) {
          ready.push(neighborNode);
          ready.sort(compareNodes);
        }
      }
    }
  }

  if (ordered.length < keptNodes.length) {
    const remaining = keptNodes
      .filter((node) => !placed.has(node.id))
      .sort(compareNodes);
    ordered.push(...remaining);
  }

  return ordered;
}

async function computeSeasonNavigationForMedia(
  media: AniMedia,
): Promise<{
  result: SeasonNavigation;
  batchFailedOnFirstRound: boolean;
}> {
  const rootEdges = (media.relations?.edges ?? []).filter(
    Boolean,
  ) as SeasonGraphEdge[];

  const nodesById = new Map<number, SeasonGraphNode>();
  const fetchedIds = new Set<number>([media.id]);

  nodesById.set(media.id, {
    id: media.id,
    countryOfOrigin: media.countryOfOrigin ?? null,
    type: "ANIME",
    format: media.format,
    status: media.status,
    episodes: media.episodes,
    seasonYear: media.seasonYear,
    startDate: media.startDate,
    title: media.title,
    edges: rootEdges,
  });

  const enqueueNeighbors = (edges: SeasonGraphEdge[]): number[] => {
    const primaryIds: number[] = [];
    const secondaryIds: number[] = [];
    for (const edge of edges) {
      if (!isChronologicalAnimeEdge(edge)) continue;
      const neighbor = edge.node;
      if (!nodesById.has(neighbor.id)) {
        nodesById.set(neighbor.id, {
          id: neighbor.id,
          countryOfOrigin: neighbor.countryOfOrigin ?? null,
          type: neighbor.type ?? "ANIME",
          format: neighbor.format,
          status: neighbor.status,
          episodes: neighbor.episodes,
          seasonYear: neighbor.seasonYear,
          startDate: neighbor.startDate,
          title: neighbor.title,
          edges: [],
        });
      }
      if (
        !fetchedIds.has(neighbor.id) &&
        neighbor.status !== "NOT_YET_RELEASED" &&
        neighbor.status !== "CANCELLED"
      ) {
        if (edge.relationType === "PREQUEL" || edge.relationType === "SEQUEL") {
          primaryIds.push(neighbor.id);
        } else if (edge.relationType === "PARENT") {
          secondaryIds.push(neighbor.id);
        }
      }
    }
    return [...new Set(primaryIds), ...new Set(secondaryIds)];
  };

  let frontier = enqueueNeighbors(rootEdges);
  const MAX_ROUNDS = 8;
  const MAX_NODES = 24;
  let batchFailedOnFirstRound = false;

  for (
    let round = 0;
    round < MAX_ROUNDS && frontier.length > 0 && fetchedIds.size < MAX_NODES;
    round += 1
  ) {
    const remainingBudget = MAX_NODES - fetchedIds.size;
    const candidates = frontier.slice(0, remainingBudget);

    const toFetch: number[] = [];
    const cachedNodes: SeasonGraphNode[] = [];

    for (const id of candidates) {
      fetchedIds.add(id);
      const raw = fromCache<AniMedia>(`media:raw:${id}`);
      if (raw && ((raw as unknown as { edges?: SeasonGraphEdge[] }).edges || raw.relations?.edges)) {
        const rawEdges = (
          (raw as unknown as { edges?: SeasonGraphEdge[] }).edges ??
          raw.relations?.edges ??
          []
        ).filter(Boolean) as SeasonGraphEdge[];
        cachedNodes.push({
          id: raw.id,
          type: (raw as unknown as { type?: string | null }).type ?? "ANIME",
          format: raw.format,
          status: raw.status,
          episodes: raw.episodes,
          seasonYear: raw.seasonYear,
          startDate: raw.startDate,
          title: raw.title,
          edges: rawEdges,
        });
      } else {
        toFetch.push(id);
      }
    }

    const nextFrontierSet = new Set<number>();

    // 1. Processa nós já em cache sem requisição de rede (0ms)
    for (const cachedNode of cachedNodes) {
      nodesById.set(cachedNode.id, cachedNode);
      for (const neighborId of enqueueNeighbors(cachedNode.edges)) {
        if (!fetchedIds.has(neighborId)) {
          nextFrontierSet.add(neighborId);
        }
      }
    }

    // 2. Consulta nós não armazenados em lote via AniList GraphQL
    if (toFetch.length > 0) {
      try {
        const fetchedNodes = await fetchAniSeasonNodesBatch(toFetch);
        for (const fetchedNode of fetchedNodes) {
          nodesById.set(fetchedNode.id, fetchedNode);
          toCache(`media:raw:${fetchedNode.id}`, {
            id: fetchedNode.id,
            type: fetchedNode.type,
            format: fetchedNode.format,
            status: fetchedNode.status,
            episodes: fetchedNode.episodes,
            seasonYear: fetchedNode.seasonYear,
            startDate: fetchedNode.startDate,
            title: fetchedNode.title,
            relations: { edges: fetchedNode.edges },
            edges: fetchedNode.edges,
          });
          for (const neighborId of enqueueNeighbors(fetchedNode.edges)) {
            if (!fetchedIds.has(neighborId)) {
              nextFrontierSet.add(neighborId);
            }
          }
        }
      } catch {
        if (round === 0) {
          batchFailedOnFirstRound = true;
        }
        break;
      }
    }

    frontier = Array.from(nextFrontierSet);
  }

  const releasedNodes = Array.from(nodesById.values()).filter(
    (node) =>
      node.id === media.id ||
      (node.status !== "NOT_YET_RELEASED" &&
        node.status !== "CANCELLED" &&
        node.format !== "MUSIC"),
  );

  const isRootSeries =
    !media.format || SEASON_NAV_SERIES_FORMATS.has(media.format);
  const seriesNodes = releasedNodes.filter(
    (node) => !node.format || SEASON_NAV_SERIES_FORMATS.has(node.format),
  );

  let keptNodes: SeasonGraphNode[];
  if (seriesNodes.length >= 2) {
    keptNodes = isRootSeries
      ? seriesNodes
      : seriesNodes.some((n) => n.id === media.id)
        ? seriesNodes
        : [...seriesNodes, nodesById.get(media.id)!];
  } else {
    keptNodes = releasedNodes;
  }

  const orderedNodesAll = orderFranchiseSeasonNodes(nodesById, keptNodes);
  const orderedNodes = orderedNodesAll.filter(
    (node) =>
      node.id === media.id ||
      (!isConfirmedDonghuaOrigin(node.countryOfOrigin) &&
        !isPubliclyBlockedId(node.id)),
  );

  const items: SeasonNavigationItem[] = orderedNodes.map((node) => ({
    id: String(node.id),
    title: node.title?.english ?? node.title?.romaji ?? undefined,
  }));

  for (let i = 0; i < orderedNodes.length; i += 1) {
    const targetNode = orderedNodes[i];
    if (targetNode.id === media.id) {
      continue;
    }
    const targetIsSeries =
      !targetNode.format || SEASON_NAV_SERIES_FORMATS.has(targetNode.format);
    if (targetIsSeries !== isRootSeries) {
      continue;
    }
    toCache(`season-nav:v3:${targetNode.id}`, {
      items,
      previous: i > 0 ? items[i - 1] : undefined,
      next: i < items.length - 1 ? items[i + 1] : undefined,
    });
  }

  const currentIdx = orderedNodes.findIndex((n) => n.id === media.id);
  const result: SeasonNavigation = {
    items:
      items.length > 0
        ? items
        : [
            {
              id: String(media.id),
              title: media.title?.english ?? media.title?.romaji ?? undefined,
            },
          ],
    previous: currentIdx > 0 ? items[currentIdx - 1] : undefined,
    next:
      currentIdx >= 0 && currentIdx < items.length - 1
        ? items[currentIdx + 1]
        : undefined,
  };

  return {
    result,
    batchFailedOnFirstRound,
  };
}

async function buildSeasonNavigation(
  media: AniMedia,
): Promise<SeasonNavigation> {
  const navKey = `season-nav:v3:${media.id}`;
  let failedFirstRound = false;

  return withCache<SeasonNavigation>(
    navKey,
    async () => {
      const computed =
        await computeSeasonNavigationForMedia(
          media,
        );
      failedFirstRound =
        computed.batchFailedOnFirstRound;
      return computed.result;
    },
    {
      shouldCache: (fresh, stale) =>
        !stale || !failedFirstRound,
    },
  );
}

function buildDirectSeasonNavigation(
  media: AniMedia,
): SeasonNavigation {
  const rootEdges = (media.relations?.edges ?? []).filter(
    Boolean,
  ) as SeasonGraphEdge[];

  const nodesById = new Map<number, SeasonGraphNode>();
  nodesById.set(media.id, {
    id: media.id,
    countryOfOrigin: media.countryOfOrigin ?? null,
    type: "ANIME",
    format: media.format,
    status: media.status,
    episodes: media.episodes,
    seasonYear: media.seasonYear,
    startDate: media.startDate,
    title: media.title,
    edges: rootEdges,
  });

  for (const edge of rootEdges) {
    if (!isChronologicalAnimeEdge(edge)) continue;
    const neighbor = edge.node;
    if (!nodesById.has(neighbor.id)) {
      nodesById.set(neighbor.id, {
        id: neighbor.id,
        countryOfOrigin: neighbor.countryOfOrigin ?? null,
        type: neighbor.type ?? "ANIME",
        format: neighbor.format,
        status: neighbor.status,
        episodes: neighbor.episodes,
        seasonYear: neighbor.seasonYear,
        startDate: neighbor.startDate,
        title: neighbor.title,
        edges: [],
      });
    }
  }

  const releasedNodes = Array.from(nodesById.values()).filter(
    (node) =>
      node.id === media.id ||
      (node.status !== "NOT_YET_RELEASED" &&
        node.status !== "CANCELLED" &&
        node.format !== "MUSIC"),
  );

  const isRootSeries =
    !media.format || SEASON_NAV_SERIES_FORMATS.has(media.format);
  const seriesNodes = releasedNodes.filter(
    (node) => !node.format || SEASON_NAV_SERIES_FORMATS.has(node.format),
  );

  let keptNodes: SeasonGraphNode[];
  if (seriesNodes.length >= 2) {
    keptNodes = isRootSeries
      ? seriesNodes
      : seriesNodes.some((n) => n.id === media.id)
        ? seriesNodes
        : [...seriesNodes, nodesById.get(media.id)!];
  } else {
    keptNodes = releasedNodes;
  }

  const orderedNodes = orderFranchiseSeasonNodes(nodesById, keptNodes).filter(
    (node) =>
      node.id === media.id ||
      (!isConfirmedDonghuaOrigin(node.countryOfOrigin) &&
        !isPubliclyBlockedId(node.id)),
  );

  const items: SeasonNavigationItem[] = orderedNodes.map((node) => ({
    id: String(node.id),
    title: node.title?.english ?? node.title?.romaji ?? undefined,
  }));

  const currentIdx = orderedNodes.findIndex((n) => n.id === media.id);
  return {
    items:
      items.length > 0
        ? items
        : [
            {
              id: String(media.id),
              title: media.title?.english ?? media.title?.romaji ?? undefined,
            },
          ],
    previous: currentIdx > 0 ? items[currentIdx - 1] : undefined,
    next:
      currentIdx >= 0 && currentIdx < items.length - 1
        ? items[currentIdx + 1]
        : undefined,
  };
}

function mapAniFull(
  media: AniMedia,
  seasons: Season[],
  seasonNavigation?: SeasonNavigation,
  extraImages?: string[],
  allowStreamingEpisodes = true,
): Anime & {
  seasonNavigation: SeasonNavigation;
} {
  const slim =
    mapAniSlim(media);

  const relations =
    media.relations?.edges ?? [];

  const previousRelation =
    relations.find(
      (relation) =>
        relation.relationType ===
        "PREQUEL",
    );

  const nextRelation =
    relations.find(
      (relation) =>
        relation.relationType ===
        "SEQUEL",
    );

  const characters = extractAniCharacters(media.characters);
  const staff = extractAniStaff(media.staff);

  const images: string[] = [];
  const seenImgs = new Set<string>();

  const normKey = (url: string) =>
    url.replace(/^https?:\/\//i, "").split("?")[0].toLowerCase().trim();

  const addImg = (url?: string | null) => {
    if (url && typeof url === "string" && url.trim().length > 0) {
      const clean = url.trim();
      const key = normKey(clean);
      if (!seenImgs.has(key)) {
        seenImgs.add(key);
        images.push(clean);
      }
    }
  };

  const mainCoverKey = slim.cover ? normKey(slim.cover) : "";
  const mainBannerKey = slim.banner ? normKey(slim.banner) : "";

  // 1. Artes promocionais oficiais da galeria MyAnimeList / Jikan
  if (extraImages && extraImages.length > 0) {
    for (const pic of extraImages) {
      const key = normKey(pic);
      // Não duplica a capa principal do topo nem o banner
      if (key !== mainCoverKey && key !== mainBannerKey) {
        addImg(pic);
      }
    }
  }

  // 2. Complementar oficial: Key visuals e pôsteres das obras da franquia (prequels/sequels/filmes)
  (media.relations?.edges ?? []).forEach((edge) => {
    const node = edge?.node as { coverImage?: { extraLarge?: string; large?: string } } | undefined;
    const relCover = node?.coverImage?.extraLarge || node?.coverImage?.large;
    if (relCover) {
      const key = normKey(relCover);
      if (key !== mainCoverKey && key !== mainBannerKey) {
        addImg(relCover);
      }
    }
  });

  const synonyms = (media.synonyms ?? []).filter(Boolean);
  const tags = (media.tags ?? [])
    .filter((t) => !t.isAdult && t.name)
    .sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0))
    .slice(0, 10)
    .map((t) => t.name);

  return {
    ...slim,

    duration:
      media.duration ??
      null,

    studios: extractAniStudios(media.studios),

    characters,
    staff,
    originSource: media.source ?? null,
    countryOfOrigin: normalizeCountryOfOrigin(media.countryOfOrigin),
    startDate: media.startDate ?? null,
    endDate: media.endDate ?? null,
    rating: media.isAdult ? "18+ (Adulto)" : null,
    synonyms,
    tags,
    images,

    nextEpisode:
      media.nextAiringEpisode ??
      undefined,

    streamingEpisodes: allowStreamingEpisodes
      ? streamingFromAni(media)
      : [],

    seasons,

    seasonNavigation:
      seasonNavigation ?? {
        items: [
          {
            id: String(media.id),
            title:
              media.title?.english ??
              media.title?.romaji ??
              undefined,
          },
        ],

        previous:
          previousRelation?.node?.id &&
          !isConfirmedDonghuaOrigin(previousRelation.node.countryOfOrigin) &&
          !isPubliclyBlockedId(previousRelation.node.id)
            ? {
                id: String(
                  previousRelation.node.id,
                ),
                title:
                  previousRelation.node
                    .title?.english ??
                  previousRelation.node
                    .title?.romaji ??
                  undefined,
              }
            : undefined,

        next:
          nextRelation?.node?.id &&
          !isConfirmedDonghuaOrigin(nextRelation.node.countryOfOrigin) &&
          !isPubliclyBlockedId(nextRelation.node.id)
            ? {
                id: String(
                  nextRelation.node.id,
                ),
                title:
                  nextRelation.node
                    .title?.english ??
                  nextRelation.node
                    .title?.romaji ??
                  undefined,
              }
            : undefined,
      },

    recommendations: (
      media.recommendations
        ?.nodes ?? []
    )
      .map(
        (node) =>
          node.mediaRecommendation,
      )
      .filter(
        (
          item,
        ): item is AniMedia =>
          Boolean(item?.id) &&
          !isConfirmedDonghuaOrigin(item?.countryOfOrigin) &&
          !isPubliclyBlockedAnime({
            id: item?.id,
            anilistId: item?.id,
            idMal: item?.idMal,
            countryOfOrigin: item?.countryOfOrigin,
          }),
      )
      .slice(0, 12)
      .map(mapAniSlim),
  };
}

async function fetchRecentAdultReleasesFromAni(
  visCtxOverride?: VisibilityIndexContext,
): Promise<SlimAnime[]> {
  if (!isExternalAniListEnabled()) {
    return [];
  }
  const now =
    Math.floor(
      Date.now() / 1000,
    );

  const recentWindow =
    now -
    90 * 24 * 60 * 60;

  const seen =
    new Set<number>();

  const releases: SlimAnime[] =
    [];

  const visCtx = visCtxOverride ?? (await getSafePublicVisibilityCtx());

  for (
    let page = 1;
    page <= 10 && releases.length < 18;
    page++
  ) {
    const data =
      await anilistGraphQL<{
        Page: {
          airingSchedules: {
            airingAt: number;
            episode: number;
            media?: AniMedia | null;
          }[];
        };
      }>(
        `
        query RecentAdultReleases(
          $airingAtGreater: Int,
          $airingAtLesser: Int,
          $page: Int!
        ) {
          Page(
            page: $page,
            perPage: 30
          ) {
            airingSchedules(
              airingAt_greater: $airingAtGreater,
              airingAt_lesser: $airingAtLesser,
              sort: TIME_DESC
            ) {
              airingAt
              episode
              media {
                ${CARD_FIELDS}
              }
            }
          }
        }
        `,
        {
          airingAtGreater:
            recentWindow,

          airingAtLesser:
            now,

          page,
        },
      );

    for (
      const item of
        data.Page
          .airingSchedules ?? []
    ) {
      const media =
        item.media;

      if (!media?.id) {
        continue;
      }

      if (
        !isHentaiAnime(media)
      ) {
        continue;
      }

      if (
        isConfirmedDonghuaOrigin(media.countryOfOrigin) ||
        isPubliclyBlockedAnime(
          {
            id: media.id,
            anilistId: media.id,
            idMal: media.idMal,
            countryOfOrigin: media.countryOfOrigin,
          },
          visCtx,
        )
      ) {
        continue;
      }

      if (
        seen.has(media.id)
      ) {
        continue;
      }

      seen.add(media.id);

      releases.push(
        mapAniSlim(media),
      );

      if (
        releases.length >= 18
      ) {
        break;
      }
    }
  }

  return releases;
}

async function fetchRecentReleasesFromAni(): Promise<
  SlimAnime[]
> {
  if (!isExternalAniListEnabled()) {
    return [];
  }
  const now =
    Math.floor(
      Date.now() / 1000,
    );

  const weekAgo =
    now -
    7 * 24 * 60 * 60;

  const data =
    await anilistGraphQL<{
      Page: {
        airingSchedules: {
          airingAt: number;
          episode: number;
          media?: AniMedia | null;
        }[];
      };
    }>(
      `
      query RecentReleases(
        $airingAtGreater: Int,
        $airingAtLesser: Int
      ) {
        Page(
          page: 1,
          perPage: 30
        ) {
          airingSchedules(
            airingAt_greater: $airingAtGreater,
            airingAt_lesser: $airingAtLesser,
            sort: TIME_DESC
          ) {
            airingAt
            episode
            media {
              ${CARD_FIELDS}
            }
          }
        }
      }
      `,
      {
        airingAtGreater:
          weekAgo,

        airingAtLesser:
          now,
      },
    );

  const visCtx = await getSafePublicVisibilityCtx();
  const seen =
    new Set<number>();

  const releases: SlimAnime[] =
    [];

  for (
    const item of
      data.Page
        .airingSchedules ?? []
  ) {
    const media =
      item.media;

    if (!media?.id) {
      continue;
    }

    if (
      isAdultAnime(media)
    ) {
      continue;
    }

    if (
      isConfirmedDonghuaOrigin(media.countryOfOrigin) ||
      isPubliclyBlockedAnime(
        {
          id: media.id,
          anilistId: media.id,
          idMal: media.idMal,
          countryOfOrigin: media.countryOfOrigin,
        },
        visCtx,
      )
    ) {
      continue;
    }

    if (
      seen.has(media.id)
    ) {
      continue;
    }

    seen.add(media.id);

    releases.push(
      mapAniSlim(media),
    );

    if (
      releases.length >= 18
    ) {
      break;
    }
  }

  return releases;
}

function filterTodayScheduleByDayKey(
  items: SlimAnime[],
  todayKey: string,
): SlimAnime[] {
  if (!Array.isArray(items) || items.length === 0) {
    return items;
  }

  let changed = false;
  const filtered: SlimAnime[] = [];

  for (const item of items) {
    const candidates =
      Array.isArray(item.todayUpcomingEpisodes) && item.todayUpcomingEpisodes.length > 0
        ? item.todayUpcomingEpisodes
        : item.todayEpisode
          ? [item.todayEpisode]
          : [];

    const validForDay = candidates
      .filter(
        (ep) =>
          typeof ep?.airingAt === "number" &&
          Number.isFinite(ep.airingAt) &&
          ep.airingAt > 0 &&
          getDayKeySaoPaulo(ep.airingAt) === todayKey,
      )
      .sort((a, b) => a.airingAt - b.airingAt);

    if (validForDay.length === 0) {
      changed = true;
      continue;
    }

    const firstEp = validForDay[0];
    if (
      validForDay.length !== candidates.length ||
      item.todayEpisode?.airingAt !== firstEp.airingAt ||
      item.todayEpisode?.number !== firstEp.number
    ) {
      changed = true;
      filtered.push({
        ...item,
        todayEpisode: firstEp,
        todayUpcomingEpisodes: validForDay,
      });
    } else {
      filtered.push(item);
    }
  }

  return changed ? filtered : items;
}

export const fetchTodaySchedule = createServerFn({
  method: "GET",
}).handler(async (): Promise<SlimAnime[] | null> =>
  traceServerFn("fetchTodaySchedule", async () => {
    try {
      const { getTodayScheduleFromDbAndRedis } = await import(
        "@/lib/calendar-schedule.server"
      );
      return await getTodayScheduleFromDbAndRedis();
    } catch (err) {
      console.error("[Hikari] Falha ao consultar programação de hoje no banco/Redis:", err);
      return null;
    }
  }),
);

async function fetchHomeFromAni(): Promise<HomeCatalog> {
  const {
    season,
    year,
  } = currentAnimeSeason();

  const data = await anilistGraphQL<{
    trending: {
      media: AniMedia[];
    };

    popular: {
      media: AniMedia[];
    };

    season: {
      media: AniMedia[];
    };
  }>(
    `
    query HomePriority($season: MediaSeason, $year: Int) {
      trending: Page(
        page: 1,
        perPage: 18
      ) {
        media(
          type: ANIME,
          sort: TRENDING_DESC
        ) {
          ${CARD_FIELDS}
        }
      }

      popular: Page(
        page: 1,
        perPage: 18
      ) {
        media(
          type: ANIME,
          sort: POPULARITY_DESC
        ) {
          ${CARD_FIELDS}
        }
      }

      season: Page(
        page: 1,
        perPage: 18
      ) {
        media(
          type: ANIME,
          season: $season,
          seasonYear: $year,
          sort: POPULARITY_DESC
        ) {
          ${CARD_FIELDS}
        }
      }
    }
    `,
    { season, year },
  );

  const visCtx = await getSafePublicVisibilityCtx();

  const trending = filterPublicAnimes(
    (data.trending.media ?? [])
      .filter((anime) => !isAdultAnime(anime))
      .map(mapAniSlim),
    visCtx,
  );

  const popular = filterPublicAnimes(
    (data.popular.media ?? [])
      .filter((anime) => !isAdultAnime(anime))
      .map(mapAniSlim),
    visCtx,
  );

  const seasonItems = filterPublicAnimes(
    (data.season?.media ?? [])
      .filter((anime) => !isAdultAnime(anime))
      .map(mapAniSlim),
    visCtx,
  );

  return {
    todaySchedule: [],

    trending,

    popular,

    top: [],

    season: seasonItems,

    releases: [],

    seasonName: seasonLabel(season),

    seasonYear: year,

    seasonCode: season,

    source: "anilist",

    genres: [],
  };
}

async function fetchHomeFromJikan(): Promise<HomeCatalog> {
  const {
    season,
    year,
  } = currentAnimeSeason();

  type List = {
    data?: JikanAnime[];
  };

  const [
    now,
    popular,
  ] = await Promise.all([
    jikanFetch<List>(
      "/seasons/now?limit=18",
    ).catch(() => ({ data: [] })),

    jikanFetch<List>(
      "/top/anime?filter=bypopularity&limit=18",
    ).catch(() => ({ data: [] })),
  ]);

  const visCtx = await getSafePublicVisibilityCtx();
  const seasonItems = filterPublicAnimes(
    (now.data ?? []).map(mapJikanSlim),
    visCtx,
  ).filter((item) => matchesAnimeSeasonYear(item, season, year));
  const popularItems = filterPublicAnimes(
    (popular.data ?? []).map(mapJikanSlim),
    visCtx,
  );

  return {
    todaySchedule: [],

    trending: seasonItems.length > 0 ? seasonItems : popularItems,

    popular: popularItems,

    top: [],

    season: seasonItems,

    releases: [],

    seasonName: seasonLabel(season),

    seasonYear: year,

    seasonCode: season,

    source: "jikan",

    genres: [],
  };
}

async function kitsuFetch<T>(path: string): Promise<T> {
  const url = path.startsWith("http") ? path : `${KITSU}${path}`;
  const res = await fetch(url, {
    headers: {
      Accept: "application/vnd.api+json",
      "Content-Type": "application/vnd.api+json",
      "User-Agent": "Hikari/1.0 (anime catalog)",
    },
    signal: AbortSignal.timeout(5000),
  });

  if (!res.ok) {
    throw new Error(`Kitsu indisponível (${res.status})`);
  }

  return (await res.json()) as T;
}

type KitsuAnimeItem = {
  id: string;
  type: string;
  attributes?: {
    slug?: string;
    synopsis?: string;
    description?: string;
    titles?: {
      en?: string;
      en_jp?: string;
      en_us?: string;
      ja_jp?: string;
    };
    canonicalTitle?: string;
    averageRating?: string | null;
    userCount?: number | null;
    startDate?: string | null;
    endDate?: string | null;
    subtype?: string | null;
    status?: string | null;
    posterImage?: {
      tiny?: string;
      large?: string;
      small?: string;
      medium?: string;
      original?: string;
    } | null;
    coverImage?: {
      tiny?: string;
      large?: string;
      small?: string;
      original?: string;
    } | null;
    episodeCount?: number | null;
    youtubeVideoId?: string | null;
    nsfw?: boolean | null;
  };
};

function mapKitsuSlim(item: KitsuAnimeItem): SlimAnime {
  const attr = item.attributes ?? {};
  const rating = attr.averageRating
    ? Math.round(Number(attr.averageRating))
    : null;
  const parsedStartDate = attr.startDate ? new Date(attr.startDate) : null;
  const hasValidStartDate =
    parsedStartDate !== null && !Number.isNaN(parsedStartDate.getTime());
  const year = hasValidStartDate
    ? parsedStartDate.getUTCFullYear()
    : null;

  let season: string | null = null;
  if (hasValidStartDate) {
    const month = parsedStartDate.getUTCMonth();
    if (month >= 0 && month <= 2) season = "WINTER";
    else if (month >= 3 && month <= 5) season = "SPRING";
    else if (month >= 6 && month <= 8) season = "SUMMER";
    else season = "FALL";
  }

  let status = "FINISHED";
  if (attr.status === "current") status = "RELEASING";
  else if (attr.status === "unreleased" || attr.status === "tba")
    status = "NOT_YET_RELEASED";

  const cover =
    attr.posterImage?.large ||
    attr.posterImage?.medium ||
    attr.posterImage?.original ||
    attr.posterImage?.small ||
    "";

  const banner =
    attr.coverImage?.large ||
    attr.coverImage?.original ||
    attr.coverImage?.small ||
    "";

  const romaji = attr.titles?.en_jp || attr.canonicalTitle || "";
  const english =
    attr.titles?.en || attr.titles?.en_us || attr.canonicalTitle || romaji;
  const native = attr.titles?.ja_jp || "";

  return {
    id: `kitsu-${item.id}`,
    kitsuId: Number(item.id),
    titles: {
      romaji,
      english,
      native,
    },
    cover,
    banner,
    synopsis: stripHtml(attr.synopsis || attr.description || ""),
    score: rating,
    popularity: attr.userCount ?? null,
    genres: [],
    format: (attr.subtype || "TV").toUpperCase(),
    status,
    episodesCount: attr.episodeCount ?? null,
    season,
    year: Number.isFinite(year) ? year : null,
    trailerId: attr.youtubeVideoId || null,
    source: "kitsu",
  };
}

async function fetchHomeFromKitsu(): Promise<HomeCatalog> {
  const { season, year } = currentAnimeSeason();

  type KitsuList = {
    data?: KitsuAnimeItem[];
  };

  const [trending, popular] = await Promise.all([
    kitsuFetch<KitsuList>("/trending/anime?limit=18").catch(() => ({
      data: [],
    })),
    kitsuFetch<KitsuList>("/anime?sort=-userCount&page[limit]=18").catch(
      () => ({ data: [] }),
    ),
  ]);

  const visCtx = await getSafePublicVisibilityCtx();
  const trendingItems = filterPublicAnimes(
    (trending.data ?? []).map(mapKitsuSlim),
    visCtx,
  );
  const popularItems = filterPublicAnimes(
    (popular.data ?? []).map(mapKitsuSlim),
    visCtx,
  );

  const catalog: HomeCatalog = {
    todaySchedule: [],
    trending: trendingItems.length > 0 ? trendingItems : popularItems,
    popular: popularItems,
    top: [],
    season: [],
    releases: [],
    seasonName: seasonLabel(season),
    seasonYear: year,
    seasonCode: season,
    source: "kitsu",
    genres: [],
  };

  if (catalog.trending.length === 0 && catalog.popular.length === 0) {
    throw new Error("Kitsu sem dados");
  }

  return catalog;
}

export const fetchSeasonSection = createServerFn({
  method: "GET",
}).handler(async (): Promise<SlimAnime[]> => {
  const { season, year } = currentAnimeSeason();
  const cacheKey = `home:season:${year}:${season}`;

  const items = await withCache<SlimAnime[]>(
    cacheKey,
    async () => {
      const visCtx = await getSafePublicVisibilityCtx();

      // 2. Tenta Redis compartilhado (somente lista válida do AniList)
      const redisItems = await getRedisHomeSeason(year, season);
      if (redisItems && redisItems.length > 0) {
        const scopedRedis = filterPublicAnimes(redisItems, visCtx).filter((item) =>
          matchesAnimeSeasonYear(item, season, year),
        );
        if (scopedRedis.length > 0) {
          return scopedRedis;
        }
      }

      // 3. Se AniList externo estiver desativado, prioriza catálogo local Neon/Turso
      if (!isExternalAniListEnabled()) {
        try {
          const { appendCurrentSeasonDbItems } = await import(
            "@/lib/catalog-server-overlay.server"
          );
          const dbSeasonItems = await appendCurrentSeasonDbItems([], season, year, {
            visCtx,
          });
          if (dbSeasonItems.length > 0) {
            return dbSeasonItems;
          }
        } catch (err) {
          console.warn("[Hikari] Falha ao carregar temporada local do banco:", err);
        }
      } else {
        // 3. Tenta AniList (fonte principal)
        try {
          const fetchStartedAt = Date.now();
          const data = await anilistGraphQL<{
            season: {
              media: AniMedia[];
            };
          }>(
            `
            query Season($season: MediaSeason, $year: Int) {
              season: Page(page: 1, perPage: 18) {
                media(type: ANIME, season: $season, seasonYear: $year, sort: POPULARITY_DESC) {
                  ${CARD_FIELDS}
                }
              }
            }
            `,
            { season, year },
          );

          const items = filterPublicAnimes(
            (data.season?.media ?? [])
              .filter((anime) => !isAdultAnime(anime))
              .map(mapAniSlim),
            visCtx,
          ).filter((item) => matchesAnimeSeasonYear(item, season, year));

          if (items.length > 0) {
            scheduleRedisBackgroundWrite(
              setRedisHomeSeason(year, season, items, fetchStartedAt),
              "setRedisHomeSeason",
            );
            return items;
          }
        } catch (err) {
          console.warn("[Hikari] Falha ao carregar animes da temporada de AniList:", err);
        }
      }

      // 4. Fallback Jikan / Kitsu / estático (nunca gravados no Redis)
      try {
        const jikanRes = await jikanFetch<{ data?: JikanAnime[] }>(
          "/seasons/now?limit=18",
        );
        const jikanItems = filterPublicAnimes(
          (jikanRes.data ?? []).map(mapJikanSlim),
          visCtx,
        ).filter((item) => matchesAnimeSeasonYear(item, season, year));
        if (jikanItems.length > 0) {
          return jikanItems;
        }
      } catch (err) {
        console.warn("[Hikari] Falha ao carregar animes da temporada de Jikan:", err);
      }

      try {
        const kitsuRes = await kitsuFetch<{ data?: KitsuAnimeItem[] }>(
          `/anime?filter[season]=${season.toLowerCase()}&filter[seasonYear]=${year}&sort=-userCount&page[limit]=18`,
        );
        const kitsuItems = filterPublicAnimes(
          (kitsuRes.data ?? []).map(mapKitsuSlim),
          visCtx,
        ).filter((item) => matchesAnimeSeasonYear(item, season, year));
        if (kitsuItems.length > 0) {
          return kitsuItems;
        }
      } catch (err) {
        console.warn("[Hikari] Falha ao carregar animes da temporada de Kitsu:", err);
      }

      return filterPublicAnimes(
        FALLBACK_ANIMES.filter((item) =>
          matchesAnimeSeasonYear(item, season, year),
        ),
        visCtx,
      );
    },
    {
      shouldCache: (items) =>
        Array.isArray(items) &&
        items.length > 0 &&
        items.some((item) => item?.source !== "cache"),
      fallback: () =>
        filterPublicAnimes(
          FALLBACK_ANIMES.filter((item) =>
            matchesAnimeSeasonYear(item, season, year),
          ),
        ),
      cacheFallback: false,
      freshTtl: 15 * 60 * 1000,
      swrWindow: 60 * 60 * 1000,
    },
  );

  try {
    const {
      appendCurrentSeasonDbItems,
      applyDbCatalogOverlayToSlimList,
    } = await import("@/lib/catalog-server-overlay.server");
    const overlaid = await applyDbCatalogOverlayToSlimList(items);
    const withDbSeason = await appendCurrentSeasonDbItems(overlaid, season, year);
    return withDbSeason.filter((item) => matchesAnimeSeasonYear(item, season, year));
  } catch {
    const visCtx = await getSafePublicVisibilityCtx();
    return filterPublicAnimes(items, visCtx).filter((item) =>
      matchesAnimeSeasonYear(item, season, year),
    );
  }
});

async function fetchBrowseFromKitsu(
  section: "popular" | "season" | "top" | "trending",
  page: number,
  genre?: string,
  seasonParam?: string,
  yearParam?: number,
  options?: { allowBlocked?: boolean },
): Promise<SearchResult> {
  const current = currentAnimeSeason();
  const targetSeason = (seasonParam || current.season).toLowerCase();
  const targetYear = yearParam || current.year;
  const limit = 20;
  const offset = Math.max(0, (page - 1) * limit);
  const visCtx = options?.allowBlocked
    ? EMPTY_PUBLIC_VISIBILITY_CONTEXT
    : await getSafePublicVisibilityCtx();

  let path = `/anime?sort=-userCount&page[limit]=${limit}&page[offset]=${offset}`;
  if (section === "top") {
    path = `/anime?sort=-averageRating&page[limit]=${limit}&page[offset]=${offset}`;
  } else if (section === "trending") {
    path =
      page === 1
        ? `/trending/anime?limit=${limit}`
        : `/anime?sort=-userCount&page[limit]=${limit}&page[offset]=${offset}`;
  } else if (section === "season") {
    path = `/anime?filter[season]=${targetSeason}&filter[seasonYear]=${targetYear}&sort=-userCount&page[limit]=${limit}&page[offset]=${offset}`;
  }

  if (genre) {
    path += `&filter[categories]=${encodeURIComponent(genre)}`;
  }

  try {
    const json = await kitsuFetch<{
      data?: KitsuAnimeItem[];
    }>(path);

    const rawItems = (json.data ?? []).map(mapKitsuSlim);
    const scopedItems =
      section === "season"
        ? rawItems.filter((item) =>
            matchesAnimeSeasonYear(item, targetSeason, targetYear),
          )
        : rawItems;
    const items = options?.allowBlocked
      ? scopedItems
      : filterPublicAnimes(scopedItems, visCtx);

    return {
      items,
      page,
      hasNext: rawItems.length >= limit,
      source: "kitsu",
    };
  } catch {
    let fallbackItems = FALLBACK_ANIMES;

    if (section === "season") {
      fallbackItems = fallbackItems.filter((item) =>
        matchesAnimeSeasonYear(item, targetSeason, targetYear),
      );
    }

    if (genre) {
      const normalizedGenre = genre.trim().toLowerCase();
      fallbackItems = fallbackItems.filter((item) =>
        item.genres.some((g) => g.toLowerCase() === normalizedGenre),
      );
    }

    return {
      items: options?.allowBlocked
        ? fallbackItems
        : filterPublicAnimes(fallbackItems, visCtx),
      page,
      hasNext: false,
      source: "kitsu",
    };
  }
}

export const fetchHomeCatalog =
  createServerFn({
    method: "GET",
  }).handler(
    async () => {
      const { todayKey } = getTodayRangeSaoPaulo();
      const key = `home:${todayKey}`;
      const startedAt = performance.now();
      let homeSourceStatus = "l1_hit";
      const visCtxPromise = getSafePublicVisibilityCtx();

      const emAltaPromise = import("@/lib/home-trending.server")
        .then((m) => m.getHomeTrendingItems())
        .catch((err) => {
          console.warn(
            "[Hikari] Falha segura ao selecionar ranking Em Alta:",
            err instanceof Error ? err.message : err,
          );
          return [] as SlimAnime[];
        });

      const heroPromise = emAltaPromise.then((trendingItems) =>
        import("@/lib/home-hero.server")
          .then((m) => m.getHomeHeroItems(Date.now(), { trendingItems }))
          .catch((err) => {
            console.warn(
              "[Hikari] Falha segura ao selecionar destaques do banner Hero (fallback para catálogo):",
              err instanceof Error ? err.message : err,
            );
            return [] as SlimAnime[];
          }),
      );

      const [rawCatalog, dbTodaySchedule, heroItems, emAltaItems, sharedVisCtx] = await Promise.all([
        withCache<HomeCatalog>(
          key,
          async () => {
            homeSourceStatus = "miss";
            const visCtx = await visCtxPromise;

            // 2. Tenta Redis compartilhado (somente dados base válidos do AniList)
            const redisRes = await getRedisHomeCatalogWithStatus(todayKey);
            if (redisRes.status === "hit" && redisRes.data) {
              homeSourceStatus = "redis_hit";
              return {
                ...redisRes.data,
                todaySchedule: filterPublicAnimes(redisRes.data.todaySchedule, visCtx),
                trending: filterPublicAnimes(redisRes.data.trending, visCtx),
                popular: filterPublicAnimes(redisRes.data.popular, visCtx),
                top: filterPublicAnimes(redisRes.data.top, visCtx),
                season: filterPublicAnimes(redisRes.data.season, visCtx),
                releases: filterPublicAnimes(redisRes.data.releases, visCtx),
              };
            }
            emitCacheDiagnostic({
              domain: "home",
              event: "miss",
              status: resolveRedisReadDiagnosticStatus(redisRes),
            });

            // 3. Com AniList externo desativado, prioriza catálogo local (Neon/Turso)
            if (!isExternalAniListEnabled()) {
              try {
                const { buildLocalHomeCatalogFromDb } = await import(
                  "@/lib/catalog-server-overlay.server"
                );
                const localData = await buildLocalHomeCatalogFromDb({ visCtx });
                if (localData && localData.trending.length > 0) {
                  homeSourceStatus = "local_db";
                  return localData;
                }
              } catch (localErr) {
                console.warn(
                  "[Hikari] Falha ao carregar catálogo local da Home:",
                  localErr instanceof Error ? localErr.message : localErr,
                );
              }
            } else {
              // 3. Tenta AniList (fonte primária das prateleiras em alta/populares/temporada)
              try {
                const fetchStartedAt = Date.now();
                const aniData = await fetchHomeFromAni();
                if (
                  aniData?.source === "anilist" &&
                  aniData.trending.length > 0 &&
                  aniData.popular.length > 0 &&
                  aniData.season.length > 0
                ) {
                  scheduleRedisBackgroundWrite(
                    setRedisHomeCatalog(todayKey, aniData, fetchStartedAt),
                    "setRedisHomeCatalog",
                  );
                }
                if (aniData?.trending?.length > 0) {
                  homeSourceStatus = "rebuild";
                  return aniData;
                }
              } catch (aniErr) {
                console.warn(
                  "[Hikari] AniList indisponível, tentando reserva MyAnimeList / Jikan...",
                  aniErr instanceof Error ? aniErr.message : aniErr,
                );
              }
            }

            // 4. Tenta MyAnimeList / Jikan (reserva secundária — não gravada no Redis)
            try {
              const jikanData = await fetchHomeFromJikan();
              if (jikanData?.trending?.length > 0) {
                homeSourceStatus = "rebuild_jikan";
                return jikanData;
              }
            } catch (jikanErr) {
              console.warn(
                "[Hikari] Jikan indisponível, tentando reserva Kitsu...",
                jikanErr instanceof Error ? jikanErr.message : jikanErr,
              );
            }

            // 5. Tenta Kitsu (reserva terciária — não gravada no Redis)
            try {
              const kitsuData = await fetchHomeFromKitsu();
              if (kitsuData?.trending?.length > 0) {
                homeSourceStatus = "rebuild_kitsu";
                return kitsuData;
              }
            } catch (kitsuErr) {
              console.warn(
                "[Hikari] Kitsu indisponível, usando catálogo seguro de contingência...",
                kitsuErr instanceof Error ? kitsuErr.message : kitsuErr,
              );
            }

            throw new Error("Fontes externas da Home indisponíveis");
          },
          {
            shouldCache: (catalog) =>
              (catalog?.trending?.length ?? 0) > 0 &&
              (catalog.source === "anilist" ||
                (!isExternalAniListEnabled() && catalog.source === "local")),
            fallback: () => {
              homeSourceStatus = "fallback";
              const fallback = getEmergencyFallbackCatalog();
              return {
                ...fallback,
                todaySchedule: filterPublicAnimes(fallback.todaySchedule),
                trending: filterPublicAnimes(fallback.trending),
                popular: filterPublicAnimes(fallback.popular),
                top: filterPublicAnimes(fallback.top),
                season: filterPublicAnimes(fallback.season),
                releases: filterPublicAnimes(fallback.releases),
              };
            },
            cacheFallback: false,
          },
        ),
        import("@/lib/calendar-schedule.server")
          .then((m) => m.getTodayScheduleFromDbAndRedis())
          .catch((err) => {
            console.warn(
              "[Hikari] Falha ao consultar episódios de hoje no banco/Redis:",
              err instanceof Error ? err.message : err,
            );
            return null;
          }),
        heroPromise,
        emAltaPromise,
        visCtxPromise,
      ]);

      // A programação de hoje vem exclusivamente de PostgreSQL (catalog_airing_schedule) + Redis.
      const resolvedToday =
        dbTodaySchedule !== null
          ? dbTodaySchedule
          : filterTodayScheduleByDayKey(rawCatalog.todaySchedule, todayKey);

      const catalog: HomeCatalog = {
        ...rawCatalog,
        todaySchedule: resolvedToday,
      };

      try {
        const { applyDbCatalogOverlayToHome } = await import(
          "@/lib/catalog-server-overlay.server"
        );
        const overlaid = await applyDbCatalogOverlayToHome(catalog, {
          visCtx: sharedVisCtx,
        });
        emitCacheDiagnostic({
          domain: "home",
          event:
            homeSourceStatus === "l1_hit"
              ? "l1_hit"
              : homeSourceStatus === "redis_hit"
                ? "l2_hit"
                : homeSourceStatus === "rebuild"
                  ? "rebuild"
                  : "fallback",
          status: homeSourceStatus,
          durationMs: performance.now() - startedAt,
          count: overlaid.trending.length,
        });
        return {
          ...overlaid,
          ...(heroItems.length > 0 ? { heroItems } : {}),
          emAltaItems,
        };
      } catch (err) {
        console.warn("[Hikari] Falha ao mesclar catálogo do banco na Home:", err);
        emitCacheDiagnostic({
          domain: "home",
          event: "rebuild_failure",
          status: homeSourceStatus,
          durationMs: performance.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
          meta: { usedFallback: true },
        });
        return {
          ...catalog,
          todaySchedule: filterPublicAnimes(catalog.todaySchedule, sharedVisCtx),
          trending: filterPublicAnimes(catalog.trending, sharedVisCtx),
          popular: filterPublicAnimes(catalog.popular, sharedVisCtx),
          top: filterPublicAnimes(catalog.top, sharedVisCtx),
          season: filterPublicAnimes(catalog.season, sharedVisCtx),
          releases: filterPublicAnimes(catalog.releases, sharedVisCtx),
          ...(heroItems.length > 0
            ? { heroItems: filterPublicAnimes(heroItems, sharedVisCtx) }
            : {}),
          emAltaItems: filterPublicAnimes(emAltaItems, sharedVisCtx),
        };
      }
    },
  );

const searchSchema =
  z.object({
    q: z.string().optional(),

    genre:
      z.string().optional(),

    year:
      z.string().optional(),

    format:
      z.string().optional(),

    status:
      z.string().optional(),

    sort:
      z.string().optional(),

    page:
      z.number().optional(),

    adult:
      z.boolean().optional(),
  });

function mergeSearchItems(
  first: SlimAnime[],
  second: SlimAnime[],
): SlimAnime[] {
  const seen =
    new Set<string>();

  const result: SlimAnime[] =
    [];

  for (
    const anime of [
      ...first,
      ...second,
    ]
  ) {
    const key =
      anime.anilistId
        ? `ani-${anime.anilistId}`
        : anime.malId
          ? `mal-${anime.malId}`
          : anime.id;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    result.push(anime);
  }

  return result;
}

type SearchRequestParams =
  SearchParams & {
    adult?: boolean;
  };

async function searchAni(
  params: SearchRequestParams,
  options?: { allowBlocked?: boolean },
): Promise<SearchResult> {
  const page =
    params.page ?? 1;

  const sort =
    params.sort ||
    (
      params.q
        ? "SEARCH_MATCH"
        : "TRENDING_DESC"
    );

  const year =
    params.year
      ? Number(params.year)
      : undefined;

  const data =
    await anilistGraphQL<{
      Page: {
        pageInfo: {
          hasNextPage: boolean;
        };

        media: AniMedia[];
      };
    }>(
      `
      query Search(
        $page: Int,
        $search: String,
        $genre: String,
        $year: Int,
        $format: MediaFormat,
        $status: MediaStatus,
        $sort: [MediaSort],
        $isAdult: Boolean
      ) {
        Page(
          page: $page,
          perPage: 24
        ) {
          pageInfo {
            hasNextPage
          }

          media(
            type: ANIME,
            search: $search,
            genre: $genre,
            seasonYear: $year,
            format: $format,
            status: $status,
            sort: $sort,
            isAdult: $isAdult
          ) {
            ${CARD_FIELDS}
          }
        }
      }
      `,
      {
        page,

        search:
          params.q ||
          undefined,

        genre:
          params.adult
            ? "Hentai"
            : params.genre ||
              undefined,

        year:
          year &&
          Number.isFinite(
            year,
          )
            ? year
            : undefined,

        format:
          params.format ||
          undefined,

        status:
          params.status ||
          undefined,

        sort: [sort],

        isAdult:
          Boolean(params.adult),
      },
    );

  const rawMapped = (data.Page.media ?? [])
    .filter((anime) =>
      params.adult ? isHentaiAnime(anime) : !isAdultAnime(anime),
    )
    .map(mapAniSlim);

  const mappedItems = options?.allowBlocked
    ? rawMapped
    : filterPublicAnimes(rawMapped, await getSafePublicVisibilityCtx());

  const shouldRankByRelevance =
    !params.sort || params.sort === "SEARCH_MATCH";

  return {
    items:
      params.q && shouldRankByRelevance
        ? rankSearchResults(mappedItems, params.q)
        : mappedItems,

    page,

    hasNext:
      Boolean(
        data.Page.pageInfo
          ?.hasNextPage,
      ),

    source: "anilist",
  };
}

async function searchJikan(
  params: SearchRequestParams,
  options?: { allowBlocked?: boolean },
): Promise<SearchResult> {
  const page =
    params.page ?? 1;

  if (params.adult) {
    return {
      items: [],
      page,
      hasNext: false,
      source: "jikan",
    };
  }

  const query =
    new URLSearchParams();

  if (params.q) {
    query.set(
      "q",
      params.q,
    );
  }

  query.set(
    "page",
    String(page),
  );

  query.set(
    "limit",
    "24",
  );

  query.set(
    "sfw",
    "true",
  );

  if (params.genre) {
    query.set(
      "genres",
      params.genre,
    );
  }

  const json =
    await jikanFetch<{
      pagination?: {
        has_next_page?: boolean;
      };

      data?: JikanAnime[];
    }>(
      `/anime?${query.toString()}`,
    );

  const rawItems = (json.data ?? []).map(mapJikanSlim);
  const filtered = options?.allowBlocked
    ? rawItems
    : filterPublicAnimes(rawItems, await getSafePublicVisibilityCtx());

  return {
    items: rankSearchResults(
      filtered,
      params.q,
    ),

    page,

    hasNext:
      Boolean(
        json.pagination
          ?.has_next_page,
      ),

    source: "jikan",
  };
}

async function searchKitsu(
  params: SearchRequestParams,
  options?: { allowBlocked?: boolean },
): Promise<SearchResult> {
  const page = params.page ?? 1;
  const limit = 20;
  const offset = Math.max(0, (page - 1) * limit);

  if (!params.q) {
    return fetchBrowseFromKitsu("popular", page, params.genre, undefined, undefined, options);
  }

  let path = `/anime?filter[text]=${encodeURIComponent(params.q)}&page[limit]=${limit}&page[offset]=${offset}`;
  if (params.genre) {
    path += `&filter[categories]=${encodeURIComponent(params.genre)}`;
  }

  try {
    const json = await kitsuFetch<{
      data?: KitsuAnimeItem[];
    }>(path);

    const rawItems = (json.data ?? []).map(mapKitsuSlim);
    const filtered = options?.allowBlocked
      ? rawItems
      : filterPublicAnimes(rawItems, await getSafePublicVisibilityCtx());
    const items = rankSearchResults(
      filtered,
      params.q,
    );

    return {
      items,
      page,
      hasNext: (json.data?.length ?? 0) >= limit,
      source: "kitsu",
    };
  } catch {
    return {
      items: [],
      page,
      hasNext: false,
      source: "kitsu",
    };
  }
}

async function searchRelaxed(
  params: SearchRequestParams,
  options?: { allowBlocked?: boolean },
): Promise<SlimAnime[]> {
  const original = params.q?.trim() ?? "";
  const lowerOriginal = original.toLowerCase();
  const normalized = normalizeSearchText(original);

  if (normalized.length < 2) {
    return [];
  }

  const compact = normalized.replace(/\s/g, "");
  const candidates: string[] = [];

  // 0. Alias curado (ex.: "narto" -> "naruto", "bnha" -> "boku no hero academia")
  const aliasTarget = CURATED_ALIASES[compact]?.[0];
  if (aliasTarget && aliasTarget !== lowerOriginal) {
    candidates.push(aliasTarget);
  }

  // 1. Variante sem acentos/pontuação (quando difere do texto original)
  if (
    normalized.length >= 3 &&
    normalized !== lowerOriginal &&
    !candidates.includes(normalized)
  ) {
    candidates.push(normalized);
  }

  // 2. Redução de 1 caractere final para recuperar erros de digitação
  if (normalized.length >= 4) {
    const trimmedOne = normalized
      .slice(0, -1)
      .trim();
    if (
      trimmedOne.length >= 3 &&
      trimmedOne !== lowerOriginal &&
      !candidates.includes(trimmedOne)
    ) {
      candidates.push(trimmedOne);
    }
  }

  // 3. Variante compacta sem espaços (se ainda não houver candidata)
  if (
    compact.length >= 3 &&
    compact !== lowerOriginal &&
    !candidates.includes(compact)
  ) {
    candidates.push(compact);
  }

  // Limita estritamente a no máximo 1 variante adicional (nunca repete a busca original)
  const additionalVariant = candidates[0];
  if (!additionalVariant) {
    return [];
  }

  const searchParams: SearchRequestParams = {
    ...params,
    q: additionalVariant,
    page: 1,
  };

  let aniItems: SlimAnime[] = [];
  if (!isExternalAniListEnabled()) {
    try {
      const { queryLocalCatalogBrowseOrSearch } = await import(
        "@/lib/catalog-server-overlay.server"
      );
      const localRes = await queryLocalCatalogBrowseOrSearch({
        q: additionalVariant,
        genre: params.genre,
        year: params.year,
        format: params.format,
        status: params.status,
        page: 1,
        perPage: 24,
        adult: params.adult,
        includeBlocked: Boolean(options?.allowBlocked),
      });
      if (localRes.items.length > 0) {
        const ranked = rankSearchResults(localRes.items, original);
        return options?.allowBlocked
          ? ranked
          : filterPublicAnimes(ranked, await getSafePublicVisibilityCtx());
      }
    } catch {
      aniItems = [];
    }
  } else {
    try {
      const aniRes = await searchAni(searchParams, options);
      aniItems = aniRes.items;
      if (aniItems.length >= 3) {
        const ranked = rankSearchResults(aniItems, original);
        return options?.allowBlocked
          ? ranked
          : filterPublicAnimes(ranked, await getSafePublicVisibilityCtx());
      }
    } catch {
      aniItems = [];
    }
  }

  const fallbackResults = await Promise.allSettled([
    searchJikan(searchParams, options),
    searchKitsu(searchParams, options),
  ]);

  const jikanItems =
    fallbackResults[0].status === "fulfilled"
      ? fallbackResults[0].value.items
      : [];

  const kitsuItems =
    fallbackResults[1].status === "fulfilled"
      ? fallbackResults[1].value.items
      : [];

  const ranked = rankSearchResults(
    mergeSearchItems(
      mergeSearchItems(aniItems, jikanItems),
      kitsuItems,
    ),
    original,
  );
  return options?.allowBlocked
    ? ranked
    : filterPublicAnimes(ranked, await getSafePublicVisibilityCtx());
}

function isStrongSearchResult(
  items: SlimAnime[],
  query: string,
): boolean {
  return items.some(
    (anime) =>
      searchScore(anime, query) >= 1100,
  );
}

type MalPrefixItem = {
  id: number;
  name?: string;
  image_url?: string;
  payload?: {
    media_type?: string;
    start_year?: number | string;
    score?: string | number;
    status?: string;
  };
};

async function fetchMalPrefixItems(query: string): Promise<MalPrefixItem[]> {
  const clean = query.trim();
  if (clean.length < 2) return [];

  try {
    const res = await fetch(
      `https://myanimelist.net/search/prefix.json?type=anime&keyword=${encodeURIComponent(clean)}`,
      {
        headers: {
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(3500),
      },
    );
    if (!res.ok) return [];
    const json = (await res.json()) as {
      categories?: Array<{ type?: string; items?: MalPrefixItem[] }>;
    };
    const animeCat = json?.categories?.find((c) => c.type === "anime");
    return (animeCat?.items ?? [])
      .filter((item) => typeof item?.id === "number" && item.id > 0)
      .slice(0, 14);
  } catch {
    return [];
  }
}

async function resolveMalIdsViaAniList(
  malIds: number[],
  params: SearchRequestParams,
  options?: { allowBlocked?: boolean },
): Promise<SlimAnime[]> {
  if (malIds.length === 0) return [];

  const year = params.year ? Number(params.year) : undefined;
  try {
    const data = await anilistGraphQL<{
      Page: {
        media: AniMedia[];
      };
    }>(
      `
      query SearchByMalIds(
        $idMalIn: [Int],
        $genre: String,
        $year: Int,
        $format: MediaFormat,
        $status: MediaStatus,
        $isAdult: Boolean
      ) {
        Page(page: 1, perPage: 24) {
          media(
            type: ANIME,
            idMal_in: $idMalIn,
            genre: $genre,
            seasonYear: $year,
            format: $format,
            status: $status,
            isAdult: $isAdult
          ) {
            ${CARD_FIELDS}
          }
        }
      }
      `,
      {
        idMalIn: malIds,
        genre: params.adult ? "Hentai" : params.genre || undefined,
        year: year && Number.isFinite(year) ? year : undefined,
        format: params.format || undefined,
        status: params.status || undefined,
        isAdult: Boolean(params.adult),
      },
    );

    const mapped = (data.Page.media ?? [])
      .filter((anime) =>
        params.adult ? isHentaiAnime(anime) : !isAdultAnime(anime),
      )
      .map(mapAniSlim);
    return options?.allowBlocked
      ? mapped
      : filterPublicAnimes(mapped, await getSafePublicVisibilityCtx());
  } catch {
    return [];
  }
}

function mapMalPrefixFallback(item: MalPrefixItem): SlimAnime {
  const parsedScore = item.payload?.score
    ? Number(item.payload.score)
    : Number.NaN;
  const parsedYear = item.payload?.start_year
    ? Number(item.payload.start_year)
    : Number.NaN;
  const rawStatus = (item.payload?.status ?? "").toLowerCase();
  const status = rawStatus.includes("currently")
    ? "RELEASING"
    : rawStatus.includes("not yet")
      ? "NOT_YET_RELEASED"
      : "FINISHED";

  return {
    id: `mal-${item.id}`,
    malId: item.id,
    titles: {
      romaji: item.name ?? "",
      english: item.name ?? "",
      native: "",
    },
    cover: item.image_url ?? "",
    banner: "",
    synopsis: "",
    score: Number.isFinite(parsedScore) ? Math.round(parsedScore * 10) : null,
    popularity: null,
    genres: [],
    format: jikanFormat(item.payload?.media_type),
    status,
    episodesCount: null,
    season: null,
    year: Number.isFinite(parsedYear) ? parsedYear : null,
    trailerId: null,
    source: "jikan",
  };
}

function sortByExplicitSearchOption(
  items: SlimAnime[],
  sort: string,
): SlimAnime[] {
  if (sort === "POPULARITY_DESC") {
    return [...items].sort(
      (a, b) => (b.popularity ?? -1) - (a.popularity ?? -1),
    );
  }
  if (sort === "SCORE_DESC") {
    return [...items].sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  }
  if (sort === "START_DATE_DESC") {
    return [...items].sort((a, b) => (b.year ?? -1) - (a.year ?? -1));
  }
  if (sort === "TITLE_ROMAJI") {
    return [...items].sort((a, b) =>
      (a.titles.romaji || a.titles.english).localeCompare(
        b.titles.romaji || b.titles.english,
      ),
    );
  }
  return items;
}

async function searchDirectFast(
  params: SearchRequestParams,
  options?: { allowBlocked?: boolean },
): Promise<{
  items: SlimAnime[];
  hasNext: boolean;
  source: "anilist" | "jikan" | "kitsu" | "local";
  aniCount: number;
}> {
  const isFirstPageTextSearch =
    Boolean(params.q?.trim()) && (params.page ?? 1) === 1 && !params.adult;
  const shouldRankByRelevance =
    !params.sort || params.sort === "SEARCH_MATCH";
  const allowBlocked = Boolean(options?.allowBlocked);

  if (!isExternalAniListEnabled()) {
    const [localCatalogItems, localStructured] = await Promise.all([
      isFirstPageTextSearch && params.q
        ? import("@/lib/catalog-server-overlay.server")
            .then((m) =>
              m.searchLocalCatalogAnime(params.q!, 24, {
                includeBlocked: allowBlocked,
              }),
            )
            .catch(() => [])
        : Promise.resolve([] as SlimAnime[]),
      import("@/lib/catalog-server-overlay.server")
        .then((m) =>
          m.queryLocalCatalogBrowseOrSearch({
            q: params.q,
            genre: params.genre,
            year: params.year,
            format: params.format,
            status: params.status,
            sort: params.sort,
            page: params.page ?? 1,
            perPage: 24,
            adult: params.adult,
            includeBlocked: allowBlocked,
          }),
        )
        .catch(() => ({ items: [] as SlimAnime[], page: params.page ?? 1, hasNext: false, total: 0 })),
    ]);

    const visCtxLocal = allowBlocked
      ? EMPTY_PUBLIC_VISIBILITY_CONTEXT
      : await getSafePublicVisibilityCtx();

    const mergedLocal = mergeSearchItems(localCatalogItems, localStructured.items);
    const filteredLocal = allowBlocked
      ? mergedLocal
      : filterPublicAnimes(mergedLocal, visCtxLocal);

    if (filteredLocal.length > 0 || params.adult) {
      return {
        items: shouldRankByRelevance
          ? rankSearchResults(filteredLocal, params.q)
          : sortByExplicitSearchOption(filteredLocal, params.sort!),
        hasNext: localStructured.hasNext,
        source: "local",
        aniCount: filteredLocal.length,
      };
    }

    const fallbackSettled = await Promise.allSettled([
      searchJikan(params, options),
      searchKitsu(params, options),
    ]);
    const fallbackResults: SearchResult[] = [];
    if (fallbackSettled[0].status === "fulfilled") fallbackResults.push(fallbackSettled[0].value);
    if (fallbackSettled[1].status === "fulfilled") fallbackResults.push(fallbackSettled[1].value);

    const rawMerged = fallbackResults.reduce(
      (acc, cur) => mergeSearchItems(acc, cur.items),
      [] as SlimAnime[],
    );
    const merged = allowBlocked ? rawMerged : filterPublicAnimes(rawMerged, visCtxLocal);
    const primary = fallbackResults.find((r) => r.items.length > 0);
    return {
      items: shouldRankByRelevance
        ? rankSearchResults(merged, params.q)
        : sortByExplicitSearchOption(merged, params.sort!),
      hasNext: fallbackResults.some((r) => r.hasNext),
      source: primary?.source ?? "local",
      aniCount: merged.length,
    };
  }

  // 1. Consulta prioritariamente o AniList em paralelo com busca de prefixo MAL e catálogo local na página 1
  const [aniSettled, malPrefixItems, localCatalogItems] = await Promise.all([
    searchAni(params, options).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: null }),
    ),
    isFirstPageTextSearch
      ? fetchMalPrefixItems(params.q!)
      : Promise.resolve([] as MalPrefixItem[]),
    isFirstPageTextSearch && params.q
      ? import("@/lib/catalog-server-overlay.server")
          .then((m) =>
            m.searchLocalCatalogAnime(params.q!, 12, {
              includeBlocked: allowBlocked,
            }),
          )
          .catch(() => [])
      : Promise.resolve([] as SlimAnime[]),
  ]);

  const aniResult = aniSettled.ok ? aniSettled.value : null;
  const existingAniItems = mergeSearchItems(aniResult?.items ?? [], localCatalogItems);

  // 2. Se o prefixo encontrou títulos ausentes no AniList (ex.: busca parcial "naru" -> "Naruto"),
  // resolve seus metadados completos e popularidade no AniList via idMal_in
  let prefixResolvedItems: SlimAnime[] = [];
  if (malPrefixItems.length > 0) {
    const existingMalIds = new Set(
      existingAniItems
        .map((item) => item.malId)
        .filter((id): id is number => typeof id === "number" && id > 0),
    );
    const missingMalIds = malPrefixItems
      .map((item) => item.id)
      .filter((id) => !existingMalIds.has(id));

    if (missingMalIds.length > 0) {
      prefixResolvedItems = await resolveMalIdsViaAniList(missingMalIds, params, options);

      // Se o AniList não resolveu os itens e não há filtros estruturais incompatíveis,
      // usa os próprios itens do prefixo MAL para nunca perder a correspondência parcial.
      if (
        prefixResolvedItems.length === 0 &&
        !params.genre &&
        !params.year &&
        !params.format &&
        !params.status
      ) {
        prefixResolvedItems = malPrefixItems
          .filter((item) => missingMalIds.includes(item.id))
          .map(mapMalPrefixFallback);
      }
    }
  }

  const visCtx = allowBlocked
    ? EMPTY_PUBLIC_VISIBILITY_CONTEXT
    : await getSafePublicVisibilityCtx();

  const rawCombinedAni = mergeSearchItems(existingAniItems, prefixResolvedItems);
  const combinedAni = allowBlocked
    ? rawCombinedAni
    : filterPublicAnimes(rawCombinedAni, visCtx);

  // Se já há resultados suficientes do AniList/prefixo, ordena por relevância + popularidade
  if (combinedAni.length >= 3) {
    return {
      items: shouldRankByRelevance
        ? rankSearchResults(combinedAni, params.q)
        : sortByExplicitSearchOption(combinedAni, params.sort!),
      hasNext: aniResult?.hasNext ?? false,
      source: "anilist",
      aniCount: combinedAni.length,
    };
  }

  // 3. Fallback Jikan + Kitsu apenas quando AniList + prefixo retornaram menos de 3 resultados
  const fallbackSettled = await Promise.allSettled([
    searchJikan(params, options),
    searchKitsu(params, options),
  ]);

  const results: SearchResult[] = [];
  if (combinedAni.length > 0) {
    results.push({
      items: combinedAni,
      page: params.page ?? 1,
      hasNext: aniResult?.hasNext ?? false,
      source: "anilist",
    });
  } else if (aniResult) {
    results.push(aniResult);
  }
  if (fallbackSettled[0].status === "fulfilled") {
    results.push(fallbackSettled[0].value);
  }
  if (fallbackSettled[1].status === "fulfilled") {
    results.push(fallbackSettled[1].value);
  }

  if (results.length === 0) {
    throw new Error("Todas as fontes de pesquisa falharam");
  }

  const rawMerged = results.reduce(
    (accumulated, current) =>
      mergeSearchItems(accumulated, current.items),
    [] as SlimAnime[],
  );
  const merged = allowBlocked
    ? rawMerged
    : filterPublicAnimes(rawMerged, visCtx);

  const primaryWithItems = results.find((r) => r.items.length > 0);

  return {
    items: shouldRankByRelevance
      ? rankSearchResults(merged, params.q)
      : sortByExplicitSearchOption(merged, params.sort!),
    hasNext: results.some((result) => result.hasNext),
    source:
      primaryWithItems?.source ??
      results[0]?.source ??
      "anilist",
    aniCount: combinedAni.length,
  };
}

async function runSearchCatalogQuery(
  normalizedData: SearchRequestParams,
  options?: { allowBlocked?: boolean },
): Promise<SearchResult> {
  const allowBlocked = Boolean(options?.allowBlocked);
  const q = normalizedData.q ?? "";

  if (q) {
    const direct = await searchDirectFast(normalizedData, options);
    let items = direct.items;

    // Se o AniList já retornou 3 ou mais resultados válidos,
    // não executa busca alternativa (searchRelaxed).
    if (direct.aniCount < 3) {
      const hasStrongMatch = isStrongSearchResult(items, q);

      if (!hasStrongMatch) {
        try {
          const relaxed = await searchRelaxed(normalizedData, options);
          items = rankSearchResults(mergeSearchItems(items, relaxed), q);
        } catch {
          // Mantém os resultados diretos já encontrados.
        }
      }
    }

    const finalItems = allowBlocked
      ? items.slice(0, 24)
      : filterPublicAnimes(items, await getSafePublicVisibilityCtx()).slice(0, 24);

    return {
      items: finalItems,
      page: normalizedData.page ?? 1,
      hasNext: direct.hasNext,
      source: direct.source,
    };
  }

  if (!isExternalAniListEnabled()) {
    try {
      const { queryLocalCatalogBrowseOrSearch } = await import(
        "@/lib/catalog-server-overlay.server"
      );
      const localRes = await queryLocalCatalogBrowseOrSearch({
        genre: normalizedData.genre,
        year: normalizedData.year,
        format: normalizedData.format,
        status: normalizedData.status,
        sort: normalizedData.sort,
        page: normalizedData.page ?? 1,
        perPage: 24,
        adult: normalizedData.adult,
        includeBlocked: allowBlocked,
      });
      if (localRes.items.length > 0 || normalizedData.adult) {
        return {
          items: localRes.items,
          page: localRes.page,
          hasNext: localRes.hasNext,
          source: "local",
        };
      }
    } catch {
      // fall through to Jikan/Kitsu
    }

    try {
      return await searchJikan(normalizedData, options);
    } catch {
      return await searchKitsu(normalizedData, options);
    }
  }

  try {
    const aniResult = await searchAni(normalizedData, options);

    if (aniResult.items.length >= 3 || normalizedData.adult) {
      return aniResult;
    }

    const [jikanRes, kitsuRes] = await Promise.allSettled([
      searchJikan(normalizedData, options),
      searchKitsu(normalizedData, options),
    ]);

    const jikanItems =
      jikanRes.status === "fulfilled" ? jikanRes.value.items : [];
    const kitsuItems =
      kitsuRes.status === "fulfilled" ? kitsuRes.value.items : [];

    const rawMerged = mergeSearchItems(
      mergeSearchItems(aniResult.items, jikanItems),
      kitsuItems,
    );
    const merged = allowBlocked
      ? rawMerged
      : filterPublicAnimes(rawMerged, await getSafePublicVisibilityCtx());

    return {
      items: merged.slice(0, 24),
      page: normalizedData.page ?? 1,
      hasNext:
        aniResult.hasNext ||
        (jikanRes.status === "fulfilled" && jikanRes.value.hasNext) ||
        (kitsuRes.status === "fulfilled" && kitsuRes.value.hasNext),
      source:
        aniResult.items.length > 0
          ? "anilist"
          : jikanItems.length > 0
            ? "jikan"
            : "kitsu",
    };
  } catch {
    try {
      return await searchJikan(normalizedData, options);
    } catch {
      return await searchKitsu(normalizedData, options);
    }
  }
}

const ADAPTIVE_GATE_ERROR_PREFIX_RE =
  /^(CHALLENGE_REQUIRED|STEP_UP_REQUIRED|RATE_LIMITED|TOO_MANY_REQUESTS):/;

function isAdaptiveGateThrownError(error: unknown): boolean {
  return (
    error instanceof Error && ADAPTIVE_GATE_ERROR_PREFIX_RE.test(error.message)
  );
}

async function assertSearchCatalogMissAllowed(options?: {
  requestOverride?: Request | null;
  evaluateGateOverride?: typeof import("@/lib/security/adaptive-gate.server").evaluateAdaptiveGate;
}): Promise<void> {
  if (typeof window !== "undefined") return;

  let request: Request | null = options?.requestOverride ?? null;
  if (!request) {
    try {
      const { getRequest } = await import("@tanstack/react-start/server");
      request = getRequest() ?? null;
    } catch {
      request = null;
    }
  }
  if (!request) return;

  const evaluateFn =
    options?.evaluateGateOverride ??
    (await import("@/lib/security/adaptive-gate.server")).evaluateAdaptiveGate;
  const gate = await evaluateFn({
    request,
    scope: "search_catalog_miss",
  });
  if (gate.status !== "allow") {
    throw new Error(
      `${gate.code ?? "CHALLENGE_REQUIRED"}: ${
        gate.message ?? "Verificação de segurança necessária para continuar."
      }`,
    );
  }
}

export async function executeSearchCatalog(
  data: z.infer<typeof searchSchema>,
  options?: {
    allowBlocked?: boolean;
    redisOverride?: RedisEvalClient | null;
    queryFn?: (normalized: SearchRequestParams) => Promise<SearchResult>;
    requestOverride?: Request | null;
    evaluateGateOverride?: typeof import("@/lib/security/adaptive-gate.server").evaluateAdaptiveGate;
  },
): Promise<SearchResult> {
  const allowBlocked = Boolean(options?.allowBlocked);
  const startedAt = performance.now();
  const normalizedData: SearchRequestParams = {
    q: data.q?.trim() || undefined,
    genre: data.genre?.trim() || undefined,
    year: data.year?.trim() || undefined,
    format: data.format?.trim() || undefined,
    status: data.status?.trim() || undefined,
    sort: data.sort?.trim() || undefined,
    page: data.page ?? 1,
    adult: data.adult ? true : undefined,
  };

  if (allowBlocked) {
    const rawResult = options?.queryFn
      ? await options.queryFn(normalizedData)
      : await runSearchCatalogQuery(normalizedData, {
          allowBlocked: true,
        });
    try {
      const { applyDbCatalogOverlayToSlimList } = await import(
        "@/lib/catalog-server-overlay.server"
      );
      const overlaid = await applyDbCatalogOverlayToSlimList(rawResult.items, {
        includeBlocked: true,
        redisOverride: options?.redisOverride,
      });
      return {
        ...rawResult,
        items: sortByHasEpisodeFirst(overlaid),
      };
    } catch {
      return rawResult;
    }
  }

  const key = `search:v5:${JSON.stringify({
    ...normalizedData,
    q: normalizedData.q?.toLowerCase(),
  })}`;

  const searchParams = {
    q: normalizedData.q,
    genre: normalizedData.genre,
    year: normalizedData.year,
    format: normalizedData.format,
    status: normalizedData.status,
    sort: normalizedData.sort,
    page: normalizedData.page,
  };

  let sourceStatus = "l1_hit";
  const result = await withCache<SearchResult>(
    key,
    async () => {
      sourceStatus = "miss";
      try {
        const l2Read = await getRedisPublicSearchWithFence(searchParams, {
          redisOverride: options?.redisOverride,
        });
        if (l2Read.status === "hit" && l2Read.data) {
          sourceStatus = "redis_hit";
          return l2Read.data;
        }
        emitCacheDiagnostic({
          domain: "public_search",
          event: "miss",
          status: resolveRedisReadDiagnosticStatus(l2Read),
          meta: { page: normalizedData.page ?? 1 },
        });
        await assertSearchCatalogMissAllowed({
          requestOverride: options?.requestOverride,
          evaluateGateOverride: options?.evaluateGateOverride,
        });
        const fresh = options?.queryFn
          ? await options.queryFn(normalizedData)
          : await runSearchCatalogQuery(normalizedData, { allowBlocked: false });
        sourceStatus = "rebuild";
        if (l2Read.status === "miss" && l2Read.gens && fresh.items.length > 0) {
          scheduleRedisBackgroundWrite(
            setRedisPublicSearchWithFence(searchParams, fresh, l2Read.gens, {
              redisOverride: options?.redisOverride,
            }),
            "setRedisPublicSearchWithFence",
          );
        }
        return fresh;
      } catch (err) {
        if (isAdaptiveGateThrownError(err)) {
          throw err;
        }
        emitCacheDiagnostic({
          domain: "public_search",
          event: "miss",
          status: isRedisTimeoutError(err) ? "timeout" : "failed",
          meta: { page: normalizedData.page ?? 1 },
        });
        await assertSearchCatalogMissAllowed({
          requestOverride: options?.requestOverride,
          evaluateGateOverride: options?.evaluateGateOverride,
        });
        sourceStatus = "rebuild_fallback";
        return options?.queryFn
          ? options.queryFn(normalizedData)
          : runSearchCatalogQuery(normalizedData, { allowBlocked: false });
      }
    },
    {
      shouldCache: (res, stale) =>
        res.items.length > 0 || !stale || stale.items.length === 0,
      fallback: (err) => {
        if (isAdaptiveGateThrownError(err)) {
          throw err;
        }
        return {
          items: [],
          page: normalizedData.page ?? 1,
          hasNext: false,
          source: "anilist" as const,
        };
      },
    },
  );

  const visCtx = await getSafePublicVisibilityCtx(options?.redisOverride);
  const visibleCachedItems = filterPublicAnimes(result.items, visCtx);

  try {
    const { applyDbCatalogOverlayToSlimList } = await import(
      "@/lib/catalog-server-overlay.server"
    );
    const overlaid = await applyDbCatalogOverlayToSlimList(visibleCachedItems, {
      visCtx,
      redisOverride: options?.redisOverride,
    });
    const finalItems = sortByHasEpisodeFirst(overlaid);
    emitCacheDiagnostic({
      domain: "public_search",
      event:
        sourceStatus === "l1_hit"
          ? "l1_hit"
          : sourceStatus === "redis_hit"
            ? "l2_hit"
            : sourceStatus === "rebuild_fallback"
              ? "fallback"
              : "rebuild",
      status: sourceStatus,
      count: finalItems.length,
      durationMs: performance.now() - startedAt,
      meta: { page: normalizedData.page ?? 1 },
    });
    return {
      ...result,
      items: finalItems,
    };
  } catch {
    return {
      ...result,
      items: visibleCachedItems,
    };
  }
}

export const searchCatalog = createServerFn({
  method: "GET",
})
  .validator(searchSchema)
  .handler(async ({ data }) => executeSearchCatalog(data));

/*
 * 🔞 CATÁLOGO +18
 *
 * Este catálogo é separado
 * do conteúdo normal da Home,
 * busca e categorias.
 */
export type AdultCatalogResult = SearchResult & {
  recentItems?: SlimAnime[];
};

export type AdultTagCatalog = {
  items: SlimAnime[];
  tags: {
    name: string;
    count: number;
    animeIds: string[];
  }[];
};

const ADULT_CATALOG_ALLOWED_SORTS = [
  "TRENDING_DESC",
  "POPULARITY_DESC",
  "SCORE_DESC",
  "START_DATE_DESC",
  "UPDATED_AT_DESC",
] as const;

type AdultCatalogAllowedSort = (typeof ADULT_CATALOG_ALLOWED_SORTS)[number];

export type AdultCatalogParams = {
  page?: number;
  perPage?: number;
  sort?: AdultCatalogAllowedSort;
  tag?: string;
  year?: number;
  format?: string;
  status?: string;
  includeRecent?: boolean;
};

type NormalizedAdultCatalogParams = {
  page: number;
  perPage: number;
  sort: AdultCatalogAllowedSort;
  tag?: string;
  year?: number;
  format?: string;
  status?: string;
  includeRecent: boolean;
};

const adultCatalogInputSchema = z
  .object({
    page: z.number().int().min(1).max(50).optional(),
    perPage: z.number().int().min(1).max(50).optional(),
    sort: z.enum(ADULT_CATALOG_ALLOWED_SORTS).optional(),
    tag: z.string().trim().max(80).optional(),
    year: z.number().int().min(1950).max(2100).optional(),
    format: z.string().trim().max(32).optional(),
    status: z.string().trim().max(32).optional(),
    includeRecent: z.boolean().optional(),
  })
  .optional();

const adultL1Meta = new Map<
  string,
  { visibilityEpoch?: number; gen?: string }
>();

const adultCatalogInFlight = new Map<
  string,
  Promise<CoordinatedAdultCacheResult<AdultCatalogResult>>
>();

const adultTagsInFlight = new Map<
  string,
  Promise<CoordinatedAdultCacheResult<AdultTagCatalog>>
>();

const ADULT_L1_STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function createAdultDomainL1Store<T>(): AdultL1Store<T> {
  return {
    get: (key) => {
      const domainMap = getDomainCache("adult");
      const entry = domainMap.get(key);
      if (!entry) return undefined;
      const meta = adultL1Meta.get(key);
      return {
        at: entry.at,
        data: entry.data as T,
        visibilityEpoch: meta?.visibilityEpoch,
        gen: meta?.gen,
      };
    },
    set: (key, entry) => {
      const domainMap = getDomainCache("adult");
      if (domainMap.has(key)) {
        domainMap.delete(key);
      } else {
        while (domainMap.size >= MAX_DOMAIN_ENTRIES) {
          const oldestKey = domainMap.keys().next().value;
          if (oldestKey === undefined) break;
          domainMap.delete(oldestKey);
          adultL1Meta.delete(oldestKey);
        }
      }
      domainMap.set(key, {
        at: entry.at,
        data: entry.data,
      });
      adultL1Meta.set(key, {
        visibilityEpoch: entry.visibilityEpoch,
        gen: entry.gen,
      });
    },
    delete: (key) => {
      domainCaches.get("adult")?.delete(key);
      adultL1Meta.delete(key);
    },
  };
}

function normalizeAdultCatalogParams(
  input?: AdultCatalogParams,
): NormalizedAdultCatalogParams {
  const page =
    typeof input?.page === "number" && Number.isFinite(input.page)
      ? Math.min(50, Math.max(1, Math.floor(input.page)))
      : 1;
  const perPage =
    typeof input?.perPage === "number" && Number.isFinite(input.perPage)
      ? Math.min(50, Math.max(1, Math.floor(input.perPage)))
      : 30;
  const sort: AdultCatalogAllowedSort =
    input?.sort && ADULT_CATALOG_ALLOWED_SORTS.includes(input.sort)
      ? input.sort
      : "TRENDING_DESC";
  const tag = input?.tag?.trim() || undefined;
  const year =
    typeof input?.year === "number" && Number.isFinite(input.year)
      ? Math.floor(input.year)
      : undefined;
  const format = input?.format?.trim() || undefined;
  const status = input?.status?.trim() || undefined;
  const includeRecent =
    typeof input?.includeRecent === "boolean"
      ? input.includeRecent
      : page === 1 &&
        !tag &&
        year === undefined &&
        !format &&
        !status &&
        sort === "TRENDING_DESC";

  return {
    page,
    perPage,
    sort,
    tag,
    year,
    format,
    status,
    includeRecent,
  };
}

function buildAdultCatalogScopeHash(
  params: NormalizedAdultCatalogParams,
): string {
  return hashAdultScope(
    JSON.stringify({
      page: params.page,
      perPage: params.perPage,
      sort: params.sort,
      tag: params.tag ?? null,
      year: params.year ?? null,
      format: params.format ?? null,
      status: params.status ?? null,
      includeRecent: params.includeRecent,
    }),
  );
}

function isValidSlimAnimeList(list: unknown): list is SlimAnime[] {
  return (
    Array.isArray(list) &&
    list.every(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as SlimAnime).id === "string" &&
        (item as SlimAnime).id.length > 0 &&
        Boolean((item as SlimAnime).titles) &&
        typeof (item as SlimAnime).titles === "object",
    )
  );
}

function isValidAdultCatalogResult(
  value: unknown,
): value is AdultCatalogResult {
  if (!value || typeof value !== "object") return false;
  const obj = value as Partial<AdultCatalogResult>;
  if (!isValidSlimAnimeList(obj.items)) return false;
  if (typeof obj.page !== "number" || !Number.isFinite(obj.page)) return false;
  if (typeof obj.hasNext !== "boolean") return false;
  if (obj.recentItems !== undefined && !isValidSlimAnimeList(obj.recentItems)) {
    return false;
  }
  return (
    obj.items.length > 0 ||
    (Array.isArray(obj.recentItems) && obj.recentItems.length > 0)
  );
}

export type AdultCatalogDeps = {
  redis?: RedisEvalClient | null;
  cooldownState?: AdultRedisCooldownState;
  l1Store?: AdultL1Store<AdultCatalogResult>;
  inFlightMap?: Map<
    string,
    Promise<CoordinatedAdultCacheResult<AdultCatalogResult>>
  >;
  getVisibilityState?: () => Promise<{
    ctx: VisibilityIndexContext;
    healthy: boolean;
    epoch: number;
    getEpoch?: () => number;
  }>;
  fetchPage?: (params: NormalizedAdultCatalogParams) => Promise<{
    media: AniMedia[];
    hasNextPage: boolean;
  }>;
  fetchRecent?: (visCtx: VisibilityIndexContext) => Promise<SlimAnime[]>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  lockPollAttempts?: number;
  lockPollIntervalMs?: number;
  rethrowOnError?: boolean;
};

export async function executeFetchAdultCatalog(
  input?: AdultCatalogParams,
  deps?: AdultCatalogDeps,
): Promise<AdultCatalogResult> {
  const normalized = normalizeAdultCatalogParams(input);
  const scopeHash = buildAdultCatalogScopeHash(normalized);
  const l1Key = `adult-catalog:v3:${scopeHash}`;
  const redisKey = buildAdultCatalogRedisKey(scopeHash);
  const lockKey = buildAdultLockRedisKey(`catalog:${scopeHash}`);

  const visState = await (
    deps?.getVisibilityState ?? getSafePublicVisibilityState
  )();

  if (!isExternalAniListEnabled() && !deps?.fetchPage) {
    try {
      const { queryLocalCatalogBrowseOrSearch } = await import(
        "@/lib/catalog-server-overlay.server"
      );
      const localAdult = await queryLocalCatalogBrowseOrSearch({
        genre: normalized.tag,
        year: normalized.year,
        format: normalized.format,
        status: normalized.status,
        sort: normalized.sort,
        page: normalized.page,
        perPage: normalized.perPage,
        adult: true,
        visCtx: visState.ctx,
        redisOverride: deps?.redis,
      });
      return {
        items: localAdult.items,
        recentItems: [],
        page: normalized.page,
        hasNext: localAdult.hasNext,
        source: "local",
      };
    } catch {
      return {
        items: [],
        recentItems: [],
        page: normalized.page,
        hasNext: false,
        source: "local",
      };
    }
  }

  const fetchPageFn =
    deps?.fetchPage ??
    (async (params: NormalizedAdultCatalogParams) => {
      const data = await anilistGraphQL<{
        Page: {
          pageInfo: {
            hasNextPage: boolean;
          };
          media: AniMedia[];
        };
      }>(
        `
        query AdultCatalog(
          $page: Int!,
          $perPage: Int!,
          $sort: [MediaSort],
          $tag: String,
          $seasonYear: Int,
          $format: MediaFormat,
          $status: MediaStatus
        ) {
          Page(
            page: $page,
            perPage: $perPage
          ) {
            pageInfo {
              hasNextPage
            }

            media(
              type: ANIME,
              isAdult: true,
              genre: "Hentai",
              sort: $sort,
              tag: $tag,
              seasonYear: $seasonYear,
              format: $format,
              status: $status
            ) {
              ${CARD_FIELDS}
            }
          }
        }
        `,
        {
          page: params.page,
          perPage: params.perPage,
          sort: [params.sort],
          ...(params.tag ? { tag: params.tag } : {}),
          ...(params.year ? { seasonYear: params.year } : {}),
          ...(params.format ? { format: params.format } : {}),
          ...(params.status ? { status: params.status } : {}),
        },
      );

      return {
        media: data.Page.media ?? [],
        hasNextPage: Boolean(data.Page.pageInfo?.hasNextPage),
      };
    });

  const fetchRecentFn =
    deps?.fetchRecent ??
    ((visCtx: VisibilityIndexContext) =>
      fetchRecentAdultReleasesFromAni(visCtx).catch(() => []));

  try {
    const coordinated = await runCoordinatedAdultCache<AdultCatalogResult>({
      l1Key,
      redisKey,
      genKey: ADULT_CATALOG_GEN_KEY,
      lockKey,
      l1Store: deps?.l1Store ?? createAdultDomainL1Store<AdultCatalogResult>(),
      inFlightMap: deps?.inFlightMap ?? adultCatalogInFlight,
      l1FreshTtlMs: ADULT_CATALOG_L1_TTL_MS,
      l1StaleMaxAgeMs: ADULT_L1_STALE_MAX_AGE_MS,
      redisTtlSec: ADULT_CATALOG_REDIS_TTL_SEC,
      lockTtlSec: ADULT_LOCK_TTL_SEC,
      validate: isValidAdultCatalogResult,
      getVisibilityEpoch: () =>
        visState.getEpoch ? visState.getEpoch() : visState.epoch,
      visibilityHealthy: visState.healthy,
      redisOverride: deps?.redis,
      cooldownState: deps?.cooldownState,
      now: deps?.now,
      sleep: deps?.sleep,
      lockPollAttempts: deps?.lockPollAttempts,
      lockPollIntervalMs: deps?.lockPollIntervalMs,
      build: async () => {
        const latestVisState = await (
          deps?.getVisibilityState ?? getSafePublicVisibilityState
        )();
        const pageResult = await fetchPageFn(normalized);
        const items = filterPublicAnimes(
          (pageResult.media ?? [])
            .filter(
              (anime) =>
                isHentaiAnime(anime) &&
                !isConfirmedDonghuaOrigin(anime.countryOfOrigin),
            )
            .map(mapAniSlim),
          latestVisState.ctx,
        );

        const recentItems = normalized.includeRecent
          ? filterPublicAnimes(
              await fetchRecentFn(latestVisState.ctx),
              latestVisState.ctx,
            )
          : [];

        return {
          items,
          recentItems,
          page: normalized.page,
          hasNext: Boolean(pageResult.hasNextPage),
          source: "anilist" as const,
        };
      },
    });

    const latestVis = await (
      deps?.getVisibilityState ?? getSafePublicVisibilityState
    )();
    return {
      ...coordinated.data,
      items: filterPublicAnimes(coordinated.data.items, latestVis.ctx),
      recentItems: filterPublicAnimes(
        coordinated.data.recentItems ?? [],
        latestVis.ctx,
      ),
    };
  } catch (err) {
    if (deps?.rethrowOnError) {
      throw err;
    }
    console.warn("[Hikari] Catálogo adulto temporariamente indisponível:", err);
    return {
      items: [],
      recentItems: [],
      page: normalized.page,
      hasNext: false,
      source: "anilist" as const,
    };
  }
}

export const fetchAdultCatalog = createServerFn({
  method: "GET",
})
  .validator(adultCatalogInputSchema)
  .handler(async ({ data }) => executeFetchAdultCatalog(data));

const MAIN_ADULT_TAGS = [
  { name: "Anal", type: "tag", aliases: ["Anal Sex"] },
  { name: "Boquete", type: "tag", aliases: ["Fellatio"] },
  { name: "Harém", type: "tag", aliases: ["Female Harem", "Male Harem", "Mixed Gender Harem"] },
  { name: "Incesto", type: "tag", aliases: ["Incest"] },
  { name: "Lactante", type: "tag", aliases: ["Lactation"] },
  { name: "Milf", type: "tag", aliases: ["MILF"] },
  { name: "Futanari", type: "tag", aliases: ["Futanari"] },
  { name: "Ecchi", type: "genre", aliases: ["Ecchi"] },
  { name: "Yuri", type: "tag", aliases: ["Yuri"] },
  { name: "Yaoi", type: "tag", aliases: ["Boys' Love"] },
  { name: "Romance", type: "genre", aliases: ["Romance"] },
  { name: "Masturbação", type: "tag", aliases: ["Masturbation"] },
  { name: "Orgia", type: "tag", aliases: ["Group Sex"] },
  { name: "Peitões", type: "tag", aliases: ["Large Breasts"] },
  { name: "Brinquedos", type: "tag", aliases: ["Sex Toys"] },
  { name: "BDSM", type: "tag", aliases: ["Bondage"] },
  { name: "Cunnilingus", type: "tag", aliases: ["Cunnilingus"] },
  { name: "Tentáculos", type: "tag", aliases: ["Tentacles"] },
  { name: "NTR", type: "tag", aliases: ["Netorare"] },
  { name: "Netorare", type: "tag", aliases: ["Netorare"] },
  { name: "Cosplay", type: "tag", aliases: ["Cosplay"] },
  { name: "Voyeur", type: "tag", aliases: ["Voyeur"] },
  { name: "Exibicionismo", type: "tag", aliases: ["Exhibitionism"] },
  { name: "Vida Escolar", type: "tag", aliases: ["School"] },
  { name: "Professora", type: "tag", aliases: ["Teacher"] },
  { name: "Boobjob", type: "tag", aliases: ["Boobjob"] },
  { name: "Empregada", type: "tag", aliases: ["Maids"] },
  { name: "Handjob", type: "tag", aliases: ["Handjob"] },
  { name: "Human Pet", type: "tag", aliases: ["Human Pet"] },
  { name: "Sumata", type: "tag", aliases: ["Sumata"] },
  { name: "Office / Escritório", type: "tag", aliases: ["Office"] },
  { name: "Comédia", type: "genre", aliases: ["Comedy"] },
  { name: "Magia", type: "tag", aliases: ["Magic"] },
  { name: "Elfos", type: "tag", aliases: ["Elf"] },
  { name: "Demônios", type: "tag", aliases: ["Demons"] },
  { name: "Vampiros", type: "tag", aliases: ["Vampire"] },
  { name: "Terror", type: "genre", aliases: ["Horror"] },
  { name: "Virgem", type: "tag", aliases: ["Virginity"] },
  { name: "Esporte", type: "genre", aliases: ["Sports"] },
  { name: "Ahegao", type: "tag", aliases: ["Ahegao"] },
] as const;

const ADULT_FEATURED_TAGS = [
  "Anal", "Boquete", "Harém", "Incesto", "Lactante", "Milf", "Futanari", "Ecchi", "Yuri", "Yaoi", "Romance", "Masturbação", "Orgia", "Peitões", "Brinquedos", "BDSM", "Cunnilingus", "Tentáculos", "NTR", "Netorare", "Cosplay", "Voyeur", "Exibicionismo", "Vida Escolar", "Professora", "Boobjob", "Empregada", "Handjob", "Human Pet", "Sumata", "Office / Escritório", "Comédia", "Magia", "Elfos", "Demônios", "Vampiros", "Terror", "Virgem", "Esporte", "Ahegao",
] as const;

const ADULT_REMOVED_TAGS = new Set([
  "travesti",
  "trans",
  "super poderes",
  "mistério",
  "ninjas",
  "monstros",
  "gay",
]);

function normalizeAdultTagName(name: string): string {
  return name.trim().toLowerCase();
}

function isValidAdultTagCatalog(value: unknown): value is AdultTagCatalog {
  if (!value || typeof value !== "object") return false;
  const obj = value as Partial<AdultTagCatalog>;
  if (!isValidSlimAnimeList(obj.items) || obj.items.length === 0) return false;
  if (!Array.isArray(obj.tags) || obj.tags.length === 0) return false;
  return obj.tags.every(
    (tag) =>
      Boolean(tag) &&
      typeof tag === "object" &&
      typeof tag.name === "string" &&
      typeof tag.count === "number" &&
      Array.isArray(tag.animeIds),
  );
}

export type AdultTagsDeps = {
  redis?: RedisEvalClient | null;
  cooldownState?: AdultRedisCooldownState;
  l1Store?: AdultL1Store<AdultTagCatalog>;
  inFlightMap?: Map<
    string,
    Promise<CoordinatedAdultCacheResult<AdultTagCatalog>>
  >;
  getVisibilityState?: () => Promise<{
    ctx: VisibilityIndexContext;
    healthy: boolean;
    epoch: number;
    getEpoch?: () => number;
  }>;
  fetchFirstPage?: () => Promise<{
    hasNextPage: boolean;
    media: AniMedia[];
  }>;
  fetchBatchPages?: (
    pages: number[],
  ) => Promise<
    Record<
      string,
      {
        pageInfo: { hasNextPage: boolean };
        media: AniMedia[];
      }
    >
  >;
  fetchTagPage?: (alias: string) => Promise<AniMedia[]>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  lockPollAttempts?: number;
  lockPollIntervalMs?: number;
  rethrowOnError?: boolean;
};

export async function executeFetchAdultTags(
  deps?: AdultTagsDeps,
): Promise<AdultTagCatalog> {
  const l1Key = "adult-tags:v11";
  const redisKey = ADULT_TAGS_REDIS_KEY;
  const lockKey = buildAdultLockRedisKey("tags:v1");

  const visState = await (
    deps?.getVisibilityState ?? getSafePublicVisibilityState
  )();

  if (!isExternalAniListEnabled() && !deps?.fetchFirstPage) {
    let localItems: SlimAnime[] = [];
    try {
      const { queryLocalCatalogBrowseOrSearch } = await import(
        "@/lib/catalog-server-overlay.server"
      );
      const localAdult = await queryLocalCatalogBrowseOrSearch({
        adult: true,
        page: 1,
        perPage: 48,
        visCtx: visState.ctx,
        redisOverride: deps?.redis,
      });
      localItems = localAdult.items;
    } catch {
      localItems = [];
    }
    return {
      items: localItems,
      tags: MAIN_ADULT_TAGS.map((t) => ({
        name: t.name,
        count: 0,
        animeIds: [],
      })),
    };
  }

  const sleepFn =
    deps?.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const fetchFirstPageFn =
    deps?.fetchFirstPage ??
    (async () => {
      const firstPage = await anilistGraphQL<{
        Page: {
          pageInfo: {
            hasNextPage: boolean;
          };
          media: AniMedia[];
        };
      }>(
        `
        query AdultTagsFirst {
          Page(
            page: 1,
            perPage: 50
          ) {
            pageInfo {
              hasNextPage
            }

            media(
              type: ANIME,
              isAdult: true,
              genre: "Hentai",
              sort: TRENDING_DESC
            ) {
              ${CARD_FIELDS}
            }
          }
        }
        `,
      );

      return {
        hasNextPage: Boolean(firstPage.Page.pageInfo?.hasNextPage),
        media: firstPage.Page.media ?? [],
      };
    });

  const fetchBatchPagesFn =
    deps?.fetchBatchPages ??
    (async (pages: number[]) => {
      const pageFields = pages
        .map(
          (page) => `
            page${page}: Page(
              page: ${page},
              perPage: 50
            ) {
              pageInfo {
                hasNextPage
              }

              media(
                type: ANIME,
                isAdult: true,
                genre: "Hentai",
                sort: TRENDING_DESC
              ) {
                ${CARD_FIELDS}
              }
            }
          `,
        )
        .join("\n");

      return anilistGraphQL<
        Record<
          string,
          {
            pageInfo: {
              hasNextPage: boolean;
            };
            media: AniMedia[];
          }
        >
      >(
        `
        query AdultTagsBatch {
          ${pageFields}
        }
        `,
      );
    });

  const fetchTagPageFn =
    deps?.fetchTagPage ??
    (async (alias: string) => {
      const result = await anilistGraphQL<{
        Page: {
          media: AniMedia[];
        };
      }>(
        `
        query AdultTagFallback(
          $tag: String
        ) {
          Page(
            page: 1,
            perPage: 50
          ) {
            media(
              type: ANIME,
              genre: "Hentai",
              tag: $tag,
              sort: TRENDING_DESC
            ) {
              ${CARD_FIELDS}
            }
          }
        }
        `,
        { tag: alias },
      );

      return result.Page.media ?? [];
    });

  try {
    const coordinated = await runCoordinatedAdultCache<AdultTagCatalog>({
      l1Key,
      redisKey,
      genKey: ADULT_TAGS_GEN_KEY,
      lockKey,
      l1Store: deps?.l1Store ?? createAdultDomainL1Store<AdultTagCatalog>(),
      inFlightMap: deps?.inFlightMap ?? adultTagsInFlight,
      l1FreshTtlMs: ADULT_TAGS_L1_TTL_MS,
      l1StaleMaxAgeMs: ADULT_L1_STALE_MAX_AGE_MS,
      redisTtlSec: ADULT_TAGS_REDIS_TTL_SEC,
      lockTtlSec: ADULT_TAGS_LOCK_TTL_SEC,
      validate: isValidAdultTagCatalog,
      getVisibilityEpoch: () =>
        visState.getEpoch ? visState.getEpoch() : visState.epoch,
      visibilityHealthy: visState.healthy,
      redisOverride: deps?.redis,
      cooldownState: deps?.cooldownState,
      now: deps?.now,
      sleep: sleepFn,
      lockPollAttempts: deps?.lockPollAttempts,
      lockPollIntervalMs: deps?.lockPollIntervalMs,
      build: async () => {
        const visCtxInner = (
          await (deps?.getVisibilityState ?? getSafePublicVisibilityState)()
        ).ctx;

        const allMedia = new Map<number, AniMedia>();

        const isAllowedAdultMedia = (anime: AniMedia): boolean =>
          !isConfirmedDonghuaOrigin(anime.countryOfOrigin) &&
          !isPubliclyBlockedAnime(
            {
              id: String(anime.id),
              anilistId: anime.id,
              malId: anime.idMal ?? null,
              countryOfOrigin: anime.countryOfOrigin ?? null,
            },
            visCtxInner,
          );

        const addMedia = (media: AniMedia[] | null | undefined) => {
          for (const anime of media ?? []) {
            if (isHentaiAnime(anime) && isAllowedAdultMedia(anime)) {
              allMedia.set(anime.id, anime);
            }
          }
        };

        // Busca complementar: alguns títulos com gênero Hentai
        // podem vir do AniList sem isAdult=true. Eles ainda precisam
        // entrar no catálogo de tags para que a tag seja contabilizada.
        const addFallbackMedia = (media: AniMedia[] | null | undefined) => {
          for (const anime of media ?? []) {
            const isHentaiByGenre = (anime.genres ?? []).some(
              (genre) => normalizeAdultTagName(genre) === "hentai",
            );

            if (isHentaiByGenre && isAllowedAdultMedia(anime)) {
              allMedia.set(anime.id, anime);
            }
          }
        };

        /*
         * Primeira página.
         * Fazemos uma requisição separada
         * para descobrir se existem mais páginas.
         */
        const firstPage = await fetchFirstPageFn();
        addMedia(firstPage.media);

        let nextPage = 2;
        let hasNextPage = Boolean(firstPage.hasNextPage);

        /*
         * Em vez de fazer uma requisição
         * para cada página, agrupamos
         * 5 páginas em uma única query.
         */
        const batchSize = 5;

        while (hasNextPage) {
          const pages = Array.from(
            { length: batchSize },
            (_, index) => nextPage + index,
          );

          let data: Record<
            string,
            {
              pageInfo: {
                hasNextPage: boolean;
              };
              media: AniMedia[];
            }
          > | null = null;

          try {
            data = await fetchBatchPagesFn(pages);
          } catch {
            hasNextPage = false;
            break;
          }

          if (!data) {
            hasNextPage = false;
            break;
          }

          hasNextPage = false;

          for (const page of pages) {
            const result = data[`page${page}`];

            if (!result) {
              continue;
            }

            addMedia(result.media);

            if (result.pageInfo?.hasNextPage) {
              hasNextPage = true;
            }
          }

          nextPage += batchSize;

          /*
           * Pequena pausa entre os lotes
           * para evitar muitas requisições
           * em sequência.
           */
          if (hasNextPage) {
            await sleepFn(750);
          }
        }

        /*
         * Algumas tags específicas podem não aparecer no primeiro
         * conjunto do catálogo adulto. Consultamos diretamente
         * as tags oficiais do AniList, sem criar aliases inventados.
         */
        const fallbackTags = MAIN_ADULT_TAGS.filter(
          (tag) => tag.type === "tag",
        );

        // Não consulte todas as tags em paralelo: isso dispara o rate limit
        // do AniList e provoca 429 (Too Many Requests).
        // Uma página por tag já basta para descobrir se existem resultados.
        for (const mainTag of fallbackTags) {
          const alias = mainTag.aliases[0];

          if (!alias) {
            continue;
          }

          try {
            const mediaList = await fetchTagPageFn(alias);
            addFallbackMedia(mediaList);
            await sleepFn(350);
          } catch {
            // Um erro em uma tag não interrompe as demais.
          }
        }

        const media = Array.from(allMedia.values());
        const items = filterPublicAnimes(media.map(mapAniSlim), visCtxInner);
        const visibleBuildIds = new Set<string>(
          items.map((item) => String(item.id)),
        );

        const tags = MAIN_ADULT_TAGS.map((mainTag) => {
          const aliases = new Set(
            [mainTag.name, ...mainTag.aliases].map(normalizeAdultTagName),
          );

          const animeIds = new Set<string>();

          for (const anime of media) {
            const idStr = String(anime.id);
            if (!visibleBuildIds.has(idStr)) continue;

            if (mainTag.type === "genre") {
              const matchesGenre = (anime.genres ?? []).some((genre) =>
                aliases.has(normalizeAdultTagName(genre)),
              );

              if (matchesGenre) {
                animeIds.add(idStr);
              }

              continue;
            }

            const matchesTag = (anime.tags ?? []).some((tag) =>
              aliases.has(normalizeAdultTagName(tag.name)),
            );

            if (matchesTag) {
              animeIds.add(idStr);
            }
          }

          return {
            name: mainTag.name,
            count: animeIds.size,
            animeIds: Array.from(animeIds),
          };
        });

        return {
          items,
          tags,
        };
      },
    });

    const visCtx = (
      await (deps?.getVisibilityState ?? getSafePublicVisibilityState)()
    ).ctx;
    const visibleItems = filterPublicAnimes(coordinated.data.items, visCtx);
    const visibleIds = new Set<string>();
    for (const item of visibleItems) {
      if (item.anilistId) visibleIds.add(String(item.anilistId));
      if (item.id) visibleIds.add(String(item.id));
    }

    return {
      items: visibleItems,
      tags: coordinated.data.tags.map((tag) => {
        const filteredIds = tag.animeIds.filter(
          (animeId) =>
            visibleIds.has(animeId) && !isPubliclyBlockedId(animeId, visCtx),
        );
        return {
          name: tag.name,
          count: filteredIds.length,
          animeIds: filteredIds,
        };
      }),
    };
  } catch (err) {
    if (deps?.rethrowOnError) {
      throw err;
    }
    console.warn("[Hikari] Tags adultas indisponíveis:", err);
    return {
      items: [],
      tags: MAIN_ADULT_TAGS.map((t) => ({
        name: t.name,
        count: 0,
        animeIds: [],
      })),
    };
  }
}

export const fetchAdultTags = createServerFn({
  method: "GET",
}).handler(async () => executeFetchAdultTags());

const idSchema =
  z.object({
    id: z.string(),
  });

async function resolveServerMobileBanner(
  input: SeasonBannerInput,
  timeoutMs = 5500,
): Promise<ResolvedMobileBannerInfo | undefined> {
  const sync = resolveSeasonMobileBannerSync(input, { skipClientCache: true });
  if (sync) {
    return sync;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const resolved = await resolveSeasonMobileBanner(
      input,
      controller.signal,
    );
    if (timedOut || controller.signal.aborted) {
      return undefined;
    }
    return resolved;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchKitsuDetail(kitsuId: number): Promise<Anime> {
  const animeJson = await kitsuFetch<{ data: KitsuAnimeItem }>(`/anime/${kitsuId}`);
  const item = animeJson.data;
  if (!item?.id) {
    throw new Error("Anime não encontrado no Kitsu");
  }
  const slim = mapKitsuSlim(item);

  const episodesTask = fetchKitsuEpisodesByKitsuId(
    kitsuId,
    slim.episodesCount,
  );
  const mobileBannerTask = resolveServerMobileBanner({
    animeId: slim.id,
    anilistId: slim.anilistId,
    malId: slim.malId,
    kitsuId,
    year: slim.year ?? null,
    startYear: slim.year ?? null,
    format: slim.format ?? null,
    status: slim.status ?? null,
    currentBanner: slim.banner ?? null,
    currentCover: slim.cover ?? null,
    isAdminCustomBanner: false,
  });

  // Verifica se créditos já estão em cache em memória (0ms), sem bloquear o retorno inicial
  const cleanTitles = [slim.titles.romaji, slim.titles.english, slim.titles.native]
    .map((t) => t?.trim())
    .filter((t): t is string => Boolean(t && t.length >= 2));
  const creditsCacheKey = `credits:v1:0:0:${kitsuId}:0:${normalizeSearchText(cleanTitles[0] ?? "")}:${slim.year ?? 0}`;
  const cachedCredits = fromCache<AnimeCreditsResult>(creditsCacheKey);

  const [fetchedEpisodes, resolvedMobileBanner] = await Promise.all([
    episodesTask,
    mobileBannerTask,
  ]);
  let episodes = fetchedEpisodes;

  if (episodes.length === 0 && slim.episodesCount) {
    episodes = Array.from(
      { length: Math.min(slim.episodesCount, 24) },
      (_, idx) => ({
        id: `kitsu-ep-${kitsuId}-${idx + 1}`,
        number: idx + 1,
        title: `Episódio ${idx + 1}`,
      }),
    );
  }

  const seasons: Season[] = [
    {
      id: `kitsu-s1-${kitsuId}`,
      number: 1,
      title: "Temporada 1",
      episodes,
    },
  ];

  return {
    ...slim,
    anilistId: cachedCredits?.anilistId ?? slim.anilistId,
    malId: cachedCredits?.malId ?? slim.malId,
    studios: cachedCredits?.studios ?? [],
    characters: cachedCredits?.characters ?? [],
    staff: cachedCredits?.staff ?? [],
    streamingEpisodes: [],
    seasons,
    recommendations: [],
    seasonNavigation: {
      items: [
        {
          id: `kitsu-${kitsuId}`,
          title: displayTitle(slim),
        },
      ],
    },
    ...(resolvedMobileBanner ? { resolvedMobileBanner } : {}),
  };
}

function isValidAnimeDetail(detail: Anime | null | undefined): detail is Anime {
  if (!detail || typeof detail !== "object") return false;
  if (!detail.id) return false;
  const hasTitle = Boolean(
    detail.titles?.romaji?.trim() ||
    detail.titles?.english?.trim() ||
    detail.titles?.native?.trim() ||
    (typeof (detail as unknown as { title?: string }).title === "string" &&
      (detail as unknown as { title?: string }).title?.trim()),
  );
  return hasTitle;
}

export async function executeFetchAnimeDetail(
  rawId: string,
  options?: { allowBlocked?: boolean; redisOverride?: RedisEvalClient | null },
): Promise<(Anime & { seasonNavigation?: SeasonNavigation }) | null> {
  const allowBlocked = Boolean(options?.allowBlocked);
  const redisOverride = options?.redisOverride;
  const startedAt = performance.now();
  let id = rawId?.trim() || "";
  if (!id) {
    return null;
  }

  if (id.startsWith("anilist-")) {
    id = id.replace("anilist-", "").trim();
  }

  const initialVisCtx = allowBlocked
    ? EMPTY_PUBLIC_VISIBILITY_CONTEXT
    : await getSafePublicVisibilityCtx(redisOverride);

  if (!allowBlocked) {
    if (
      isPubliclyBlockedId(rawId, initialVisCtx) ||
      isPubliclyBlockedId(id, initialVisCtx)
    ) {
      return null;
    }
  }

  const key = `detail:v7:${id}`;
  const serverDetailL1Options: WithCacheOptions<Anime | null> | undefined =
    typeof window === "undefined"
      ? { freshTtl: 15 * 1000, swrWindow: 0 }
      : undefined;

  if (
    id.startsWith("local-") ||
    (!/^\d+$/.test(id) && !id.startsWith("kitsu-") && !id.startsWith("mal-"))
  ) {
    if (!allowBlocked) {
      let resolvedPreAliases: string[] | null = null;
      const getLocalPreAliases = async (cached?: Anime | null): Promise<string[]> => {
        if (!resolvedPreAliases) {
          try {
            const { resolveCatalogDetailAliasesForId } = await import(
              "@/lib/catalog-server-overlay.server"
            );
            resolvedPreAliases = await resolveCatalogDetailAliasesForId(id, {
              visCtx: initialVisCtx,
              redisOverride,
            });
          } catch {
            resolvedPreAliases = [id];
          }
        }
        if (!cached) return resolvedPreAliases;
        return Array.from(
          new Set([
            ...resolvedPreAliases,
            ...collectDetailAliasIds(id, {
              serverCatalogId: cached.serverCatalogId,
              anilistId: cached.anilistId,
              malId: cached.malId,
              kitsuId: cached.kitsuId,
              resolvedFromAliasId: cached.resolvedFromAliasId,
              resolvedAliasIds: cached.resolvedAliasIds,
            }),
          ]),
        );
      };

      const localHit = inspectCache<Anime | null>(key, serverDetailL1Options);
      if (localHit.status === "fresh" && localHit.data) {
        try {
          const preAliases = await getLocalPreAliases(localHit.data);
          const redisRead = await getRedisAnimeDetailWithFence(
            id,
            preAliases,
            redisOverride,
          );
          if (redisRead.status === "hit" && redisRead.detail) {
            const filteredRedis = filterPublicAnimeDetail(
              redisRead.detail,
              initialVisCtx,
            );
            if (!filteredRedis) {
              evictLocalDetailCacheAliases(id, localHit.data);
              inFlight.delete(key);
              return null;
            }
            toCache(key, filteredRedis);
            emitCacheDiagnostic({
              domain: "anime_detail",
              event: "l1_hit",
              status: "l1_hit",
              durationMs: performance.now() - startedAt,
            });
            return filteredRedis;
          }
          if (redisRead.status === "miss") {
            evictLocalDetailCacheAliases(id, localHit.data);
            inFlight.delete(key);
          } else {
            emitCacheDiagnostic({
              domain: "anime_detail",
              event: "l1_hit",
              status: "l1_hit",
              durationMs: performance.now() - startedAt,
            });
            return filterPublicAnimeDetail(localHit.data, initialVisCtx);
          }
        } catch {
          emitCacheDiagnostic({
            domain: "anime_detail",
            event: "l1_hit",
            status: "l1_hit",
            durationMs: performance.now() - startedAt,
          });
          return filterPublicAnimeDetail(localHit.data, initialVisCtx);
        }
      }

      const preAliases = await getLocalPreAliases();

      const redisRead = await getRedisAnimeDetailWithFence(
        id,
        preAliases,
        redisOverride,
      );
      if (redisRead.status === "hit" && redisRead.detail) {
        const filteredRedis = filterPublicAnimeDetail(
          redisRead.detail,
          initialVisCtx,
        );
        if (!filteredRedis) {
          evictLocalDetailCacheAliases(id, redisRead.detail);
          return null;
        }
        toCache(key, filteredRedis);
        emitCacheDiagnostic({
          domain: "anime_detail",
          event: "l2_hit",
          status: "redis_hit",
          durationMs: performance.now() - startedAt,
        });
        return filteredRedis;
      }

      emitCacheDiagnostic({
        domain: "anime_detail",
        event: "miss",
        status: resolveRedisReadDiagnosticStatus(redisRead),
      });

      const localFence: RedisAnimeDetailFence | null | undefined =
        redisRead.status === "miss"
          ? redisRead.fence
          : redisRead.status === "failed"
            ? null
            : undefined;

      try {
        const { buildLocalAnimeFromDb } = await import(
          "@/lib/catalog-server-overlay.server"
        );
        const localDetail = await buildLocalAnimeFromDb(id, {
          includeBlocked: false,
          visCtx: initialVisCtx,
          redisOverride,
        });
        if (!localDetail) {
          return null;
        }
        const filteredLocal = filterPublicAnimeDetail(localDetail, initialVisCtx);
        if (!filteredLocal) {
          return null;
        }
        const writeStatus = await setRedisAnimeDetail(
          id,
          filteredLocal,
          localFence,
          redisOverride,
        );
        if (writeStatus === "fenced") {
          evictLocalDetailCacheAliases(id, filteredLocal);
        } else {
          const allLocalAliases = collectDetailAliasIds(id, {
            serverCatalogId: filteredLocal.serverCatalogId,
            anilistId: filteredLocal.anilistId,
            malId: filteredLocal.malId,
            kitsuId: filteredLocal.kitsuId,
            resolvedFromAliasId: filteredLocal.resolvedFromAliasId,
            resolvedAliasIds: filteredLocal.resolvedAliasIds,
          });
          let localFencedDuringAliases = false;
          for (const aliasId of allLocalAliases) {
            if (aliasId === id) continue;
            const aliasCoveredByFence =
              localFence === undefined ||
              (localFence !== null &&
                Object.prototype.hasOwnProperty.call(
                  localFence.idGens,
                  aliasId,
                ));
            if (aliasCoveredByFence) {
              const aliasWrite = await setRedisAnimeDetail(
                aliasId,
                filteredLocal,
                localFence,
                redisOverride,
              );
              if (aliasWrite === "fenced") {
                localFencedDuringAliases = true;
                evictLocalDetailCacheAliases(id, filteredLocal);
                break;
              }
            }
          }
          if (!localFencedDuringAliases) {
            toCache(key, filteredLocal);
          }
        }
        emitCacheDiagnostic({
          domain: "anime_detail",
          event: "rebuild",
          status: "local_db",
          durationMs: performance.now() - startedAt,
        });
        return filteredLocal;
      } catch {
        return null;
      }
    }

    try {
      const { buildLocalAnimeFromDb } = await import(
        "@/lib/catalog-server-overlay.server"
      );
      return await buildLocalAnimeFromDb(id, {
        includeBlocked: true,
        redisOverride,
      });
    } catch {
      return null;
    }
  }

  // 1. Verifica cache local em memória apenas para o site público (no servidor usa janela curta sem SWR para checar fences Redis entre instâncias)
  if (!allowBlocked) {
    const localHit = inspectCache<Anime | null>(key, serverDetailL1Options);
    if (localHit.status === "fresh" && localHit.data) {
      try {
        let preAliases = [id];
        try {
          const { resolveCatalogDetailAliasesForId } = await import(
            "@/lib/catalog-server-overlay.server"
          );
          preAliases = await resolveCatalogDetailAliasesForId(id, {
            visCtx: initialVisCtx,
            redisOverride,
          });
        } catch {
          preAliases = [id];
        }
        preAliases = Array.from(
          new Set([
            ...preAliases,
            ...collectDetailAliasIds(id, {
              serverCatalogId: localHit.data.serverCatalogId,
              anilistId: localHit.data.anilistId,
              malId: localHit.data.malId,
              kitsuId: localHit.data.kitsuId,
              resolvedFromAliasId: localHit.data.resolvedFromAliasId,
              resolvedAliasIds: localHit.data.resolvedAliasIds,
            }),
          ]),
        );
        const redisRead = await getRedisAnimeDetailWithFence(
          id,
          preAliases,
          redisOverride,
        );
        if (redisRead.status === "hit" && redisRead.detail) {
          const filteredRedis = filterPublicAnimeDetail(
            redisRead.detail,
            initialVisCtx,
          );
          if (!filteredRedis) {
            evictLocalDetailCacheAliases(id, localHit.data);
            inFlight.delete(key);
            return null;
          }
          toCache(key, filteredRedis);
          emitCacheDiagnostic({
            domain: "anime_detail",
            event: "l1_hit",
            status: "l1_hit",
            durationMs: performance.now() - startedAt,
          });
          return filteredRedis;
        }
        if (redisRead.status === "miss") {
          evictLocalDetailCacheAliases(id, localHit.data);
          inFlight.delete(key);
        } else {
          emitCacheDiagnostic({
            domain: "anime_detail",
            event: "l1_hit",
            status: "l1_hit",
            durationMs: performance.now() - startedAt,
          });
          return filterPublicAnimeDetail(localHit.data, initialVisCtx);
        }
      } catch {
        emitCacheDiagnostic({
          domain: "anime_detail",
          event: "l1_hit",
          status: "l1_hit",
          durationMs: performance.now() - startedAt,
        });
        return filterPublicAnimeDetail(localHit.data, initialVisCtx);
      }
    }
  }

  const flightState = { fenced: false };
  let dbFallbackExecuted = false;

  const resolveDbFallbackOnce = async (): Promise<Anime | null> => {
    if (dbFallbackExecuted) {
      return null;
    }
    dbFallbackExecuted = true;
    try {
      const { applyDbCatalogOverlayToDetail } = await import(
        "@/lib/catalog-server-overlay.server"
      );
      return await applyDbCatalogOverlayToDetail(null, id, {
        includeBlocked: allowBlocked,
        ...(allowBlocked ? {} : { visCtx: initialVisCtx }),
        redisOverride,
      });
    } catch {
      return null;
    }
  };

  const resolveExternalFallback = async (
    ctx?: CacheFlightContext,
  ): Promise<Anime | null> => {
    if (id.startsWith("kitsu-")) {
      const kitsuId = Number(id.replace("kitsu-", ""));
      const fallback = FALLBACK_ANIMES.find(
        (a) => a.id === id || a.kitsuId === kitsuId,
      );
      if (fallback) {
        const cleanTitles = [
          fallback.titles.romaji,
          fallback.titles.english,
          fallback.titles.native,
        ].filter(Boolean);
        const cachedCredits = fromCache<AnimeCreditsResult>(
          `credits:v1:${fallback.anilistId ?? 0}:${fallback.malId ?? 0}:${kitsuId}:0:${normalizeSearchText(cleanTitles[0] ?? "")}:${fallback.year ?? 0}`,
        );

        const kitsuFallback: Anime = {
          ...fallback,
          id,
          studios: cachedCredits?.studios ?? [],
          streamingEpisodes: [],
          seasons: [
            {
              id: `s1-${fallback.id}`,
              number: 1,
              title: "Temporada 1",
              episodes: Array.from(
                { length: fallback.episodesCount ?? 12 },
                (_, i) => ({
                  id: `ep-${fallback.id}-${i + 1}`,
                  number: i + 1,
                  title: `Episódio ${i + 1}`,
                }),
              ),
            },
          ],
          recommendations: [],
          characters: cachedCredits?.characters ?? [],
          staff: cachedCredits?.staff ?? [],
          seasonNavigation: {
            items: [
              {
                id: `kitsu-${kitsuId}`,
                title: displayTitle(fallback),
              },
            ],
          },
        };
        try {
          const { applyDbCatalogOverlayToDetail } = await import(
            "@/lib/catalog-server-overlay.server"
          );
          const overlaid = await applyDbCatalogOverlayToDetail(
            kitsuFallback,
            id,
            {
              includeBlocked: allowBlocked,
              ...(allowBlocked ? {} : { visCtx: initialVisCtx }),
              redisOverride,
            },
          );
          if (!overlaid) {
            return null;
          }
          if (
            !allowBlocked &&
            (!ctx || ctx.isCurrentFlight()) &&
            !flightState.fenced
          ) {
            toCache(key, overlaid);
          }
          return overlaid;
        } catch {
          return allowBlocked
            ? kitsuFallback
            : filterPublicAnimeDetail(kitsuFallback, initialVisCtx);
        }
      }
      return await resolveDbFallbackOnce();
    }

    const malId = id.startsWith("mal-")
      ? Number(id.replace("mal-", ""))
      : undefined;
    const anilistId = Number(id);

    // O ID desta rota pode ser um ID do AniList ou MyAnimeList (mal-*).
    // Se o AniList estiver indisponível, verificamos se o anime está no catálogo seguro
    const fallback = FALLBACK_ANIMES.find(
      (a) =>
        (malId && a.malId === malId) ||
        (Number.isFinite(anilistId) && a.anilistId === anilistId) ||
        a.id === id,
    );

    if (fallback) {
      const cleanTitles = [
        fallback.titles.romaji,
        fallback.titles.english,
        fallback.titles.native,
      ].filter(Boolean);
      const cachedCredits = fromCache<AnimeCreditsResult>(
        `credits:v1:${fallback.anilistId ?? anilistId ?? 0}:${fallback.malId ?? malId ?? 0}:0:0:${normalizeSearchText(cleanTitles[0] ?? "")}:${fallback.year ?? 0}`,
      );

      const fallbackDetail: Anime & {
        seasonNavigation?: SeasonNavigation;
      } = {
        ...fallback,
        id,
        studios: cachedCredits?.studios ?? [],
        streamingEpisodes: [],
        seasons: [
          {
            id: `s1-${id}`,
            number: 1,
            title: "Temporada 1",
            episodes: Array.from(
              { length: fallback.episodesCount ?? 12 },
              (_, i) => ({
                id: id.startsWith("mal-")
                  ? `mal-ep-${malId}-${i + 1}`
                  : `ep-${id}-${i + 1}`,
                number: i + 1,
                title: `Episódio ${i + 1}`,
              }),
            ),
          },
        ],
        recommendations: [],
        characters: cachedCredits?.characters ?? [],
        staff: cachedCredits?.staff ?? [],
        seasonNavigation: {
          items: [
            {
              id,
              title: displayTitle(fallback),
            },
          ],
        },
      };

      try {
        const { applyDbCatalogOverlayToDetail } = await import(
          "@/lib/catalog-server-overlay.server"
        );
        const overlaid = await applyDbCatalogOverlayToDetail(
          fallbackDetail,
          id,
          { includeBlocked: allowBlocked },
        );
        if (!overlaid) {
          return null;
        }
        if (
          !allowBlocked &&
          (!ctx || ctx.isCurrentFlight()) &&
          !flightState.fenced
        ) {
          toCache(key, overlaid);
        }
        return overlaid;
      } catch {
        const safeDetail = allowBlocked
          ? fallbackDetail
          : filterPublicAnimeDetail(
              fallbackDetail,
              await getSafePublicVisibilityCtx(),
            );
        if (
          safeDetail &&
          !allowBlocked &&
          (!ctx || ctx.isCurrentFlight()) &&
          !flightState.fenced
        ) {
          toCache(key, safeDetail);
        }
        return safeDetail;
      }
    }

    return await resolveDbFallbackOnce();
  };

  const fetchFreshExternalDetail = async (): Promise<Anime | null> => {
    if (id.startsWith("kitsu-")) {
      const kitsuId = Number(id.replace("kitsu-", ""));
      return await fetchKitsuDetail(kitsuId);
    }

    if (id.startsWith("mal-")) {
      const malId = Number(id.replace("mal-", ""));

      let json: { data: JikanAnime } | null = null;
      let aniMedia: AniMedia | null = null;

      // Executa Jikan com tolerância rápida a falhas e tenta AniList somente se habilitado
      try {
        json = await jikanFetch<{
          data: JikanAnime;
        }>(`/anime/${malId}/full`);
      } catch {
        json = null;
      }

      if (isExternalAniListEnabled()) {
        try {
          aniMedia = await fetchAniMediaByMalId(malId);
        } catch {
          aniMedia = null;
        }
      }

      if (!json?.data && !aniMedia) {
        throw new Error(`Anime mal-${malId} indisponível`);
      }

      const slim = json?.data
        ? mapJikanSlim(json.data)
        : mapAniSlim(aniMedia!);

      let seasons: Season[] = [];
      let jikanPictures: string[] = [];

      // Checa se episódios ou imagens do Jikan já estão em cache (0ms de espera)
      const cachedMalSeasons = fromCache<Season[]>(`jikan-episodes:v2:${malId}`);
      if (cachedMalSeasons && cachedMalSeasons.length > 0) {
        seasons = cachedMalSeasons;
      } else {
        const count = json?.data?.episodes ?? aniMedia?.episodes ?? 0;
        seasons = [
          {
            id: `s1-${malId}`,
            number: 1,
            title: "Temporada 1",
            episodes: Array.from({ length: count }, (_, index) => ({
              id: `mal-ep-${malId}-${index + 1}`,
              number: index + 1,
              title: `Episódio ${index + 1}`,
            })),
          },
        ];
      }

      const cachedMalPics = fromCache<string[]>(`jikan-pictures:v1:${malId}`);
      if (cachedMalPics && cachedMalPics.length > 0) {
        jikanPictures = cachedMalPics;
      }

      let seasonNavigation: SeasonNavigation | undefined;

      if (aniMedia) {
        toCache(`media:raw:${aniMedia.id}`, aniMedia);
        toCache(`mal-ani:${malId}`, aniMedia);

        const navKey = `season-nav:v3:${aniMedia.id}`;
        const cachedNav = fromCache<SeasonNavigation>(navKey);
        const navigation = cachedNav ?? buildDirectSeasonNavigation(aniMedia);

        const currentAniId = String(aniMedia.id);

        seasonNavigation = {
          ...navigation,
          items: navigation.items.map((item) =>
            item.id === currentAniId
              ? {
                  ...item,
                  id: `mal-${malId}`,
                }
              : item,
          ),
        };
      }

      const mappedAni = aniMedia
        ? mapAniFull(aniMedia, seasons, seasonNavigation, jikanPictures)
        : null;
      const jikanStudios = (json?.data?.studios ?? [])
        .map((studio) => studio.name?.trim())
        .filter((name): name is string => Boolean(name));

      let resolvedCharacters = mappedAni?.characters ?? [];
      let resolvedStaff = mappedAni?.staff ?? [];
      let resolvedStudios =
        jikanStudios.length > 0 ? jikanStudios : (mappedAni?.studios ?? []);

      // Se faltarem créditos, verifica se já estão no cache em memória (0ms).
      // Não bloqueia o loader inicial com await resolveAnimeCredits se não estiver em cache.
      if (
        resolvedCharacters.length === 0 ||
        resolvedStaff.length === 0 ||
        resolvedStudios.length === 0
      ) {
        const cleanTitles = [
          slim.titles.romaji,
          slim.titles.english,
          slim.titles.native,
        ]
          .map((t) => t?.trim())
          .filter((t): t is string => Boolean(t && t.length >= 2));
        const creditsCacheKey = `credits:v1:${aniMedia?.id ?? 0}:${malId}:0:${aniMedia ? 1 : 0}:${normalizeSearchText(cleanTitles[0] ?? "")}:${slim.year ?? 0}`;
        const cachedCredits = fromCache<AnimeCreditsResult>(creditsCacheKey);

        if (cachedCredits) {
          if (
            resolvedCharacters.length === 0 &&
            cachedCredits.characters.length > 0
          ) {
            resolvedCharacters = cachedCredits.characters;
          }
          if (resolvedStaff.length === 0 && cachedCredits.staff.length > 0) {
            resolvedStaff = cachedCredits.staff;
          }
          if (resolvedStudios.length === 0 && cachedCredits.studios.length > 0) {
            resolvedStudios = cachedCredits.studios;
          }
        }
      }

      const resolvedMobileBanner = await resolveServerMobileBanner({
        animeId: `mal-${malId}`,
        anilistId: aniMedia?.id ?? slim.anilistId,
        malId,
        kitsuId: slim.kitsuId,
        year: slim.year ?? null,
        startYear: mappedAni?.startDate?.year ?? slim.year ?? null,
        format: slim.format ?? null,
        status: slim.status ?? null,
        currentBanner: slim.banner ?? null,
        currentCover: slim.cover ?? null,
        isAdminCustomBanner: false,
        preloadedMalPictures:
          jikanPictures.length > 0 ? jikanPictures : (mappedAni?.images ?? []),
      });

      const anime: Anime & {
        seasonNavigation?: SeasonNavigation;
      } = {
        ...slim,
        id: `mal-${malId}`,
        anilistId: aniMedia?.id ?? slim.anilistId,
        studios: resolvedStudios,
        streamingEpisodes: [],
        seasons,
        images:
          jikanPictures.length > 0 ? jikanPictures : (mappedAni?.images ?? []),
        recommendations: mappedAni?.recommendations ?? [],
        characters: resolvedCharacters,
        staff: resolvedStaff,
        originSource:
          mappedAni?.originSource ??
          ((json?.data as Record<string, unknown> | undefined)?.source as string) ??
          null,
        countryOfOrigin: normalizeCountryOfOrigin(mappedAni?.countryOfOrigin),
        startDate: mappedAni?.startDate ?? null,
        endDate: mappedAni?.endDate ?? null,
        rating:
          ((json?.data as Record<string, unknown> | undefined)?.rating as string) ??
          null,
        seasonNavigation,
        ...(resolvedMobileBanner ? { resolvedMobileBanner } : {}),
      };

      return anime;
    }

    if (!isExternalAniListEnabled()) {
      return null;
    }

    const anilistId = Number(id);

    if (!Number.isFinite(anilistId)) {
      return null;
    }

    const result = await anilistGraphQL<{
      Media: AniMedia | null;
    }>(
      `
      query Detail($id: Int) {
        Media(
          id: $id,
          type: ANIME
        ) {
          ${CARD_FIELDS}

          duration
          source
          countryOfOrigin
          startDate {
            year
            month
            day
          }
          endDate {
            year
            month
            day
          }

          ${ANI_CREDITS_FIELDS}

          nextAiringEpisode {
            episode
            airingAt
          }

          streamingEpisodes {
            title
            thumbnail
            url
            site
          }

          synonyms

          relations {
            edges {
              relationType
              node {
                id
                idMal
                type
                countryOfOrigin
                format
                status
                episodes
                seasonYear
                startDate {
                  year
                  month
                  day
                }
                title {
                  romaji
                  english
                }
                coverImage {
                  extraLarge
                  large
                }
                bannerImage
              }
            }
          }

          recommendations(
            sort: RATING_DESC,
            perPage: 10
          ) {
            nodes {
              mediaRecommendation {
                id
                idMal
                countryOfOrigin

                title {
                  romaji
                  english
                  native
                }

                coverImage {
                  extraLarge
                  large
                  color
                }

                bannerImage
                averageScore
                genres
                format
                status
                episodes
                season
                seasonYear

                trailer {
                  id
                  site
                }
              }
            }
          }
        }
      }
      `,
      {
        id: anilistId,
      },
    );

    const media = result.Media;

    if (!media) {
      return null;
    }

    let seasons: Season[] = [];
    let jikanPictures: string[] = [];
    if (media.idMal) {
      const cachedPics = fromCache<string[]>(`jikan-pictures:v1:${media.idMal}`);
      if (cachedPics && cachedPics.length > 0) {
        jikanPictures = cachedPics;
      }
    }

    const mobileBannerTask = resolveServerMobileBanner({
      animeId: String(media.id),
      anilistId: media.id,
      malId: media.idMal ?? undefined,
      year: media.seasonYear ?? media.startDate?.year ?? null,
      startYear: media.startDate?.year ?? media.seasonYear ?? null,
      format: media.format ?? null,
      status: media.status ?? null,
      currentBanner: media.bannerImage ?? null,
      currentCover:
        media.coverImage?.extraLarge ?? media.coverImage?.large ?? null,
      isAdminCustomBanner: false,
      preloadedMalPictures: jikanPictures,
    });

    const useAniStreaming = hasValidSeasonStreamingEpisodes(media);

    if (useAniStreaming && media.streamingEpisodes) {
      const fromStream: Episode[] = media.streamingEpisodes.map(
        (episode, index) => ({
          id: `stream-${media.id}-${index}`,
          number: index + 1,
          title: episode.title ?? `Episódio ${index + 1}`,
          thumbnail: episode.thumbnail,
          videoUrl: episode.url,
        }),
      );

      const count = media.episodes ?? fromStream.length;

      const episodes =
        fromStream.length >= count
          ? fromStream
          : Array.from({ length: count }, (_, index) => {
              const found = fromStream[index];
              return (
                found ?? {
                  id: `ep-${media.id}-${index + 1}`,
                  number: index + 1,
                  title: `Episódio ${index + 1}`,
                }
              );
            });

      seasons = [
        {
          id: `s1-${media.id}`,
          number: 1,
          title: "Temporada 1",
          episodes,
        },
      ];
    } else {
      // Quando a AniList não possui streamingEpisodes ou retorna episódios de outra temporada,
      // busca episódios e miniaturas específicos desta temporada no Kitsu e aproveita cache do Jikan (0ms)
      let cachedTitleMap: Map<number, { title: string; aired?: string }> | null =
        null;
      if (media.idMal) {
        const cachedEpisodes = fromCache<Season[]>(
          `jikan-episodes:v2:${media.idMal}`,
        );
        if (cachedEpisodes?.[0]?.episodes?.length) {
          cachedTitleMap = new Map();
          for (const ep of cachedEpisodes[0].episodes) {
            if (ep.title && ep.title !== `Episódio ${ep.number}`) {
              cachedTitleMap.set(ep.number, {
                title: ep.title,
                aired: ep.aired,
              });
            }
          }
        }
      }

      // Verifica se o registro já armazenado em cache (ex: revalidação SWR) possuía episódios com títulos enriquecidos
      const existingDetail = fromCache<Anime>(key);
      if (
        existingDetail?.seasons?.[0]?.episodes?.length &&
        (!existingDetail.streamingEpisodes ||
          existingDetail.streamingEpisodes.length === 0)
      ) {
        if (!cachedTitleMap) cachedTitleMap = new Map();
        for (const ep of existingDetail.seasons[0].episodes) {
          if (
            ep.title &&
            ep.title !== `Episódio ${ep.number}` &&
            !cachedTitleMap.has(ep.number)
          ) {
            cachedTitleMap.set(ep.number, { title: ep.title, aired: ep.aired });
          }
        }
      }

      const kitsuSeasonEpisodes = await fetchKitsuEpisodesForAniMedia(media);
      const kitsuByNum = new Map<number, Episode>();
      for (const kep of kitsuSeasonEpisodes) {
        kitsuByNum.set(kep.number, kep);
      }

      const count =
        media.episodes ??
        (media.nextAiringEpisode?.episode
          ? Math.max(0, media.nextAiringEpisode.episode - 1)
          : media.format === "MOVIE"
            ? 1
            : kitsuSeasonEpisodes.length);

      const episodes = Array.from({ length: count }, (_, index) => {
        const epNum = index + 1;
        const kitsuEp = kitsuByNum.get(epNum);
        const enriched = cachedTitleMap?.get(epNum);
        const kitsuHasTitle =
          kitsuEp?.title && kitsuEp.title !== `Episódio ${epNum}`;
        return {
          id: kitsuEp?.id ?? `ep-${media.id}-${epNum}`,
          number: epNum,
          title:
            (kitsuHasTitle ? kitsuEp.title : undefined) ??
            enriched?.title ??
            `Episódio ${epNum}`,
          thumbnail: kitsuEp?.thumbnail,
          duration: kitsuEp?.duration,
          synopsis: kitsuEp?.synopsis,
          aired: kitsuEp?.aired ?? enriched?.aired,
        };
      });

      seasons = [
        {
          id: `s1-${media.id}`,
          number: 1,
          title: "Temporada 1",
          episodes,
        },
      ];
    }

    toCache(`media:raw:${media.id}`, media);

    const navKey = `season-nav:v3:${media.id}`;
    const cachedNav = fromCache<SeasonNavigation>(navKey);
    const seasonNavigation = cachedNav ?? buildDirectSeasonNavigation(media);

    const mapped = mapAniFull(
      media,
      seasons,
      seasonNavigation,
      jikanPictures,
      useAniStreaming,
    );

    // Se faltarem créditos, verifica se já estão no cache em memória (0ms de espera).
    // Se não estiverem em cache, não bloqueia o loader: o cliente buscará via fetchAnimeCredits em segundo plano.
    if (
      (mapped.characters?.length ?? 0) === 0 ||
      (mapped.staff?.length ?? 0) === 0 ||
      (mapped.studios?.length ?? 0) === 0
    ) {
      const cleanTitles = [
        mapped.titles.romaji,
        mapped.titles.english,
        mapped.titles.native,
      ]
        .map((t) => t?.trim())
        .filter((t): t is string => Boolean(t && t.length >= 2));
      const creditsCacheKey = `credits:v1:${anilistId}:${media.idMal ?? 0}:0:1:${normalizeSearchText(cleanTitles[0] ?? "")}:${mapped.year ?? 0}`;
      const cachedCredits = fromCache<AnimeCreditsResult>(creditsCacheKey);

      if (cachedCredits) {
        if (
          (mapped.characters?.length ?? 0) === 0 &&
          cachedCredits.characters.length > 0
        ) {
          mapped.characters = cachedCredits.characters;
        }
        if (
          (mapped.staff?.length ?? 0) === 0 &&
          cachedCredits.staff.length > 0
        ) {
          mapped.staff = cachedCredits.staff;
        }
        if (
          (mapped.studios?.length ?? 0) === 0 &&
          cachedCredits.studios.length > 0
        ) {
          mapped.studios = cachedCredits.studios;
        }
      }
    }

    const resolvedMobileBanner = await mobileBannerTask;
    if (resolvedMobileBanner) {
      mapped.resolvedMobileBanner = resolvedMobileBanner;
    }

    // Preserva créditos e dados já salvos no cache anterior se a nova consulta estiver incompleta
    const existingDetail = fromCache<Anime>(key);
    if (existingDetail) {
      if (
        (mapped.characters?.length ?? 0) === 0 &&
        (existingDetail.characters?.length ?? 0) > 0
      ) {
        mapped.characters = existingDetail.characters;
      }
      if (
        (mapped.staff?.length ?? 0) === 0 &&
        (existingDetail.staff?.length ?? 0) > 0
      ) {
        mapped.staff = existingDetail.staff;
      }
      if (
        (mapped.studios?.length ?? 0) === 0 &&
        (existingDetail.studios?.length ?? 0) > 0
      ) {
        mapped.studios = existingDetail.studios;
      }
      if (
        (mapped.images?.length ?? 0) === 0 &&
        (existingDetail.images?.length ?? 0) > 0
      ) {
        mapped.images = existingDetail.images;
      }
      if (!mapped.resolvedMobileBanner && existingDetail.resolvedMobileBanner) {
        mapped.resolvedMobileBanner = existingDetail.resolvedMobileBanner;
      }
    }

    return mapped;
  };

  if (allowBlocked) {
    if (!isExternalAniListEnabled()) {
      const dbFirst = await resolveDbFallbackOnce();
      if (dbFirst) {
        return dbFirst;
      }
    }

    let fresh: Anime | null = null;
    try {
      fresh = await fetchFreshExternalDetail();
    } catch {
      return await resolveExternalFallback();
    }

    if (!fresh) {
      return await resolveExternalFallback();
    }

    try {
      const { applyDbCatalogOverlayToDetail } = await import(
        "@/lib/catalog-server-overlay.server"
      );
      return await applyDbCatalogOverlayToDetail(fresh, id, {
        includeBlocked: true,
      });
    } catch {
      return fresh;
    }
  }

  const cachedResult = await withCache<Anime | null>(
    key,
    async (ctx) => {
      // 2. Captura de aliases + leitura Redis + fence composto dentro da Promise líder
      //    ANTES de consultar APIs externas ou PostgreSQL, evitando mistura de fences no coalescing.
      let preAliases: string[] = [id];
      try {
        const { resolveCatalogDetailAliasesForId } = await import(
          "@/lib/catalog-server-overlay.server"
        );
        preAliases = await resolveCatalogDetailAliasesForId(id, {
          visCtx: initialVisCtx,
          redisOverride,
        });
      } catch {
        preAliases = [id];
      }

      const redisRead = await getRedisAnimeDetailWithFence(
        id,
        preAliases,
        redisOverride,
      );
      if (redisRead.status === "hit" && redisRead.detail) {
        const filteredHit = filterPublicAnimeDetail(
          redisRead.detail,
          initialVisCtx,
        );
        if (ctx && !ctx.isCurrentFlight()) {
          flightState.fenced = true;
          evictLocalDetailCacheAliases(id, redisRead.detail);
        }
        emitCacheDiagnostic({
          domain: "anime_detail",
          event: "l2_hit",
          status: "redis_hit",
          durationMs: performance.now() - startedAt,
        });
        return filteredHit;
      }

      emitCacheDiagnostic({
        domain: "anime_detail",
        event: "miss",
        status: resolveRedisReadDiagnosticStatus(redisRead),
      });

      let activeFence: RedisAnimeDetailFence | null | undefined =
        redisRead.status === "miss"
          ? redisRead.fence
          : redisRead.status === "failed"
            ? null
            : undefined;

      const fresh = !isExternalAniListEnabled()
        ? (await resolveDbFallbackOnce()) ?? (await fetchFreshExternalDetail())
        : await fetchFreshExternalDetail();

      if (!fresh) {
        emitCacheDiagnostic({
          domain: "anime_detail",
          event: "fallback",
          status: "external_fallback",
          durationMs: performance.now() - startedAt,
        });
        return await resolveExternalFallback(ctx);
      }

      if (activeFence) {
        const discoveredExternalIds = collectDetailAliasIds(id, {
          serverCatalogId: fresh.serverCatalogId,
          anilistId: fresh.anilistId,
          malId: fresh.malId,
          kitsuId: fresh.kitsuId,
        });
        if (fresh.anilistId && fresh.anilistId > 0) {
          try {
            const { resolveCatalogDetailAliasesForId } = await import(
              "@/lib/catalog-server-overlay.server"
            );
            const aniAliases = await resolveCatalogDetailAliasesForId(
              String(fresh.anilistId),
              { visCtx: initialVisCtx, redisOverride },
            );
            for (const a of aniAliases) {
              if (!discoveredExternalIds.includes(a)) {
                discoveredExternalIds.push(a);
              }
            }
          } catch {
            // fail-open
          }
        }
        const missingFenceIds = discoveredExternalIds.filter(
          (aliasId) =>
            !Object.prototype.hasOwnProperty.call(activeFence!.idGens, aliasId),
        );
        if (missingFenceIds.length > 0) {
          const extraFence = await captureRedisAnimeDetailFence(
            missingFenceIds,
            redisOverride,
          );
          if (!extraFence) {
            activeFence = null;
          } else if (extraFence.globalGen !== activeFence.globalGen) {
            flightState.fenced = true;
            activeFence = null;
          } else {
            activeFence = {
              globalGen: activeFence.globalGen,
              idGens: {
                ...activeFence.idGens,
                ...extraFence.idGens,
              },
            };
          }
        }
      }

      let finalDetail: Anime | null = fresh;
      try {
        const { applyDbCatalogOverlayToDetail } = await import(
          "@/lib/catalog-server-overlay.server"
        );
        finalDetail = await applyDbCatalogOverlayToDetail(fresh, id, {
          includeBlocked: false,
          visCtx: initialVisCtx,
          redisOverride,
        });
      } catch {
        finalDetail = filterPublicAnimeDetail(fresh, initialVisCtx);
      }

      if (!finalDetail) {
        return null;
      }

      finalDetail = filterPublicAnimeDetail(finalDetail, initialVisCtx);
      if (!finalDetail) {
        return null;
      }

      if (flightState.fenced || (ctx && !ctx.isCurrentFlight())) {
        flightState.fenced = true;
        evictLocalDetailCacheAliases(id, finalDetail);
        return finalDetail;
      }

      const primaryWrite = await setRedisAnimeDetail(
        id,
        finalDetail,
        activeFence,
        redisOverride,
      );
      if (primaryWrite === "fenced" || (ctx && !ctx.isCurrentFlight())) {
        flightState.fenced = true;
        evictLocalDetailCacheAliases(id, finalDetail);
        return finalDetail;
      }

      const allAliases = collectDetailAliasIds(id, {
        serverCatalogId: finalDetail.serverCatalogId,
        anilistId: finalDetail.anilistId,
        malId: finalDetail.malId,
        kitsuId: finalDetail.kitsuId,
        resolvedFromAliasId: finalDetail.resolvedFromAliasId,
        resolvedAliasIds: finalDetail.resolvedAliasIds,
      });

      for (const aliasId of allAliases) {
        if (aliasId === id) continue;
        const aliasCoveredByFence =
          activeFence === undefined ||
          (activeFence !== null &&
            Object.prototype.hasOwnProperty.call(
              activeFence.idGens,
              aliasId,
            ));

        if (aliasCoveredByFence) {
          const aliasWrite = await setRedisAnimeDetail(
            aliasId,
            finalDetail,
            activeFence,
            redisOverride,
          );
          if (aliasWrite === "fenced" || (ctx && !ctx.isCurrentFlight())) {
            flightState.fenced = true;
            evictLocalDetailCacheAliases(id, finalDetail);
            return finalDetail;
          }
        }
      }

      emitCacheDiagnostic({
        domain: "anime_detail",
        event: "rebuild",
        status: "ok",
        durationMs: performance.now() - startedAt,
      });
      return finalDetail;
    },
    {
      ...serverDetailL1Options,
      shouldCache: (detail, stale) => {
        if (flightState.fenced) return false;
        if (!isValidAnimeDetail(detail)) return false;
        // Evita que uma resposta transitória vazia sobrescreva dados válidos já armazenados
        if (stale && isValidAnimeDetail(stale)) {
          const staleEps = stale.seasons?.[0]?.episodes?.length ?? 0;
          const freshEps = detail.seasons?.[0]?.episodes?.length ?? 0;
          if (staleEps > 0 && freshEps === 0) {
            return false;
          }
        }
        return true;
      },
      fallback: async (_err, ctx) => {
        return await resolveExternalFallback(ctx);
      },
    },
  );

  return filterPublicAnimeDetail(cachedResult, initialVisCtx);
}

export const fetchAnimeDetail = createServerFn({
  method: "GET",
})
  .validator(idSchema)
  .handler(async ({ data }) => executeFetchAnimeDetail(data.id));

export const fetchAnimeSeasonNavigation = createServerFn({
  method: "GET",
})
  .validator(idSchema)
  .handler(async ({ data }) => {
    const { id } = data;
    if (!id || id.startsWith("local-") || id.startsWith("kitsu-")) {
      return null;
    }

    const visCtx = await getSafePublicVisibilityCtx();
    if (isPubliclyBlockedId(id, visCtx)) {
      return null;
    }

    try {
      if (id.startsWith("mal-")) {
        if (!isExternalAniListEnabled()) {
          return null;
        }
        const malId = Number(id.replace("mal-", ""));
        if (!Number.isFinite(malId)) return null;

        const aniMedia = await withCache<AniMedia | null>(
          `mal-ani:${malId}`,
          () => fetchAniMediaByMalId(malId),
          {
            shouldCache: (m): m is AniMedia => Boolean(m),
          },
        );
        if (!aniMedia) return null;
        if (
          isConfirmedDonghuaOrigin(aniMedia.countryOfOrigin) ||
          isPubliclyBlockedAnime(
            {
              id: aniMedia.id,
              anilistId: aniMedia.id,
              malId: aniMedia.idMal ?? malId,
              countryOfOrigin: aniMedia.countryOfOrigin ?? null,
            },
            visCtx,
          )
        ) {
          return null;
        }

        toCache(`media:raw:${aniMedia.id}`, aniMedia);

        const navigation = await buildSeasonNavigation(aniMedia);

        const currentAniId = String(aniMedia.id);
        return filterSeasonNavigationByVisibility(
          {
            ...navigation,
            items: navigation.items.map((item) =>
              item.id === currentAniId
                ? {
                    ...item,
                    id: `mal-${malId}`,
                  }
                : item,
            ),
          },
          visCtx,
        ) ?? null;
      }

      const anilistId = Number(id);
      if (!Number.isFinite(anilistId)) {
        return null;
      }

      const navKey = `season-nav:v3:${anilistId}`;
      if (!isExternalAniListEnabled()) {
        const cachedNav = fromCache<SeasonNavigation>(navKey);
        if (cachedNav) {
          return filterSeasonNavigationByVisibility(cachedNav, visCtx) ?? null;
        }
        const cachedMedia = fromCache<AniMedia>(`media:raw:${anilistId}`);
        if (cachedMedia) {
          if (
            isConfirmedDonghuaOrigin(cachedMedia.countryOfOrigin) ||
            isPubliclyBlockedId(cachedMedia.id, visCtx)
          ) {
            return null;
          }
          return (
            filterSeasonNavigationByVisibility(
              buildDirectSeasonNavigation(cachedMedia),
              visCtx,
            ) ?? null
          );
        }
        return null;
      }

      let failedFirstRound = false;

      const nav = await withCache<SeasonNavigation | null>(
        navKey,
        async () => {
          let media = fromCache<AniMedia>(`media:raw:${anilistId}`);
          if (!media) {
            const nodes = await fetchAniSeasonNodesBatch([anilistId]);
            const rootNode = nodes[0];
            if (rootNode) {
              media = toCache(`media:raw:${anilistId}`, {
                id: rootNode.id,
                format: rootNode.format,
                status: rootNode.status,
                episodes: rootNode.episodes,
                seasonYear: rootNode.seasonYear,
                startDate: rootNode.startDate,
                countryOfOrigin: rootNode.countryOfOrigin,
                title: rootNode.title,
                relations: { edges: rootNode.edges },
              });
            }
          }

          if (!media) {
            return null;
          }

          if (
            isConfirmedDonghuaOrigin(media.countryOfOrigin) ||
            isPubliclyBlockedId(media.id, visCtx)
          ) {
            return null;
          }

          const computed = await computeSeasonNavigationForMedia(media);
          failedFirstRound = computed.batchFailedOnFirstRound;
          return filterSeasonNavigationByVisibility(computed.result, visCtx) ?? null;
        },
        {
          shouldCache: (fresh, stale) =>
            Boolean(fresh) && (!stale || !failedFirstRound),
        },
      );
      return filterSeasonNavigationByVisibility(nav, visCtx) ?? null;
    } catch (err) {
      console.warn("[Hikari] Falha na busca complementar de temporadas:", err);
      return null;
    }
  });

export const fetchGenres = createServerFn({
  method: "GET",
}).handler(async () => {
  if (!isExternalAniListEnabled()) {
    return [...DEFAULT_GENRE_LIST];
  }

  const key = "genres:all";

  return withCache<string[]>(
    key,
    async () => {
      const result =
        await anilistGraphQL<{
          GenreCollection: string[];
        }>(
          `
          query Genres {
            GenreCollection
          }
          `,
        );

      return (result.GenreCollection ?? [])
        .filter(
          (genre) =>
            genre &&
            genre !== "Hentai",
        )
        .sort((a, b) =>
          a.localeCompare(b),
        );
    },
    {
      shouldCache: (genres) =>
        genres.length > 0,
      fallback: () => [...DEFAULT_GENRE_LIST],
    },
  );
});

async function fetchCuratedAnimeBatchFromAniList(
  ids: number[],
): Promise<CuratedGenreMediaRow[]> {
  if (!isExternalAniListEnabled() || ids.length === 0) return [];
  const res = await anilistGraphQL<{
    Page?: {
      media?: CuratedGenreMediaRow[] | null;
    } | null;
  }>(
    `
    query CuratedGenreMedia($ids: [Int]) {
      Page(perPage: 50) {
        media(id_in: $ids, type: ANIME) {
          id
          genres
          bannerImage
          coverImage {
            extraLarge
            large
          }
        }
      }
    }
    `,
    { ids },
  );
  return res.Page?.media ?? [];
}

export const fetchGenresCatalog = createServerFn({
  method: "GET",
}).handler(async () => {
  const key = "genres:catalog:v4";

  return withCache<GenreCatalogItem[]>(
    key,
    async () => {
      const genres = await fetchGenres();
      return resolveCuratedGenresCatalog(
        genres,
        fetchCuratedAnimeBatchFromAniList,
      );
    },
    {
      shouldCache: (items) => items.length > 0,
      fallback: () =>
        DEFAULT_GENRE_LIST.map((genre) => ({
          genre,
          label: genreLabel(genre),
          covers: getCuratedGenreEntries(genre).map(
            (entry) => entry.fallbackImage,
          ),
        })),
    },
  );
});

const browseSchema =
  z.object({
    section: z.enum([
      "popular",
      "season",
      "top",
      "trending",
    ]),

    page:
      z.number().optional(),

    season: z.enum([
      "WINTER",
      "SPRING",
      "SUMMER",
      "FALL",
    ]).optional(),

    year:
      z.number().optional(),

    genre:
      z.string().optional(),
  });

export async function executeBrowseCatalog(
  data: z.infer<typeof browseSchema>,
  options?: {
    allowBlocked?: boolean;
    redisOverride?: RedisEvalClient | null;
    fetchFreshFn?: (params: {
      section: "popular" | "season" | "top" | "trending";
      season: "WINTER" | "SPRING" | "SUMMER" | "FALL";
      year: number;
      genre?: string;
      page: number;
      visCtx: VisibilityIndexContext;
    }) => Promise<SearchResult>;
  },
): Promise<SearchResult> {
  const startedAt = performance.now();
  const page = data.page ?? 1;
  const current = currentAnimeSeason();
  const season = data.season ?? current.season;
  const year = data.year ?? current.year;
  const genre = data.genre?.trim() || undefined;
  const allowBlocked = Boolean(options?.allowBlocked);

  const browseParams = {
    section: data.section,
    season,
    year,
    genre,
    page,
  };

  const visCtx = allowBlocked
    ? EMPTY_PUBLIC_VISIBILITY_CONTEXT
    : await getSafePublicVisibilityCtx(options?.redisOverride);

  const runBrowseSource = async (): Promise<SearchResult> => {
    if (options?.fetchFreshFn) {
      return options.fetchFreshFn({
        ...browseParams,
        visCtx,
      });
    }

    if (!isExternalAniListEnabled()) {
      try {
        const { queryLocalCatalogBrowseOrSearch } = await import(
          "@/lib/catalog-server-overlay.server"
        );
        const localBrowse = await queryLocalCatalogBrowseOrSearch({
          section: data.section,
          season,
          year,
          genre,
          page,
          perPage: 24,
          includeBlocked: allowBlocked,
          visCtx,
          redisOverride: options?.redisOverride,
        });
        if (localBrowse.items.length > 0) {
          return {
            items: localBrowse.items,
            page,
            hasNext: localBrowse.hasNext,
            source: "local",
          };
        }
      } catch {
        // Fallback para Jikan/Kitsu apenas se catálogo local estiver vazio
      }
    }

    const sortMap = {
      popular: "POPULARITY_DESC",
      top: "SCORE_DESC",
      trending: "TRENDING_DESC",
      season: "POPULARITY_DESC",
    } as const;

    try {
      const isSeason = data.section === "season";
      const res = await anilistGraphQL<{
        Page: {
          pageInfo: { hasNextPage: boolean };
          media: AniMedia[];
        };
      }>(
        isSeason
          ? `
        query BrowseSeason(
          $page: Int,
          $sort: [MediaSort],
          $season: MediaSeason,
          $year: Int
        ) {
          Page(
            page: $page,
            perPage: 24
          ) {
            pageInfo {
              hasNextPage
            }

            media(
              type: ANIME,
              sort: $sort,
              season: $season,
              seasonYear: $year
            ) {
              ${CARD_FIELDS}
            }
          }
        }
        `
          : `
        query Browse(
          $page: Int,
          $sort: [MediaSort],
          $genre: String
        ) {
          Page(
            page: $page,
            perPage: 24
          ) {
            pageInfo {
              hasNextPage
            }

            media(
              type: ANIME,
              sort: $sort,
              genre: $genre
            ) {
              ${CARD_FIELDS}
            }
          }
        }
        `,
        isSeason
          ? {
              page,
              sort: [sortMap.season],
              season,
              year,
            }
          : {
              page,
              sort: [sortMap[data.section]],
              genre,
            },
      );

      const mapped = (res.Page.media ?? [])
        .filter((anime) => !isAdultAnime(anime))
        .map(mapAniSlim);

      return {
        items: allowBlocked ? mapped : filterPublicAnimes(mapped, visCtx),
        page,
        hasNext: Boolean(res.Page.pageInfo?.hasNextPage),
        source: "anilist" as const,
      };
    } catch {
      try {
        const path =
          data.section === "top"
            ? `/top/anime?page=${page}&limit=24`
            : data.section === "popular"
              ? `/top/anime?filter=bypopularity&page=${page}&limit=24`
              : data.section === "season"
                ? `/seasons/${year}/${season.toLowerCase()}?page=${page}&limit=24`
                : `/seasons/now?page=${page}&limit=24`;

        const json = await jikanFetch<{
          pagination?: { has_next_page?: boolean };
          data?: JikanAnime[];
        }>(path);

        const mappedJikan = (json.data ?? []).map(mapJikanSlim);
        const scopedJikan =
          data.section === "season"
            ? mappedJikan.filter((item) =>
                matchesAnimeSeasonYear(item, season, year),
              )
            : mappedJikan;

        return {
          items: allowBlocked ? scopedJikan : filterPublicAnimes(scopedJikan, visCtx),
          page,
          hasNext: Boolean(json.pagination?.has_next_page),
          source: "jikan" as const,
        };
      } catch {
        return await fetchBrowseFromKitsu(
          data.section,
          page,
          genre,
          season,
          year,
          { allowBlocked },
        );
      }
    }
  };

  if (allowBlocked) {
    const rawResult = await runBrowseSource();
    try {
      const {
        appendCurrentSeasonDbItems,
        applyDbCatalogOverlayToSlimList,
      } = await import("@/lib/catalog-server-overlay.server");
      let overlaid = await applyDbCatalogOverlayToSlimList(rawResult.items, {
        includeBlocked: true,
        redisOverride: options?.redisOverride,
      });
      if (data.section === "season") {
        if (page === 1 && !genre) {
          overlaid = await appendCurrentSeasonDbItems(overlaid, season, year, {
            includeBlocked: true,
            redisOverride: options?.redisOverride,
          });
        }
        overlaid = overlaid.filter((item) =>
          matchesAnimeSeasonYear(item, season, year),
        );
      }
      return {
        ...rawResult,
        items: sortByHasEpisodeFirst(overlaid),
      };
    } catch {
      return {
        ...rawResult,
        items:
          data.section === "season"
            ? rawResult.items.filter((item) =>
                matchesAnimeSeasonYear(item, season, year),
              )
            : rawResult.items,
      };
    }
  }

  const key = `browse:v2:${data.section}:${season}:${year}:${genre ?? "all"}:${page}`;
  let sourceStatus = "l1_hit";

  const result = await withCache<SearchResult>(
    key,
    async () => {
      sourceStatus = "miss";
      let l2Read: Awaited<ReturnType<typeof getRedisBrowseWithFence>> | null = null;
      let l2CatchStatus: string | undefined;
      try {
        l2Read = await getRedisBrowseWithFence(browseParams, {
          redisOverride: options?.redisOverride,
        });
        if (l2Read.status === "hit" && l2Read.data) {
          sourceStatus = "redis_hit";
          return l2Read.data;
        }
      } catch (err) {
        l2Read = null;
        l2CatchStatus = isRedisTimeoutError(err) ? "timeout" : "failed";
      }

      emitCacheDiagnostic({
        domain: "browse",
        event: "miss",
        status: l2Read ? resolveRedisReadDiagnosticStatus(l2Read) : l2CatchStatus ?? "failed",
        meta: { section: data.section, page },
      });

      const freshResult = await runBrowseSource();
      sourceStatus = "rebuild";
      if (l2Read && l2Read.status === "miss" && l2Read.gens && freshResult.items.length > 0) {
        scheduleRedisBackgroundWrite(
          setRedisBrowseWithFence(browseParams, freshResult, l2Read.gens, {
            redisOverride: options?.redisOverride,
          }),
          "setRedisBrowseWithFence",
        );
      }
      return freshResult;
    },
    {
      shouldCache: (res, stale) =>
        res.items.length > 0 || !stale || stale.items.length === 0,
    },
  );

  const visibleItems = filterPublicAnimes(result.items, visCtx);

  try {
    const {
      appendCurrentSeasonDbItems,
      applyDbCatalogOverlayToSlimList,
    } = await import("@/lib/catalog-server-overlay.server");
    let overlaid = await applyDbCatalogOverlayToSlimList(visibleItems, {
      visCtx,
      redisOverride: options?.redisOverride,
    });
    if (data.section === "season") {
      if (page === 1 && !genre) {
        overlaid = await appendCurrentSeasonDbItems(overlaid, season, year, {
          visCtx,
          redisOverride: options?.redisOverride,
        });
      }
      overlaid = overlaid.filter((item) =>
        matchesAnimeSeasonYear(item, season, year),
      );
    }
    const finalItems = sortByHasEpisodeFirst(overlaid);
    emitCacheDiagnostic({
      domain: "browse",
      event:
        sourceStatus === "l1_hit"
          ? "l1_hit"
          : sourceStatus === "redis_hit"
            ? "l2_hit"
            : "rebuild",
      status: sourceStatus,
      count: finalItems.length,
      durationMs: performance.now() - startedAt,
      meta: { section: data.section, page },
    });
    return {
      ...result,
      items: finalItems,
    };
  } catch {
    return {
      ...result,
      items:
        data.section === "season"
          ? visibleItems.filter((item) =>
              matchesAnimeSeasonYear(item, season, year),
            )
          : visibleItems,
    };
  }
}

export const fetchBrowse = createServerFn({
  method: "GET",
})
  .validator(browseSchema)
  .handler(async ({ data }) => executeBrowseCatalog(data));

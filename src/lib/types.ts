export type EpisodeAudio = "sub" | "dub";

export interface AnimeRecentBadges {
  lancamento: boolean;
  novo: boolean;
  final: boolean;
}

export const DEFAULT_ANIME_RECENT_BADGES: AnimeRecentBadges = {
  lancamento: false,
  novo: false,
  final: false,
};

export interface TodayEpisodeInfo {
  number: number;
  airingAt: number;
  duration?: string | null;
  title?: string | null;
  id?: string | null;
}

export interface Episode {
  id: string;
  externalEpisodeId?: string;
  animeId?: string;
  seasonNumber?: number;
  number: number;
  episodeNumber?: number;
  title: string;
  thumbnail?: string;
  thumbnailUrl?: string | null;
  thumbnailSource?:
    | "manual"
    | "hikari-player"
    | "cloudinary"
    | "youtube"
    | null;
  duration?: string;
  synopsis?: string;
  airDate?: string;
  aired?: string;
  publishedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  published?: boolean;
  audio?: EpisodeAudio | null;
  audioVersion?: string;
  badgeLancamento?: boolean;
  badgeNovo?: boolean;
  badgeFinal?: boolean;
  badge?: "LANÇAMENTO" | "NOVO" | "FINAL" | null;
  recentBadges?: AnimeRecentBadges;
  videoUrl?: string;
  videoUrl2?: string;
  videoUrl3?: string;
  videoUrl4?: string;
  videoUrl5?: string;
  hikariPlayerEpisodeId?: string | null;
  openingStart?: number | null;
  openingEnd?: number | null;
  openingStartSeconds?: number | null;
  openingEndSeconds?: number | null;
}

export interface Season {
  id: string;
  number: number;
  title: string;
  episodes: Episode[];
}

export interface FuzzyDate {
  year?: number | null;
  month?: number | null;
  day?: number | null;
}

export interface PersonName {
  full: string;
  native?: string;
}

export interface AnimeCharacter {
  id: number;
  role: string;
  name: PersonName;
  image?: string;
  voiceActor?: {
    id: number;
    name: PersonName;
    image?: string;
    language: string | null;
  } | null;
  voiceActors: Array<{
    id?: number;
    name: PersonName;
    image?: string;
    language: string | null;
  }>;
}

export interface AnimeStaff {
  id: number;
  role: string;
  name: string;
  image?: string;
}

export interface StreamingLink {
  title?: string;
  thumbnail?: string;
  site: string;
  url: string;
  icon?: string | null;
  color?: string | null;
  isDisabled?: boolean;
}

export interface ResolvedMobileBannerInfo {
  url: string | null;
  isAlternative: boolean;
  source:
    | "admin"
    | "custom"
    | "kitsu"
    | "kitsu-season"
    | "jikan-season"
    | "livechart-season"
    | "season-anilist"
    | "season-default"
    | "cover"
    | "none";
  initialObjectPosition: string;
  aspect?: number;
}

export interface SlimAnime {
  id: string;
  anilistId?: number;
  malId?: number;
  kitsuId?: number;
  duplicateOfId?: string | null;
  serverCatalogId?: string;
  titles: {
    romaji: string;
    english: string;
    native: string;
  };
  cover: string;
  banner: string;
  synopsis: string;
  score: number | null;
  popularity?: number | null;
  genres: string[];
  format: string;
  status: string;
  episodesCount: number | null;
  season: string | null;
  year: number | null;
  trailerId: string | null;
  color?: string | null;
  source?: string;
  isAdult?: boolean;
  countryOfOrigin?: string | null;
  hasEpisode?: boolean;
  isDubbed?: boolean;
  catalogUpdatedAt?: number;
  firstAvailableEpisodeNumber?: number | null;
  characters?: AnimeCharacter[];
  staff?: AnimeStaff[];
  todayEpisode?: TodayEpisodeInfo | null;
  todayUpcomingEpisodes?: TodayEpisodeInfo[];
  todayEpisodeNumber?: number;
  todayEpisodeDuration?: string;
  todayEpisodeTitle?: string;
  todayEpisodeId?: string;
  todayAiringAt?: number;
  recentBadges?: AnimeRecentBadges;
  coverExplicitlyEdited?: boolean;
  bannerExplicitlyEdited?: boolean;
  badgesExplicitlyEdited?: boolean;
  showInRecentExplicitlyEdited?: boolean;
  hidden?: boolean;
  showInRecent?: boolean;
}

export interface Anime extends SlimAnime {
  studios: string[];
  trending?: number | null;
  favourites?: number | null;
  duration?: number | null;
  originSource?: string | null;
  rating?: string | null;
  broadcast?: string | null;
  producers?: string[];
  licensors?: string[];
  startDate?: FuzzyDate | null;
  endDate?: FuzzyDate | null;
  images?: string[];
  streamingEpisodes?: StreamingLink[];
  resolvedMobileBanner?: ResolvedMobileBannerInfo;
  resolvedFromAliasId?: string | null;
  resolvedAliasIds?: string[];
  /** IDs externos da obra original (somente em memória via duplicateOfId; nunca persistidos em catalog_anime) */
  sourceExternalIds?: {
    anilistId?: number;
    malId?: number;
    kitsuId?: number;
  };
  seasonNavigation?: {
    items: Array<{
      id: string;
      label?: string;
      title?: string;
      seasonNumber?: number;
    }>;
    previous?: {
      id: string;
      label?: string;
      title?: string;
      seasonNumber?: number;
    };
    next?: {
      id: string;
      label?: string;
      title?: string;
      seasonNumber?: number;
    };
  };
  nextEpisode?: {
    airingAt: number;
    timeUntilAiring?: number;
    episode: number;
  } | null;
  nextAiringEpisode?: {
    airingAt: number;
    timeUntilAiring?: number;
    episode: number;
  } | null;
  characters?: AnimeCharacter[];
  staff?: AnimeStaff[];
  streamingLinks?: StreamingLink[];
  relations?: Array<{
    id: string;
    anilistId?: number;
    relationType: string;
    title: string;
    cover: string;
    format: string;
    status: string;
    episodesCount: number | null;
    year: number | null;
    isAdult?: boolean;
  }>;
  recommendations: SlimAnime[];
  tags?: string[];
  synonyms?: string[];
  customSynonyms?: string[];
  seasons: Season[];
  manualOverride?: boolean;
  updatedAt?: number | string;
  syncedAt?: number;
  hasCustomMedia?: boolean;
  localCover?: string;
  localBanner?: string;
}

export interface LocalAnime
  extends Omit<Anime, "titles" | "recommendations" | "studios"> {
  titles?: {
    romaji: string;
    english: string;
    native: string;
  };
  studios?: string[];
  recommendations?: SlimAnime[];
  titleRomaji: string;
  titleEnglish: string;
  titleNative: string;
  hidden: boolean;
  createdAt?: number;
  updatedAt: number;
}

export interface AnimeItem {
  id: string;
  title: string;
  synopsis?: string;
  coverImage?: string;
  episodes?: Episode[];
}

export interface HomeCatalog {
  heroItems?: SlimAnime[];
  todaySchedule: SlimAnime[];
  trending: SlimAnime[];
  popular: SlimAnime[];
  top: SlimAnime[];
  season: SlimAnime[];
  releases: SlimAnime[];
  upcoming?: SlimAnime[];
  movies?: SlimAnime[];
  recent?: SlimAnime[];
  recentlyAdded?: SlimAnime[];
  airingToday?: SlimAnime[];
  seasonName: string;
  seasonYear: number;
  seasonCode: "WINTER" | "SPRING" | "SUMMER" | "FALL";
  source?: string;
  genres?: string[];
  weeklySchedule?: Array<{
    dayIndex: number;
    label: string;
    items: SlimAnime[];
  }>;
}

export interface SearchParams {
  q?: string;
  query?: string;
  genre?: string;
  year?: string;
  season?: string;
  format?: string;
  status?: string;
  sort?: string;
  page?: number;
  perPage?: number;
  isAdult?: boolean;
  hasEpisode?: boolean;
}

export interface SearchResult {
  items: SlimAnime[];
  page: number;
  hasNext: boolean;
  total?: number;
  lastPage?: number;
  hasNextPage?: boolean;
  source?: "anilist" | "kitsu" | "jikan";
}

export function displayTitle(anime?: {
  titles?: {
    romaji?: string | null;
    english?: string | null;
    native?: string | null;
  } | null;
  title?: string | null;
} | null): string {
  if (!anime) return "Sem título";
  const english = anime.titles?.english?.trim();
  const romaji = anime.titles?.romaji?.trim();
  const native = anime.titles?.native?.trim();
  const direct = anime.title?.trim();
  return romaji || english || native || direct || "Sem título";
}

export function normalizeEpisodeAudio(value?: unknown): EpisodeAudio | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "dub") return "dub";
  if (trimmed === "sub") return "sub";
  return null;
}

export function normalizeAnimeRecentBadges(
  badges?: Partial<AnimeRecentBadges> | null,
): AnimeRecentBadges {
  return {
    lancamento: Boolean(badges?.lancamento),
    novo: Boolean(badges?.novo),
    final: Boolean(badges?.final),
  };
}

export function areAnimeRecentBadgesEqual(
  a?: Partial<AnimeRecentBadges> | null,
  b?: Partial<AnimeRecentBadges> | null,
): boolean {
  const na = normalizeAnimeRecentBadges(a);
  const nb = normalizeAnimeRecentBadges(b);
  return (
    na.lancamento === nb.lancamento &&
    na.novo === nb.novo &&
    na.final === nb.final
  );
}

export function hasLocalPublishedEpisodes(seasons?: Season[] | null): boolean {
  if (!Array.isArray(seasons) || seasons.length === 0) return false;
  return seasons.some(
    (s) =>
      Array.isArray(s?.episodes) &&
      s.episodes.some((ep) =>
        Boolean(
          ep &&
            (ep.published !== false ||
              ep.videoUrl ||
              ep.hikariPlayerEpisodeId),
        ),
      ),
  );
}

export function normalizeImageUrl(url?: string | null): string {
  if (typeof url !== "string") return "";
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    parsed.searchParams.delete("_v");
    parsed.searchParams.delete("v");
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

export function isValidImageUrl(url?: string | null): boolean {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isKitsuImageUrl(url?: string | null): boolean {
  if (typeof url !== "string") return false;
  const lower = url.trim().toLowerCase();
  return lower.includes("kitsu.io") || lower.includes("kitsu.app");
}

export function isRemoteDefaultCdn(url?: string | null): boolean {
  if (typeof url !== "string") return false;
  const lower = url.trim().toLowerCase();
  if (!lower) return false;
  return (
    lower.includes("anilist.co") ||
    lower.includes("myanimelist.net") ||
    lower.includes("jikan") ||
    isKitsuImageUrl(lower)
  );
}

export function isCustomImageUrl(
  localUrl?: string | null,
  remoteUrl?: string | null,
): boolean {
  const cleanLocal = normalizeImageUrl(localUrl);
  if (!cleanLocal) return false;
  const cleanRemote = normalizeImageUrl(remoteUrl);
  if (cleanRemote && cleanLocal === cleanRemote) {
    return false;
  }
  if (isKitsuImageUrl(cleanLocal)) {
    return true;
  }
  return !isRemoteDefaultCdn(cleanLocal);
}

export function resolveCatalogAnimeMediaWrite(params: {
  cover?: string | null;
  banner?: string | null;
  coverExplicitlyEdited?: boolean;
  bannerExplicitlyEdited?: boolean;
  targetExists: boolean;
  cleanCover?: string | null;
  cleanBanner?: string | null;
}): {
  shouldWriteCover: boolean;
  shouldWriteBanner: boolean;
  insertCover: string | null;
  insertBanner: string | null;
  coverToWrite: string | null;
  bannerToWrite: string | null;
} {
  const shouldWriteCover = Boolean(
    params.coverExplicitlyEdited && params.cover !== undefined,
  );
  const shouldWriteBanner = Boolean(
    params.bannerExplicitlyEdited && params.banner !== undefined,
  );
  const coverValue = shouldWriteCover
    ? params.cleanCover !== undefined
      ? params.cleanCover
      : params.cover?.trim() || null
    : null;
  const bannerValue = shouldWriteBanner
    ? params.cleanBanner !== undefined
      ? params.cleanBanner
      : params.banner?.trim() || null
    : null;

  return {
    shouldWriteCover,
    shouldWriteBanner,
    insertCover: shouldWriteCover ? coverValue : null,
    insertBanner: shouldWriteBanner ? bannerValue : null,
    coverToWrite: coverValue,
    bannerToWrite: bannerValue,
  };
}

export function resolveCatalogAnimeBadgesWrite(params: {
  recentBadges?: Partial<AnimeRecentBadges> | null;
  badgesExplicitlyEdited?: boolean;
}): {
  shouldWriteBadges: boolean;
  normalizedBadges: AnimeRecentBadges;
} {
  const shouldWriteBadges = Boolean(
    params.badgesExplicitlyEdited && params.recentBadges !== undefined,
  );
  return {
    shouldWriteBadges,
    normalizedBadges: normalizeAnimeRecentBadges(params.recentBadges),
  };
}

/**
 * Normaliza gêneros vindos do catálogo/API antes de serem usados pela UI.
 * Aceita arrays, objetos de gênero e JSON serializado legado.
 */
export function normalizeAnimeGenres(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(
      new Set(
        value
          .map((item) => {
            if (typeof item === "string") return item.trim();
            if (!item || typeof item !== "object") return "";
            const genre = item as {
              name?: unknown;
              title?: unknown;
              attributes?: { title?: unknown };
            };
            const label =
              genre.name ??
              genre.title ??
              genre.attributes?.title;
            return typeof label === "string" ? label.trim() : "";
          })
          .filter(Boolean),
      ),
    );
  }

  if (typeof value === "string") {
    const raw = value.trim();
    if (!raw) return [];

    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== value) return normalizeAnimeGenres(parsed);
    } catch {
      // Valores antigos podem guardar um único gênero ou uma lista separada por vírgulas.
    }

    return raw
      .split(/[,;|]/)
      .map((genre) => genre.trim())
      .filter(Boolean);
  }

  return [];
}

export function localToAnime(local: LocalAnime | Anime): Anime {
  const localRec = local as LocalAnime;
  const titles = local.titles ?? {
    romaji: localRec.titleRomaji ?? "",
    english: localRec.titleEnglish ?? "",
    native: localRec.titleNative ?? "",
  };
  return {
    ...local,
    titles,
    genres: normalizeAnimeGenres(local.genres),
    studios: Array.isArray(local.studios) ? local.studios : [],
    recommendations: Array.isArray(local.recommendations)
      ? local.recommendations
      : [],
    seasons: Array.isArray(local.seasons) ? local.seasons : [],
  };
}

export function animeToLocal(
  anime: Anime | SlimAnime,
  existing?: LocalAnime,
): LocalAnime {
  const now = Date.now();
  const maybeAnime = anime as Partial<Anime>;
  const titles = anime.titles ?? existing?.titles;
  const hasExplicitCoverFlag = typeof anime.coverExplicitlyEdited === "boolean";
  const hasExplicitBannerFlag = typeof anime.bannerExplicitlyEdited === "boolean";
  const coverExplicitlyEdited = hasExplicitCoverFlag
    ? anime.coverExplicitlyEdited
    : existing?.coverExplicitlyEdited === true;
  const bannerExplicitlyEdited = hasExplicitBannerFlag
    ? anime.bannerExplicitlyEdited
    : existing?.bannerExplicitlyEdited === true;
  const preserveExistingCustomCover =
    !anime.coverExplicitlyEdited &&
    existing?.coverExplicitlyEdited === true &&
    Boolean(existing.cover?.trim());
  const preserveExistingCustomBanner =
    !anime.bannerExplicitlyEdited &&
    existing?.bannerExplicitlyEdited === true &&
    Boolean(existing.banner?.trim());
  const hasExplicitShowInRecentFlag =
    typeof anime.showInRecentExplicitlyEdited === "boolean";
  const showInRecentExplicitlyEdited = hasExplicitShowInRecentFlag
    ? anime.showInRecentExplicitlyEdited
    : existing?.showInRecentExplicitlyEdited === true;
  const resolvedShowInRecent =
    typeof anime.showInRecent === "boolean"
      ? anime.showInRecent
      : typeof existing?.showInRecent === "boolean"
        ? existing.showInRecent
        : undefined;
  const merged: LocalAnime = {
    ...existing,
    ...anime,
    cover: preserveExistingCustomCover ? existing!.cover : anime.cover,
    banner: preserveExistingCustomBanner ? existing!.banner : anime.banner,
    coverExplicitlyEdited,
    bannerExplicitlyEdited,
    showInRecentExplicitlyEdited,
    titles,
    titleRomaji: titles?.romaji ?? existing?.titleRomaji ?? "",
    titleEnglish: titles?.english ?? existing?.titleEnglish ?? "",
    titleNative: titles?.native ?? existing?.titleNative ?? "",
    hidden: Boolean(anime.hidden ?? existing?.hidden ?? false),
    ...(typeof resolvedShowInRecent === "boolean"
      ? { showInRecent: resolvedShowInRecent }
      : {}),
    seasons: Array.isArray(maybeAnime.seasons)
      ? maybeAnime.seasons
      : Array.isArray(existing?.seasons)
        ? existing.seasons
        : [],
    updatedAt:
      typeof maybeAnime.updatedAt === "number" ? maybeAnime.updatedAt : now,
    createdAt:
      typeof (anime as Partial<LocalAnime>).createdAt === "number"
        ? (anime as Partial<LocalAnime>).createdAt
        : existing?.createdAt ?? now,
  };
  if (typeof resolvedShowInRecent !== "boolean") {
    delete merged.showInRecent;
  }
  return merged;
}

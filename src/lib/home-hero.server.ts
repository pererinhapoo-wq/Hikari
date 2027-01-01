import { RequestScopedPromiseCache } from "@/lib/request-scoped-promise-cache.server";
import {
  CALENDAR_TIMEZONE,
  getDayKeySaoPaulo,
  getTodayRangeSaoPaulo,
  getWeekdaySaoPaulo,
} from "@/lib/calendar-timezone";
import { type Sql } from "@/lib/db";
import { getCoreCatalogSql, isCoreCatalogDatabaseConfigured } from "@/lib/catalog-db";
import { buildHikariPlayerEpisodeUrl } from "@/lib/hikari-player";
import {
  getHomeTrendingItems,
  mergeMatchedCalendarSignalsForRow,
  resolveHomeCalendarSignalsWithCache,
  type GetHomeTrendingOptions,
  type ResolvedHomeCalendarSignals,
} from "@/lib/home-trending.server";
import { stripCatalogImageVersion } from "@/lib/image-utils";
import { hasEpisodePlayableSource } from "@/lib/published-episodes";
import {
  HERO_BANNER_PAYLOAD_VERSION,
  emitCacheDiagnostic,
  getRedisHeroBannerPoolWithFence,
  getRedisHomeHeroCatalogCandidatesWithFence,
  invalidateRedisHeroBannerPool,
  invalidateRedisHomeHeroCatalogCandidates,
  resolveHeroEnvironmentName,
  resolveRedisReadDiagnosticStatus,
  scheduleRedisBackgroundWrite,
  setRedisHeroBannerPool,
  setRedisHomeHeroCatalogCandidates,
  type HeroBannerBucket,
  type HeroBannerPoolItem,
  type HeroBannerPoolPayload,
  type HomeCalendarSignalEntry,
  type HomeHeroCatalogCandidatesPayload,
  type PublicHeroCatalogCandidateCacheRow,
  type RedisEvalClient,
  type RedisHeroBannerPoolReadResult,
  type RedisInvalidationResult,
  type RedisScopedWriteStatus,
} from "@/lib/redis";
import {
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  getSharedPublicVisibilityEpoch,
  isPubliclyBlockedAnime,
  normalizeCountryOfOrigin,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import { getServerPublicVisibilityContext } from "@/lib/public-visibility-server";
import {
  getConfiguredCatalogReadSource,
  isTursoSchemaNotReadyError,
  logTursoSchemaFallbackWarning,
  type CatalogReadSource,
} from "@/lib/turso-catalog-config";
import {
  getTursoHomeHeroCatalogCandidates,
  type TursoCatalogReadOptions,
} from "@/lib/turso-catalog-read.server";
import type { SlimAnime } from "@/lib/types";

export const MAX_HERO_SLIDES = 8;
export const MAX_HERO_POOL_SIZE = 24;
export const HERO_ROTATION_WINDOW_MS = 15 * 60 * 1000; // 15 minutos
export const HERO_RAM_CACHE_TTL_MS = 4 * 60 * 1000; // 4 minutos

export const NOVELTY_WINDOW_DAYS = 21;
export const NOVELTY_TAIL_DAYS = 35;
export const NEW_EPISODE_WINDOW_DAYS = 10;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface HeroEpisode1SourceRow {
  number?: number | null;
  seasonNumber?: number | null;
  videoUrl?: string | null;
  videoUrl2?: string | null;
  videoUrl3?: string | null;
  videoUrl4?: string | null;
  videoUrl5?: string | null;
  hikariPlayerEpisodeId?: string | null;
}

export interface HeroCatalogAnimeCandidateRow {
  id: string;
  title: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  banner: string | null;
  synopsis: string | null;
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  year: number | null;
  season: string | null;
  genres: string[] | null;
  countryOfOrigin?: string | null;
  duplicateOfId?: string | null;
  trailerId: string | null;
  hidden: boolean | null;
  archivedAt?: string | Date | null;
  score: number | null;
  popularity: number | null;
  trending: number | null;
  createdAt: string | Date | null;
  updatedAt: string | Date | null;
  publishedEpisodeCount: number;
  firstEpisodePublishedAt: string | Date | null;
  latestEpisodePublishedAt: string | Date | null;
  ep1Sources?: HeroEpisode1SourceRow[] | null;
  epSources?: HeroEpisode1SourceRow[] | null;
  hasTodayAiringSchedule?: boolean | null;
  hasTodayWeeklyRecurrence?: boolean | null;
  todayAiringAtEpoch?: number | string | null;
}

export interface ScoredHeroCandidate {
  anime: SlimAnime;
  sourceId: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  isDubbed: boolean;
  hasDistinctBanner: boolean;
  hasPublishedEpisode: boolean;
  isEmAlta: boolean;
  isCalendarToday: boolean;
  titleKey: string;
  emAltaScore: number;
  calendarScore: number;
  publishedScore: number;
  noveltyScore: number;
  newEpisodeScore: number;
  evergreenScore: number;
}

export function toHeroTimestampMs(val: unknown): number {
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

export function isValidHeroImageUrl(url?: string | null): boolean {
  if (typeof url !== "string") return false;
  const clean = url.trim();
  if (!clean || clean === "#" || clean === "null" || clean === "undefined") {
    return false;
  }
  return /^https?:\/\//i.test(clean) || clean.startsWith("/");
}

export function hasDistinctHorizontalBanner(
  cover?: string | null,
  banner?: string | null,
): boolean {
  const cleanBanner = stripCatalogImageVersion(banner);
  if (!isValidHeroImageUrl(cleanBanner)) return false;
  const cleanCover = stripCatalogImageVersion(cover);
  if (!isValidHeroImageUrl(cleanCover)) return true;
  return cleanBanner !== cleanCover;
}

export function isAdultHeroCandidate(genres?: string[] | null): boolean {
  if (!Array.isArray(genres) || genres.length === 0) return false;
  return genres.some((genre) => {
    const g = String(genre ?? "").trim().toLowerCase();
    return g === "hentai" || g === "eroge" || g === "+18" || g === "adult" || g === "rx";
  });
}

export function isDubbedHeroRow(row: {
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
}): boolean {
  return /\b(dub|dublado|dublada|audio dual|dual audio)\b/i.test(
    `${row.title ?? ""} ${row.titleRomaji ?? ""} ${row.titleEnglish ?? ""} ${row.titleNative ?? ""}`,
  );
}

export function normalizeHeroTitleKey(row: {
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
}): string {
  const raw =
    row.titleRomaji?.trim() ||
    row.titleEnglish?.trim() ||
    row.title?.trim() ||
    row.titleNative?.trim() ||
    "";

  if (!raw) return "";

  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(
      /\((?:dublado|dublada|dub|legendado|legendada|pt-br|audio dual|dual audio)\)/gi,
      " ",
    )
    .replace(
      /\[(?:dublado|dublada|dub|legendado|legendada|pt-br|audio dual|dual audio)\]/gi,
      " ",
    )
    .replace(
      /\b(?:dublado|dublada|dub|legendado|legendada|audio dual|dual audio)\b/gi,
      " ",
    )
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf]+/g, " ")
    .trim();
}

/**
 * Resolve o ID de navegação compatível com `/anime/$id` e `/watch/$id/$ep`.
 * Prioriza IDs canônicos externos quando presentes (preservando aliases e logos),
 * e aceita identificadores internos válidos do catálogo do Hikari (`local-*` ou slugs próprios)
 * quando não há ID externo vinculado.
 */
export function resolveHeroWatchId(row: {
  id: string;
  anilistId?: number | null;
  malId?: number | null;
  kitsuId?: number | null;
}): string | null {
  const rawId = row.id?.trim() || "";
  if (!rawId) return null;

  if (!rawId.startsWith("local-")) {
    if (
      /^\d+$/.test(rawId) ||
      /^mal-\d+$/.test(rawId) ||
      /^kitsu-\d+$/.test(rawId)
    ) {
      return rawId;
    }
  }

  if (typeof row.anilistId === "number" && Number.isFinite(row.anilistId) && row.anilistId > 0) {
    return String(Math.floor(row.anilistId));
  }
  if (typeof row.malId === "number" && Number.isFinite(row.malId) && row.malId > 0) {
    return `mal-${Math.floor(row.malId)}`;
  }
  if (typeof row.kitsuId === "number" && Number.isFinite(row.kitsuId) && row.kitsuId > 0) {
    return `kitsu-${Math.floor(row.kitsuId)}`;
  }

  const lowerId = rawId.toLowerCase();
  if (
    lowerId === "null" ||
    lowerId === "undefined" ||
    /[\s/?#\\]/.test(rawId)
  ) {
    return null;
  }

  return rawId;
}

export function isHeroEpisodeRowPlayable(ep: HeroEpisode1SourceRow | null | undefined): boolean {
  if (!ep || typeof ep !== "object") return false;
  if (hasEpisodePlayableSource(ep)) return true;
  return Boolean(buildHikariPlayerEpisodeUrl(ep.hikariPlayerEpisodeId));
}

function isNonStubHeroTitle(row: {
  id: string;
  anilistId?: number | null;
  malId?: number | null;
  kitsuId?: number | null;
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
}): boolean {
  const candidates = [row.titleRomaji, row.titleEnglish, row.title, row.titleNative]
    .map((v) => v?.trim() || "")
    .filter(Boolean);
  if (candidates.length === 0) return false;

  const idTokens = new Set<string>([row.id.trim()]);
  if (row.anilistId) idTokens.add(String(row.anilistId));
  if (row.malId) idTokens.add(`mal-${row.malId}`);
  if (row.kitsuId) idTokens.add(`kitsu-${row.kitsuId}`);

  return candidates.some((t) => !idTokens.has(t));
}

export function computeNoveltyScore(params: {
  animeCreatedAtMs?: number;
  firstEpisodePublishedAtMs: number;
  publishedEpisodeCount: number;
  badges?: { lancamento: boolean; novo: boolean; final: boolean } | null;
  nowMs: number;
}): number {
  const { firstEpisodePublishedAtMs, publishedEpisodeCount, nowMs } = params;

  if (!publishedEpisodeCount || publishedEpisodeCount < 1 || publishedEpisodeCount > 26) {
    return 0;
  }
  if (firstEpisodePublishedAtMs <= 0) {
    return 0;
  }

  const firstEpDays = Math.max(0, (nowMs - firstEpisodePublishedAtMs) / DAY_MS);

  let baseScore = 0;
  if (firstEpDays <= NOVELTY_WINDOW_DAYS) {
    baseScore = 110 * Math.exp(-firstEpDays / 12);
  } else if (firstEpDays <= NOVELTY_TAIL_DAYS) {
    const tailRatio =
      (NOVELTY_TAIL_DAYS - firstEpDays) / (NOVELTY_TAIL_DAYS - NOVELTY_WINDOW_DAYS);
    baseScore = 110 * Math.exp(-NOVELTY_WINDOW_DAYS / 12) * Math.max(0, tailRatio);
  }

  if (baseScore <= 0) {
    return 0;
  }

  return Math.round(baseScore * 100) / 100;
}

export function computeNewEpisodeScore(params: {
  latestEpisodePublishedAtMs: number;
  status: string | null;
  score: number | null;
  nowMs: number;
}): number {
  const { latestEpisodePublishedAtMs, status, score, nowMs } = params;
  if (latestEpisodePublishedAtMs <= 0) return 0;

  const ageMs = Math.max(0, nowMs - latestEpisodePublishedAtMs);
  const ageDays = ageMs / DAY_MS;
  if (ageDays > NEW_EPISODE_WINDOW_DAYS) return 0;

  const ageHours = ageMs / HOUR_MS;
  const recency = 95 * Math.exp(-ageHours / 56);
  const releasingBoost = status === "RELEASING" ? 18 : 0;
  const qualityTie = Math.min(10, Math.max(0, (score ?? 70) / 10));

  return Math.round((recency + releasingBoost + qualityTie) * 100) / 100;
}

export function computeEvergreenScore(params: {
  score: number | null;
  popularity: number | null;
  status: string | null;
  latestEpisodePublishedAtMs: number;
  nowMs: number;
}): number {
  const { score, popularity, status, latestEpisodePublishedAtMs, nowMs } = params;
  const scorePart = (score ?? 68) * 0.65;
  const popPart = Math.log1p(Math.max(0, popularity ?? 0)) * 4;
  const statusPart = status === "RELEASING" ? 12 : 0;
  const recentActivityPart =
    latestEpisodePublishedAtMs > 0 && (nowMs - latestEpisodePublishedAtMs) / DAY_MS <= 30
      ? 10
      : 0;

  return Math.round((scorePart + popPart + statusPart + recentActivityPart) * 100) / 100;
}

export function computeCalendarScore(params: {
  hasTodayAiringSchedule: boolean;
  hasTodayWeeklyRecurrence: boolean;
  hasPublishedEpisode: boolean;
  score: number | null;
  popularity: number | null;
}): number {
  const {
    hasTodayAiringSchedule,
    hasTodayWeeklyRecurrence,
    hasPublishedEpisode,
    score,
    popularity,
  } = params;

  if (!hasTodayAiringSchedule && !hasTodayWeeklyRecurrence) {
    return 0;
  }

  const sourceBoost = hasTodayAiringSchedule ? 45 : 35;
  const playableBoost = hasPublishedEpisode ? 15 : 0;
  const scorePart = Math.min(25, Math.max(0, (score ?? 65) * 0.25));
  const popPart = Math.min(15, Math.log1p(Math.max(0, popularity ?? 0)) * 1.2);

  return Math.round((sourceBoost + playableBoost + scorePart + popPart) * 100) / 100;
}

function collectMatchKeysFromIds(params: {
  id?: string | null;
  serverCatalogId?: string | null;
  anilistId?: number | null;
  malId?: number | null;
  kitsuId?: number | null;
}): string[] {
  const keys: string[] = [];
  const cleanId = params.id?.trim();
  const cleanServerId = params.serverCatalogId?.trim();
  if (cleanServerId) keys.push(`id:${cleanServerId}`);
  if (cleanId) keys.push(`id:${cleanId}`);

  const resolvedWatchId = cleanId
    ? resolveHeroWatchId({
        id: cleanId,
        anilistId: params.anilistId,
        malId: params.malId,
        kitsuId: params.kitsuId,
      })
    : null;
  if (resolvedWatchId) keys.push(`watch:${resolvedWatchId}`);

  if (typeof params.anilistId === "number" && Number.isFinite(params.anilistId) && params.anilistId > 0) {
    keys.push(`ani:${Math.floor(params.anilistId)}`);
  } else if (cleanId && /^\d+$/.test(cleanId)) {
    keys.push(`ani:${Number(cleanId)}`);
  }

  if (typeof params.malId === "number" && Number.isFinite(params.malId) && params.malId > 0) {
    keys.push(`mal:${Math.floor(params.malId)}`);
  } else if (cleanId && /^mal-(\d+)$/i.test(cleanId)) {
    keys.push(`mal:${Number(cleanId.slice(4))}`);
  }

  if (typeof params.kitsuId === "number" && Number.isFinite(params.kitsuId) && params.kitsuId > 0) {
    keys.push(`kitsu:${Math.floor(params.kitsuId)}`);
  } else if (cleanId && /^kitsu-(\d+)$/i.test(cleanId)) {
    keys.push(`kitsu:${Number(cleanId.slice(6))}`);
  }

  return Array.from(new Set(keys));
}

export function scoreAndDeduplicateHeroCandidates(
  rows: HeroCatalogAnimeCandidateRow[],
  trendingItems: SlimAnime[] = [],
  nowMs = Date.now(),
  calendarItems: SlimAnime[] = [],
  visibilityCtx: VisibilityIndexContext = EMPTY_PUBLIC_VISIBILITY_CONTEXT,
): ScoredHeroCandidate[] {
  const candidates: ScoredHeroCandidate[] = [];
  const blockedKeys = new Set<string>();

  // Indexa Fonte B (Animes em Alta no Hikari) preservando exatamente a ordem recebida
  const trendingEntries = trendingItems
    .map((item, index) => ({ item, index }))
    .filter(
      ({ item }) =>
        Boolean(item && item.id?.trim()) &&
        !isAdultHeroCandidate(item.genres) &&
        !isPubliclyBlockedAnime(item, visibilityCtx),
    );

  const trendingByKey = new Map<string, { item: SlimAnime; index: number }>();
  for (const entry of trendingEntries) {
    const keys = collectMatchKeysFromIds({
      id: entry.item.id,
      serverCatalogId: entry.item.serverCatalogId,
      anilistId: entry.item.anilistId,
      malId: entry.item.malId,
      kitsuId: entry.item.kitsuId,
    });
    for (const k of keys) {
      if (!trendingByKey.has(k)) {
        trendingByKey.set(k, entry);
      }
    }
  }

  // Indexa Fonte A opcional (itens do Calendário do dia caso informados diretamente)
  const calendarEntries = calendarItems
    .map((item, index) => ({ item, index }))
    .filter(
      ({ item }) =>
        Boolean(item && item.id?.trim()) &&
        !isAdultHeroCandidate(item.genres) &&
        !isPubliclyBlockedAnime(item, visibilityCtx),
    );

  const calendarByKey = new Map<string, { item: SlimAnime; index: number }>();
  for (const entry of calendarEntries) {
    const keys = collectMatchKeysFromIds({
      id: entry.item.id,
      serverCatalogId: entry.item.serverCatalogId,
      anilistId: entry.item.anilistId,
      malId: entry.item.malId,
      kitsuId: entry.item.kitsuId,
    });
    for (const k of keys) {
      if (!calendarByKey.has(k)) {
        calendarByKey.set(k, entry);
      }
    }
  }

  const matchedTrendingIndices = new Set<number>();
  const matchedCalendarIndices = new Set<number>();

  for (const row of rows) {
    if (!row) continue;

    // Bloqueia explicitamente ocultos, arquivados, +18/Hentai e regra centralizada de visibilidade pública
    if (
      row.hidden === true ||
      Boolean(row.archivedAt) ||
      isAdultHeroCandidate(row.genres) ||
      isPubliclyBlockedAnime(row, visibilityCtx)
    ) {
      for (const k of collectMatchKeysFromIds(row)) {
        blockedKeys.add(k);
      }
      continue;
    }

    if (!isNonStubHeroTitle(row)) continue;

    const rawSources = [
      ...(Array.isArray(row.epSources) ? row.epSources : []),
      ...(Array.isArray(row.ep1Sources) ? row.ep1Sources : []),
    ];
    const playableSources = rawSources.filter((ep) => isHeroEpisodeRowPlayable(ep));
    const publishedCount = Number(row.publishedEpisodeCount ?? 0) || 0;
    const hasPublishedPlayableEpisode = publishedCount >= 1 && playableSources.length > 0;

    let firstAvailableEpisodeNumber: number | undefined;
    if (hasPublishedPlayableEpisode) {
      const sortedPlayable = [...playableSources].sort((a, b) => {
        const sa = typeof a.seasonNumber === "number" && Number.isFinite(a.seasonNumber) ? a.seasonNumber : 1;
        const sb = typeof b.seasonNumber === "number" && Number.isFinite(b.seasonNumber) ? b.seasonNumber : 1;
        if (sa !== sb) return sa - sb;
        const na = typeof a.number === "number" && Number.isFinite(a.number) ? a.number : 1;
        const nb = typeof b.number === "number" && Number.isFinite(b.number) ? b.number : 1;
        return na - nb;
      });
      const firstEpNum = sortedPlayable[0]?.number;
      if (typeof firstEpNum === "number" && Number.isFinite(firstEpNum) && firstEpNum >= 1) {
        firstAvailableEpisodeNumber = Math.floor(firstEpNum);
      }
    }

    const rowKeys = collectMatchKeysFromIds(row);

    // Verifica pertinência à Fonte B (Em Alta no Hikari)
    let matchedTrending: { item: SlimAnime; index: number } | null = null;
    for (const k of rowKeys) {
      const found = trendingByKey.get(k);
      if (found) {
        matchedTrending = found;
        break;
      }
    }

    // Verifica pertinência à Fonte A (Calendário do dia em America/Sao_Paulo)
    let matchedCalendar: { item: SlimAnime; index: number } | null = null;
    for (const k of rowKeys) {
      const found = calendarByKey.get(k);
      if (found) {
        matchedCalendar = found;
        break;
      }
    }

    const isEmAlta = matchedTrending !== null;
    if (matchedTrending) {
      matchedTrendingIndices.add(matchedTrending.index);
    }
    if (matchedCalendar) {
      matchedCalendarIndices.add(matchedCalendar.index);
    }

    const hasTodayAiring = Boolean(row.hasTodayAiringSchedule) || matchedCalendar !== null;
    const hasTodayRecurrence = Boolean(row.hasTodayWeeklyRecurrence);
    const isCalendarToday = hasTodayAiring || hasTodayRecurrence;

    // Critério exclusivo de elegibilidade:
    // Fonte A (Calendário programado para o dia) OU Fonte B (Em Alta no Hikari).
    // Animes recém-cadastrados ou recém-publicados NÃO entram automaticamente.
    if (!isEmAlta && !isCalendarToday) {
      continue;
    }

    const watchId = resolveHeroWatchId(row);
    if (!watchId) continue;

    const rowCover = stripCatalogImageVersion(row.cover);
    const rowBanner = stripCatalogImageVersion(row.banner);
    const trendingCover = matchedTrending ? stripCatalogImageVersion(matchedTrending.item.cover) : "";
    const trendingBanner = matchedTrending ? stripCatalogImageVersion(matchedTrending.item.banner) : "";
    const calendarCover = matchedCalendar ? stripCatalogImageVersion(matchedCalendar.item.cover) : "";
    const calendarBanner = matchedCalendar ? stripCatalogImageVersion(matchedCalendar.item.banner) : "";

    // Prefere a imagem Kitsu do mesmo registro aberto pelos cards e detalhes.
    // A capa armazenada no catálogo pode estar antiga ou vir de outra fonte.
    const hasKitsuMatch = matchedCalendar !== null || matchedTrending !== null;
    const cleanCover = isValidHeroImageUrl(calendarCover)
      ? calendarCover
      : isValidHeroImageUrl(trendingCover)
        ? trendingCover
        : hasKitsuMatch
          ? ""
          : rowCover;
    const cleanBanner = isValidHeroImageUrl(calendarBanner)
      ? calendarBanner
      : isValidHeroImageUrl(trendingBanner)
        ? trendingBanner
        : hasKitsuMatch
          ? ""
          : rowBanner;
    if (!isValidHeroImageUrl(cleanBanner) && !isValidHeroImageUrl(cleanCover)) {
      continue;
    }

    const distinctBanner = hasDistinctHorizontalBanner(cleanCover, cleanBanner);
    const isStubTitle =
      !row.title ||
      row.title.trim() === row.id ||
      (typeof row.anilistId === "number" && row.title.trim() === String(row.anilistId));
    const romaji =
      row.titleRomaji?.trim() ||
      (!isStubTitle ? row.title.trim() : "") ||
      row.titleEnglish?.trim() ||
      row.titleNative?.trim() ||
      matchedTrending?.item.titles?.romaji?.trim() ||
      matchedCalendar?.item.titles?.romaji?.trim() ||
      "Anime";

    const firstEpisodePublishedAtMs = toHeroTimestampMs(row.firstEpisodePublishedAt);
    const latestEpisodePublishedAtMs = toHeroTimestampMs(row.latestEpisodePublishedAt);
    const animeUpdatedAtMs = toHeroTimestampMs(row.updatedAt);

    const noveltyScore = hasPublishedPlayableEpisode
      ? computeNoveltyScore({
          firstEpisodePublishedAtMs,
          publishedEpisodeCount: publishedCount,
          nowMs,
        })
      : 0;
    const newEpisodeScore = hasPublishedPlayableEpisode
      ? computeNewEpisodeScore({
          latestEpisodePublishedAtMs,
          status: row.status,
          score: row.score,
          nowMs,
        })
      : 0;
    const evergreenScore = hasPublishedPlayableEpisode
      ? computeEvergreenScore({
          score: row.score,
          popularity: row.popularity,
          status: row.status,
          latestEpisodePublishedAtMs,
          nowMs,
        })
      : 0;

    const publishedScore = hasPublishedPlayableEpisode
      ? Math.max(noveltyScore, newEpisodeScore, evergreenScore, 10)
      : 0;
    const emAltaScore = matchedTrending ? Math.max(10, 200 - matchedTrending.index * 5) : 0;
    const calendarScore = isCalendarToday
      ? computeCalendarScore({
          hasTodayAiringSchedule: hasTodayAiring,
          hasTodayWeeklyRecurrence: hasTodayRecurrence,
          hasPublishedEpisode: hasPublishedPlayableEpisode,
          score: row.score ?? matchedCalendar?.item.score ?? null,
          popularity: row.popularity ?? matchedCalendar?.item.popularity ?? null,
        })
      : 0;

    const slimAnime: SlimAnime = {
      id: watchId,
      anilistId:
        row.anilistId ??
        matchedTrending?.item.anilistId ??
        matchedCalendar?.item.anilistId ??
        undefined,
      malId:
        row.malId ??
        matchedTrending?.item.malId ??
        matchedCalendar?.item.malId ??
        undefined,
      kitsuId:
        row.kitsuId ??
        matchedTrending?.item.kitsuId ??
        matchedCalendar?.item.kitsuId ??
        undefined,
      titles: {
        romaji,
        english:
          row.titleEnglish?.trim() ||
          matchedTrending?.item.titles?.english?.trim() ||
          matchedCalendar?.item.titles?.english?.trim() ||
          "",
        native:
          row.titleNative?.trim() ||
          matchedTrending?.item.titles?.native?.trim() ||
          matchedCalendar?.item.titles?.native?.trim() ||
          "",
      },
      cover: cleanCover || cleanBanner,
      banner: cleanBanner || "",
      synopsis:
        row.synopsis?.trim() ||
        matchedTrending?.item.synopsis?.trim() ||
        matchedCalendar?.item.synopsis?.trim() ||
        "",
      score: row.score ?? matchedTrending?.item.score ?? matchedCalendar?.item.score ?? null,
      popularity:
        row.popularity ??
        matchedTrending?.item.popularity ??
        matchedCalendar?.item.popularity ??
        null,
      genres:
        Array.isArray(row.genres) && row.genres.length > 0
          ? row.genres.filter(Boolean)
          : (matchedTrending?.item.genres ?? matchedCalendar?.item.genres ?? []),
      format:
        row.format?.trim() ||
        matchedTrending?.item.format?.trim() ||
        matchedCalendar?.item.format?.trim() ||
        "TV",
      status:
        row.status?.trim() ||
        matchedTrending?.item.status?.trim() ||
        matchedCalendar?.item.status?.trim() ||
        "FINISHED",
      episodesCount: hasPublishedPlayableEpisode
        ? row.episodesCount ?? publishedCount
        : row.episodesCount ??
          matchedTrending?.item.episodesCount ??
          matchedCalendar?.item.episodesCount ??
          null,
      season:
        row.season?.trim() ||
        matchedTrending?.item.season ||
        matchedCalendar?.item.season ||
        null,
      year:
        row.year ?? matchedTrending?.item.year ?? matchedCalendar?.item.year ?? null,
      countryOfOrigin:
        normalizeCountryOfOrigin(row.countryOfOrigin) ??
        matchedTrending?.item.countryOfOrigin ??
        matchedCalendar?.item.countryOfOrigin ??
        null,
      duplicateOfId:
        row.duplicateOfId ??
        matchedTrending?.item.duplicateOfId ??
        matchedCalendar?.item.duplicateOfId ??
        null,
      trailerId:
        row.trailerId?.trim() ||
        matchedTrending?.item.trailerId ||
        matchedCalendar?.item.trailerId ||
        null,
      source: "local",
      catalogUpdatedAt: animeUpdatedAtMs || latestEpisodePublishedAtMs || undefined,
      serverCatalogId: row.id,
      hasEpisode: hasPublishedPlayableEpisode,
      ...(matchedCalendar?.item.todayEpisode
        ? { todayEpisode: matchedCalendar.item.todayEpisode }
        : {}),
      ...(hasPublishedPlayableEpisode &&
      firstAvailableEpisodeNumber !== undefined &&
      firstAvailableEpisodeNumber !== 1
        ? { firstAvailableEpisodeNumber }
        : {}),
    };

    const titleKey = normalizeHeroTitleKey(row) || watchId;

    candidates.push({
      anime: slimAnime,
      sourceId: row.id,
      anilistId: row.anilistId ?? null,
      malId: row.malId ?? null,
      kitsuId: row.kitsuId ?? null,
      isDubbed: isDubbedHeroRow(row),
      hasDistinctBanner: distinctBanner,
      hasPublishedEpisode: hasPublishedPlayableEpisode,
      isEmAlta,
      isCalendarToday,
      titleKey,
      emAltaScore,
      calendarScore,
      publishedScore,
      noveltyScore,
      newEpisodeScore,
      evergreenScore,
    });
  }

  // Preserva itens de Em Alta que não possuam linha correspondente no retorno de catalog_anime
  // (ex.: fallback ou mocks parciais), desde que válidos e não bloqueados por hidden/archived/+18.
  for (const { item, index } of trendingEntries) {
    if (matchedTrendingIndices.has(index)) continue;

    const itemKeys = collectMatchKeysFromIds({
      id: item.id,
      serverCatalogId: item.serverCatalogId,
      anilistId: item.anilistId,
      malId: item.malId,
      kitsuId: item.kitsuId,
    });
    if (itemKeys.some((k) => blockedKeys.has(k))) {
      continue;
    }

    const watchId = resolveHeroWatchId({
      id: item.id,
      anilistId: item.anilistId ?? null,
      malId: item.malId ?? null,
      kitsuId: item.kitsuId ?? null,
    });
    if (!watchId) continue;

    const nonStub = isNonStubHeroTitle({
      id: item.id,
      anilistId: item.anilistId ?? null,
      malId: item.malId ?? null,
      kitsuId: item.kitsuId ?? null,
      title: item.titles?.romaji || item.titles?.english,
      titleRomaji: item.titles?.romaji,
      titleEnglish: item.titles?.english,
      titleNative: item.titles?.native,
    });
    if (!nonStub) continue;

    const cleanCover = stripCatalogImageVersion(item.cover);
    const cleanBanner = stripCatalogImageVersion(item.banner);
    if (!isValidHeroImageUrl(cleanBanner) && !isValidHeroImageUrl(cleanCover)) {
      continue;
    }

    let matchedCalendarFallback: { item: SlimAnime; index: number } | null = null;
    for (const k of itemKeys) {
      const found = calendarByKey.get(k);
      if (found) {
        matchedCalendarFallback = found;
        matchedCalendarIndices.add(found.index);
        break;
      }
    }

    const distinctBanner = hasDistinctHorizontalBanner(cleanCover, cleanBanner);
    const titleObj = {
      title: item.titles?.romaji || item.titles?.english || "",
      titleRomaji: item.titles?.romaji || "",
      titleEnglish: item.titles?.english || "",
      titleNative: item.titles?.native || "",
    };
    const titleKey = normalizeHeroTitleKey(titleObj) || watchId;
    const emAltaScore = Math.max(10, 200 - index * 5);
    const hasPublished = Boolean(item.hasEpisode);
    const isCalendarToday = matchedCalendarFallback !== null;
    const calendarScore = isCalendarToday
      ? computeCalendarScore({
          hasTodayAiringSchedule: true,
          hasTodayWeeklyRecurrence: false,
          hasPublishedEpisode: hasPublished,
          score: item.score ?? null,
          popularity: item.popularity ?? null,
        })
      : 0;

    candidates.push({
      anime: {
        ...item,
        id: watchId,
        cover: cleanCover || cleanBanner,
        banner: cleanBanner || "",
        hasEpisode: hasPublished,
      },
      sourceId: item.serverCatalogId?.trim() || item.id,
      anilistId: item.anilistId ?? null,
      malId: item.malId ?? null,
      kitsuId: item.kitsuId ?? null,
      isDubbed: isDubbedHeroRow(titleObj),
      hasDistinctBanner: distinctBanner,
      hasPublishedEpisode: hasPublished,
      isEmAlta: true,
      isCalendarToday,
      titleKey,
      emAltaScore,
      calendarScore,
      publishedScore: hasPublished ? 10 : 0,
      noveltyScore: 0,
      newEpisodeScore: 0,
      evergreenScore: hasPublished ? 10 : 0,
    });
  }

  // Preserva itens do Calendário informados diretamente que não possuam linha em catalog_anime
  // (desde que válidos e não bloqueados por hidden/archived/+18).
  for (const { item, index } of calendarEntries) {
    if (matchedCalendarIndices.has(index)) continue;

    const itemKeys = collectMatchKeysFromIds({
      id: item.id,
      serverCatalogId: item.serverCatalogId,
      anilistId: item.anilistId,
      malId: item.malId,
      kitsuId: item.kitsuId,
    });
    if (itemKeys.some((k) => blockedKeys.has(k))) {
      continue;
    }

    const watchId = resolveHeroWatchId({
      id: item.id,
      anilistId: item.anilistId ?? null,
      malId: item.malId ?? null,
      kitsuId: item.kitsuId ?? null,
    });
    if (!watchId) continue;

    const nonStub = isNonStubHeroTitle({
      id: item.id,
      anilistId: item.anilistId ?? null,
      malId: item.malId ?? null,
      kitsuId: item.kitsuId ?? null,
      title: item.titles?.romaji || item.titles?.english,
      titleRomaji: item.titles?.romaji,
      titleEnglish: item.titles?.english,
      titleNative: item.titles?.native,
    });
    if (!nonStub) continue;

    const cleanCover = stripCatalogImageVersion(item.cover);
    const cleanBanner = stripCatalogImageVersion(item.banner);
    if (!isValidHeroImageUrl(cleanBanner) && !isValidHeroImageUrl(cleanCover)) {
      continue;
    }

    const distinctBanner = hasDistinctHorizontalBanner(cleanCover, cleanBanner);
    const titleObj = {
      title: item.titles?.romaji || item.titles?.english || "",
      titleRomaji: item.titles?.romaji || "",
      titleEnglish: item.titles?.english || "",
      titleNative: item.titles?.native || "",
    };
    const titleKey = normalizeHeroTitleKey(titleObj) || watchId;
    const hasPublished = Boolean(item.hasEpisode);
    const calendarScore = computeCalendarScore({
      hasTodayAiringSchedule: true,
      hasTodayWeeklyRecurrence: false,
      hasPublishedEpisode: hasPublished,
      score: item.score ?? null,
      popularity: item.popularity ?? null,
    });

    candidates.push({
      anime: {
        ...item,
        id: watchId,
        cover: cleanCover || cleanBanner,
        banner: cleanBanner || "",
        hasEpisode: hasPublished,
      },
      sourceId: item.serverCatalogId?.trim() || item.id,
      anilistId: item.anilistId ?? null,
      malId: item.malId ?? null,
      kitsuId: item.kitsuId ?? null,
      isDubbed: isDubbedHeroRow(titleObj),
      hasDistinctBanner: distinctBanner,
      hasPublishedEpisode: hasPublished,
      isEmAlta: false,
      isCalendarToday: true,
      titleKey,
      emAltaScore: 0,
      calendarScore,
      publishedScore: hasPublished ? 10 : 0,
      noveltyScore: 0,
      newEpisodeScore: 0,
      evergreenScore: hasPublished ? 10 : 0,
    });
  }

  // Deduplicação canônica preferindo banner horizontal próprio, versão original (não dublada),
  // episódio publicado real e maior pontuação, mesclando pertinência das duas fontes.
  const bestRankKey = (c: ScoredHeroCandidate): number =>
    (c.hasDistinctBanner ? 100000 : 0) +
    (!c.isDubbed ? 10000 : 0) +
    (c.hasPublishedEpisode ? 1000 : 0) +
    Math.max(c.emAltaScore, c.calendarScore);

  const sortedForDedup = [...candidates].sort((a, b) => bestRankKey(b) - bestRankKey(a));
  const deduped: ScoredHeroCandidate[] = [];
  const ownerByKey = new Map<string, ScoredHeroCandidate>();

  for (const c of sortedForDedup) {
    const keys = [
      `id:${c.anime.id}`,
      ...(c.anilistId && c.anilistId > 0 ? [`ani:${c.anilistId}`] : []),
      ...(c.malId && c.malId > 0 ? [`mal:${c.malId}`] : []),
      ...(c.kitsuId && c.kitsuId > 0 ? [`kitsu:${c.kitsuId}`] : []),
      ...(c.titleKey ? [`title:${c.titleKey}`] : []),
    ];

    let existingOwner: ScoredHeroCandidate | undefined;
    for (const k of keys) {
      const found = ownerByKey.get(k);
      if (found) {
        existingOwner = found;
        break;
      }
    }

    if (existingOwner) {
      existingOwner.isEmAlta = existingOwner.isEmAlta || c.isEmAlta;
      existingOwner.emAltaScore = Math.max(existingOwner.emAltaScore, c.emAltaScore);
      existingOwner.isCalendarToday = existingOwner.isCalendarToday || c.isCalendarToday;
      existingOwner.calendarScore = Math.max(existingOwner.calendarScore, c.calendarScore);
      existingOwner.hasPublishedEpisode =
        existingOwner.hasPublishedEpisode || c.hasPublishedEpisode;
      existingOwner.publishedScore = Math.max(existingOwner.publishedScore, c.publishedScore);
      existingOwner.noveltyScore = Math.max(existingOwner.noveltyScore, c.noveltyScore);
      existingOwner.newEpisodeScore = Math.max(existingOwner.newEpisodeScore, c.newEpisodeScore);
      existingOwner.evergreenScore = Math.max(existingOwner.evergreenScore, c.evergreenScore);
      if (c.hasPublishedEpisode && !existingOwner.anime.hasEpisode) {
        existingOwner.anime = {
          ...existingOwner.anime,
          hasEpisode: true,
          ...(c.anime.firstAvailableEpisodeNumber !== undefined
            ? { firstAvailableEpisodeNumber: c.anime.firstAvailableEpisodeNumber }
            : {}),
        };
      }
      if (c.anime.todayEpisode && !existingOwner.anime.todayEpisode) {
        existingOwner.anime = {
          ...existingOwner.anime,
          todayEpisode: c.anime.todayEpisode,
        };
      }
      for (const k of keys) {
        if (!ownerByKey.has(k)) {
          ownerByKey.set(k, existingOwner);
        }
      }
      continue;
    }

    for (const k of keys) {
      ownerByKey.set(k, c);
    }
    deduped.push(c);
  }

  return deduped;
}

const HERO_SOURCE_POOL_QUOTA = Math.floor(MAX_HERO_POOL_SIZE / 2);

function isPoolItemEmAlta(item: HeroBannerPoolItem): boolean {
  return item.isEmAlta === true || item.bucket === "em_alta";
}

function isPoolItemCalendarToday(item: HeroBannerPoolItem): boolean {
  return item.isCalendarToday === true || item.bucket === "calendario";
}

export function buildHeroBannerPool(
  candidates: ScoredHeroCandidate[],
  nowMs: number,
  sourceScope?: CatalogReadSource,
): HeroBannerPoolPayload {
  const poolItems: HeroBannerPoolItem[] = [];
  const usedIds = new Set<string>();

  const addFromGroup = (
    bucket: HeroBannerBucket,
    list: ScoredHeroCandidate[],
    getScore: (c: ScoredHeroCandidate) => number,
    limit: number,
  ): number => {
    let added = 0;
    const ordered = [...list].sort((a, b) => {
      const diff = getScore(b) - getScore(a);
      if (diff !== 0) return diff;
      if (a.hasDistinctBanner !== b.hasDistinctBanner) {
        return a.hasDistinctBanner ? -1 : 1;
      }
      if (a.hasPublishedEpisode !== b.hasPublishedEpisode) {
        return a.hasPublishedEpisode ? -1 : 1;
      }
      return a.anime.id.localeCompare(b.anime.id);
    });
    for (const c of ordered) {
      if (added >= limit || poolItems.length >= MAX_HERO_POOL_SIZE) break;
      if (usedIds.has(c.anime.id)) continue;
      const score = getScore(c);
      if (score <= 0) continue;

      usedIds.add(c.anime.id);
      poolItems.push({
        anime: c.anime,
        bucket,
        score,
        hasDistinctBanner: c.hasDistinctBanner,
        titleKey: c.titleKey,
        rank: poolItems.length + 1,
        isEmAlta: c.isEmAlta,
        isCalendarToday: c.isCalendarToday,
      });
      added += 1;
    }
    return added;
  };

  const distinctCandidates = candidates.filter((c) => c.hasDistinctBanner);
  const coverOnlyCandidates = candidates.filter((c) => !c.hasDistinctBanner);

  const distinctEmAlta = distinctCandidates.filter((c) => c.isEmAlta && c.emAltaScore > 0);
  const distinctCalendar = distinctCandidates.filter(
    (c) => c.isCalendarToday && c.calendarScore > 0,
  );
  const coverEmAlta = coverOnlyCandidates.filter((c) => c.isEmAlta && c.emAltaScore > 0);
  const coverCalendar = coverOnlyCandidates.filter(
    (c) => c.isCalendarToday && c.calendarScore > 0,
  );

  // Fase 1: Prioriza banners horizontais próprios mantendo cota equilibrada (até 12 de cada fonte)
  const emAltaFromDistinct = addFromGroup(
    "em_alta",
    distinctEmAlta,
    (c) => c.emAltaScore,
    HERO_SOURCE_POOL_QUOTA,
  );
  const calendarFromDistinct = addFromGroup(
    "calendario",
    distinctCalendar,
    (c) => c.calendarScore,
    HERO_SOURCE_POOL_QUOTA,
  );

  // Fase 2: Se uma fonte não completou sua cota com banners horizontais,
  // preserva sua participação no pool usando seus candidatos cover-only antes do overflow da outra fonte.
  if (emAltaFromDistinct < HERO_SOURCE_POOL_QUOTA) {
    addFromGroup(
      "em_alta",
      coverEmAlta,
      (c) => c.emAltaScore,
      HERO_SOURCE_POOL_QUOTA - emAltaFromDistinct,
    );
  }
  if (calendarFromDistinct < HERO_SOURCE_POOL_QUOTA) {
    addFromGroup(
      "calendario",
      coverCalendar,
      (c) => c.calendarScore,
      HERO_SOURCE_POOL_QUOTA - calendarFromDistinct,
    );
  }

  // Fase 3: Completa o restante da capacidade do pool (até 24), priorizando banners horizontais
  if (poolItems.length < MAX_HERO_POOL_SIZE) {
    addFromGroup("em_alta", distinctEmAlta, (c) => c.emAltaScore, MAX_HERO_POOL_SIZE);
    addFromGroup("calendario", distinctCalendar, (c) => c.calendarScore, MAX_HERO_POOL_SIZE);
    addFromGroup("em_alta", coverEmAlta, (c) => c.emAltaScore, MAX_HERO_POOL_SIZE);
    addFromGroup("calendario", coverCalendar, (c) => c.calendarScore, MAX_HERO_POOL_SIZE);
  }

  return {
    v: HERO_BANNER_PAYLOAD_VERSION,
    env: resolveHeroEnvironmentName(),
    ...(sourceScope ? { source: sourceScope } : {}),
    generatedAt: nowMs,
    items: poolItems,
  };
}

function distributeGroupsEvenly(
  larger: HeroBannerPoolItem[],
  smaller: HeroBannerPoolItem[],
): HeroBannerPoolItem[] {
  if (smaller.length === 0) return larger;
  if (larger.length === 0) return smaller;

  const total = larger.length + smaller.length;
  const out: HeroBannerPoolItem[] = [];
  let li = 0;
  let si = 0;

  for (let k = 0; k < total; k++) {
    const prevThreshold = Math.floor((k * smaller.length) / total);
    const nextThreshold = Math.floor(((k + 1) * smaller.length) / total);
    if (nextThreshold > prevThreshold && si < smaller.length) {
      out.push(smaller[si]);
      si += 1;
    } else if (li < larger.length) {
      out.push(larger[li]);
      li += 1;
    } else if (si < smaller.length) {
      out.push(smaller[si]);
      si += 1;
    }
  }

  return out;
}

function buildInterleavedGroupList(
  items: HeroBannerPoolItem[],
  usedIds: Set<string>,
  usedTitleKeys: Set<string>,
): HeroBannerPoolItem[] {
  const uniqueItems: HeroBannerPoolItem[] = [];
  for (const item of items) {
    if (!item?.anime?.id) continue;
    if (usedIds.has(item.anime.id)) continue;
    if (item.titleKey && usedTitleKeys.has(item.titleKey)) continue;
    usedIds.add(item.anime.id);
    if (item.titleKey) usedTitleKeys.add(item.titleKey);
    uniqueItems.push(item);
  }

  if (uniqueItems.length <= 1) {
    return uniqueItems;
  }

  const emAltaGroup = uniqueItems.filter((i) => i.bucket === "em_alta");
  const calendarGroup = uniqueItems.filter((i) => i.bucket !== "em_alta");

  if (emAltaGroup.length >= calendarGroup.length) {
    return distributeGroupsEvenly(emAltaGroup, calendarGroup);
  }
  return distributeGroupsEvenly(calendarGroup, emAltaGroup);
}

function rotateSlice(
  items: HeroBannerPoolItem[],
  count: number,
  windowIndex: number,
): HeroBannerPoolItem[] {
  if (items.length === 0 || count <= 0) return [];
  const len = items.length;
  const start = ((windowIndex % len) + len) % len;
  const take = Math.min(count, len);
  const out: HeroBannerPoolItem[] = [];
  for (let i = 0; i < take; i++) {
    out.push(items[(start + i) % len]);
  }
  return out;
}

function ensureSourcePresenceInSlides(
  selected: HeroBannerPoolItem[],
  distinctTier: HeroBannerPoolItem[],
  coverOnlyTier: HeroBannerPoolItem[],
  windowIndex: number,
  keepDistinctAhead: boolean,
): HeroBannerPoolItem[] {
  if (selected.length < 2) {
    return selected;
  }

  const distinctCalendar = distinctTier.filter(isPoolItemCalendarToday);
  const coverCalendar = coverOnlyTier.filter(isPoolItemCalendarToday);
  const distinctEmAlta = distinctTier.filter(isPoolItemEmAlta);
  const coverEmAlta = coverOnlyTier.filter(isPoolItemEmAlta);

  const hasCalendarInPool = distinctCalendar.length + coverCalendar.length > 0;
  const hasEmAltaInPool = distinctEmAlta.length + coverEmAlta.length > 0;

  if (!hasCalendarInPool || !hasEmAltaInPool) {
    return selected;
  }

  const desiredBaseline = selected.length >= 6 ? 2 : 1;

  // Para não rebaixar a prioridade de banners horizontais quando a própria fonte os possui,
  // garante participação usando o tier distinto da fonte quando disponível, ou cover-only caso contrário.
  const calendarSourceList = distinctCalendar.length > 0 ? distinctCalendar : coverCalendar;
  const emAltaSourceList = distinctEmAlta.length > 0 ? distinctEmAlta : coverEmAlta;

  const minCalendar = Math.min(calendarSourceList.length, desiredBaseline);
  const minEmAlta = Math.min(emAltaSourceList.length, desiredBaseline);

  const result = [...selected];

  const topUpSource = (
    sourcePool: HeroBannerPoolItem[],
    isTargetSource: (item: HeroBannerPoolItem) => boolean,
    isOtherSource: (item: HeroBannerPoolItem) => boolean,
    targetCount: number,
    otherMinCount: number,
  ) => {
    const currentCount = result.filter(isTargetSource).length;
    const needed = targetCount - currentCount;
    if (needed <= 0) return;

    const presentIds = new Set(result.map((item) => item.anime.id));
    const missing = sourcePool.filter((item) => !presentIds.has(item.anime.id));
    if (missing.length === 0) return;

    const additions = rotateSlice(missing, needed, windowIndex);
    let otherCount = result.filter(isOtherSource).length;

    for (const addition of additions) {
      let replaceIdx = -1;
      // Substitui sempre a partir do final (nunca a posição [0], preservando a rotação principal)
      for (let i = result.length - 1; i >= 1; i--) {
        const candidate = result[i];
        if (isTargetSource(candidate)) continue;
        if (isOtherSource(candidate) && otherCount - 1 < otherMinCount) continue;
        replaceIdx = i;
        break;
      }
      if (replaceIdx === -1) break;
      if (isOtherSource(result[replaceIdx])) {
        otherCount -= 1;
      }
      result[replaceIdx] = addition;
    }
  };

  topUpSource(
    calendarSourceList,
    isPoolItemCalendarToday,
    isPoolItemEmAlta,
    minCalendar,
    minEmAlta,
  );
  topUpSource(
    emAltaSourceList,
    isPoolItemEmAlta,
    isPoolItemCalendarToday,
    minEmAlta,
    minCalendar,
  );

  if (!keepDistinctAhead) {
    return result;
  }

  // Preserva banners horizontais distintos à frente dos fallbacks cover-only
  const distinctSelected = result.filter((item) => item.hasDistinctBanner);
  const coverSelected = result.filter((item) => !item.hasDistinctBanner);
  return [...distinctSelected, ...coverSelected];
}

export function selectHeroSlidesForWindow(
  pool: HeroBannerPoolPayload | null | undefined,
  nowMs = Date.now(),
  maxSlides = MAX_HERO_SLIDES,
): SlimAnime[] {
  if (!pool || !Array.isArray(pool.items) || pool.items.length === 0) {
    return [];
  }

  const targetMax = Math.max(1, Math.min(maxSlides, MAX_HERO_SLIDES));
  const windowIndex = Math.floor(nowMs / HERO_ROTATION_WINDOW_MS);

  const usedIds = new Set<string>();
  const usedTitleKeys = new Set<string>();

  const distinctTier = buildInterleavedGroupList(
    pool.items.filter((i) => i.hasDistinctBanner),
    usedIds,
    usedTitleKeys,
  );
  const coverOnlyTier = buildInterleavedGroupList(
    pool.items.filter((i) => !i.hasDistinctBanner),
    usedIds,
    usedTitleKeys,
  );

  // Quando há >= 2 banners horizontais distintos, rotaciona-os mantendo-os à frente
  // dos fallbacks cover-only e garantindo participação efetiva de Calendário + Em Alta nos slides finais.
  if (distinctTier.length >= 2) {
    const selectedDistinct = rotateSlice(distinctTier, targetMax, windowIndex);
    const remaining = targetMax - selectedDistinct.length;
    const selectedCover =
      remaining > 0 ? rotateSlice(coverOnlyTier, remaining, windowIndex) : [];
    const selected = ensureSourcePresenceInSlides(
      [...selectedDistinct, ...selectedCover],
      distinctTier,
      coverOnlyTier,
      windowIndex,
      true,
    );
    return selected.map((item) => item.anime);
  }

  // Quando há apenas 0 ou 1 banner horizontal distinto, consolida ambos os tiers na mesma lista
  // antes de rotacionar para impedir que um único anime (ex.: Bakemonogatari) trave a posição [0].
  const consolidated = [...distinctTier, ...coverOnlyTier];
  if (consolidated.length === 0) {
    return [];
  }
  if (consolidated.length === 1) {
    return [consolidated[0].anime];
  }

  const selected = ensureSourcePresenceInSlides(
    rotateSlice(consolidated, targetMax, windowIndex),
    distinctTier,
    coverOnlyTier,
    windowIndex,
    false,
  );
  return selected.map((item) => item.anime);
}


// Estado do cache local em memória isolado por origem (processo Node / Serverless)
const ramHeroPoolBySource = new Map<
  CatalogReadSource,
  { payload: HeroBannerPoolPayload; timestamp: number; visEpoch: number }
>();
const staleHeroPoolBySource = new Map<CatalogReadSource, HeroBannerPoolPayload>();
const heroPoolInFlightBySource = new RequestScopedPromiseCache<HeroBannerPoolPayload | null>();
let heroPoolEpoch = 0;

function resolveHeroActiveSource(
  sourceOverride?: CatalogReadSource,
): CatalogReadSource {
  return sourceOverride ?? getConfiguredCatalogReadSource();
}

export function invalidateHomeHeroLocalCache(options?: {
  preserveStale?: boolean;
  sourceScope?: CatalogReadSource;
}): void {
  heroPoolEpoch += 1;
  if (options?.sourceScope) {
    ramHeroPoolBySource.delete(options.sourceScope);
    if (!options.preserveStale) {
      staleHeroPoolBySource.delete(options.sourceScope);
    }
    heroPoolInFlightBySource.delete(options.sourceScope);
  } else {
    ramHeroPoolBySource.clear();
    if (!options?.preserveStale) {
      staleHeroPoolBySource.clear();
    }
    heroPoolInFlightBySource.clear();
  }
}

export function invalidateHomeHeroCache(options?: {
  redisOverride?: RedisEvalClient | null;
  sourceScope?: CatalogReadSource;
  skipCandidates?: boolean;
}): void {
  invalidateHomeHeroLocalCache(
    options?.sourceScope ? { sourceScope: options.sourceScope } : undefined,
  );
  const sources: CatalogReadSource[] = options?.sourceScope
    ? [options.sourceScope]
    : ["neon", "turso"];
  for (const src of sources) {
    void invalidateRedisHeroBannerPool(options?.redisOverride, src).catch(() => {});
    if (!options?.skipCandidates) {
      void invalidateRedisHomeHeroCatalogCandidates(options?.redisOverride, src).catch(
        () => {},
      );
    }
  }
}

export async function invalidateHomeHeroCacheAsync(
  redisOverride?: RedisEvalClient | null,
  options?: {
    sourceScope?: CatalogReadSource;
    skipCandidates?: boolean;
  },
): Promise<RedisInvalidationResult> {
  invalidateHomeHeroLocalCache(
    options?.sourceScope ? { sourceScope: options.sourceScope } : undefined,
  );
  const targetSources: CatalogReadSource[] = options?.sourceScope
    ? [options.sourceScope]
    : getConfiguredCatalogReadSource() === "turso"
      ? ["turso", "neon"]
      : ["neon", "turso"];

  const ops: Promise<RedisInvalidationResult>[] = targetSources.map((src) =>
    invalidateRedisHeroBannerPool(redisOverride, src),
  );
  if (!options?.skipCandidates) {
    for (const src of targetSources) {
      ops.push(invalidateRedisHomeHeroCatalogCandidates(redisOverride, src));
    }
  }

  const settled = await Promise.allSettled(ops);
  const errors: string[] = [];
  for (const r of settled) {
    if (r.status === "rejected") {
      errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
    } else if (!r.value.ok) {
      errors.push(r.value.error || "Falha ao invalidar hero_banner");
    }
  }
  return errors.length > 0 ? { ok: false, error: errors.join("; ") } : { ok: true };
}

export function resetHomeHeroTestState(): void {
  heroPoolEpoch = 0;
  ramHeroPoolBySource.clear();
  staleHeroPoolBySource.clear();
  heroPoolInFlightBySource.clear();
}

export async function queryCatalogCandidatesFromNeon(
  trendingItems: SlimAnime[] = [],
  nowMs = Date.now(),
  sqlOverride?: Sql,
): Promise<HeroCatalogAnimeCandidateRow[]> {
  if (!sqlOverride && !isCoreCatalogDatabaseConfigured()) {
    return [];
  }
  const sql = sqlOverride ?? (await getCoreCatalogSql());
  const todayRange = getTodayRangeSaoPaulo(new Date(nowMs));
  const todayWeekday = getWeekdaySaoPaulo(todayRange.todayKey);

  const trendingCatalogIds = new Set<string>();
  const trendingAnilistIds = new Set<number>();
  const trendingMalIds = new Set<number>();
  const trendingKitsuIds = new Set<number>();

  for (const item of trendingItems) {
    if (!item) continue;
    const rawServerId = typeof item.serverCatalogId === "string" ? item.serverCatalogId.trim() : "";
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    if (rawServerId) trendingCatalogIds.add(rawServerId);
    if (rawId) {
      trendingCatalogIds.add(rawId);
      if (/^\d+$/.test(rawId)) {
        const parsed = Number(rawId);
        if (Number.isFinite(parsed) && parsed > 0) {
          trendingAnilistIds.add(Math.floor(parsed));
        }
      } else if (/^mal-(\d+)$/i.test(rawId)) {
        const parsed = Number(rawId.slice(4));
        if (Number.isFinite(parsed) && parsed > 0) {
          trendingMalIds.add(Math.floor(parsed));
        }
      } else if (/^kitsu-(\d+)$/i.test(rawId)) {
        const parsed = Number(rawId.slice(6));
        if (Number.isFinite(parsed) && parsed > 0) {
          trendingKitsuIds.add(Math.floor(parsed));
        }
      }
    }
    if (typeof item.anilistId === "number" && Number.isFinite(item.anilistId) && item.anilistId > 0) {
      trendingAnilistIds.add(Math.floor(item.anilistId));
    }
    if (typeof item.malId === "number" && Number.isFinite(item.malId) && item.malId > 0) {
      trendingMalIds.add(Math.floor(item.malId));
    }
    if (typeof item.kitsuId === "number" && Number.isFinite(item.kitsuId) && item.kitsuId > 0) {
      trendingKitsuIds.add(Math.floor(item.kitsuId));
    }
  }

  const buildQuery = (includeVisibilityCols: boolean) =>
    `WITH ep_stats AS (
       SELECT
         e."animeId",
         COUNT(*)::int AS "publishedEpisodeCount",
         MIN(COALESCE(e."publishedAt", e."createdAt")) AS "firstEpisodePublishedAt",
         MAX(COALESCE(e."publishedAt", e."createdAt")) AS "latestEpisodePublishedAt"
       FROM "catalog_episode" e
       WHERE e."published" = true
         AND (
           (e."videoUrl" IS NOT NULL AND BTRIM(e."videoUrl") <> '' AND BTRIM(e."videoUrl") <> '#')
           OR (e."videoUrl2" IS NOT NULL AND BTRIM(e."videoUrl2") <> '' AND BTRIM(e."videoUrl2") <> '#')
           OR (e."videoUrl3" IS NOT NULL AND BTRIM(e."videoUrl3") <> '' AND BTRIM(e."videoUrl3") <> '#')
           OR (e."videoUrl4" IS NOT NULL AND BTRIM(e."videoUrl4") <> '' AND BTRIM(e."videoUrl4") <> '#')
           OR (e."videoUrl5" IS NOT NULL AND BTRIM(e."videoUrl5") <> '' AND BTRIM(e."videoUrl5") <> '#')
           OR (e."hikari_player_episode_id" IS NOT NULL AND BTRIM(e."hikari_player_episode_id") <> '')
         )
       GROUP BY e."animeId"
     ),
     airing_stats AS (
       SELECT
         s."animeId",
         true AS "hasTodayAiringSchedule",
         MIN(EXTRACT(EPOCH FROM s."airingAt"))::double precision AS "todayAiringAtEpoch"
       FROM "catalog_airing_schedule" s
       WHERE s."airingAt" >= to_timestamp($1)
         AND s."airingAt" <= to_timestamp($2)
       GROUP BY s."animeId"
     ),
     recurrence_stats AS (
       SELECT
         r."animeId",
         true AS "hasTodayWeeklyRecurrence"
       FROM "catalog_weekly_recurrence" r
       WHERE r."active" = true
         AND r."dayOfWeek" = $3
         AND r."timezone" = $4
       GROUP BY r."animeId"
     )
     SELECT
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
       ${
         includeVisibilityCols
           ? `a."country_of_origin" AS "countryOfOrigin",
       a."duplicate_of_id" AS "duplicateOfId",`
           : `NULL::text AS "countryOfOrigin",
       NULL::text AS "duplicateOfId",`
       }
       a."trailerId",
       COALESCE(a."hidden", false) AS "hidden",
       a."archived_at" AS "archivedAt",
       a."score",
       a."popularity",
       a."trending",
       a."createdAt",
       a."updatedAt",
       COALESCE(ep_stats."publishedEpisodeCount", 0)::int AS "publishedEpisodeCount",
       ep_stats."firstEpisodePublishedAt",
       ep_stats."latestEpisodePublishedAt",
       ep_sample."epSources",
       COALESCE(airing_stats."hasTodayAiringSchedule", false) AS "hasTodayAiringSchedule",
       COALESCE(recurrence_stats."hasTodayWeeklyRecurrence", false) AS "hasTodayWeeklyRecurrence",
       airing_stats."todayAiringAtEpoch"
     FROM "catalog_anime" a
     LEFT JOIN ep_stats ON ep_stats."animeId" = a."id"
     LEFT JOIN airing_stats ON airing_stats."animeId" = a."id"
     LEFT JOIN recurrence_stats ON recurrence_stats."animeId" = a."id"
     LEFT JOIN LATERAL (
       SELECT JSONB_AGG(sub.*) AS "epSources"
       FROM (
         SELECT
           e."number",
           e."seasonNumber",
           e."videoUrl",
           e."videoUrl2",
           e."videoUrl3",
           e."videoUrl4",
           e."videoUrl5",
           e."hikari_player_episode_id" AS "hikariPlayerEpisodeId"
         FROM "catalog_episode" e
         WHERE e."animeId" = a."id"
           AND e."published" = true
           AND (
             (e."videoUrl" IS NOT NULL AND BTRIM(e."videoUrl") <> '' AND BTRIM(e."videoUrl") <> '#')
             OR (e."videoUrl2" IS NOT NULL AND BTRIM(e."videoUrl2") <> '' AND BTRIM(e."videoUrl2") <> '#')
             OR (e."videoUrl3" IS NOT NULL AND BTRIM(e."videoUrl3") <> '' AND BTRIM(e."videoUrl3") <> '#')
             OR (e."videoUrl4" IS NOT NULL AND BTRIM(e."videoUrl4") <> '' AND BTRIM(e."videoUrl4") <> '#')
             OR (e."videoUrl5" IS NOT NULL AND BTRIM(e."videoUrl5") <> '' AND BTRIM(e."videoUrl5") <> '#')
             OR (e."hikari_player_episode_id" IS NOT NULL AND BTRIM(e."hikari_player_episode_id") <> '')
           )
         ORDER BY e."seasonNumber" ASC, e."number" ASC
         LIMIT 10
       ) sub
     ) ep_sample ON ep_stats."publishedEpisodeCount" > 0
     WHERE (
       (
         (airing_stats."animeId" IS NOT NULL OR recurrence_stats."animeId" IS NOT NULL)
         AND COALESCE(a."hidden", false) = false
         AND a."archived_at" IS NULL
         AND NOT ('Hentai' = ANY(COALESCE(a."genres", '{}'::text[])))
       )
       OR a."id" = ANY($5::text[])
       OR (a."anilistId" IS NOT NULL AND a."anilistId" = ANY($6::int[]))
       OR (a."malId" IS NOT NULL AND a."malId" = ANY($7::int[]))
       OR (a."kitsuId" IS NOT NULL AND a."kitsuId" = ANY($8::int[]))
     );`;

  const params = [
    todayRange.startTimestamp,
    todayRange.endTimestamp,
    todayWeekday,
    CALENDAR_TIMEZONE,
    Array.from(trendingCatalogIds),
    Array.from(trendingAnilistIds),
    Array.from(trendingMalIds),
    Array.from(trendingKitsuIds),
  ];

  let rows: HeroCatalogAnimeCandidateRow[] = [];
  try {
    rows = await sql.query<HeroCatalogAnimeCandidateRow>(
      buildQuery(true),
      params,
    );
  } catch (err: unknown) {
    if ((err as { code?: string } | null)?.code === "42703") {
      rows = await sql.query<HeroCatalogAnimeCandidateRow>(
        buildQuery(false),
        params,
      );
    } else {
      throw err;
    }
  }

  return Array.isArray(rows) ? rows : [];
}

export interface GetHomeHeroOptions {
  trendingItems?: SlimAnime[];
  calendarItems?: SlimAnime[];
  redisOverride?: RedisEvalClient | null;
  sourceOverride?: CatalogReadSource;
  tursoOptions?: TursoCatalogReadOptions;
  neonSqlOverride?: Sql;
  queryCalendarSignalsOverride?: () => Promise<HomeCalendarSignalEntry[]>;
  queryAudienceSignalsOverride?: GetHomeTrendingOptions["queryAudienceSignalsOverride"];
}

export interface HomeHeroDeps {
  getRedisPool: () => Promise<RedisHeroBannerPoolReadResult>;
  setRedisPool: (
    payload: HeroBannerPoolPayload,
    fence?: string | null,
  ) => Promise<RedisScopedWriteStatus>;
  scheduleWrite: (promise: Promise<unknown>, operation?: string) => void;
  queryCatalog: (
    trendingItems?: SlimAnime[],
    nowMs?: number,
  ) => Promise<HeroCatalogAnimeCandidateRow[]>;
  getTrendingItems?: () => Promise<SlimAnime[]>;
}

const defaultHomeHeroDeps: HomeHeroDeps = {
  getRedisPool: () => getRedisHeroBannerPoolWithFence(),
  setRedisPool: (payload, fence) => setRedisHeroBannerPool(payload, fence),
  scheduleWrite: scheduleRedisBackgroundWrite,
  queryCatalog: queryCatalogCandidatesFromNeon,
  getTrendingItems: () => getHomeTrendingItems(),
};

function buildHeroCandidateMatchTokens(row: {
  id: string;
  anilistId?: number | null;
  malId?: number | null;
  kitsuId?: number | null;
}): string[] {
  const keys: string[] = [];
  if (row.id?.trim()) keys.push(row.id.trim());
  if (typeof row.anilistId === "number" && row.anilistId > 0) {
    keys.push(String(Math.floor(row.anilistId)));
  }
  if (typeof row.malId === "number" && row.malId > 0) {
    keys.push(`mal-${Math.floor(row.malId)}`);
  }
  if (typeof row.kitsuId === "number" && row.kitsuId > 0) {
    keys.push(`kitsu-${Math.floor(row.kitsuId)}`);
  }
  return keys;
}

function collectHeroTargetIdsFromInputs(
  calendarRes: ResolvedHomeCalendarSignals,
  trendingItems: readonly SlimAnime[],
): string[] {
  const targetIds = new Set<string>();

  for (const entry of calendarRes.entries) {
    if (entry.hasTodayAiringSchedule || entry.hasTodayWeeklyRecurrence) {
      const clean = entry.animeId?.trim();
      if (clean) targetIds.add(clean);
    }
  }

  for (const item of trendingItems) {
    if (!item) continue;
    const rawServerId =
      typeof item.serverCatalogId === "string" ? item.serverCatalogId.trim() : "";
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    if (rawServerId) targetIds.add(rawServerId);
    if (rawId) targetIds.add(rawId);
    if (
      typeof item.anilistId === "number" &&
      Number.isFinite(item.anilistId) &&
      item.anilistId > 0
    ) {
      targetIds.add(String(Math.floor(item.anilistId)));
    }
    if (
      typeof item.malId === "number" &&
      Number.isFinite(item.malId) &&
      item.malId > 0
    ) {
      targetIds.add(`mal-${Math.floor(item.malId)}`);
    }
    if (
      typeof item.kitsuId === "number" &&
      Number.isFinite(item.kitsuId) &&
      item.kitsuId > 0
    ) {
      targetIds.add(`kitsu-${Math.floor(item.kitsuId)}`);
    }
  }

  return Array.from(targetIds);
}

async function queryHeroCatalogCandidatesForTurso(params: {
  trendingItems: readonly SlimAnime[];
  nowMs: number;
  redisOverride?: RedisEvalClient | null;
  tursoOptions?: TursoCatalogReadOptions;
  neonSqlOverride?: Sql;
  queryCalendarSignalsOverride?: () => Promise<HomeCalendarSignalEntry[]>;
}): Promise<{ rows: HeroCatalogAnimeCandidateRow[]; calendarOk: boolean }> {
  const {
    trendingItems,
    nowMs,
    redisOverride,
    tursoOptions,
    neonSqlOverride,
    queryCalendarSignalsOverride,
  } = params;
  const dayKey = getDayKeySaoPaulo(new Date(nowMs));
  const calendarRes = await resolveHomeCalendarSignalsWithCache(nowMs, {
    redisOverride,
    neonSqlOverride,
    queryCalendarSignalsOverride,
  });

  const targetIds = collectHeroTargetIdsFromInputs(calendarRes, trendingItems);
  if (targetIds.length === 0) {
    return { rows: [], calendarOk: calendarRes.ok };
  }

  const candRead = await getRedisHomeHeroCatalogCandidatesWithFence(
    dayKey,
    redisOverride,
    "turso",
  );

  let mergedRows: PublicHeroCatalogCandidateCacheRow[];
  if (candRead.status === "hit" && candRead.payload) {
    const cachedById = new Map<string, PublicHeroCatalogCandidateCacheRow>();
    const coveredTokens = new Set<string>();
    for (const row of candRead.payload.rows) {
      cachedById.set(row.id, row);
      for (const t of buildHeroCandidateMatchTokens(row)) {
        coveredTokens.add(t);
      }
    }
    const missingIds = targetIds.filter((id) => !coveredTokens.has(id));
    if (missingIds.length > 0) {
      const extraRows = await getTursoHomeHeroCatalogCandidates(
        { targetIds: missingIds },
        tursoOptions,
      );
      for (const row of extraRows) {
        if (!cachedById.has(row.id)) {
          cachedById.set(row.id, row);
        }
      }
      mergedRows = Array.from(cachedById.values());
      if (extraRows.length > 0 && candRead.fence) {
        const updatedPayload: HomeHeroCatalogCandidatesPayload = {
          v: 1,
          env: resolveHeroEnvironmentName(),
          source: "turso",
          dayKey,
          generatedAt: nowMs,
          rows: mergedRows,
        };
        scheduleRedisBackgroundWrite(
          setRedisHomeHeroCatalogCandidates(
            updatedPayload,
            candRead.fence,
            redisOverride,
            "turso",
          ),
          "setRedisHomeHeroCatalogCandidates:turso",
        );
      }
    } else {
      mergedRows = candRead.payload.rows;
    }
  } else {
    mergedRows = await getTursoHomeHeroCatalogCandidates({ targetIds }, tursoOptions);
    const candFence =
      candRead.status === "miss"
        ? candRead.fence
        : candRead.status === "failed"
          ? null
          : candRead.fence ?? undefined;
    if (candFence !== null && candFence !== undefined && mergedRows.length > 0) {
      const cachePayload: HomeHeroCatalogCandidatesPayload = {
        v: 1,
        env: resolveHeroEnvironmentName(),
        source: "turso",
        dayKey,
        generatedAt: nowMs,
        rows: mergedRows,
      };
      scheduleRedisBackgroundWrite(
        setRedisHomeHeroCatalogCandidates(
          cachePayload,
          candFence,
          redisOverride,
          "turso",
        ),
        "setRedisHomeHeroCatalogCandidates:turso",
      );
    }
  }

  const heroRows: HeroCatalogAnimeCandidateRow[] = mergedRows.map((row) => {
    const cal = mergeMatchedCalendarSignalsForRow(row, calendarRes.byAnimeId);
    return {
      ...row,
      hasTodayAiringSchedule: cal?.hasTodayAiringSchedule ?? false,
      hasTodayWeeklyRecurrence: cal?.hasTodayWeeklyRecurrence ?? false,
      todayAiringAtEpoch: cal?.todayAiringAtEpoch ?? null,
    };
  });

  return { rows: heroRows, calendarOk: calendarRes.ok };
}

function isCurrentHeroPoolPayload(
  pool: HeroBannerPoolPayload | null | undefined,
  currentEnv: string,
  currentDayKey: string,
  expectedSource?: CatalogReadSource,
): pool is HeroBannerPoolPayload {
  return Boolean(
    pool &&
      pool.v === HERO_BANNER_PAYLOAD_VERSION &&
      typeof pool.env === "string" &&
      pool.env === currentEnv &&
      (!expectedSource ||
        pool.source === undefined ||
        pool.source === expectedSource) &&
      typeof pool.generatedAt === "number" &&
      Number.isFinite(pool.generatedAt) &&
      getDayKeySaoPaulo(new Date(pool.generatedAt)) === currentDayKey &&
      Array.isArray(pool.items) &&
      pool.items.length > 0,
  );
}

async function resolveSafeHeroVisibilityContext(
  redisOverride?: RedisEvalClient | null,
  activeSource: CatalogReadSource = "neon",
  tursoOptions?: TursoCatalogReadOptions,
): Promise<VisibilityIndexContext> {
  try {
    if (activeSource === "turso" && tursoOptions?.visCtx) {
      return tursoOptions.visCtx;
    }
    return await getServerPublicVisibilityContext(undefined, { redisOverride });
  } catch (err) {
    if (activeSource === "turso") {
      throw err;
    }
    return EMPTY_PUBLIC_VISIBILITY_CONTEXT;
  }
}

function filterHeroPoolPayload(
  pool: HeroBannerPoolPayload | null | undefined,
  visCtx: VisibilityIndexContext,
): HeroBannerPoolPayload | null {
  if (!pool || !Array.isArray(pool.items)) return null;
  const filteredItems = pool.items.filter(
    (item) => item?.anime && !isPubliclyBlockedAnime(item.anime, visCtx),
  );
  if (filteredItems.length === 0) return null;
  return {
    ...pool,
    items: filteredItems,
  };
}

export async function getHomeHeroPoolWithDeps(
  deps: HomeHeroDeps = defaultHomeHeroDeps,
  nowMs = Date.now(),
  options?: GetHomeHeroOptions,
): Promise<HeroBannerPoolPayload | null> {
  const currentEnv = resolveHeroEnvironmentName();
  const currentDayKey = getDayKeySaoPaulo(new Date(nowMs));
  const currentVisEpoch = getSharedPublicVisibilityEpoch();
  const activeSource = resolveHeroActiveSource(options?.sourceOverride);
  const isDefaultRuntimeDeps =
    deps === defaultHomeHeroDeps ||
    deps.queryCatalog === defaultHomeHeroDeps.queryCatalog;

  // 1. Cache quente em memória RAM (valida versão, ambiente, origem, dia e época de visibilidade A1.1)
  const ramPool = ramHeroPoolBySource.get(activeSource);
  if (ramPool) {
    if (
      ramPool.visEpoch !== currentVisEpoch ||
      !isCurrentHeroPoolPayload(
        ramPool.payload,
        currentEnv,
        currentDayKey,
        activeSource,
      )
    ) {
      ramHeroPoolBySource.delete(activeSource);
    } else if (nowMs - ramPool.timestamp < HERO_RAM_CACHE_TTL_MS) {
      emitCacheDiagnostic({
        domain: "hero_banner",
        event: "l1_hit",
        count: ramPool.payload.items.length,
      });
      return ramPool.payload;
    }
  }

  // 2. Coalescing de requisições concorrentes (singleflight isolado por origem)
  const existingInFlight = heroPoolInFlightBySource.get(activeSource);
  if (existingInFlight) {
    return existingInFlight;
  }

  const requestEpoch = heroPoolEpoch;
  const visEpochBeforeRead = currentVisEpoch;
  let flightRef: Promise<HeroBannerPoolPayload | null> | null = null;

  const readRedisPoolFn =
    deps === defaultHomeHeroDeps
      ? () => getRedisHeroBannerPoolWithFence(options?.redisOverride, activeSource)
      : deps.getRedisPool;
  const setRedisPoolFn =
    deps === defaultHomeHeroDeps
      ? (payload: HeroBannerPoolPayload, fence?: string | null) =>
          setRedisHeroBannerPool(payload, fence, options?.redisOverride, activeSource)
      : deps.setRedisPool;

  const currentFlight = (async (): Promise<HeroBannerPoolPayload | null> => {
    const startMs = performance.now();
    try {
      const visCtx = await resolveSafeHeroVisibilityContext(
        options?.redisOverride,
        activeSource,
        options?.tursoOptions,
      );

      // 3. Consulta Upstash Redis antes de ir ao Turso/Neon (valida versão, ambiente, origem e dia atual)
      const redisRead = await readRedisPoolFn();
      if (
        redisRead.status === "hit" &&
        isCurrentHeroPoolPayload(
          redisRead.payload,
          currentEnv,
          currentDayKey,
          activeSource,
        )
      ) {
        const filteredRedis = filterHeroPoolPayload(redisRead.payload, visCtx);
        if (filteredRedis) {
          if (
            requestEpoch === heroPoolEpoch &&
            visEpochBeforeRead === getSharedPublicVisibilityEpoch()
          ) {
            staleHeroPoolBySource.set(activeSource, filteredRedis);
            ramHeroPoolBySource.set(activeSource, {
              payload: filteredRedis,
              timestamp: Date.now(),
              visEpoch: visEpochBeforeRead,
            });
          }
          emitCacheDiagnostic({
            domain: "hero_banner",
            event: "l2_hit",
            count: filteredRedis.items.length,
            durationMs: performance.now() - startMs,
          });
          return filteredRedis;
        }
      }

      emitCacheDiagnostic({
        domain: "hero_banner",
        event: "miss",
        status: resolveRedisReadDiagnosticStatus(redisRead),
      });

      const activeFence =
        redisRead.status === "miss"
          ? redisRead.fence
          : redisRead.status === "failed"
            ? null
            : undefined;

      // 4. Miss no Redis/RAM: obtém Fonte B (Em Alta) e consulta Fonte A (Calendário Neon) + catálogo (Turso ou Neon)
      let trendingFailed = false;
      const trendingItems = Array.isArray(options?.trendingItems)
        ? options.trendingItems
        : deps.getTrendingItems && deps.getTrendingItems !== defaultHomeHeroDeps.getTrendingItems
          ? await deps.getTrendingItems().catch(() => {
              trendingFailed = true;
              return [] as SlimAnime[];
            })
          : await getHomeTrendingItems(nowMs, {
              redisOverride: options?.redisOverride,
              sourceOverride: activeSource,
              tursoOptions: options?.tursoOptions,
              neonSqlOverride: options?.neonSqlOverride,
              queryAudienceSignalsOverride: options?.queryAudienceSignalsOverride,
              queryCalendarSignalsOverride: options?.queryCalendarSignalsOverride,
            }).catch(() => {
              trendingFailed = true;
              return [] as SlimAnime[];
            });

      const calendarItems = Array.isArray(options?.calendarItems)
        ? options.calendarItems
        : [];

      const dbStart = performance.now();
      let catalogRows: HeroCatalogAnimeCandidateRow[];
      let hasDegradedNeonSignals = trendingFailed;
      let usedTursoSchemaFallback = false;

      try {
        if (isDefaultRuntimeDeps && activeSource === "turso") {
          try {
            const tursoRes = await queryHeroCatalogCandidatesForTurso({
              trendingItems,
              nowMs,
              redisOverride: options?.redisOverride,
              tursoOptions: options?.tursoOptions,
              neonSqlOverride: options?.neonSqlOverride,
              queryCalendarSignalsOverride: options?.queryCalendarSignalsOverride,
            });
            catalogRows = tursoRes.rows;
            if (!tursoRes.calendarOk) {
              hasDegradedNeonSignals = true;
            }
          } catch (tursoErr) {
            if (!isTursoSchemaNotReadyError(tursoErr)) {
              throw tursoErr;
            }
            usedTursoSchemaFallback = true;
            logTursoSchemaFallbackWarning("home_hero", tursoErr);
            catalogRows = await deps.queryCatalog(trendingItems, nowMs);
          }
        } else {
          catalogRows = await deps.queryCatalog(trendingItems, nowMs);
        }

        emitCacheDiagnostic({
          domain: "hero_banner",
          event:
            activeSource === "turso" && !usedTursoSchemaFallback
              ? "turso_query"
              : "neon_query",
          count: catalogRows.length,
          durationMs: performance.now() - dbStart,
        });
      } catch (dbErr) {
        emitCacheDiagnostic({
          domain: "hero_banner",
          event: activeSource === "turso" ? "turso_query_error" : "neon_query_error",
          durationMs: performance.now() - dbStart,
          error: dbErr instanceof Error ? dbErr.message : String(dbErr),
        });
        throw dbErr;
      }

      const scored = scoreAndDeduplicateHeroCandidates(
        catalogRows,
        trendingItems,
        nowMs,
        calendarItems,
        visCtx,
      );

      if (scored.length === 0) {
        const stale = staleHeroPoolBySource.get(activeSource);
        if (
          !isCurrentHeroPoolPayload(
            stale,
            currentEnv,
            currentDayKey,
            activeSource,
          )
        ) {
          staleHeroPoolBySource.delete(activeSource);
          return null;
        }
        return filterHeroPoolPayload(stale, visCtx);
      }

      const pool = buildHeroBannerPool(scored, nowMs, activeSource);
      if (pool.items.length === 0) {
        const stale = staleHeroPoolBySource.get(activeSource);
        if (
          !isCurrentHeroPoolPayload(
            stale,
            currentEnv,
            currentDayKey,
            activeSource,
          )
        ) {
          staleHeroPoolBySource.delete(activeSource);
          return null;
        }
        return filterHeroPoolPayload(stale, visCtx);
      }

      if (
        !hasDegradedNeonSignals &&
        !usedTursoSchemaFallback &&
        requestEpoch === heroPoolEpoch &&
        visEpochBeforeRead === getSharedPublicVisibilityEpoch()
      ) {
        staleHeroPoolBySource.set(activeSource, pool);
        ramHeroPoolBySource.set(activeSource, {
          payload: pool,
          timestamp: Date.now(),
          visEpoch: visEpochBeforeRead,
        });
        deps.scheduleWrite(
          setRedisPoolFn(pool, activeFence),
          "setRedisHeroBannerPool",
        );
        emitCacheDiagnostic({
          domain: "hero_banner",
          event: "rebuild",
          count: pool.items.length,
          durationMs: performance.now() - startMs,
        });
      }

      return pool;
    } catch (err) {
      console.warn(
        `[home-hero] Falha segura ao montar pool dinâmico do Hero (${activeSource}):`,
        err instanceof Error ? err.message : err,
      );
      const stale = staleHeroPoolBySource.get(activeSource);
      if (
        !isCurrentHeroPoolPayload(
          stale,
          currentEnv,
          currentDayKey,
          activeSource,
        )
      ) {
        staleHeroPoolBySource.delete(activeSource);
        return null;
      }
      try {
        const visCtx = await resolveSafeHeroVisibilityContext(
          options?.redisOverride,
          activeSource,
          options?.tursoOptions,
        );
        return filterHeroPoolPayload(stale, visCtx);
      } catch {
        return null;
      }
    } finally {
      if (heroPoolInFlightBySource.get(activeSource) === flightRef) {
        heroPoolInFlightBySource.delete(activeSource);
      }
    }
  })();

  flightRef = currentFlight;
  heroPoolInFlightBySource.set(activeSource, currentFlight);
  return currentFlight;
}

export async function getHomeHeroItemsWithDeps(
  deps: HomeHeroDeps = defaultHomeHeroDeps,
  nowMs = Date.now(),
  options?: GetHomeHeroOptions,
): Promise<SlimAnime[]> {
  const activeSource = resolveHeroActiveSource(options?.sourceOverride);
  const effectiveDeps: HomeHeroDeps =
    deps === defaultHomeHeroDeps &&
    (options?.redisOverride !== undefined || options?.sourceOverride !== undefined)
      ? {
          ...defaultHomeHeroDeps,
          getRedisPool: () =>
            getRedisHeroBannerPoolWithFence(options?.redisOverride, activeSource),
          setRedisPool: (payload, fence) =>
            setRedisHeroBannerPool(payload, fence, options?.redisOverride, activeSource),
        }
      : deps;
  const pool = await getHomeHeroPoolWithDeps(effectiveDeps, nowMs, options);
  const selected = selectHeroSlidesForWindow(pool, nowMs, MAX_HERO_SLIDES);

  // Atualiza imagens mesmo quando o pool veio do Redis, usando a imagem Kitsu
  // do mesmo ID que será aberto no detalhe. Evita servir capas antigas do cache.
  const calendarByKey = new Map<string, SlimAnime>();
  for (const item of options?.calendarItems ?? []) {
    for (const key of collectMatchKeysFromIds(item)) {
      if (!calendarByKey.has(key)) calendarByKey.set(key, item);
    }
  }
  const trendingByKey = new Map<string, SlimAnime>();
  for (const item of options?.trendingItems ?? []) {
    for (const key of collectMatchKeysFromIds(item)) {
      if (!trendingByKey.has(key)) trendingByKey.set(key, item);
    }
  }

  return selected.map((anime) => {
    const keys = collectMatchKeysFromIds(anime);
    const matched =
      keys.map((key) => calendarByKey.get(key)).find(Boolean) ??
      keys.map((key) => trendingByKey.get(key)).find(Boolean);
    if (!matched) return anime;
    return {
      ...anime,
      cover: matched.cover || "",
      banner: matched.banner || "",
    };
  });
}

export async function getHomeHeroItems(
  nowMs = Date.now(),
  options?: GetHomeHeroOptions,
): Promise<SlimAnime[]> {
  return getHomeHeroItemsWithDeps(defaultHomeHeroDeps, nowMs, options);
}

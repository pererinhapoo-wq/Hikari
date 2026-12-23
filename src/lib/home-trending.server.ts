import { RequestScopedPromiseCache } from "@/lib/request-scoped-promise-cache.server";
import { createHash, randomUUID } from "node:crypto";
import { getSql, type Sql } from "@/lib/db";
import { getCommentsSql, readCommentsDatabaseUrl } from "@/lib/comments-db";
import {
  CALENDAR_TIMEZONE,
  getTodayRangeSaoPaulo,
  getWeekdaySaoPaulo,
} from "@/lib/calendar-timezone";
import { currentAnimeSeason } from "@/lib/utils";
import type { AnimeRecentBadgesLookup } from "@/lib/catalog-badges";
import { buildHikariPlayerEpisodeUrl } from "@/lib/hikari-player";
import { stripCatalogImageVersion } from "@/lib/image-utils";
import {
  buildEpisodeDubbedSqlCondition,
  hasEpisodePlayableSource,
} from "@/lib/published-episodes";
import {
  acquireHomeTrendingCommentSignalsLock,
  emitCacheDiagnostic,
  getRedisHomeCalendarSignalsWithFence,
  getRedisHomeTrendingAudienceSignalsWithFence,
  getRedisHomeTrendingCatalogCandidatesWithFence,
  getRedisHomeTrendingCommentSignalsWithFence,
  getRedisHomeTrendingWithFence,
  HOME_TRENDING_PAYLOAD_VERSION,
  invalidateRedisHomeCalendarSignals,
  invalidateRedisHomeTrending,
  invalidateRedisHomeTrendingAudienceSignals,
  invalidateRedisHomeTrendingCatalogCandidates,
  invalidateRedisHomeTrendingCommentSignals,
  releaseHomeTrendingCommentSignalsLock,
  resetHomeTrendingCommentSignalsRedisCooldown,
  resolveRedisReadDiagnosticStatus,
  resolveTrendingEnvironmentName,
  scheduleRedisBackgroundWrite,
  setRedisHomeCalendarSignals,
  setRedisHomeTrending,
  setRedisHomeTrendingAudienceSignals,
  setRedisHomeTrendingCatalogCandidates,
  setRedisHomeTrendingCommentSignals,
  type HomeCalendarSignalEntry,
  type HomeCalendarSignalsPayload,
  type HomeTrendingAudienceSignalsPayload,
  type HomeTrendingCatalogCandidatesPayload,
  type HomeTrendingCommentSignalsPayload,
  type HomeTrendingPayload,
  type PublicTrendingCatalogCandidateCacheRow,
  type RedisEvalClient,
  type RedisHomeTrendingReadResult,
  type RedisInvalidationResult,
  type RedisScopedWriteStatus,
  type SanitizedTrendingAudienceSignal,
  type SanitizedTrendingCommentSignal,
} from "@/lib/redis";
import {
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  filterPublicAnimes,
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
  getTursoHomeTrendingCatalogCandidates,
  getTursoHomeTrendingCatalogCandidatesByIds,
  type TursoCatalogReadOptions,
} from "@/lib/turso-catalog-read.server";
import type { SlimAnime } from "@/lib/types";

export const MAX_HOME_TRENDING_ITEMS = 18;
export const MAX_HOME_TRENDING_CACHE_ITEMS = 24;
export const TRENDING_RAM_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutos
export const TRENDING_AUDIENCE_WINDOW_DAYS = 30;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FUTURE_CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

export type TrendingTimeBucket = "0_48h" | "2_7d" | "7_14d" | "14_30d";
export type TrendingSignalKind = "playback" | "progress" | "comment";

export const TRENDING_SIGNAL_WEIGHTS: Record<
  TrendingSignalKind,
  Record<TrendingTimeBucket, number>
> = {
  playback: {
    "0_48h": 5.0,
    "2_7d": 3.5,
    "7_14d": 1.6,
    "14_30d": 0.5,
  },
  progress: {
    "0_48h": 4.2,
    "2_7d": 3.0,
    "7_14d": 1.4,
    "14_30d": 0.4,
  },
  comment: {
    "0_48h": 2.2,
    "2_7d": 1.5,
    "7_14d": 0.7,
    "14_30d": 0.25,
  },
};

export interface TrendingEpisodeSourceRow {
  videoUrl?: string | null;
  videoUrl2?: string | null;
  videoUrl3?: string | null;
  videoUrl4?: string | null;
  videoUrl5?: string | null;
  hikariPlayerEpisodeId?: string | null;
}

export interface TrendingCatalogAnimeCandidateRow {
  id: string;
  title: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  year: number | null;
  season: string | null;
  genres: string[] | null;
  countryOfOrigin?: string | null;
  duplicateOfId?: string | null;
  hidden: boolean | null;
  score: number | null;
  popularity: number | null;
  trending?: number | null;
  updatedAt: string | Date | null;
  publishedEpisodeCount: number;
  hasDubbedEpisode?: boolean | null;
  latestEpisodePublishedAt: string | Date | null;
  epSources: TrendingEpisodeSourceRow[] | null;
  hasTodayAiringSchedule?: boolean | null;
  hasWeekAiringSchedule?: boolean | null;
  hasTodayWeeklyRecurrence?: boolean | null;
  hasActiveWeeklyRecurrence?: boolean | null;
}

export interface TrendingUserAnimeSignalRow {
  userId: string;
  animeId: string;
  playbackAt: string | Date | number | null;
  progressAt: string | Date | number | null;
  commentAt?: string | Date | number | null;
  /** Ignorado intencionalmente: marcação manual ("assistido") não influencia Em Alta */
  manualAt?: string | Date | number | null;
}

export interface ScoredTrendingItem {
  anime: SlimAnime;
  workKey: string;
  audienceRaw: number;
  audienceScore: number;
  calendarBoost: number;
  publishedEpisodeBoost: number;
  seasonBoost: number;
  editorialBoost: number;
  fallbackRankScore: number;
  uniqueUsers: number;
  latestActivityMs: number;
  isFallbackFill: boolean;
}

export function toTrendingTimestampMs(val: unknown): number {
  if (typeof val === "number") {
    return Number.isFinite(val) && val > 0 ? val : 0;
  }
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  return 0;
}

export function isValidTrendingCoverUrl(url?: string | null): boolean {
  if (typeof url !== "string") return false;
  const clean = url.trim();
  if (!clean || clean === "#" || clean === "null" || clean === "undefined") {
    return false;
  }
  return /^https?:\/\//i.test(clean) || clean.startsWith("/");
}

export function isAdultTrendingCandidate(genres?: string[] | null): boolean {
  if (!Array.isArray(genres) || genres.length === 0) return false;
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

export function isDubbedTrendingRow(row: {
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
}): boolean {
  return /\b(dub|dublado|dublada|audio dual|dual audio)\b/i.test(
    `${row.title ?? ""} ${row.titleRomaji ?? ""} ${row.titleEnglish ?? ""} ${row.titleNative ?? ""}`,
  );
}

export function normalizeTrendingBaseTitleKey(row: {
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

export function resolveTrendingWatchId(row: {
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

  if (
    typeof row.anilistId === "number" &&
    Number.isFinite(row.anilistId) &&
    row.anilistId > 0
  ) {
    return String(Math.floor(row.anilistId));
  }
  if (
    typeof row.malId === "number" &&
    Number.isFinite(row.malId) &&
    row.malId > 0
  ) {
    return `mal-${Math.floor(row.malId)}`;
  }
  if (
    typeof row.kitsuId === "number" &&
    Number.isFinite(row.kitsuId) &&
    row.kitsuId > 0
  ) {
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

export function isTrendingEpisodeRowPlayable(
  ep: TrendingEpisodeSourceRow | null | undefined,
): boolean {
  if (!ep || typeof ep !== "object") return false;
  if (hasEpisodePlayableSource(ep)) return true;
  return Boolean(buildHikariPlayerEpisodeUrl(ep.hikariPlayerEpisodeId));
}

function isNonStubTrendingTitle(row: TrendingCatalogAnimeCandidateRow): boolean {
  const candidates = [
    row.titleRomaji,
    row.titleEnglish,
    row.title,
    row.titleNative,
  ]
    .map((v) => v?.trim() || "")
    .filter(Boolean);
  if (candidates.length === 0) return false;

  const idTokens = new Set<string>([row.id.trim()]);
  if (row.anilistId) idTokens.add(String(row.anilistId));
  if (row.malId) idTokens.add(`mal-${row.malId}`);
  if (row.kitsuId) idTokens.add(`kitsu-${row.kitsuId}`);

  return candidates.some((t) => !idTokens.has(t));
}

export function classifyTrendingTimeBucket(
  timestampMs: number,
  nowMs: number,
): TrendingTimeBucket | null {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return null;
  if (!Number.isFinite(nowMs) || nowMs <= 0) return null;
  if (timestampMs > nowMs + FUTURE_CLOCK_SKEW_TOLERANCE_MS) return null;

  const ageMs = Math.max(0, nowMs - timestampMs);
  if (ageMs <= 48 * HOUR_MS) return "0_48h";
  if (ageMs <= 7 * DAY_MS) return "2_7d";
  if (ageMs <= 14 * DAY_MS) return "7_14d";
  if (ageMs <= TRENDING_AUDIENCE_WINDOW_DAYS * DAY_MS) return "14_30d";
  return null;
}

export function getSignalWeightForTimestamp(
  kind: TrendingSignalKind,
  timestampMs: number,
  nowMs: number,
): number {
  const bucket = classifyTrendingTimeBucket(timestampMs, nowMs);
  if (!bucket) return 0;
  return TRENDING_SIGNAL_WEIGHTS[kind][bucket];
}

function buildRowAliasKeys(row: {
  id: string;
  anilistId?: number | null;
  malId?: number | null;
  kitsuId?: number | null;
}): string[] {
  const keys = new Set<string>();
  const cleanId = row.id?.trim();
  if (cleanId) keys.add(cleanId);
  if (typeof row.anilistId === "number" && Number.isFinite(row.anilistId) && row.anilistId > 0) {
    keys.add(String(Math.floor(row.anilistId)));
  }
  if (typeof row.malId === "number" && Number.isFinite(row.malId) && row.malId > 0) {
    keys.add(`mal-${Math.floor(row.malId)}`);
  }
  if (typeof row.kitsuId === "number" && Number.isFinite(row.kitsuId) && row.kitsuId > 0) {
    keys.add(`kitsu-${Math.floor(row.kitsuId)}`);
  }
  return Array.from(keys);
}

interface ParsedTrendingCandidate {
  row: TrendingCatalogAnimeCandidateRow;
  watchId: string;
  isDubbed: boolean;
  hasAudioTag: boolean;
  baseTitleKey: string;
  slimAnime: SlimAnime;
  latestEpisodePublishedAtMs: number;
  fallbackRankScore: number;
  calendarBoost: number;
  publishedEpisodeBoost: number;
  seasonBoost: number;
}

function hasConflictingExternalIds(
  a: Pick<TrendingCatalogAnimeCandidateRow, "anilistId" | "malId" | "kitsuId">,
  b: Pick<TrendingCatalogAnimeCandidateRow, "anilistId" | "malId" | "kitsuId">,
): boolean {
  if (
    typeof a.anilistId === "number" &&
    a.anilistId > 0 &&
    typeof b.anilistId === "number" &&
    b.anilistId > 0 &&
    a.anilistId !== b.anilistId
  ) {
    return true;
  }
  if (
    typeof a.malId === "number" &&
    a.malId > 0 &&
    typeof b.malId === "number" &&
    b.malId > 0 &&
    a.malId !== b.malId
  ) {
    return true;
  }
  if (
    typeof a.kitsuId === "number" &&
    a.kitsuId > 0 &&
    typeof b.kitsuId === "number" &&
    b.kitsuId > 0 &&
    a.kitsuId !== b.kitsuId
  ) {
    return true;
  }
  return false;
}

export function computeTrendingRankScore(params: {
  status: string | null;
  score: number | null;
  popularity: number | null;
  trending?: number | null;
  latestEpisodePublishedAtMs: number;
  publishedEpisodeCount: number;
  hasPublishedPlayable: boolean;
  hasTodaySchedule: boolean;
  hasTodayRecurrence: boolean;
  hasWeekSchedule: boolean;
  hasActiveRecurrence: boolean;
  isCurrentSeason: boolean;
  nowMs: number;
}): {
  rankScore: number;
  calendarBoost: number;
  publishedEpisodeBoost: number;
  seasonBoost: number;
} {
  const {
    status,
    score,
    popularity,
    trending,
    latestEpisodePublishedAtMs,
    publishedEpisodeCount,
    hasPublishedPlayable,
    hasTodaySchedule,
    hasTodayRecurrence,
    hasWeekSchedule,
    hasActiveRecurrence,
    isCurrentSeason,
    nowMs,
  } = params;

  // 1. Calendário de lançamentos (catalog_airing_schedule / catalog_weekly_recurrence)
  // Independe de já haver episódio publicado no Hikari.
  let calendarBoost = 0;
  if (hasTodaySchedule || hasTodayRecurrence) {
    calendarBoost = 90;
  } else if (hasWeekSchedule || hasActiveRecurrence) {
    calendarBoost = 40;
  }

  // 2. Publicação real de episódios recentes no Hikari (sinal independente do calendário)
  let publishedEpisodeBoost = 0;
  const recentEpDays =
    hasPublishedPlayable && latestEpisodePublishedAtMs > 0
      ? Math.max(0, (nowMs - latestEpisodePublishedAtMs) / DAY_MS)
      : Infinity;
  if (hasPublishedPlayable && recentEpDays <= 21) {
    const recencyPart =
      recentEpDays <= 2
        ? 55
        : recentEpDays <= 7
          ? 42
          : recentEpDays <= 14
            ? 24
            : 10;
    const releasingBonus = status === "RELEASING" ? 8 : 0;
    publishedEpisodeBoost = recencyPart + releasingBonus;
  }

  // 3. Popularidade da temporada atual com métricas reais do catálogo (sem usar data de cadastro)
  let seasonBoost = 0;
  const safePop = typeof popularity === "number" && Number.isFinite(popularity) ? Math.max(0, popularity) : 0;
  const safeTrend = typeof trending === "number" && Number.isFinite(trending) ? Math.max(0, trending) : 0;
  const safeScore = typeof score === "number" && Number.isFinite(score) ? Math.max(0, score) : 0;
  const hasCurrentSeasonPopularity =
    isCurrentSeason && (safePop >= 3000 || safeTrend >= 10 || safeScore >= 72);

  if (hasCurrentSeasonPopularity) {
    const popContribution = safePop > 0 ? Math.min(35, Math.log1p(safePop) * 2.5) : 0;
    const trendContribution = safeTrend > 0 ? Math.min(20, Math.log1p(safeTrend) * 4) : 0;
    const scoreContribution = safeScore >= 70 ? Math.min(10, (safeScore - 70) * 0.4) : 0;
    seasonBoost =
      Math.round((25 + popContribution + trendContribution + scoreContribution) * 100) / 100;
  }

  const popPart = safePop > 0 ? Math.log1p(safePop) * 3 : 0;
  const scorePart = safeScore > 0 ? safeScore * 0.25 : 0;
  const episodeDepthPart = hasPublishedPlayable
    ? Math.min(24, Math.max(0, publishedEpisodeCount)) * 0.25
    : 0;

  const rankScore =
    Math.round(
      (calendarBoost +
        publishedEpisodeBoost +
        seasonBoost +
        popPart +
        scorePart +
        episodeDepthPart) *
        100,
    ) / 100;

  return { rankScore, calendarBoost, publishedEpisodeBoost, seasonBoost };
}

interface ConsolidatedUserWorkSignals {
  playbackAtMs: number;
  progressAtMs: number;
  commentAtMs: number;
}

export function scoreAndRankHomeTrending(
  rows: TrendingCatalogAnimeCandidateRow[],
  _badgesLookup: AnimeRecentBadgesLookup,
  signals: TrendingUserAnimeSignalRow[],
  nowMs = Date.now(),
  visibilityCtx: VisibilityIndexContext = EMPTY_PUBLIC_VISIBILITY_CONTEXT,
): ScoredTrendingItem[] {
  const parsedCandidates: ParsedTrendingCandidate[] = [];
  const audioTaggedRowsForAliasResolution: Array<{
    row: TrendingCatalogAnimeCandidateRow;
    baseTitleKey: string;
    hasAudioTag: boolean;
  }> = [];

  const currentSeason = currentAnimeSeason(new Date(nowMs));

  for (const row of rows) {
    if (!row || row.hidden === true) continue;
    if (isAdultTrendingCandidate(row.genres)) continue;
    if (isPubliclyBlockedAnime(row, visibilityCtx)) continue;
    if (!isNonStubTrendingTitle(row)) continue;

    const publishedCount = Number(row.publishedEpisodeCount ?? 0) || 0;
    const epList = Array.isArray(row.epSources) ? row.epSources : [];
    const hasPlayableEp = epList.some((ep) => isTrendingEpisodeRowPlayable(ep));
    const hasPublishedPlayable = publishedCount >= 1 && hasPlayableEp;

    const isCurrentSeason = Boolean(
      row.season &&
        row.year &&
        row.season.trim().toUpperCase() === currentSeason.season.toUpperCase() &&
        Number(row.year) === currentSeason.year,
    );

    const hasAudioTag = /\b(dub|dublado|dublada|legendado|legendada|audio dual|dual audio)\b/i.test(
      `${row.title ?? ""} ${row.titleRomaji ?? ""} ${row.titleEnglish ?? ""} ${row.titleNative ?? ""}`,
    );
    const baseTitleKey = normalizeTrendingBaseTitleKey(row);

    const watchId = resolveTrendingWatchId(row);
    if (!watchId) {
      if (hasAudioTag && baseTitleKey) {
        audioTaggedRowsForAliasResolution.push({
          row,
          baseTitleKey,
          hasAudioTag,
        });
      }
      continue;
    }

    const cleanCover = stripCatalogImageVersion(row.cover);
    if (!isValidTrendingCoverUrl(cleanCover)) continue;

    const isStubTitle =
      !row.title ||
      row.title.trim() === row.id ||
      (typeof row.anilistId === "number" &&
        row.title.trim() === String(row.anilistId));
    const romaji =
      row.titleRomaji?.trim() ||
      (!isStubTitle ? row.title.trim() : "") ||
      row.titleEnglish?.trim() ||
      row.titleNative?.trim() ||
      "Anime";

    const updatedAtMs = toTrendingTimestampMs(row.updatedAt);
    const latestEpisodePublishedAtMs = toTrendingTimestampMs(
      row.latestEpisodePublishedAt,
    );

    const slimAnime: SlimAnime = {
      id: watchId,
      anilistId: row.anilistId ?? undefined,
      malId: row.malId ?? undefined,
      kitsuId: row.kitsuId ?? undefined,
      titles: {
        romaji,
        english: row.titleEnglish?.trim() || "",
        native: row.titleNative?.trim() || "",
      },
      cover: cleanCover,
      banner: "",
      synopsis: "",
      score: row.score ?? null,
      popularity: row.popularity ?? null,
      genres: Array.isArray(row.genres) ? row.genres.filter(Boolean) : [],
      format: row.format?.trim() || "TV",
      status: row.status?.trim() || "FINISHED",
      episodesCount: hasPublishedPlayable
        ? (row.episodesCount ?? publishedCount)
        : (row.episodesCount ?? null),
      season: row.season?.trim() || null,
      year: row.year ?? null,
      countryOfOrigin: normalizeCountryOfOrigin(row.countryOfOrigin),
      duplicateOfId: row.duplicateOfId ?? null,
      trailerId: null,
      source: "local",
      catalogUpdatedAt: updatedAtMs || latestEpisodePublishedAtMs || undefined,
      serverCatalogId: row.id,
      hasEpisode: hasPublishedPlayable,
      isDubbed: hasPublishedPlayable
        ? typeof row.hasDubbedEpisode === "boolean"
          ? row.hasDubbedEpisode
          : isDubbedTrendingRow(row)
        : false,
    };

    const rankRes = computeTrendingRankScore({
      status: row.status,
      score: row.score,
      popularity: row.popularity,
      trending: row.trending ?? null,
      latestEpisodePublishedAtMs,
      publishedEpisodeCount: publishedCount,
      hasPublishedPlayable,
      hasTodaySchedule: Boolean(row.hasTodayAiringSchedule),
      hasTodayRecurrence: Boolean(row.hasTodayWeeklyRecurrence),
      hasWeekSchedule: Boolean(row.hasWeekAiringSchedule),
      hasActiveRecurrence: Boolean(row.hasActiveWeeklyRecurrence),
      isCurrentSeason,
      nowMs,
    });

    parsedCandidates.push({
      row,
      watchId,
      isDubbed: isDubbedTrendingRow(row),
      hasAudioTag,
      baseTitleKey,
      slimAnime,
      latestEpisodePublishedAtMs,
      fallbackRankScore: rankRes.rankScore,
      calendarBoost: rankRes.calendarBoost,
      publishedEpisodeBoost: rankRes.publishedEpisodeBoost,
      seasonBoost: rankRes.seasonBoost,
    });
  }

  if (parsedCandidates.length === 0) {
    return [];
  }

  const parent = parsedCandidates.map((_, idx) => idx);
  const find = (i: number): number => {
    let cur = i;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]];
      cur = parent[cur];
    }
    return cur;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent[rb] = ra;
    }
  };

  const extOwner = new Map<string, number>();
  const baseTitleCandidates = new Map<string, number[]>();

  for (let i = 0; i < parsedCandidates.length; i++) {
    const c = parsedCandidates[i];
    const extKeys: string[] = [`watch:${c.watchId}`];
    if (c.row.anilistId && c.row.anilistId > 0) {
      extKeys.push(`ani:${c.row.anilistId}`);
    }
    if (c.row.malId && c.row.malId > 0) {
      extKeys.push(`mal:${c.row.malId}`);
    }
    if (c.row.kitsuId && c.row.kitsuId > 0) {
      extKeys.push(`kitsu:${c.row.kitsuId}`);
    }

    for (const k of extKeys) {
      const existing = extOwner.get(k);
      if (existing !== undefined) {
        union(existing, i);
      } else {
        extOwner.set(k, i);
      }
    }

    if (c.baseTitleKey) {
      const list = baseTitleCandidates.get(c.baseTitleKey) ?? [];
      list.push(i);
      baseTitleCandidates.set(c.baseTitleKey, list);
    }
  }

  for (const indices of baseTitleCandidates.values()) {
    if (indices.length < 2) continue;
    for (let i = 0; i < indices.length; i++) {
      for (let j = i + 1; j < indices.length; j++) {
        const idxA = indices[i];
        const idxB = indices[j];
        const candA = parsedCandidates[idxA];
        const candB = parsedCandidates[idxB];
        if (!candA.hasAudioTag && !candB.hasAudioTag) continue;
        if (hasConflictingExternalIds(candA.row, candB.row)) continue;
        union(idxA, idxB);
      }
    }
  }

  const workGroups = new Map<string, ParsedTrendingCandidate[]>();
  const rootToWorkKey = new Map<number, string>();
  for (let i = 0; i < parsedCandidates.length; i++) {
    const root = find(i);
    let workKey = rootToWorkKey.get(root);
    if (!workKey) {
      workKey = `work:${parsedCandidates[root].watchId}:${root}`;
      rootToWorkKey.set(root, workKey);
    }
    const group = workGroups.get(workKey) ?? [];
    group.push(parsedCandidates[i]);
    workGroups.set(workKey, group);
  }

  const aliasToWorkKey = new Map<string, string>();
  const workPrimaryCandidate = new Map<string, ParsedTrendingCandidate>();

  for (const [workKey, group] of workGroups.entries()) {
    const sortedGroup = [...group].sort((a, b) => {
      if (a.isDubbed !== b.isDubbed) return a.isDubbed ? 1 : -1;
      const aDirect = a.row.id === a.watchId ? 1 : 0;
      const bDirect = b.row.id === b.watchId ? 1 : 0;
      if (aDirect !== bDirect) return bDirect - aDirect;
      if (a.row.publishedEpisodeCount !== b.row.publishedEpisodeCount) {
        return b.row.publishedEpisodeCount - a.row.publishedEpisodeCount;
      }
      return a.row.id.localeCompare(b.row.id);
    });
    const primary = sortedGroup[0];
    workPrimaryCandidate.set(workKey, primary);

    for (const member of group) {
      for (const alias of buildRowAliasKeys(member.row)) {
        if (!aliasToWorkKey.has(alias)) {
          aliasToWorkKey.set(alias, workKey);
        }
      }
      if (!aliasToWorkKey.has(member.watchId)) {
        aliasToWorkKey.set(member.watchId, workKey);
      }
    }
  }

  for (const extra of audioTaggedRowsForAliasResolution) {
    const candidateIndices = baseTitleCandidates.get(extra.baseTitleKey);
    if (!candidateIndices || candidateIndices.length === 0) continue;
    const matchIdx = candidateIndices.find(
      (idx) => !hasConflictingExternalIds(parsedCandidates[idx].row, extra.row),
    );
    if (matchIdx === undefined) continue;
    const workKey = rootToWorkKey.get(find(matchIdx));
    if (!workKey) continue;
    const cleanExtraId = extra.row.id?.trim();
    if (cleanExtraId && !aliasToWorkKey.has(cleanExtraId)) {
      aliasToWorkKey.set(cleanExtraId, workKey);
    }
  }

  const userSignalsByWork = new Map<
    string,
    Map<string, ConsolidatedUserWorkSignals>
  >();

  for (const sig of signals) {
    const cleanUserId = typeof sig?.userId === "string" ? sig.userId.trim() : "";
    const cleanAnimeId =
      typeof sig?.animeId === "string" ? sig.animeId.trim() : "";
    if (!cleanUserId || !cleanAnimeId) continue;

    const workKey = aliasToWorkKey.get(cleanAnimeId);
    if (!workKey) continue;

    const playbackMs = toTrendingTimestampMs(sig.playbackAt);
    const progressMs = toTrendingTimestampMs(sig.progressAt);
    const commentMs = toTrendingTimestampMs(sig.commentAt);
    // sig.manualAt é ignorado propositalmente: marcações manuais ("assistido") não geram sinal em Em Alta

    if (playbackMs <= 0 && progressMs <= 0 && commentMs <= 0) {
      continue;
    }

    let usersMap = userSignalsByWork.get(workKey);
    if (!usersMap) {
      usersMap = new Map<string, ConsolidatedUserWorkSignals>();
      userSignalsByWork.set(workKey, usersMap);
    }

    const existing = usersMap.get(cleanUserId);
    if (existing) {
      if (playbackMs > existing.playbackAtMs) existing.playbackAtMs = playbackMs;
      if (progressMs > existing.progressAtMs) existing.progressAtMs = progressMs;
      if (commentMs > existing.commentAtMs) existing.commentAtMs = commentMs;
    } else {
      usersMap.set(cleanUserId, {
        playbackAtMs: playbackMs,
        progressAtMs: progressMs,
        commentAtMs: commentMs,
      });
    }
  }

  const scored: ScoredTrendingItem[] = [];

  for (const [workKey, primary] of workPrimaryCandidate.entries()) {
    const group = workGroups.get(workKey) ?? [primary];
    const effectiveCalendarBoost = Math.max(
      ...group.map((g) => g.calendarBoost),
    );
    const effectivePublishedEpisodeBoost = Math.max(
      ...group.map((g) => g.publishedEpisodeBoost),
    );
    const effectiveSeasonBoost = Math.max(...group.map((g) => g.seasonBoost));

    const usersMap = userSignalsByWork.get(workKey);
    let audienceRaw = 0;
    let uniqueUsers = 0;
    let latestActivityMs = 0;

    if (usersMap) {
      for (const userSig of usersMap.values()) {
        const wPlayback = getSignalWeightForTimestamp(
          "playback",
          userSig.playbackAtMs,
          nowMs,
        );
        const wProgress = getSignalWeightForTimestamp(
          "progress",
          userSig.progressAtMs,
          nowMs,
        );
        const wComment = getSignalWeightForTimestamp(
          "comment",
          userSig.commentAtMs,
          nowMs,
        );

        const contribution = Math.max(wPlayback, wProgress, wComment);
        if (contribution <= 0) continue;

        audienceRaw += contribution;
        uniqueUsers += 1;

        const userLatestMs = Math.max(
          wPlayback > 0 ? userSig.playbackAtMs : 0,
          wProgress > 0 ? userSig.progressAtMs : 0,
          wComment > 0 ? userSig.commentAtMs : 0,
        );
        if (userLatestMs > latestActivityMs) {
          latestActivityMs = userLatestMs;
        }
      }
    }

    const audienceScore =
      audienceRaw > 0
        ? Math.round(Math.log1p(audienceRaw) * 40 * 1000) / 1000
        : 0;

    // Critério estrito: exige ao menos um sinal real (comunidade, calendário, episódio recente publicado ou popularidade da temporada atual).
    // Nunca preenche vagas com cadastros sem relevância.
    const totalRealSignal =
      audienceScore +
      effectiveCalendarBoost +
      effectivePublishedEpisodeBoost +
      effectiveSeasonBoost;
    if (totalRealSignal <= 0) {
      continue;
    }

    let editorialBoost = 0;
    if (audienceScore > 0) {
      const latestEpAgeDays =
        primary.latestEpisodePublishedAtMs > 0
          ? Math.max(0, (nowMs - primary.latestEpisodePublishedAtMs) / DAY_MS)
          : Infinity;
      const releasingRecentBoost =
        primary.row.status === "RELEASING" && latestEpAgeDays <= 7
          ? 2.0
          : primary.row.status === "RELEASING" && latestEpAgeDays <= 14
            ? 1.0
            : 0;
      const scoreTie = Math.min(
        1.0,
        Math.max(0, (primary.row.score ?? 0) * 0.01),
      );
      editorialBoost = Math.round((releasingRecentBoost + scoreTie) * 1000) / 1000;
    }

    scored.push({
      anime: primary.slimAnime,
      workKey,
      audienceRaw: Math.round(audienceRaw * 1000) / 1000,
      audienceScore,
      calendarBoost: effectiveCalendarBoost,
      publishedEpisodeBoost: effectivePublishedEpisodeBoost,
      seasonBoost: effectiveSeasonBoost,
      editorialBoost,
      fallbackRankScore: primary.fallbackRankScore,
      uniqueUsers,
      latestActivityMs,
      isFallbackFill: false,
    });
  }

  scored.sort((a, b) => {
    const aTotal =
      a.audienceScore +
      a.calendarBoost +
      a.publishedEpisodeBoost +
      a.seasonBoost +
      a.editorialBoost;
    const bTotal =
      b.audienceScore +
      b.calendarBoost +
      b.publishedEpisodeBoost +
      b.seasonBoost +
      b.editorialBoost;
    if (bTotal !== aTotal) return bTotal - aTotal;
    if (b.uniqueUsers !== a.uniqueUsers) return b.uniqueUsers - a.uniqueUsers;
    if (b.latestActivityMs !== a.latestActivityMs) {
      return b.latestActivityMs - a.latestActivityMs;
    }
    if (b.fallbackRankScore !== a.fallbackRankScore) {
      return b.fallbackRankScore - a.fallbackRankScore;
    }

    return a.anime.id.localeCompare(b.anime.id);
  });

  return scored;
}

export function buildHomeTrendingPayload(
  scored: ScoredTrendingItem[],
  nowMs = Date.now(),
  maxCacheItems = MAX_HOME_TRENDING_CACHE_ITEMS,
  sourceScope?: CatalogReadSource,
): HomeTrendingPayload {
  const seenIds = new Set<string>();
  const items: SlimAnime[] = [];

  for (const entry of scored) {
    if (items.length >= maxCacheItems) break;
    if (seenIds.has(entry.anime.id)) continue;
    seenIds.add(entry.anime.id);
    items.push(entry.anime);
  }

  return {
    v: HOME_TRENDING_PAYLOAD_VERSION,
    env: resolveTrendingEnvironmentName(),
    ...(sourceScope ? { source: sourceScope } : {}),
    generatedAt: nowMs,
    items,
  };
}

const AUDIENCE_SIGNALS_RAM_TTL_MS = 90 * 1000; // 90 segundos
const COMMENT_SIGNALS_RAM_TTL_MS = 5 * 60 * 1000; // 5 minutos (L2 Redis TTL é 60 minutos)
const AUDIENCE_INVALIDATE_DEBOUNCE_MS = 20 * 1000; // evita tempestade em heartbeats contínuos
const CALENDAR_SIGNALS_RAM_TTL_MS = 2 * 60 * 1000; // 2 minutos

export interface ResolvedHomeCalendarSignals {
  ok: boolean;
  dayKey: string;
  entries: HomeCalendarSignalEntry[];
  byAnimeId: Map<string, HomeCalendarSignalEntry>;
}

export interface ResolvedHomeTrendingCommentSignals {
  ok: boolean;
  status: "l1_hit" | "hit" | "miss" | "unavailable" | "failed";
  signals: TrendingUserAnimeSignalRow[];
  recentAnimeIds: string[];
}

export interface RefreshHomeTrendingCommentSignalsResult {
  ok: boolean;
  status:
    | "refreshed"
    | "reused_cache"
    | "lock_busy"
    | "redis_unavailable"
    | "db_unavailable"
    | "failed";
  signals: TrendingUserAnimeSignalRow[];
  recentAnimeIds: string[];
}


const ramTrendingPayloadBySource = new Map<
  CatalogReadSource,
  {
    payload: HomeTrendingPayload;
    timestamp: number;
    visEpoch?: number;
  }
>();
const staleTrendingPayloadBySource = new Map<
  CatalogReadSource,
  HomeTrendingPayload
>();
const trendingInFlightBySource = new RequestScopedPromiseCache<HomeTrendingPayload | null>();
let trendingEpoch = 0;

let ramAudienceSignals: {
  signals: TrendingUserAnimeSignalRow[];
  timestamp: number;
} | null = null;
const audienceSignalsInFlight = new RequestScopedPromiseCache<{
  ok: boolean;
  signals: TrendingUserAnimeSignalRow[];
}>();
let audienceSignalsEpoch = 0;
let lastAudienceInvalidationAt = 0;

let ramCommentSignals: {
  signals: TrendingUserAnimeSignalRow[];
  recentAnimeIds: string[];
  timestamp: number;
} | null = null;
const commentSignalsReadInFlight = new RequestScopedPromiseCache<ResolvedHomeTrendingCommentSignals>();
const commentSignalsRefreshInFlight = new RequestScopedPromiseCache<RefreshHomeTrendingCommentSignalsResult>();
let commentSignalsEpoch = 0;

let ramCalendarSignals: {
  dayKey: string;
  entries: HomeCalendarSignalEntry[];
  byAnimeId: Map<string, HomeCalendarSignalEntry>;
  timestamp: number;
} | null = null;
const calendarSignalsInFlight = new RequestScopedPromiseCache<ResolvedHomeCalendarSignals>();
let calendarSignalsEpoch = 0;

function resolveTrendingActiveSource(
  sourceOverride?: CatalogReadSource,
): CatalogReadSource {
  return sourceOverride ?? getConfiguredCatalogReadSource();
}

export function invalidateHomeTrendingLocalCache(options?: {
  preserveStale?: boolean;
  sourceScope?: CatalogReadSource;
}): void {
  trendingEpoch += 1;
  if (options?.sourceScope) {
    ramTrendingPayloadBySource.delete(options.sourceScope);
    if (!options.preserveStale) {
      staleTrendingPayloadBySource.delete(options.sourceScope);
    }
    trendingInFlightBySource.delete(options.sourceScope);
  } else {
    ramTrendingPayloadBySource.clear();
    if (!options?.preserveStale) {
      staleTrendingPayloadBySource.clear();
    }
    trendingInFlightBySource.clear();
    calendarSignalsEpoch += 1;
    ramCalendarSignals = null;
    calendarSignalsInFlight.clear();
  }
}

export function invalidateHomeTrendingAudienceLocalCache(): void {
  audienceSignalsEpoch += 1;
  ramAudienceSignals = null;
  audienceSignalsInFlight.clear();
}

export function invalidateHomeTrendingCommentSignalsLocalCache(): void {
  commentSignalsEpoch += 1;
  ramCommentSignals = null;
  commentSignalsReadInFlight.clear();
  commentSignalsRefreshInFlight.clear();
}

export async function invalidateHomeTrendingCommentSignalsCacheAsync(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  invalidateHomeTrendingCommentSignalsLocalCache();
  return invalidateRedisHomeTrendingCommentSignals(redisOverride);
}

export function invalidateHomeTrendingAudienceSignalsCache(options?: {
  redisOverride?: RedisEvalClient | null;
  skipDebounce?: boolean;
  skipHero?: boolean;
}): void {
  const now = Date.now();
  if (
    !options?.skipDebounce &&
    now - lastAudienceInvalidationAt < AUDIENCE_INVALIDATE_DEBOUNCE_MS
  ) {
    return;
  }
  lastAudienceInvalidationAt = now;
  invalidateHomeTrendingAudienceLocalCache();
  ramTrendingPayloadBySource.clear();
  trendingInFlightBySource.clear();
  trendingEpoch += 1;

  scheduleRedisBackgroundWrite(
    invalidateRedisHomeTrendingAudienceSignals(options?.redisOverride),
    "invalidateRedisHomeTrendingAudienceSignals",
  );
  const sources: CatalogReadSource[] = ["neon", "turso"];
  for (const src of sources) {
    scheduleRedisBackgroundWrite(
      invalidateRedisHomeTrending(options?.redisOverride, src),
      `invalidateRedisHomeTrending:${src}`,
    );
  }
  if (!options?.skipHero) {
    import("@/lib/home-hero.server")
      .then((m) =>
        m.invalidateHomeHeroCache({
          redisOverride: options?.redisOverride,
          skipCandidates: true,
        }),
      )
      .catch(() => {});
  }
}

export async function invalidateHomeTrendingAudienceSignalsCacheAsync(
  redisOverride?: RedisEvalClient | null,
  options?: {
    skipHero?: boolean;
  },
): Promise<RedisInvalidationResult> {
  lastAudienceInvalidationAt = Date.now();
  invalidateHomeTrendingAudienceLocalCache();
  ramTrendingPayloadBySource.clear();
  trendingInFlightBySource.clear();
  trendingEpoch += 1;

  const ops: Promise<RedisInvalidationResult>[] = [
    invalidateRedisHomeTrendingAudienceSignals(redisOverride),
    invalidateRedisHomeTrending(redisOverride, "neon"),
    invalidateRedisHomeTrending(redisOverride, "turso"),
  ];
  if (!options?.skipHero) {
    ops.push(
      import("@/lib/home-hero.server").then((m) =>
        m.invalidateHomeHeroCacheAsync(redisOverride, { skipCandidates: true }),
      ),
    );
  }

  const settled = await Promise.allSettled(ops);
  const errors: string[] = [];
  for (const r of settled) {
    if (r.status === "rejected") {
      errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
    } else if (!r.value.ok) {
      errors.push(r.value.error || "Falha ao invalidar sinais de audiência");
    }
  }
  return errors.length > 0 ? { ok: false, error: errors.join("; ") } : { ok: true };
}

export async function invalidateHomeCalendarSignalsCacheAsync(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  calendarSignalsEpoch += 1;
  ramCalendarSignals = null;
  calendarSignalsInFlight.clear();
  return invalidateRedisHomeCalendarSignals(redisOverride);
}

export function invalidateHomeTrendingCache(options?: {
  skipHero?: boolean;
  redisOverride?: RedisEvalClient | null;
  sourceScope?: CatalogReadSource;
  skipCandidates?: boolean;
}): void {
  invalidateHomeTrendingLocalCache(
    options?.sourceScope ? { sourceScope: options.sourceScope } : undefined,
  );
  const sources: CatalogReadSource[] = options?.sourceScope
    ? [options.sourceScope]
    : ["neon", "turso"];
  for (const src of sources) {
    scheduleRedisBackgroundWrite(
      invalidateRedisHomeTrending(options?.redisOverride, src),
      `invalidateRedisHomeTrending:${src}`,
    );
    if (!options?.skipCandidates) {
      scheduleRedisBackgroundWrite(
        invalidateRedisHomeTrendingCatalogCandidates(options?.redisOverride, src),
        `invalidateRedisHomeTrendingCatalogCandidates:${src}`,
      );
    }
  }
  if (!options?.skipHero) {
    import("@/lib/home-hero.server")
      .then((m) =>
        m.invalidateHomeHeroCache({
          redisOverride: options?.redisOverride,
          sourceScope: options?.sourceScope,
          skipCandidates: options?.skipCandidates,
        }),
      )
      .catch(() => {});
  }
}

export async function invalidateHomeTrendingCacheAsync(
  redisOverride?: RedisEvalClient | null,
  options?: {
    skipHero?: boolean;
    sourceScope?: CatalogReadSource;
    skipCandidates?: boolean;
  },
): Promise<RedisInvalidationResult> {
  invalidateHomeTrendingLocalCache(
    options?.sourceScope ? { sourceScope: options.sourceScope } : undefined,
  );
  const targetSources: CatalogReadSource[] = options?.sourceScope
    ? [options.sourceScope]
    : getConfiguredCatalogReadSource() === "turso"
      ? ["turso", "neon"]
      : ["neon", "turso"];

  const trendingOps: Promise<RedisInvalidationResult>[] = targetSources.map((src) =>
    invalidateRedisHomeTrending(redisOverride, src),
  );
  if (!options?.skipCandidates) {
    for (const src of targetSources) {
      trendingOps.push(
        invalidateRedisHomeTrendingCatalogCandidates(redisOverride, src),
      );
    }
  }

  const [trendingSettled, heroRes] = await Promise.all([
    Promise.allSettled(trendingOps),
    options?.skipHero
      ? Promise.resolve<PromiseSettledResult<RedisInvalidationResult> | null>(null)
      : import("@/lib/home-hero.server")
          .then((m) =>
            m.invalidateHomeHeroCacheAsync(redisOverride, {
              sourceScope: options?.sourceScope,
              skipCandidates: options?.skipCandidates,
            }),
          )
          .then(
            (val): PromiseSettledResult<RedisInvalidationResult> => ({
              status: "fulfilled",
              value: val,
            }),
            (reason): PromiseSettledResult<RedisInvalidationResult> => ({
              status: "rejected",
              reason,
            }),
          ),
  ]);

  const errors: string[] = [];
  for (const res of trendingSettled) {
    if (res.status === "rejected") {
      errors.push(
        res.reason instanceof Error ? res.reason.message : String(res.reason),
      );
    } else if (!res.value.ok) {
      errors.push(res.value.error || "Falha ao invalidar home_trending");
    }
  }

  if (heroRes && heroRes.status === "rejected") {
    errors.push(
      heroRes.reason instanceof Error ? heroRes.reason.message : String(heroRes.reason),
    );
  } else if (heroRes && heroRes.status === "fulfilled" && !heroRes.value.ok) {
    errors.push(heroRes.value.error || "Falha ao invalidar hero_banner");
  }

  return errors.length > 0 ? { ok: false, error: errors.join("; ") } : { ok: true };
}

export function resetHomeTrendingTestState(): void {
  trendingEpoch = 0;
  ramTrendingPayloadBySource.clear();
  staleTrendingPayloadBySource.clear();
  trendingInFlightBySource.clear();
  audienceSignalsEpoch = 0;
  ramAudienceSignals = null;
  audienceSignalsInFlight.clear();
  lastAudienceInvalidationAt = 0;
  commentSignalsEpoch = 0;
  ramCommentSignals = null;
  commentSignalsReadInFlight.clear();
  commentSignalsRefreshInFlight.clear();
  resetHomeTrendingCommentSignalsRedisCooldown();
  calendarSignalsEpoch = 0;
  ramCalendarSignals = null;
  calendarSignalsInFlight.clear();
}

function sanitizeCommentSignalsForRedis(
  rows: readonly TrendingUserAnimeSignalRow[],
): SanitizedTrendingCommentSignal[] {
  const dedup = new Map<string, SanitizedTrendingCommentSignal>();
  for (const row of rows) {
    const rawUser = typeof row?.userId === "string" ? row.userId.trim() : "";
    const cleanAnime = typeof row?.animeId === "string" ? row.animeId.trim() : "";
    if (!rawUser || !cleanAnime) continue;

    const c = toTrendingTimestampMs(row.commentAt);
    if (c <= 0) continue;

    const u = hashAudienceUserDiscriminator(rawUser);
    const key = `${u}\u0000${cleanAnime}`;
    const prev = dedup.get(key);
    if (prev) {
      if (c > prev.c) prev.c = c;
    } else {
      dedup.set(key, { u, a: cleanAnime, c });
    }
  }
  return Array.from(dedup.values());
}

function hydrateCommentSignalsFromRedis(
  payload: HomeTrendingCommentSignalsPayload,
): { signals: TrendingUserAnimeSignalRow[]; recentAnimeIds: string[] } {
  const signals: TrendingUserAnimeSignalRow[] = [];
  const animeIdSet = new Set<string>();
  for (const sig of payload.signals) {
    if (!sig || typeof sig.u !== "string" || typeof sig.a !== "string") continue;
    const c = typeof sig.c === "number" && Number.isFinite(sig.c) && sig.c > 0 ? sig.c : 0;
    if (c <= 0) continue;
    const cleanAnime = sig.a.trim();
    if (!cleanAnime) continue;
    animeIdSet.add(cleanAnime);
    signals.push({
      userId: sig.u,
      animeId: cleanAnime,
      playbackAt: null,
      progressAt: null,
      commentAt: c,
    });
  }
  return {
    signals,
    recentAnimeIds: Array.from(animeIdSet),
  };
}

function mergeAudienceAndCommentSignals(
  audienceSignals: readonly TrendingUserAnimeSignalRow[],
  commentSignals: readonly TrendingUserAnimeSignalRow[],
): TrendingUserAnimeSignalRow[] {
  if (commentSignals.length === 0) {
    return audienceSignals.slice();
  }
  const merged = new Map<string, TrendingUserAnimeSignalRow>();
  for (const row of audienceSignals) {
    const key = `${row.userId}\u0000${row.animeId}`;
    merged.set(key, { ...row });
  }
  for (const row of commentSignals) {
    const key = `${row.userId}\u0000${row.animeId}`;
    const existing = merged.get(key);
    if (existing) {
      const existingMs = toTrendingTimestampMs(existing.commentAt);
      const nextMs = toTrendingTimestampMs(row.commentAt);
      if (nextMs > existingMs) {
        existing.commentAt = row.commentAt;
      }
    } else {
      merged.set(key, { ...row });
    }
  }
  return Array.from(merged.values());
}

export async function getTrendingCommentSignalsFromCache(options?: {
  redisOverride?: RedisEvalClient | null;
  skipRamCache?: boolean;
}): Promise<ResolvedHomeTrendingCommentSignals> {
  const useRamCache =
    !options?.skipRamCache && options?.redisOverride === undefined;
  const nowRealMs = Date.now();

  if (
    useRamCache &&
    ramCommentSignals &&
    nowRealMs - ramCommentSignals.timestamp < COMMENT_SIGNALS_RAM_TTL_MS
  ) {
    return {
      ok: true,
      status: "l1_hit",
      signals: ramCommentSignals.signals,
      recentAnimeIds: ramCommentSignals.recentAnimeIds,
    };
  }

  const existingCommentRead = useRamCache
    ? commentSignalsReadInFlight.get("read")
    : undefined;
  if (existingCommentRead) {
    return existingCommentRead;
  }

  const requestCommentEpoch = commentSignalsEpoch;

  const runner = (async (): Promise<ResolvedHomeTrendingCommentSignals> => {
    try {
      const redisRead = await getRedisHomeTrendingCommentSignalsWithFence(
        options?.redisOverride,
      );
      if (redisRead.status === "hit" && redisRead.payload) {
        const hydrated = hydrateCommentSignalsFromRedis(redisRead.payload);
        if (useRamCache && requestCommentEpoch === commentSignalsEpoch) {
          ramCommentSignals = {
            signals: hydrated.signals,
            recentAnimeIds: hydrated.recentAnimeIds,
            timestamp: Date.now(),
          };
        }
        return {
          ok: true,
          status: "hit",
          signals: hydrated.signals,
          recentAnimeIds: hydrated.recentAnimeIds,
        };
      }
      return {
        ok: false,
        status: redisRead.status === "miss" ? "miss" : redisRead.status,
        signals: [],
        recentAnimeIds: [],
      };
    } catch (err) {
      console.warn(
        "[home-trending] Falha segura ao ler cache independente de sinais de comentário:",
        err instanceof Error ? err.message : err,
      );
      return {
        ok: false,
        status: "failed",
        signals: [],
        recentAnimeIds: [],
      };
    }
  })();

  if (!useRamCache) {
    return runner;
  }

  commentSignalsReadInFlight.set("read", runner);
  try {
    return await runner;
  } finally {
    if (commentSignalsReadInFlight.get("read") === runner) {
      commentSignalsReadInFlight.delete("read");
    }
  }
}

export async function refreshHomeTrendingCommentSignalsCache(options?: {
  redisOverride?: RedisEvalClient | null;
  commentsSqlOverride?: Sql;
  nowMs?: number;
  force?: boolean;
  lockTtlSec?: number;
}): Promise<RefreshHomeTrendingCommentSignalsResult> {
  const hasCustomOverride = Boolean(
    options?.redisOverride !== undefined || options?.commentsSqlOverride,
  );

  const existingCommentRefresh = hasCustomOverride
    ? undefined
    : commentSignalsRefreshInFlight.get("refresh");
  if (existingCommentRefresh) {
    return existingCommentRefresh;
  }

  const requestCommentEpoch = commentSignalsEpoch;

  const runner = (async (): Promise<RefreshHomeTrendingCommentSignalsResult> => {
    if (!options?.force) {
      const cached = await getTrendingCommentSignalsFromCache({
        redisOverride: options?.redisOverride,
      });
      if (cached.ok) {
        return {
          ok: true,
          status: "reused_cache",
          signals: cached.signals,
          recentAnimeIds: cached.recentAnimeIds,
        };
      }
    }

    const ownerToken = randomUUID();
    const lockRes = await acquireHomeTrendingCommentSignalsLock(
      ownerToken,
      options?.lockTtlSec ?? 30,
      { redisOverride: options?.redisOverride },
    );

    if (lockRes.status === "unavailable") {
      return {
        ok: false,
        status: "redis_unavailable",
        signals: [],
        recentAnimeIds: [],
      };
    }

    if (lockRes.status === "busy" || lockRes.status === "cooldown") {
      return {
        ok: false,
        status: "lock_busy",
        signals: [],
        recentAnimeIds: [],
      };
    }

    if (!lockRes.acquired) {
      return {
        ok: false,
        status: "failed",
        signals: [],
        recentAnimeIds: [],
      };
    }

    try {
      const commentsSql =
        options?.commentsSqlOverride ??
        (readCommentsDatabaseUrl() ? await getCommentsSql() : null);
      if (!commentsSql) {
        return {
          ok: false,
          status: "db_unavailable",
          signals: [],
          recentAnimeIds: [],
        };
      }

      const rows = await commentsSql.query<{
        userId: string;
        animeId: string;
        commentAt: Date | string | null;
      }>(
        `SELECT
           c."userId",
           c."animeId",
           MAX(c."createdAt") AS "commentAt"
         FROM "comment" c
         WHERE c."createdAt" >= NOW() - INTERVAL '30 days'
         GROUP BY c."userId", c."animeId";`,
      );

      const rawSignals: TrendingUserAnimeSignalRow[] = (rows ?? []).map((r) => ({
        userId: r.userId,
        animeId: r.animeId,
        playbackAt: null,
        progressAt: null,
        commentAt: r.commentAt ?? null,
      }));
      const sanitized = sanitizeCommentSignalsForRedis(rawSignals);
      const payload: HomeTrendingCommentSignalsPayload = {
        v: 1,
        env: resolveTrendingEnvironmentName(),
        generatedAt: options?.nowMs ?? Date.now(),
        windowDays: TRENDING_AUDIENCE_WINDOW_DAYS,
        signals: sanitized,
      };
      const hydrated = hydrateCommentSignalsFromRedis(payload);

      if (requestCommentEpoch === commentSignalsEpoch) {
        const writeStatus = await setRedisHomeTrendingCommentSignals(
          payload,
          lockRes.generations[0] ?? "0",
          options?.redisOverride,
        );
        if (writeStatus !== "inserted") {
          return {
            ok: false,
            status: "failed",
            signals: [],
            recentAnimeIds: [],
          };
        }
        if (options?.redisOverride === undefined) {
          ramCommentSignals = {
            signals: hydrated.signals,
            recentAnimeIds: hydrated.recentAnimeIds,
            timestamp: Date.now(),
          };
        }
      }

      return {
        ok: true,
        status: "refreshed",
        signals: hydrated.signals,
        recentAnimeIds: hydrated.recentAnimeIds,
      };
    } catch (err) {
      console.warn(
        "[home-trending] Falha segura ao atualizar cache independente de sinais de comentário:",
        err instanceof Error ? err.message : err,
      );
      return {
        ok: false,
        status: "failed",
        signals: [],
        recentAnimeIds: [],
      };
    } finally {
      await releaseHomeTrendingCommentSignalsLock(ownerToken, {
        redisOverride: options?.redisOverride,
      });
    }
  })();

  if (hasCustomOverride) {
    return runner;
  }

  commentSignalsRefreshInFlight.set("refresh", runner);
  try {
    return await runner;
  } finally {
    if (commentSignalsRefreshInFlight.get("refresh") === runner) {
      commentSignalsRefreshInFlight.delete("refresh");
    }
  }
}

async function queryTrendingCatalogCandidatesFromNeon(
  sqlOverride?: Sql,
  options?: {
    redisOverride?: RedisEvalClient | null;
    recentCommentAnimeIds?: readonly string[];
  },
): Promise<TrendingCatalogAnimeCandidateRow[]> {
  const sql = sqlOverride ?? (await getSql());
  const todayRange = getTodayRangeSaoPaulo();
  const todayWeekday = getWeekdaySaoPaulo(todayRange.todayKey);
  const weekStartSec = todayRange.startTimestamp - 86400;
  const weekEndSec = todayRange.endTimestamp + 6 * 86400;
  const currentSeason = currentAnimeSeason();

  const recentCommentAnimeIds: string[] = Array.isArray(
    options?.recentCommentAnimeIds,
  )
    ? Array.from(new Set(options.recentCommentAnimeIds.filter(Boolean)))
    : (
        await getTrendingCommentSignalsFromCache({
          redisOverride: options?.redisOverride,
        })
      ).recentAnimeIds;

  const buildQuery = (includeVisibilityCols: boolean) =>
    `WITH ep_stats AS (
       SELECT
         e."animeId",
         COUNT(*)::int AS "publishedEpisodeCount",
         MAX(COALESCE(e."publishedAt", e."createdAt")) AS "latestEpisodePublishedAt",
         BOOL_OR(${buildEpisodeDubbedSqlCondition("e", "cs", "a")}) AS "hasDubbedEpisode"
       FROM "catalog_episode" e
       JOIN "catalog_anime" a ON a."id" = e."animeId"
       LEFT JOIN "catalog_season" cs
         ON cs."animeId" = e."animeId"
        AND cs."number" = e."seasonNumber"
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
         BOOL_OR(s."airingAt" >= to_timestamp($1) AND s."airingAt" <= to_timestamp($2)) AS "hasTodayAiringSchedule",
         true AS "hasWeekAiringSchedule"
       FROM "catalog_airing_schedule" s
       WHERE s."airingAt" >= to_timestamp($3)
         AND s."airingAt" <= to_timestamp($4)
       GROUP BY s."animeId"
     ),
     recurrence_stats AS (
       SELECT
         r."animeId",
         BOOL_OR(r."dayOfWeek" = $5) AS "hasTodayWeeklyRecurrence",
         true AS "hasActiveWeeklyRecurrence"
       FROM "catalog_weekly_recurrence" r
       WHERE r."active" = true
         AND r."timezone" = $6
       GROUP BY r."animeId"
     ),
     recent_engagement_ids AS (
       SELECT DISTINCT p."animeId"
       FROM "user_episode_progress" p
       WHERE p."updatedAt" >= NOW() - INTERVAL '30 days'
         AND p."accumulatedTime" >= 60
       UNION
       SELECT DISTINCT w."animeId"
       FROM "user_watched_episode" w
       WHERE w."watchedAt" >= NOW() - INTERVAL '30 days'
         AND w."origin" = 'playback'
       UNION
       SELECT UNNEST($9::text[]) AS "animeId"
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
       COALESCE(a."hidden", false) AS "hidden",
       a."score",
       a."popularity",
       a."trending",
       a."updatedAt",
       COALESCE(ep_stats."publishedEpisodeCount", 0)::int AS "publishedEpisodeCount",
       COALESCE(ep_stats."hasDubbedEpisode", false) AS "hasDubbedEpisode",
       ep_stats."latestEpisodePublishedAt",
       ep_sample."epSources",
       COALESCE(airing_stats."hasTodayAiringSchedule", false) AS "hasTodayAiringSchedule",
       COALESCE(airing_stats."hasWeekAiringSchedule", false) AS "hasWeekAiringSchedule",
       COALESCE(recurrence_stats."hasTodayWeeklyRecurrence", false) AS "hasTodayWeeklyRecurrence",
       COALESCE(recurrence_stats."hasActiveWeeklyRecurrence", false) AS "hasActiveWeeklyRecurrence"
     FROM "catalog_anime" a
     LEFT JOIN ep_stats ON ep_stats."animeId" = a."id"
     LEFT JOIN airing_stats ON airing_stats."animeId" = a."id"
     LEFT JOIN recurrence_stats ON recurrence_stats."animeId" = a."id"
     LEFT JOIN LATERAL (
       SELECT JSONB_AGG(
         JSONB_BUILD_OBJECT(
           'videoUrl', s."videoUrl",
           'videoUrl2', s."videoUrl2",
           'videoUrl3', s."videoUrl3",
           'videoUrl4', s."videoUrl4",
           'videoUrl5', s."videoUrl5",
           'hikariPlayerEpisodeId', s."hikari_player_episode_id"
         )
       ) AS "epSources"
       FROM (
         SELECT
           e2."videoUrl",
           e2."videoUrl2",
           e2."videoUrl3",
           e2."videoUrl4",
           e2."videoUrl5",
           e2."hikari_player_episode_id"
         FROM "catalog_episode" e2
         WHERE e2."animeId" = a."id"
           AND e2."published" = true
           AND (
             (e2."videoUrl" IS NOT NULL AND BTRIM(e2."videoUrl") <> '' AND BTRIM(e2."videoUrl") <> '#')
             OR (e2."videoUrl2" IS NOT NULL AND BTRIM(e2."videoUrl2") <> '' AND BTRIM(e2."videoUrl2") <> '#')
             OR (e2."videoUrl3" IS NOT NULL AND BTRIM(e2."videoUrl3") <> '' AND BTRIM(e2."videoUrl3") <> '#')
             OR (e2."videoUrl4" IS NOT NULL AND BTRIM(e2."videoUrl4") <> '' AND BTRIM(e2."videoUrl4") <> '#')
             OR (e2."videoUrl5" IS NOT NULL AND BTRIM(e2."videoUrl5") <> '' AND BTRIM(e2."videoUrl5") <> '#')
             OR (e2."hikari_player_episode_id" IS NOT NULL AND BTRIM(e2."hikari_player_episode_id") <> '')
           )
         ORDER BY e2."seasonNumber" ASC, e2."number" ASC
         LIMIT 5
       ) s
     ) ep_sample ON ep_stats."publishedEpisodeCount" > 0
     WHERE COALESCE(a."hidden", false) = false
       AND a."archived_at" IS NULL
       AND NOT ('Hentai' = ANY(COALESCE(a."genres", '{}'::text[])))
       AND (
         (ep_stats."animeId" IS NOT NULL AND ep_stats."latestEpisodePublishedAt" >= NOW() - INTERVAL '21 days')
         OR airing_stats."animeId" IS NOT NULL
         OR recurrence_stats."animeId" IS NOT NULL
         OR (
           a."season" IS NOT NULL
           AND UPPER(BTRIM(a."season")) = $7
           AND a."year" = $8
           AND (
             COALESCE(a."popularity", 0) >= 3000
             OR COALESCE(a."trending", 0) >= 10
             OR COALESCE(a."score", 0) >= 72
           )
         )
         OR EXISTS (
           SELECT 1
           FROM recent_engagement_ids re
           WHERE re."animeId" = a."id"
             OR (a."anilistId" IS NOT NULL AND re."animeId" = a."anilistId"::text)
             OR (a."malId" IS NOT NULL AND re."animeId" = ('mal-' || a."malId"::text))
             OR (a."kitsuId" IS NOT NULL AND re."animeId" = ('kitsu-' || a."kitsuId"::text))
         )
       );`;

  const params = [
    todayRange.startTimestamp,
    todayRange.endTimestamp,
    weekStartSec,
    weekEndSec,
    todayWeekday,
    CALENDAR_TIMEZONE,
    currentSeason.season.toUpperCase(),
    currentSeason.year,
    recentCommentAnimeIds,
  ];

  let rows: TrendingCatalogAnimeCandidateRow[];
  try {
    rows = await sql.query<TrendingCatalogAnimeCandidateRow>(
      buildQuery(true),
      params,
    );
  } catch (err: unknown) {
    if ((err as { code?: string } | null)?.code === "42703") {
      rows = await sql.query<TrendingCatalogAnimeCandidateRow>(
        buildQuery(false),
        params,
      );
    } else {
      throw err;
    }
  }

  return Array.isArray(rows) ? rows : [];
}

export function hashAudienceUserDiscriminator(userId: string): string {
  return createHash("sha256")
    .update(`hikari:trending:aud:v1:${userId}`)
    .digest("hex")
    .slice(0, 24);
}

function sanitizeAudienceSignalsForRedis(
  rows: readonly TrendingUserAnimeSignalRow[],
): SanitizedTrendingAudienceSignal[] {
  const dedup = new Map<string, SanitizedTrendingAudienceSignal>();
  for (const row of rows) {
    const rawUser = typeof row?.userId === "string" ? row.userId.trim() : "";
    const cleanAnime = typeof row?.animeId === "string" ? row.animeId.trim() : "";
    if (!rawUser || !cleanAnime) continue;

    const p = toTrendingTimestampMs(row.playbackAt);
    const g = toTrendingTimestampMs(row.progressAt);
    const c = toTrendingTimestampMs(row.commentAt);
    if (p <= 0 && g <= 0 && c <= 0) continue;

    const u = hashAudienceUserDiscriminator(rawUser);
    const key = `${u}\u0000${cleanAnime}`;
    const prev = dedup.get(key);
    if (prev) {
      if (p > (prev.p ?? 0)) prev.p = p;
      if (g > (prev.g ?? 0)) prev.g = g;
      if (c > (prev.c ?? 0)) prev.c = c;
    } else {
      dedup.set(key, {
        u,
        a: cleanAnime,
        ...(p > 0 ? { p } : {}),
        ...(g > 0 ? { g } : {}),
        ...(c > 0 ? { c } : {}),
      });
    }
  }
  return Array.from(dedup.values());
}

function hydrateAudienceSignalsFromRedis(
  payload: HomeTrendingAudienceSignalsPayload,
): TrendingUserAnimeSignalRow[] {
  return payload.signals.map((sig) => ({
    userId: sig.u,
    animeId: sig.a,
    playbackAt: typeof sig.p === "number" && sig.p > 0 ? sig.p : null,
    progressAt: typeof sig.g === "number" && sig.g > 0 ? sig.g : null,
    commentAt: typeof sig.c === "number" && sig.c > 0 ? sig.c : null,
  }));
}

async function queryTrendingAudienceSignalsFromNeonWithStatus(
  sqlOverride?: Sql,
): Promise<{ ok: boolean; signals: TrendingUserAnimeSignalRow[] }> {
  try {
    const sql = sqlOverride ?? (await getSql());
    const coreRows = await sql.query<TrendingUserAnimeSignalRow>(
      `WITH raw_signals AS (
         SELECT
           w."userId",
           w."animeId",
           MAX(w."watchedAt") AS "playbackAt",
           NULL::timestamptz AS "progressAt",
           NULL::timestamptz AS "commentAt"
         FROM "user_watched_episode" w
         WHERE w."watchedAt" >= NOW() - INTERVAL '30 days'
           AND w."origin" = 'playback'
         GROUP BY w."userId", w."animeId"

         UNION ALL

         SELECT
           p."userId",
           p."animeId",
           NULL::timestamptz AS "playbackAt",
           MAX(p."updatedAt") AS "progressAt",
           NULL::timestamptz AS "commentAt"
         FROM "user_episode_progress" p
         WHERE p."updatedAt" >= NOW() - INTERVAL '30 days'
           AND p."accumulatedTime" >= 60
         GROUP BY p."userId", p."animeId"
       )
       SELECT
         "userId",
         "animeId",
         MAX("playbackAt") AS "playbackAt",
         MAX("progressAt") AS "progressAt",
         MAX("commentAt") AS "commentAt"
       FROM raw_signals
       GROUP BY "userId", "animeId";`,
    );

    return { ok: true, signals: Array.isArray(coreRows) ? coreRows : [] };
  } catch (err) {
    console.warn(
      "[home-trending] Falha segura ao consultar sinais de audiência no Neon:",
      err instanceof Error ? err.message : err,
    );
    return { ok: false, signals: [] };
  }
}

async function queryTrendingAudienceSignalsFromNeon(): Promise<
  TrendingUserAnimeSignalRow[]
> {
  const res = await queryTrendingAudienceSignalsFromNeonWithStatus();
  return res.signals;
}

export async function getTrendingAudienceSignalsWithCache(
  options?: {
    redisOverride?: RedisEvalClient | null;
    neonSqlOverride?: Sql;
    commentsSqlOverride?: Sql;
    queryAudienceSignalsOverride?: () => Promise<TrendingUserAnimeSignalRow[]>;
    allowNeonFallback?: boolean;
    nowMs?: number;
    commentSignalsOverride?: ResolvedHomeTrendingCommentSignals;
  },
): Promise<{ ok: boolean; signals: TrendingUserAnimeSignalRow[] }> {
  const commentSignalsPromise = options?.commentSignalsOverride
    ? Promise.resolve(options.commentSignalsOverride)
    : getTrendingCommentSignalsFromCache({
        redisOverride: options?.redisOverride,
      });

  const nowRealMs = Date.now();
  const hasCustomOverride = Boolean(
    options?.queryAudienceSignalsOverride ||
      options?.neonSqlOverride ||
      options?.commentsSqlOverride,
  );

  const resolveCoreAudienceSignals = async (): Promise<{
    ok: boolean;
    signals: TrendingUserAnimeSignalRow[];
  }> => {
    if (
      !hasCustomOverride &&
      ramAudienceSignals &&
      nowRealMs - ramAudienceSignals.timestamp < AUDIENCE_SIGNALS_RAM_TTL_MS
    ) {
      return { ok: true, signals: ramAudienceSignals.signals };
    }

    const existingAudienceFlight = hasCustomOverride
      ? undefined
      : audienceSignalsInFlight.get("audience");
    if (existingAudienceFlight) {
      return existingAudienceFlight;
    }

    const requestAudEpoch = audienceSignalsEpoch;

    const runner = (async (): Promise<{
      ok: boolean;
      signals: TrendingUserAnimeSignalRow[];
    }> => {
      const redisRead = await getRedisHomeTrendingAudienceSignalsWithFence(
        options?.redisOverride,
      );
      if (redisRead.status === "hit" && redisRead.payload) {
        const hydrated = hydrateAudienceSignalsFromRedis(redisRead.payload);
        if (!hasCustomOverride && requestAudEpoch === audienceSignalsEpoch) {
          ramAudienceSignals = { signals: hydrated, timestamp: Date.now() };
        }
        return { ok: true, signals: hydrated };
      }

      let rawResult: { ok: boolean; signals: TrendingUserAnimeSignalRow[] };
      if (
        options?.allowNeonFallback === false &&
        !options?.queryAudienceSignalsOverride &&
        !options?.neonSqlOverride
      ) {
        return { ok: true, signals: [] };
      }

      if (options?.queryAudienceSignalsOverride) {
        try {
          const overridden = await options.queryAudienceSignalsOverride();
          rawResult = {
            ok: true,
            signals: Array.isArray(overridden) ? overridden : [],
          };
        } catch (err) {
          console.warn(
            "[home-trending] Falha segura no provedor de sinais de audiência:",
            err instanceof Error ? err.message : err,
          );
          rawResult = { ok: false, signals: [] };
        }
      } else {
        rawResult = await queryTrendingAudienceSignalsFromNeonWithStatus(
          options?.neonSqlOverride,
        );
      }

      if (!rawResult.ok) {
        // Nunca grava erro ou resultado degradado em cache RAM/Redis
        return { ok: false, signals: [] };
      }

      const sanitized = sanitizeAudienceSignalsForRedis(rawResult.signals);
      const hydrated: TrendingUserAnimeSignalRow[] = sanitized.map((sig) => ({
        userId: sig.u,
        animeId: sig.a,
        playbackAt: sig.p ?? null,
        progressAt: sig.g ?? null,
        commentAt: sig.c ?? null,
      }));

      if (requestAudEpoch === audienceSignalsEpoch) {
        if (!hasCustomOverride) {
          ramAudienceSignals = { signals: hydrated, timestamp: Date.now() };
        }
        const activeFence =
          redisRead.status === "miss"
            ? redisRead.fence
            : redisRead.status === "failed"
              ? null
              : redisRead.fence ?? undefined;
        if (activeFence !== null && activeFence !== undefined) {
          const payload: HomeTrendingAudienceSignalsPayload = {
            v: 1,
            env: resolveTrendingEnvironmentName(),
            generatedAt: options?.nowMs ?? Date.now(),
            windowDays: TRENDING_AUDIENCE_WINDOW_DAYS,
            signals: sanitized,
          };
          scheduleRedisBackgroundWrite(
            setRedisHomeTrendingAudienceSignals(
              payload,
              activeFence,
              options?.redisOverride,
            ),
            "setRedisHomeTrendingAudienceSignals",
          );
        }
      }

      return { ok: true, signals: hydrated };
    })();

    if (hasCustomOverride) {
      return runner;
    }

    audienceSignalsInFlight.set("audience", runner);
    try {
      return await runner;
    } finally {
      if (audienceSignalsInFlight.get("audience") === runner) {
        audienceSignalsInFlight.delete("audience");
      }
    }
  };

  const [coreRes, commentRes] = await Promise.all([
    resolveCoreAudienceSignals(),
    commentSignalsPromise,
  ]);

  if (!coreRes.ok) {
    return { ok: false, signals: [] };
  }

  return {
    ok: true,
    signals: mergeAudienceAndCommentSignals(coreRes.signals, commentRes.signals),
  };
}

function buildCalendarByAnimeIdMap(
  entries: readonly HomeCalendarSignalEntry[],
): Map<string, HomeCalendarSignalEntry> {
  const byAnimeId = new Map<string, HomeCalendarSignalEntry>();
  for (const entry of entries) {
    const id = typeof entry?.animeId === "string" ? entry.animeId.trim() : "";
    if (!id) continue;
    const prev = byAnimeId.get(id);
    if (prev) {
      prev.hasTodayAiringSchedule =
        prev.hasTodayAiringSchedule || Boolean(entry.hasTodayAiringSchedule);
      prev.hasWeekAiringSchedule =
        prev.hasWeekAiringSchedule || Boolean(entry.hasWeekAiringSchedule);
      prev.hasTodayWeeklyRecurrence =
        prev.hasTodayWeeklyRecurrence || Boolean(entry.hasTodayWeeklyRecurrence);
      prev.hasActiveWeeklyRecurrence =
        prev.hasActiveWeeklyRecurrence || Boolean(entry.hasActiveWeeklyRecurrence);
      if (
        typeof entry.todayAiringAtEpoch === "number" &&
        Number.isFinite(entry.todayAiringAtEpoch)
      ) {
        prev.todayAiringAtEpoch =
          prev.todayAiringAtEpoch !== null
            ? Math.min(prev.todayAiringAtEpoch, entry.todayAiringAtEpoch)
            : entry.todayAiringAtEpoch;
      }
    } else {
      byAnimeId.set(id, {
        animeId: id,
        hasTodayAiringSchedule: Boolean(entry.hasTodayAiringSchedule),
        hasWeekAiringSchedule: Boolean(entry.hasWeekAiringSchedule),
        hasTodayWeeklyRecurrence: Boolean(entry.hasTodayWeeklyRecurrence),
        hasActiveWeeklyRecurrence: Boolean(entry.hasActiveWeeklyRecurrence),
        todayAiringAtEpoch:
          typeof entry.todayAiringAtEpoch === "number" &&
          Number.isFinite(entry.todayAiringAtEpoch)
            ? entry.todayAiringAtEpoch
            : null,
      });
    }
  }
  return byAnimeId;
}

export function mergeMatchedCalendarSignalsForRow(
  row: {
    id: string;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
  },
  byAnimeId: Map<string, HomeCalendarSignalEntry>,
): HomeCalendarSignalEntry | null {
  if (byAnimeId.size === 0) return null;
  const aliases = buildRowAliasKeys(row);
  let merged: HomeCalendarSignalEntry | null = null;
  for (const key of aliases) {
    const entry = byAnimeId.get(key);
    if (!entry) continue;
    if (!merged) {
      merged = { ...entry };
    } else {
      merged.hasTodayAiringSchedule =
        merged.hasTodayAiringSchedule || entry.hasTodayAiringSchedule;
      merged.hasWeekAiringSchedule =
        merged.hasWeekAiringSchedule || entry.hasWeekAiringSchedule;
      merged.hasTodayWeeklyRecurrence =
        merged.hasTodayWeeklyRecurrence || entry.hasTodayWeeklyRecurrence;
      merged.hasActiveWeeklyRecurrence =
        merged.hasActiveWeeklyRecurrence || entry.hasActiveWeeklyRecurrence;
      if (entry.todayAiringAtEpoch !== null) {
        merged.todayAiringAtEpoch =
          merged.todayAiringAtEpoch !== null
            ? Math.min(merged.todayAiringAtEpoch, entry.todayAiringAtEpoch)
            : entry.todayAiringAtEpoch;
      }
    }
  }
  return merged;
}

async function queryCalendarSignalsFromNeonWithStatus(
  nowMs: number,
  sqlOverride?: Sql,
): Promise<{ ok: boolean; entries: HomeCalendarSignalEntry[] }> {
  try {
    const sql = sqlOverride ?? (await getSql());
    const todayRange = getTodayRangeSaoPaulo(new Date(nowMs));
    const todayWeekday = getWeekdaySaoPaulo(todayRange.todayKey);
    const weekStartSec = todayRange.startTimestamp - 86400;
    const weekEndSec = todayRange.endTimestamp + 6 * 86400;

    const rows = await sql.query<HomeCalendarSignalEntry>(
      `WITH airing_stats AS (
         SELECT
           s."animeId",
           BOOL_OR(s."airingAt" >= to_timestamp($1) AND s."airingAt" <= to_timestamp($2)) AS "hasTodayAiringSchedule",
           true AS "hasWeekAiringSchedule",
           MIN(
             CASE
               WHEN s."airingAt" >= to_timestamp($1) AND s."airingAt" <= to_timestamp($2)
                 THEN EXTRACT(EPOCH FROM s."airingAt")
               ELSE NULL
             END
           )::double precision AS "todayAiringAtEpoch"
         FROM "catalog_airing_schedule" s
         WHERE s."airingAt" >= to_timestamp($3)
           AND s."airingAt" <= to_timestamp($4)
         GROUP BY s."animeId"
       ),
       recurrence_stats AS (
         SELECT
           r."animeId",
           BOOL_OR(r."dayOfWeek" = $5) AS "hasTodayWeeklyRecurrence",
           true AS "hasActiveWeeklyRecurrence"
         FROM "catalog_weekly_recurrence" r
         WHERE r."active" = true
           AND r."timezone" = $6
         GROUP BY r."animeId"
       )
       SELECT
         COALESCE(airing_stats."animeId", recurrence_stats."animeId") AS "animeId",
         COALESCE(airing_stats."hasTodayAiringSchedule", false) AS "hasTodayAiringSchedule",
         COALESCE(airing_stats."hasWeekAiringSchedule", false) AS "hasWeekAiringSchedule",
         COALESCE(recurrence_stats."hasTodayWeeklyRecurrence", false) AS "hasTodayWeeklyRecurrence",
         COALESCE(recurrence_stats."hasActiveWeeklyRecurrence", false) AS "hasActiveWeeklyRecurrence",
         airing_stats."todayAiringAtEpoch"
       FROM airing_stats
       FULL OUTER JOIN recurrence_stats
         ON recurrence_stats."animeId" = airing_stats."animeId";`,
      [
        todayRange.startTimestamp,
        todayRange.endTimestamp,
        weekStartSec,
        weekEndSec,
        todayWeekday,
        CALENDAR_TIMEZONE,
      ],
    );

    return { ok: true, entries: Array.isArray(rows) ? rows : [] };
  } catch (err) {
    console.warn(
      "[home-trending] Falha segura ao consultar sinais de calendário no Neon:",
      err instanceof Error ? err.message : err,
    );
    return { ok: false, entries: [] };
  }
}

export async function resolveHomeCalendarSignalsWithCache(
  nowMs = Date.now(),
  options?: {
    redisOverride?: RedisEvalClient | null;
    neonSqlOverride?: Sql;
    queryCalendarSignalsOverride?: () => Promise<HomeCalendarSignalEntry[]>;
    allowNeonFallback?: boolean;
  },
): Promise<ResolvedHomeCalendarSignals> {
  const dayKey = getTodayRangeSaoPaulo(new Date(nowMs)).todayKey;
  const nowRealMs = Date.now();
  const hasCustomOverride = Boolean(options?.queryCalendarSignalsOverride || options?.neonSqlOverride);

  if (
    !hasCustomOverride &&
    ramCalendarSignals &&
    ramCalendarSignals.dayKey === dayKey &&
    nowRealMs - ramCalendarSignals.timestamp < CALENDAR_SIGNALS_RAM_TTL_MS
  ) {
    return {
      ok: true,
      dayKey,
      entries: ramCalendarSignals.entries,
      byAnimeId: ramCalendarSignals.byAnimeId,
    };
  }

  const existingCalendarFlight = hasCustomOverride
    ? undefined
    : calendarSignalsInFlight.get("calendar");
  if (existingCalendarFlight) {
    const inflightRes = await existingCalendarFlight;
    if (inflightRes.dayKey === dayKey) {
      return inflightRes;
    }
  }

  const requestCalEpoch = calendarSignalsEpoch;

  const runner = (async (): Promise<ResolvedHomeCalendarSignals> => {
    const redisRead = await getRedisHomeCalendarSignalsWithFence(
      dayKey,
      options?.redisOverride,
    );
    if (redisRead.status === "hit" && redisRead.payload) {
      const byAnimeId = buildCalendarByAnimeIdMap(redisRead.payload.entries);
      const entries = Array.from(byAnimeId.values());
      if (!hasCustomOverride && requestCalEpoch === calendarSignalsEpoch) {
        ramCalendarSignals = {
          dayKey,
          entries,
          byAnimeId,
          timestamp: Date.now(),
        };
      }
      return { ok: true, dayKey, entries, byAnimeId };
    }

    if (
      options?.allowNeonFallback === false &&
      !options?.queryCalendarSignalsOverride &&
      !options?.neonSqlOverride
    ) {
      return { ok: true, dayKey, entries: [], byAnimeId: new Map() };
    }

    let rawResult: { ok: boolean; entries: HomeCalendarSignalEntry[] };
    if (options?.queryCalendarSignalsOverride) {
      try {
        const overridden = await options.queryCalendarSignalsOverride();
        rawResult = { ok: true, entries: Array.isArray(overridden) ? overridden : [] };
      } catch (err) {
        console.warn(
          "[home-trending] Falha segura no provedor de sinais de calendário:",
          err instanceof Error ? err.message : err,
        );
        rawResult = { ok: false, entries: [] };
      }
    } else {
      rawResult = await queryCalendarSignalsFromNeonWithStatus(
        nowMs,
        options?.neonSqlOverride,
      );
    }

    if (!rawResult.ok) {
      // Nunca grava falha de calendário em cache RAM/Redis
      return {
        ok: false,
        dayKey,
        entries: [],
        byAnimeId: new Map(),
      };
    }

    const byAnimeId = buildCalendarByAnimeIdMap(rawResult.entries);
    const entries = Array.from(byAnimeId.values());

    if (requestCalEpoch === calendarSignalsEpoch) {
      if (!hasCustomOverride) {
        ramCalendarSignals = {
          dayKey,
          entries,
          byAnimeId,
          timestamp: Date.now(),
        };
      }
      const activeFence =
        redisRead.status === "miss"
          ? redisRead.fence
          : redisRead.status === "failed"
            ? null
            : redisRead.fence ?? undefined;
      if (activeFence !== null && activeFence !== undefined) {
        const payload: HomeCalendarSignalsPayload = {
          v: 1,
          env: resolveTrendingEnvironmentName(),
          dayKey,
          generatedAt: nowMs,
          entries,
        };
        scheduleRedisBackgroundWrite(
          setRedisHomeCalendarSignals(payload, activeFence, options?.redisOverride),
          "setRedisHomeCalendarSignals",
        );
      }
    }

    return { ok: true, dayKey, entries, byAnimeId };
  })();

  if (hasCustomOverride) {
    return runner;
  }

  calendarSignalsInFlight.set("calendar", runner);
  try {
    return await runner;
  } finally {
    if (calendarSignalsInFlight.get("calendar") === runner) {
      calendarSignalsInFlight.delete("calendar");
    }
  }
}

async function queryTrendingCatalogCandidatesForTurso(params: {
  nowMs: number;
  calendarRes: ResolvedHomeCalendarSignals;
  audienceSignals: readonly TrendingUserAnimeSignalRow[];
  redisOverride?: RedisEvalClient | null;
  tursoOptions?: TursoCatalogReadOptions;
}): Promise<TrendingCatalogAnimeCandidateRow[]> {
  const { nowMs, calendarRes, audienceSignals, redisOverride, tursoOptions } = params;
  const dayKey = getTodayRangeSaoPaulo(new Date(nowMs)).todayKey;
  const currentSeason = currentAnimeSeason(new Date(nowMs));

  const targetIdSet = new Set<string>();
  for (const entry of calendarRes.entries) {
    if (entry.animeId) targetIdSet.add(entry.animeId);
  }
  for (const sig of audienceSignals) {
    const aid = typeof sig.animeId === "string" ? sig.animeId.trim() : "";
    if (aid) targetIdSet.add(aid);
  }

  let baseRows: PublicTrendingCatalogCandidateCacheRow[] | null;
  const candRead = await getRedisHomeTrendingCatalogCandidatesWithFence(
    dayKey,
    redisOverride,
    "turso",
  );
  if (candRead.status === "hit" && candRead.payload) {
    baseRows = candRead.payload.rows;
  } else {
    baseRows = await getTursoHomeTrendingCatalogCandidates(
      {
        currentSeason: currentSeason.season,
        currentYear: currentSeason.year,
        nowMs,
        onlyBasePool: true,
      },
      tursoOptions,
    );
    const candFence =
      candRead.status === "miss"
        ? candRead.fence
        : candRead.status === "failed"
          ? null
          : candRead.fence ?? undefined;
    if (candFence !== null && candFence !== undefined) {
      const cachePayload: HomeTrendingCatalogCandidatesPayload = {
        v: 1,
        env: resolveTrendingEnvironmentName(),
        source: "turso",
        dayKey,
        generatedAt: nowMs,
        rows: baseRows,
      };
      scheduleRedisBackgroundWrite(
        setRedisHomeTrendingCatalogCandidates(
          cachePayload,
          candFence,
          redisOverride,
          "turso",
        ),
        "setRedisHomeTrendingCatalogCandidates:turso",
      );
    }
  }

  const coveredKeys = new Set<string>();
  const mergedById = new Map<string, PublicTrendingCatalogCandidateCacheRow>();
  for (const row of baseRows) {
    mergedById.set(row.id, row);
    for (const k of buildRowAliasKeys(row)) {
      coveredKeys.add(k);
    }
  }

  const missingIds = Array.from(targetIdSet).filter((id) => !coveredKeys.has(id));
  if (missingIds.length > 0) {
    const extraRows = await getTursoHomeTrendingCatalogCandidatesByIds(
      missingIds,
      tursoOptions,
    );
    for (const row of extraRows) {
      if (!mergedById.has(row.id)) {
        mergedById.set(row.id, row);
      }
    }
  }

  return Array.from(mergedById.values()).map((row) => {
    const cal = mergeMatchedCalendarSignalsForRow(row, calendarRes.byAnimeId);
    return {
      ...row,
      hasTodayAiringSchedule: cal?.hasTodayAiringSchedule ?? false,
      hasWeekAiringSchedule: cal?.hasWeekAiringSchedule ?? false,
      hasTodayWeeklyRecurrence: cal?.hasTodayWeeklyRecurrence ?? false,
      hasActiveWeeklyRecurrence: cal?.hasActiveWeeklyRecurrence ?? false,
    };
  });
}

export interface HomeTrendingDeps {
  getRedisTrending: () => Promise<RedisHomeTrendingReadResult>;
  setRedisTrending: (
    payload: HomeTrendingPayload,
    fence?: string | null,
  ) => Promise<RedisScopedWriteStatus>;
  scheduleWrite: (promise: Promise<unknown>, operation?: string) => void;
  queryCatalog: () => Promise<TrendingCatalogAnimeCandidateRow[]>;
  queryBadges: () => Promise<AnimeRecentBadgesLookup>;
  queryAudienceSignals: () => Promise<TrendingUserAnimeSignalRow[]>;
}

const defaultHomeTrendingDeps: HomeTrendingDeps = {
  getRedisTrending: () => getRedisHomeTrendingWithFence(),
  setRedisTrending: (payload, fence) => setRedisHomeTrending(payload, fence),
  scheduleWrite: scheduleRedisBackgroundWrite,
  queryCatalog: queryTrendingCatalogCandidatesFromNeon,
  queryBadges: async () => ({
    byId: new Map(),
    byAnilistId: new Map(),
    byMalId: new Map(),
    byKitsuId: new Map(),
  }),
  queryAudienceSignals: queryTrendingAudienceSignalsFromNeon,
};

export interface GetHomeTrendingOptions {
  redisOverride?: RedisEvalClient | null;
  sourceOverride?: CatalogReadSource;
  tursoOptions?: TursoCatalogReadOptions;
  neonSqlOverride?: Sql;
  commentsSqlOverride?: Sql;
  queryAudienceSignalsOverride?: () => Promise<TrendingUserAnimeSignalRow[]>;
  queryCalendarSignalsOverride?: () => Promise<HomeCalendarSignalEntry[]>;
}

export interface HomeTrendingResult {
  ok: boolean;
  items: SlimAnime[];
}

async function resolveSafeTrendingVisibilityContext(
  redisOverride?: RedisEvalClient | null,
  activeSource: CatalogReadSource = "neon",
  tursoOptions?: TursoCatalogReadOptions,
): Promise<VisibilityIndexContext> {
  try {
    if (activeSource === "turso" && tursoOptions?.visCtx) {
      return tursoOptions.visCtx;
    }
    return await getServerPublicVisibilityContext(undefined, {
      redisOverride,
      sourceOverride: activeSource,
      allowNeonFallback: activeSource !== "turso",
    });
  } catch (err) {
    if (activeSource === "turso") {
      throw err;
    }
    return EMPTY_PUBLIC_VISIBILITY_CONTEXT;
  }
}

export async function getHomeTrendingPayloadWithDeps(
  deps: HomeTrendingDeps = defaultHomeTrendingDeps,
  nowMs = Date.now(),
  options?: GetHomeTrendingOptions,
): Promise<HomeTrendingPayload | null> {
  const currentDayKey = getTodayRangeSaoPaulo(new Date(nowMs)).todayKey;
  const currentEnv = resolveTrendingEnvironmentName();
  const currentVisEpoch = getSharedPublicVisibilityEpoch();
  const activeSource = resolveTrendingActiveSource(options?.sourceOverride);
  const isDefaultRuntimeDeps =
    deps === defaultHomeTrendingDeps ||
    (deps.queryCatalog === defaultHomeTrendingDeps.queryCatalog &&
      deps.queryAudienceSignals === defaultHomeTrendingDeps.queryAudienceSignals);

  const ramEntry = ramTrendingPayloadBySource.get(activeSource);
  if (
    ramEntry &&
    ramEntry.visEpoch === currentVisEpoch &&
    nowMs - ramEntry.timestamp < TRENDING_RAM_CACHE_TTL_MS &&
    ramEntry.payload.v === HOME_TRENDING_PAYLOAD_VERSION &&
    ramEntry.payload.env === currentEnv &&
    (ramEntry.payload.source === undefined || ramEntry.payload.source === activeSource) &&
    getTodayRangeSaoPaulo(new Date(ramEntry.payload.generatedAt)).todayKey ===
      currentDayKey
  ) {
    emitCacheDiagnostic({
      domain: "home_trending",
      event: "l1_hit",
      count: ramEntry.payload.items.length,
    });
    return ramEntry.payload;
  }

  const existingInFlight = trendingInFlightBySource.get(activeSource);
  if (existingInFlight) {
    return existingInFlight;
  }

  const requestEpoch = trendingEpoch;
  const visEpochBeforeRead = currentVisEpoch;
  let flightRef: Promise<HomeTrendingPayload | null> | null = null;

  const readRedisTrendingFn =
    deps === defaultHomeTrendingDeps
      ? () => getRedisHomeTrendingWithFence(options?.redisOverride, activeSource)
      : deps.getRedisTrending;
  const setRedisTrendingFn =
    deps === defaultHomeTrendingDeps
      ? (payload: HomeTrendingPayload, fence?: string | null) =>
          setRedisHomeTrending(payload, fence, options?.redisOverride, activeSource)
      : deps.setRedisTrending;

  const currentFlight = (async (): Promise<HomeTrendingPayload | null> => {
    const startMs = performance.now();
    try {
      const visCtx = await resolveSafeTrendingVisibilityContext(
        options?.redisOverride,
        activeSource,
        options?.tursoOptions,
      );
      const redisRead = await readRedisTrendingFn();
      if (
        redisRead.status === "hit" &&
        redisRead.payload &&
        redisRead.payload.v === HOME_TRENDING_PAYLOAD_VERSION &&
        redisRead.payload.env === currentEnv &&
        (redisRead.payload.source === undefined ||
          redisRead.payload.source === activeSource) &&
        redisRead.payload.items.length > 0 &&
        getTodayRangeSaoPaulo(new Date(redisRead.payload.generatedAt)).todayKey ===
          currentDayKey
      ) {
        const filteredRedisPayload: HomeTrendingPayload = {
          ...redisRead.payload,
          items: filterPublicAnimes(redisRead.payload.items, visCtx),
        };
        if (
          requestEpoch === trendingEpoch &&
          visEpochBeforeRead === getSharedPublicVisibilityEpoch()
        ) {
          staleTrendingPayloadBySource.set(activeSource, filteredRedisPayload);
          ramTrendingPayloadBySource.set(activeSource, {
            payload: filteredRedisPayload,
            timestamp: Date.now(),
            visEpoch: visEpochBeforeRead,
          });
        }
        emitCacheDiagnostic({
          domain: "home_trending",
          event: "l2_hit",
          count: filteredRedisPayload.items.length,
          durationMs: performance.now() - startMs,
        });
        return filteredRedisPayload;
      }

      emitCacheDiagnostic({
        domain: "home_trending",
        event: "miss",
        status: resolveRedisReadDiagnosticStatus(redisRead),
      });

      const activeFence =
        redisRead.status === "miss"
          ? redisRead.fence
          : redisRead.status === "failed"
            ? null
            : redisRead.fence ?? undefined;

      const dbStart = performance.now();
      let catalogRows: TrendingCatalogAnimeCandidateRow[];
      let badgesLookup: AnimeRecentBadgesLookup;
      let audienceSignals: TrendingUserAnimeSignalRow[];
      let hasDegradedNeonSignals = false;
      let usedTursoSchemaFallback = false;

      try {
        if (isDefaultRuntimeDeps && activeSource === "turso") {
          const commentRes = await getTrendingCommentSignalsFromCache({
            redisOverride: options?.redisOverride,
          });
          const [calendarRes, audienceRes, badgesRes] = await Promise.all([
            resolveHomeCalendarSignalsWithCache(nowMs, {
              redisOverride: options?.redisOverride,
              neonSqlOverride: options?.neonSqlOverride,
              queryCalendarSignalsOverride: options?.queryCalendarSignalsOverride,
              allowNeonFallback: false,
            }),
            getTrendingAudienceSignalsWithCache({
              redisOverride: options?.redisOverride,
              neonSqlOverride: options?.neonSqlOverride,
              commentsSqlOverride: options?.commentsSqlOverride,
              queryAudienceSignalsOverride: options?.queryAudienceSignalsOverride,
              allowNeonFallback: false,
              nowMs,
              commentSignalsOverride: commentRes,
            }),
            deps.queryBadges().catch(() => ({
              byId: new Map(),
              byAnilistId: new Map(),
              byMalId: new Map(),
              byKitsuId: new Map(),
            })),
          ]);

          if (!calendarRes.ok || !audienceRes.ok) {
            hasDegradedNeonSignals = true;
          }

          audienceSignals = audienceRes.signals;
          badgesLookup = badgesRes;

          try {
            catalogRows = await queryTrendingCatalogCandidatesForTurso({
              nowMs,
              calendarRes,
              audienceSignals,
              redisOverride: options?.redisOverride,
              tursoOptions: options?.tursoOptions,
            });
          } catch (tursoErr) {
            if (!isTursoSchemaNotReadyError(tursoErr)) {
              throw tursoErr;
            }
            usedTursoSchemaFallback = true;
            logTursoSchemaFallbackWarning("home_trending", tursoErr);
            throw tursoErr;
            catalogRows =
              deps.queryCatalog === defaultHomeTrendingDeps.queryCatalog
                ? await queryTrendingCatalogCandidatesFromNeon(
                    options?.neonSqlOverride,
                    {
                      redisOverride: options?.redisOverride,
                      recentCommentAnimeIds: commentRes.recentAnimeIds,
                    },
                  )
                : await deps.queryCatalog();
          }
        } else if (isDefaultRuntimeDeps) {
          const commentRes = await getTrendingCommentSignalsFromCache({
            redisOverride: options?.redisOverride,
          });
          const [catRows, badgesRes, audienceRes] = await Promise.all([
            deps.queryCatalog === defaultHomeTrendingDeps.queryCatalog
              ? queryTrendingCatalogCandidatesFromNeon(
                  options?.neonSqlOverride,
                  {
                    redisOverride: options?.redisOverride,
                    recentCommentAnimeIds: commentRes.recentAnimeIds,
                  },
                )
              : deps.queryCatalog(),
            deps.queryBadges().catch(() => ({
              byId: new Map(),
              byAnilistId: new Map(),
              byMalId: new Map(),
              byKitsuId: new Map(),
            })),
            getTrendingAudienceSignalsWithCache({
              redisOverride: options?.redisOverride,
              neonSqlOverride: options?.neonSqlOverride,
              commentsSqlOverride: options?.commentsSqlOverride,
              queryAudienceSignalsOverride: options?.queryAudienceSignalsOverride,
              nowMs,
              commentSignalsOverride: commentRes,
            }),
          ]);
          if (!audienceRes.ok) {
            hasDegradedNeonSignals = true;
          }
          catalogRows = catRows;
          badgesLookup = badgesRes;
          audienceSignals = audienceRes.signals;
        } else {
          const [catRows, badgesRes, audRows] = await Promise.all([
            deps.queryCatalog(),
            deps.queryBadges().catch(() => ({
              byId: new Map(),
              byAnilistId: new Map(),
              byMalId: new Map(),
              byKitsuId: new Map(),
            })),
            deps
              .queryAudienceSignals()
              .catch(() => [] as TrendingUserAnimeSignalRow[]),
          ]);
          catalogRows = catRows;
          badgesLookup = badgesRes;
          audienceSignals = audRows;
        }

        emitCacheDiagnostic({
          domain: "home_trending",
          event:
            activeSource === "turso" && !usedTursoSchemaFallback
              ? "turso_query"
              : "neon_query",
          count: catalogRows.length,
          durationMs: performance.now() - dbStart,
        });
      } catch (dbErr) {
        emitCacheDiagnostic({
          domain: "home_trending",
          event: activeSource === "turso" ? "turso_query_error" : "neon_query_error",
          durationMs: performance.now() - dbStart,
          error: dbErr instanceof Error ? dbErr.message : String(dbErr),
        });
        throw dbErr;
      }

      const scored = scoreAndRankHomeTrending(
        catalogRows,
        badgesLookup,
        audienceSignals,
        nowMs,
        visCtx,
      );

      if (scored.length === 0) {
        const emptyPayload: HomeTrendingPayload = {
          v: HOME_TRENDING_PAYLOAD_VERSION,
          env: currentEnv,
          source: activeSource,
          generatedAt: nowMs,
          items: [],
        };
        if (
          !hasDegradedNeonSignals &&
          !usedTursoSchemaFallback &&
          requestEpoch === trendingEpoch &&
          visEpochBeforeRead === getSharedPublicVisibilityEpoch()
        ) {
          ramTrendingPayloadBySource.set(activeSource, {
            payload: emptyPayload,
            timestamp: Date.now(),
            visEpoch: visEpochBeforeRead,
          });
        }
        return emptyPayload;
      }

      const payload = buildHomeTrendingPayload(
        scored,
        nowMs,
        MAX_HOME_TRENDING_CACHE_ITEMS,
        activeSource,
      );

      if (
        !hasDegradedNeonSignals &&
        !usedTursoSchemaFallback &&
        requestEpoch === trendingEpoch &&
        visEpochBeforeRead === getSharedPublicVisibilityEpoch()
      ) {
        staleTrendingPayloadBySource.set(activeSource, payload);
        ramTrendingPayloadBySource.set(activeSource, {
          payload,
          timestamp: Date.now(),
          visEpoch: visEpochBeforeRead,
        });
        if (payload.items.length > 0) {
          deps.scheduleWrite(
            setRedisTrendingFn(payload, activeFence),
            "setRedisHomeTrending",
          );
        }
        emitCacheDiagnostic({
          domain: "home_trending",
          event: "rebuild",
          count: payload.items.length,
          durationMs: performance.now() - startMs,
        });
      }

      return payload;
    } catch (err) {
      console.warn(
        `[home-trending] Falha segura ao montar ranking Em Alta (${activeSource}):`,
        err instanceof Error ? err.message : err,
      );
      const stale = staleTrendingPayloadBySource.get(activeSource);
      if (
        !stale ||
        getTodayRangeSaoPaulo(new Date(stale.generatedAt)).todayKey !== currentDayKey
      ) {
        return null;
      }
      try {
        const visCtx = await resolveSafeTrendingVisibilityContext(
          options?.redisOverride,
          activeSource,
          options?.tursoOptions,
        );
        return {
          ...stale,
          items: filterPublicAnimes(stale.items, visCtx),
        };
      } catch {
        return null;
      }
    } finally {
      if (trendingInFlightBySource.get(activeSource) === flightRef) {
        trendingInFlightBySource.delete(activeSource);
      }
    }
  })();

  flightRef = currentFlight;
  trendingInFlightBySource.set(activeSource, currentFlight);
  return currentFlight;
}

export async function getHomeTrendingItemsWithDeps(
  deps: HomeTrendingDeps = defaultHomeTrendingDeps,
  nowMs = Date.now(),
  maxItems = MAX_HOME_TRENDING_ITEMS,
  options?: GetHomeTrendingOptions,
): Promise<SlimAnime[]> {
  const activeSource = resolveTrendingActiveSource(options?.sourceOverride);
  const effectiveDeps: HomeTrendingDeps =
    deps === defaultHomeTrendingDeps &&
    (options?.redisOverride !== undefined || options?.sourceOverride !== undefined)
      ? {
          ...defaultHomeTrendingDeps,
          getRedisTrending: () =>
            getRedisHomeTrendingWithFence(options?.redisOverride, activeSource),
          setRedisTrending: (payload, fence) =>
            setRedisHomeTrending(payload, fence, options?.redisOverride, activeSource),
        }
      : deps;
  const payload = await getHomeTrendingPayloadWithDeps(effectiveDeps, nowMs, options);
  if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) {
    return [];
  }
  const safeLimit = Math.max(1, Math.min(maxItems, MAX_HOME_TRENDING_ITEMS));
  return payload.items.slice(0, safeLimit);
}

export async function getHomeTrendingResult(
  nowMs = Date.now(),
  maxItems = MAX_HOME_TRENDING_ITEMS,
  options?: GetHomeTrendingOptions,
): Promise<HomeTrendingResult> {
  const activeSource = resolveTrendingActiveSource(options?.sourceOverride);
  const effectiveDeps: HomeTrendingDeps =
    options?.redisOverride !== undefined || options?.sourceOverride !== undefined
      ? {
          ...defaultHomeTrendingDeps,
          getRedisTrending: () =>
            getRedisHomeTrendingWithFence(options?.redisOverride, activeSource),
          setRedisTrending: (payload, fence) =>
            setRedisHomeTrending(payload, fence, options?.redisOverride, activeSource),
        }
      : defaultHomeTrendingDeps;
  const payload = await getHomeTrendingPayloadWithDeps(effectiveDeps, nowMs, options);
  if (!payload || !Array.isArray(payload.items)) {
    return { ok: false, items: [] };
  }
  const safeLimit = Math.max(1, Math.min(maxItems, MAX_HOME_TRENDING_ITEMS));
  return {
    ok: true,
    items: payload.items.slice(0, safeLimit),
  };
}

export async function getHomeTrendingItems(
  nowMs = Date.now(),
  options?: GetHomeTrendingOptions,
): Promise<SlimAnime[]> {
  return getHomeTrendingItemsWithDeps(
    defaultHomeTrendingDeps,
    nowMs,
    MAX_HOME_TRENDING_ITEMS,
    options,
  );
}

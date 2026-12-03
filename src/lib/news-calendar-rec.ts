import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";

import { CALENDAR_TIMEZONE, getDayKeySaoPaulo } from "@/lib/calendar-timezone";
import {
  runCoordinatedConventionalCache,
  type ConventionalL1CacheRecord,
  type ConventionalL1Store,
  type CoordinatedConventionalCacheResult,
} from "@/lib/conventional-cache";
import {
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import {
  buildConventionalLockRedisKey,
  buildNewsCalendarRedisKey,
  buildRecommendationsRedisKey,
  getConventionalLockTtlSec,
  getNewsCalendarL1TtlMs,
  getNewsCalendarRedisTtlSec,
  getRecommendationsL1TtlMs,
  getRecommendationsRedisTtlSec,
  hashConventionalScope,
  NEWS_CALENDAR_GEN_KEY,
  RECOMMENDATIONS_GEN_KEY,
  type ConventionalRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";

const ANILIST = "https://graphql.anilist.co";

export type AnimeCalendarItem = {
  id: number;
  episode: number;
  airingAt: number;
  title: string;
  image: string;
  coverImage: string;
};

export type AnimeRecommendationItem = {
  id: number;
  title: string;
  image: string;
};

export type CrunchyrollRelease = {
  slug: string;
  airingAt: number;
  episode?: number;
};

export type AniListCalendarScheduleRaw = {
  airingAt?: number | null;
  episode?: number | null;
  media?: {
    id?: number | null;
    isAdult?: boolean | null;
    countryOfOrigin?: string | null;
    title?: {
      english?: string | null;
      romaji?: string | null;
    } | null;
    bannerImage?: string | null;
    coverImage?: {
      extraLarge?: string | null;
      large?: string | null;
    } | null;
  } | null;
};

export type AniListRecommendationNodeRaw = {
  rating?: number | null;
  mediaRecommendation?: {
    id?: number | null;
    isAdult?: boolean | null;
    countryOfOrigin?: string | null;
    title?: {
      english?: string | null;
      romaji?: string | null;
    } | null;
    coverImage?: {
      extraLarge?: string | null;
      large?: string | null;
    } | null;
  } | null;
};

const CALENDAR_L1_STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RECOMMENDATIONS_L1_STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const newsCalendarL1Map = new Map<
  string,
  ConventionalL1CacheRecord<AnimeCalendarItem[]>
>();
const newsCalendarInFlight = new Map<
  string,
  Promise<CoordinatedConventionalCacheResult<AnimeCalendarItem[]>>
>();

const recommendationsL1Map = new Map<
  string,
  ConventionalL1CacheRecord<AnimeRecommendationItem[]>
>();
const recommendationsInFlight = new Map<
  string,
  Promise<CoordinatedConventionalCacheResult<AnimeRecommendationItem[]>>
>();

let localCalendarVisibilityEpoch = 0;
let localRecommendationsVisibilityEpoch = 0;
let getServerWidgetVisibilityEpochFn: (() => number) | null = null;

function createCalendarL1Store(): ConventionalL1Store<AnimeCalendarItem[]> {
  return {
    get: (key) => newsCalendarL1Map.get(key),
    set: (key, entry) => {
      newsCalendarL1Map.set(key, entry);
    },
    delete: (key) => {
      newsCalendarL1Map.delete(key);
    },
  };
}

function createRecommendationsL1Store(): ConventionalL1Store<
  AnimeRecommendationItem[]
> {
  return {
    get: (key) => recommendationsL1Map.get(key),
    set: (key, entry) => {
      recommendationsL1Map.set(key, entry);
    },
    delete: (key) => {
      recommendationsL1Map.delete(key);
    },
  };
}

export function invalidateNewsCalendarLocalCache(): void {
  localCalendarVisibilityEpoch += 1;
  newsCalendarL1Map.clear();
  newsCalendarInFlight.clear();
}

export function invalidateRecommendationsLocalCache(): void {
  localRecommendationsVisibilityEpoch += 1;
  recommendationsL1Map.clear();
  recommendationsInFlight.clear();
}

export function resetNewsCalendarCacheForTests(): void {
  invalidateNewsCalendarLocalCache();
}

export function resetRecommendationsCacheForTests(): void {
  invalidateRecommendationsLocalCache();
}

function normalizeCalendarTitle(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/season\s*\d+/g, "")
    .replace(/\bpart\s*\d+\b/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function slugToCalendarTitle(slug: string) {
  return normalizeCalendarTitle(slug.replace(/-/g, " "));
}

export function findCrunchyrollRelease(
  title: string,
  episode: number,
  releases: CrunchyrollRelease[],
): CrunchyrollRelease | undefined {
  const target = normalizeCalendarTitle(title);
  if (!target) return undefined;

  const candidates = releases.filter((release) => {
    if (release.episode && release.episode !== episode) return false;

    const slug = slugToCalendarTitle(release.slug);
    return (
      slug === target || slug.includes(target) || target.includes(slug)
    );
  });

  return candidates[0];
}

export async function scrapeCrunchyrollCalendar(
  filter = "premium",
): Promise<CrunchyrollRelease[]> {
  try {
    const cleanFilter = encodeURIComponent(filter || "premium");
    const response = await fetch(
      `https://www.crunchyroll.com/simulcastcalendar?filter=${cleanFilter}`,
      {
        cache: "no-store",
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "User-Agent": "Hikari/1.0 (anime calendar)",
        },
        signal: AbortSignal.timeout(12000),
      },
    );

    if (!response.ok) return [];

    const html = await response.text();
    const slugMatches = Array.from(
      html.matchAll(/data-slug=["']([^"']+)["']/gi),
    );

    const releases: CrunchyrollRelease[] = [];

    for (let index = 0; index < slugMatches.length; index += 1) {
      const match = slugMatches[index];
      const slug = match[1]?.trim();
      const start = match.index ?? -1;

      if (!slug || start < 0 || slug === "showSlug") continue;

      const nextStart = slugMatches[index + 1]?.index ?? html.length;
      const block = html.slice(start, nextStart);

      const datetime = block.match(
        /<time[^>]+datetime=["']([^"']+)["'][^>]*>/i,
      )?.[1];

      if (!datetime) continue;

      const timestamp = Date.parse(datetime);
      if (Number.isNaN(timestamp)) continue;

      const episodeMatch = block.match(
        /\b(?:Episode|Episódio)\s+(\d+(?:\.\d+)?)\b/i,
      );

      releases.push({
        slug,
        airingAt: Math.floor(timestamp / 1000),
        episode: episodeMatch?.[1] ? Number(episodeMatch[1]) : undefined,
      });
    }

    const unique = new Map<string, CrunchyrollRelease>();

    for (const release of releases) {
      const key = `${release.slug}:${release.episode ?? ""}:${release.airingAt}`;
      if (!unique.has(key)) unique.set(key, release);
    }

    return Array.from(unique.values());
  } catch {
    return [];
  }
}

async function fetchAnilistAiringSchedules(
  airingAtGreater: number,
  airingAtLesser: number,
): Promise<AniListCalendarScheduleRaw[]> {
  const query = `
    query ($airingAtGreater: Int, $airingAtLesser: Int) {
      Page(perPage: 20) {
        airingSchedules(
          airingAt_greater: $airingAtGreater
          airingAt_lesser: $airingAtLesser
          sort: TIME
        ) {
          airingAt
          episode
          media {
            id
            isAdult
            countryOfOrigin
            title {
              english
              romaji
            }
            bannerImage
            coverImage {
              extraLarge
              large
            }
          }
        }
      }
    }
  `;

  const response = await fetch(ANILIST, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query,
      variables: {
        airingAtGreater,
        airingAtLesser,
      },
    }),
    signal: AbortSignal.timeout(12000),
  });

  if (!response.ok) {
    throw new Error(`AniList calendar indisponível (${response.status})`);
  }

  const data = (await response.json()) as {
    data?: {
      Page?: {
        airingSchedules?: AniListCalendarScheduleRaw[];
      };
    };
  };
  const schedules = data?.data?.Page?.airingSchedules;

  if (!Array.isArray(schedules)) {
    throw new Error("AniList calendar retornou formato inválido.");
  }

  return schedules;
}

export function isValidAnimeCalendarList(
  value: unknown,
): value is AnimeCalendarItem[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as AnimeCalendarItem).id === "number" &&
        Number.isFinite((item as AnimeCalendarItem).id) &&
        (item as AnimeCalendarItem).id > 0 &&
        typeof (item as AnimeCalendarItem).episode === "number" &&
        (item as AnimeCalendarItem).episode > 0 &&
        typeof (item as AnimeCalendarItem).airingAt === "number" &&
        (item as AnimeCalendarItem).airingAt > 0 &&
        typeof (item as AnimeCalendarItem).title === "string" &&
        (item as AnimeCalendarItem).title.length > 0 &&
        typeof (item as AnimeCalendarItem).image === "string" &&
        (item as AnimeCalendarItem).image.length > 0,
    )
  );
}

export function filterCalendarItemsByVisibility(
  items: AnimeCalendarItem[],
  ctx: VisibilityIndexContext = EMPTY_PUBLIC_VISIBILITY_CONTEXT,
): AnimeCalendarItem[] {
  return items.filter(
    (item) =>
      item &&
      item.id > 0 &&
      Boolean(item.image) &&
      !isPubliclyBlockedId(item.id, ctx) &&
      !isPubliclyBlockedAnime(
        {
          id: String(item.id),
          animeId: String(item.id),
          anilistId: item.id,
        },
        ctx,
      ),
  );
}

export type AnimeCalendarParams = {
  days?: number;
  limit?: number;
  filter?: string;
  timezone?: string;
  dayKey?: string;
};

export type AnimeCalendarDeps = {
  redis?: RedisEvalClient | null;
  cooldownState?: ConventionalRedisCooldownState;
  l1Store?: ConventionalL1Store<AnimeCalendarItem[]>;
  inFlightMap?: Map<
    string,
    Promise<CoordinatedConventionalCacheResult<AnimeCalendarItem[]>>
  >;
  fetchSchedulesFn?: (
    airingAtGreater: number,
    airingAtLesser: number,
  ) => Promise<AniListCalendarScheduleRaw[]>;
  fetchCrunchyrollFn?: (filter: string) => Promise<CrunchyrollRelease[]>;
  visibilityContext?: VisibilityIndexContext;
  getVisibilityContext?: () => Promise<VisibilityIndexContext>;
  getVisibilityEpoch?: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  lockPollAttempts?: number;
  lockPollIntervalMs?: number;
  rethrowOnError?: boolean;
};

const loadPublicVisibilityServer = createServerOnlyFn(() =>
  import("@/lib/public-visibility-server"),
);

async function resolveWidgetVisibility(
  localEpochGetter: () => number,
  deps?: {
    visibilityContext?: VisibilityIndexContext;
    getVisibilityContext?: () => Promise<VisibilityIndexContext>;
    getVisibilityEpoch?: () => number;
  },
): Promise<{ ctx: VisibilityIndexContext; epoch: number }> {
  const liveEpoch = () =>
    deps?.getVisibilityEpoch
      ? deps.getVisibilityEpoch()
      : localEpochGetter() +
        (getServerWidgetVisibilityEpochFn
          ? getServerWidgetVisibilityEpochFn()
          : 0);

  if (deps?.visibilityContext) {
    return {
      ctx: deps.visibilityContext,
      epoch: liveEpoch(),
    };
  }
  if (deps?.getVisibilityContext) {
    const ctx = await deps.getVisibilityContext();
    return {
      ctx,
      epoch: liveEpoch(),
    };
  }
  if (typeof window === "undefined") {
    try {
      const mod = await loadPublicVisibilityServer();
      getServerWidgetVisibilityEpochFn = mod.getPublicVisibilityEpoch;
      const ctx = await mod.getServerPublicVisibilityContext();
      return {
        ctx,
        epoch: liveEpoch(),
      };
    } catch {
      return { ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT, epoch: liveEpoch() };
    }
  }
  return { ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT, epoch: liveEpoch() };
}

export function buildNewsCalendarScopeKey(params?: AnimeCalendarParams, nowMs = Date.now()): {
  scopeKey: string;
  days: number;
  limit: number;
  filter: string;
  timezone: string;
  dayKey: string;
} {
  const days = Math.min(14, Math.max(1, Math.floor(params?.days ?? 7)));
  const limit = Math.min(24, Math.max(1, Math.floor(params?.limit ?? 12)));
  const filter = (params?.filter?.trim() || "premium")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "");
  const timezone = params?.timezone?.trim() || CALENDAR_TIMEZONE;
  const dayKey =
    params?.dayKey?.trim() || getDayKeySaoPaulo(new Date(nowMs));
  const tzSlug = timezone.replace(/[^a-zA-Z0-9_-]+/g, "_");
  const scopeKey = `${tzSlug}:${dayKey}:d${days}:l${limit}:${filter}`;
  return { scopeKey, days, limit, filter, timezone, dayKey };
}

export async function executeFetchAnimeCalendar(
  params?: AnimeCalendarParams,
  deps?: AnimeCalendarDeps,
): Promise<AnimeCalendarItem[]> {
  const nowFn = deps?.now ?? (() => Date.now());
  const { scopeKey, days, limit, filter } = buildNewsCalendarScopeKey(
    params,
    nowFn(),
  );

  const l1Key = `news-calendar:v1:${scopeKey}`;
  const redisKey = buildNewsCalendarRedisKey(scopeKey);
  const lockKey = buildConventionalLockRedisKey(
    `calendar:${hashConventionalScope(scopeKey)}`,
  );

  const fetchSchedulesFn =
    deps?.fetchSchedulesFn ?? fetchAnilistAiringSchedules;
  const fetchCrunchyrollFn =
    deps?.fetchCrunchyrollFn ?? scrapeCrunchyrollCalendar;

  let cachedVisCtx: VisibilityIndexContext | null = null;

  const ensureVisibility = async (): Promise<VisibilityIndexContext> => {
    if (!cachedVisCtx) {
      const resolved = await resolveWidgetVisibility(
        () => localCalendarVisibilityEpoch,
        deps,
      );
      cachedVisCtx = resolved.ctx;
    }
    return cachedVisCtx;
  };

  try {
    await ensureVisibility();

    const coordinated = await runCoordinatedConventionalCache<
      AnimeCalendarItem[]
    >({
      l1Key,
      redisKey,
      genKeys: NEWS_CALENDAR_GEN_KEY,
      lockKey,
      l1Store: deps?.l1Store ?? createCalendarL1Store(),
      inFlightMap: deps?.inFlightMap ?? newsCalendarInFlight,
      l1FreshTtlMs: getNewsCalendarL1TtlMs(),
      l1StaleMaxAgeMs: CALENDAR_L1_STALE_MAX_AGE_MS,
      redisTtlSec: getNewsCalendarRedisTtlSec(),
      lockTtlSec: getConventionalLockTtlSec(),
      validate: isValidAnimeCalendarList,
      getVisibilityEpoch: () =>
        deps?.getVisibilityEpoch
          ? deps.getVisibilityEpoch()
          : localCalendarVisibilityEpoch +
            (getServerWidgetVisibilityEpochFn
              ? getServerWidgetVisibilityEpochFn()
              : 0),
      redisOverride: deps?.redis,
      cooldownState: deps?.cooldownState,
      now: nowFn,
      sleep: deps?.sleep,
      lockPollAttempts: deps?.lockPollAttempts,
      lockPollIntervalMs: deps?.lockPollIntervalMs,
      build: async () => {
        const visCtx = await ensureVisibility();
        const nowSec = Math.floor(nowFn() / 1000);
        const horizonSec = nowSec + days * 24 * 60 * 60;

        const schedules = await fetchSchedulesFn(nowSec, horizonSec);
        const crunchyrollReleases = await fetchCrunchyrollFn(filter).catch(
          () => [],
        );

        const mapped = schedules
          .filter(
            (item) =>
              item?.media &&
              item.media.isAdult !== true &&
              (item.media.title?.english || item.media.title?.romaji) &&
              item?.airingAt &&
              item?.episode &&
              !(
                item.media.id && isPubliclyBlockedId(item.media.id, visCtx)
              ) &&
              !isPubliclyBlockedAnime(
                {
                  id: item.media.id ? String(item.media.id) : undefined,
                  animeId: item.media.id ? String(item.media.id) : undefined,
                  anilistId: item.media.id ?? undefined,
                  countryOfOrigin: item.media.countryOfOrigin ?? undefined,
                },
                visCtx,
              ),
          )
          .map((item): AnimeCalendarItem => {
            const media = item.media!;
            const title =
              media.title?.english?.trim() ||
              media.title?.romaji?.trim() ||
              "Anime";
            const episode = Number(item.episode);
            const crunchyrollRelease = findCrunchyrollRelease(
              title,
              episode,
              crunchyrollReleases,
            );

            return {
              id: Number(media.id),
              episode,
              airingAt:
                crunchyrollRelease?.airingAt ?? Number(item.airingAt),
              title,
              image:
                media.bannerImage ||
                media.coverImage?.extraLarge ||
                media.coverImage?.large ||
                "",
              coverImage:
                media.coverImage?.extraLarge ||
                media.coverImage?.large ||
                media.bannerImage ||
                "",
            };
          })
          .filter((item) => Boolean(item.image) && item.id > 0)
          .slice(0, limit);

        if (!isValidAnimeCalendarList(mapped)) {
          throw new Error(
            "Nenhum episódio válido encontrado para o calendário de animes.",
          );
        }

        return mapped;
      },
    });

    const latestVis = await resolveWidgetVisibility(
      () => localCalendarVisibilityEpoch,
      deps,
    );
    return filterCalendarItemsByVisibility(coordinated.data, latestVis.ctx);
  } catch (err) {
    if (deps?.rethrowOnError) {
      throw err;
    }
    console.warn(
      "[Hikari] Calendário de animes temporariamente indisponível:",
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}

export const fetchAnimeCalendarServer = createServerFn({
  method: "GET",
})
  .validator((data?: AnimeCalendarParams) => ({
    days: typeof data?.days === "number" ? data.days : undefined,
    limit: typeof data?.limit === "number" ? data.limit : undefined,
    filter: typeof data?.filter === "string" ? data.filter : undefined,
    timezone: typeof data?.timezone === "string" ? data.timezone : undefined,
    dayKey: typeof data?.dayKey === "string" ? data.dayKey : undefined,
  }))
  .handler(async ({ data }) => executeFetchAnimeCalendar(data));

async function fetchAnilistRecommendations(
  ids: number[],
  perSource = 6,
): Promise<Record<string, AniListRecommendationNodeRaw[]>> {
  const fields = `
    id
    title {
      english
      romaji
    }
    coverImage {
      extraLarge
      large
    }
    isAdult
    countryOfOrigin
  `;

  const mediaQueries = ids
    .map(
      (id, index) => `
      media${index}: Media(id: ${id}) {
        recommendations(perPage: ${perSource}) {
          nodes {
            rating
            mediaRecommendation {
              ${fields}
            }
          }
        }
      }
    `,
    )
    .join("\n");

  const query = `
    query {
      ${mediaQueries}
    }
  `;

  const response = await fetch(ANILIST, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(12000),
  });

  if (!response.ok) {
    throw new Error(`AniList recommendations indisponível (${response.status})`);
  }

  const data = (await response.json()) as {
    data?: Record<
      string,
      {
        recommendations?: {
          nodes?: AniListRecommendationNodeRaw[];
        };
      }
    >;
  };

  const out: Record<string, AniListRecommendationNodeRaw[]> = {};
  for (let index = 0; index < ids.length; index += 1) {
    const nodes = data?.data?.[`media${index}`]?.recommendations?.nodes;
    if (Array.isArray(nodes)) {
      out[`media${index}`] = nodes;
    }
  }
  return out;
}

export function isValidAnimeRecommendationsList(
  value: unknown,
): value is AnimeRecommendationItem[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as AnimeRecommendationItem).id === "number" &&
        Number.isFinite((item as AnimeRecommendationItem).id) &&
        (item as AnimeRecommendationItem).id > 0 &&
        typeof (item as AnimeRecommendationItem).title === "string" &&
        (item as AnimeRecommendationItem).title.length > 0 &&
        typeof (item as AnimeRecommendationItem).image === "string" &&
        (item as AnimeRecommendationItem).image.length > 0,
    )
  );
}

export function filterRecommendationsByVisibility(
  items: AnimeRecommendationItem[],
  ctx: VisibilityIndexContext = EMPTY_PUBLIC_VISIBILITY_CONTEXT,
): AnimeRecommendationItem[] {
  return items.filter(
    (item) =>
      item &&
      item.id > 0 &&
      Boolean(item.image) &&
      !isPubliclyBlockedId(item.id, ctx) &&
      !isPubliclyBlockedAnime(
        {
          id: String(item.id),
          animeId: String(item.id),
          anilistId: item.id,
        },
        ctx,
      ),
  );
}

export type AnimeRecommendationsParams = {
  animeIds: number[];
  limit?: number;
  perSource?: number;
};

export type AnimeRecommendationsDeps = {
  redis?: RedisEvalClient | null;
  cooldownState?: ConventionalRedisCooldownState;
  l1Store?: ConventionalL1Store<AnimeRecommendationItem[]>;
  inFlightMap?: Map<
    string,
    Promise<CoordinatedConventionalCacheResult<AnimeRecommendationItem[]>>
  >;
  fetchRecommendationsFn?: (
    ids: number[],
    perSource: number,
  ) => Promise<Record<string, AniListRecommendationNodeRaw[]>>;
  visibilityContext?: VisibilityIndexContext;
  getVisibilityContext?: () => Promise<VisibilityIndexContext>;
  getVisibilityEpoch?: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  lockPollAttempts?: number;
  lockPollIntervalMs?: number;
  rethrowOnError?: boolean;
};

export function normalizeRecommendationParams(
  input: number[] | AnimeRecommendationsParams,
): { ids: number[]; limit: number; perSource: number; scopeKey: string } {
  const rawIds = Array.isArray(input) ? input : input?.animeIds ?? [];
  const ids = Array.from(new Set(rawIds))
    .filter((id) => Number.isFinite(id) && id > 0)
    .map((id) => Math.floor(id))
    .slice(0, 6);
  const limit = Array.isArray(input)
    ? 8
    : Math.min(16, Math.max(1, Math.floor(input?.limit ?? 8)));
  const perSource = Array.isArray(input)
    ? 6
    : Math.min(12, Math.max(1, Math.floor(input?.perSource ?? 6)));
  const scopeKey = `ids-${ids.join("-")}:l${limit}:p${perSource}`;
  return { ids, limit, perSource, scopeKey };
}

export async function executeFetchAnimeRecommendations(
  input: number[] | AnimeRecommendationsParams,
  deps?: AnimeRecommendationsDeps,
): Promise<AnimeRecommendationItem[]> {
  const { ids, limit, perSource, scopeKey } =
    normalizeRecommendationParams(input);
  if (ids.length === 0) {
    return [];
  }

  const nowFn = deps?.now ?? (() => Date.now());
  const l1Key = `recommendations:v1:${scopeKey}`;
  const redisKey = buildRecommendationsRedisKey(scopeKey);
  const lockKey = buildConventionalLockRedisKey(
    `recommendations:${hashConventionalScope(scopeKey)}`,
  );

  const fetchRecsFn =
    deps?.fetchRecommendationsFn ?? fetchAnilistRecommendations;

  let cachedVisCtx: VisibilityIndexContext | null = null;

  const ensureVisibility = async (): Promise<VisibilityIndexContext> => {
    if (!cachedVisCtx) {
      const resolved = await resolveWidgetVisibility(
        () => localRecommendationsVisibilityEpoch,
        deps,
      );
      cachedVisCtx = resolved.ctx;
    }
    return cachedVisCtx;
  };

  try {
    await ensureVisibility();

    const coordinated = await runCoordinatedConventionalCache<
      AnimeRecommendationItem[]
    >({
      l1Key,
      redisKey,
      genKeys: RECOMMENDATIONS_GEN_KEY,
      lockKey,
      l1Store: deps?.l1Store ?? createRecommendationsL1Store(),
      inFlightMap: deps?.inFlightMap ?? recommendationsInFlight,
      l1FreshTtlMs: getRecommendationsL1TtlMs(),
      l1StaleMaxAgeMs: RECOMMENDATIONS_L1_STALE_MAX_AGE_MS,
      redisTtlSec: getRecommendationsRedisTtlSec(),
      lockTtlSec: getConventionalLockTtlSec(),
      validate: isValidAnimeRecommendationsList,
      getVisibilityEpoch: () =>
        deps?.getVisibilityEpoch
          ? deps.getVisibilityEpoch()
          : localRecommendationsVisibilityEpoch +
            (getServerWidgetVisibilityEpochFn
              ? getServerWidgetVisibilityEpochFn()
              : 0),
      redisOverride: deps?.redis,
      cooldownState: deps?.cooldownState,
      now: nowFn,
      sleep: deps?.sleep,
      lockPollAttempts: deps?.lockPollAttempts,
      lockPollIntervalMs: deps?.lockPollIntervalMs,
      build: async () => {
        const visCtx = await ensureVisibility();
        const dataByMedia = await fetchRecsFn(ids, perSource);

        const result: AnimeRecommendationItem[] = [];
        const seen = new Set<number>();

        for (let index = 0; index < ids.length; index += 1) {
          const nodes = dataByMedia?.[`media${index}`];
          if (!Array.isArray(nodes)) continue;

          for (const node of nodes) {
            const media = node?.mediaRecommendation;
            const id = Number(media?.id);
            const title =
              media?.title?.english?.trim() ||
              media?.title?.romaji?.trim() ||
              "Anime";
            const image =
              media?.coverImage?.extraLarge || media?.coverImage?.large || "";

            if (
              !id ||
              seen.has(id) ||
              media?.isAdult ||
              !image ||
              !title ||
              isPubliclyBlockedId(id, visCtx) ||
              isPubliclyBlockedAnime(
                {
                  id: String(id),
                  animeId: String(id),
                  anilistId: id,
                  countryOfOrigin: media?.countryOfOrigin ?? undefined,
                },
                visCtx,
              )
            ) {
              continue;
            }

            seen.add(id);
            result.push({
              id,
              title,
              image,
            });

            if (result.length >= limit) break;
          }

          if (result.length >= limit) break;
        }

        if (!isValidAnimeRecommendationsList(result)) {
          throw new Error(
            "Nenhuma recomendação válida retornada pela fonte externa.",
          );
        }

        return result;
      },
    });

    const latestVis = await resolveWidgetVisibility(
      () => localRecommendationsVisibilityEpoch,
      deps,
    );
    return filterRecommendationsByVisibility(coordinated.data, latestVis.ctx);
  } catch (err) {
    if (deps?.rethrowOnError) {
      throw err;
    }
    console.warn(
      "[Hikari] Recomendações de animes temporariamente indisponíveis:",
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}

export const fetchAnimeRecommendationsServer = createServerFn({
  method: "GET",
})
  .validator((data?: AnimeRecommendationsParams | number[]) => {
    if (Array.isArray(data)) {
      return { animeIds: data };
    }
    return {
      animeIds: Array.isArray(data?.animeIds) ? data.animeIds : [],
      limit: typeof data?.limit === "number" ? data.limit : undefined,
      perSource:
        typeof data?.perSource === "number" ? data.perSource : undefined,
    };
  })
  .handler(async ({ data }) => executeFetchAnimeRecommendations(data));

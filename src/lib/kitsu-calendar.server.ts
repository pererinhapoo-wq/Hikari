import type { SlimAnime, TodayEpisodeInfo } from "@/lib/types";
import type { WeeklyScheduleItem } from "@/lib/calendar-schedule.server";

const KITSU_API = "https://kitsu.io/api/edge";
const CACHE_TTL_MS = 5 * 60 * 1000;

type KitsuResource = {
  id: string;
  type?: string;
  attributes?: Record<string, unknown>;
  relationships?: {
    anime?: { data?: { id?: string; type?: string } | null };
    media?: { data?: { id?: string; type?: string } | null };
  };
};

type KitsuResponse = {
  data?: KitsuResource[];
  included?: KitsuResource[];
};

type Cached<T> = { at: number; value: T };
const dateCache = new Map<string, Cached<WeeklyScheduleItem[]>>();
const inFlight = new Map<string, Promise<WeeklyScheduleItem[]>>();

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asNumber(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function getDateKeySaoPaulo(timestamp: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestamp * 1000));
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function addDateKey(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days, 12));
  return date.toISOString().slice(0, 10);
}

function dateKeyToSaoPauloNoon(dateKey: string): number {
  return Math.floor(Date.parse(`${dateKey}T12:00:00-03:00`) / 1000);
}

function mapAnime(resource: KitsuResource): SlimAnime {
  const attr = resource.attributes ?? {};
  const titles = (attr.titles && typeof attr.titles === "object"
    ? attr.titles
    : {}) as Record<string, unknown>;
  const poster = (attr.posterImage && typeof attr.posterImage === "object"
    ? attr.posterImage
    : {}) as Record<string, unknown>;
  const coverImage = (attr.coverImage && typeof attr.coverImage === "object"
    ? attr.coverImage
    : {}) as Record<string, unknown>;
  const startDate = asString(attr.startDate);
  const year = startDate ? Number(startDate.slice(0, 4)) : null;
  const month = startDate ? Number(startDate.slice(5, 7)) : 0;
  const season =
    month >= 1 && month <= 3 ? "WINTER" :
    month >= 4 && month <= 6 ? "SPRING" :
    month >= 7 && month <= 9 ? "SUMMER" :
    month >= 10 && month <= 12 ? "FALL" : null;
  const romaji = asString(titles.en_jp) || asString(attr.canonicalTitle);
  const english = asString(titles.en) || asString(titles.en_us) || asString(attr.canonicalTitle) || romaji;
  const native = asString(titles.ja_jp);
  const status = asString(attr.status).toLowerCase();

  return {
    id: `kitsu-${resource.id}`,
    kitsuId: Number(resource.id),
    titles: { romaji, english, native },
    cover: asString(poster.large) || asString(poster.medium) || asString(poster.original) || asString(poster.small),
    banner: asString(coverImage.large) || asString(coverImage.original) || asString(coverImage.small),
    synopsis: asString(attr.synopsis) || asString(attr.description),
    score: asNumber(attr.averageRating),
    popularity: asNumber(attr.userCount),
    genres: [],
    format: (asString(attr.subtype) || "TV").toUpperCase(),
    status: status === "current" ? "RELEASING" : status === "unreleased" || status === "tba" ? "NOT_YET_RELEASED" : "FINISHED",
    episodesCount: asNumber(attr.episodeCount),
    season,
    year: year && Number.isFinite(year) ? year : null,
    trailerId: asString(attr.youtubeVideoId) || null,
    source: "kitsu",
  };
}

async function fetchDate(dateKey: string): Promise<WeeklyScheduleItem[]> {
  const cached = dateCache.get(dateKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  const pending = inFlight.get(dateKey);
  if (pending) return pending;

  const request = (async () => {
    const query = new URLSearchParams({
      "filter[airdate]": dateKey,
      include: "media",
      "page[limit]": "20",
    });
    const response = await fetch(`${KITSU_API}/episodes?${query.toString()}`, {
      headers: {
        Accept: "application/vnd.api+json",
        "Content-Type": "application/vnd.api+json",
        "User-Agent": "Hikari/1.0 (anime calendar)",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`Kitsu episodes indisponível (${response.status})`);
    const payload = (await response.json()) as KitsuResponse;
    const includedAnime = new Map(
      (payload.included ?? [])
        .filter((item) => item.type === "anime")
        .map((item) => [item.id, item]),
    );
    const airingAt = dateKeyToSaoPauloNoon(dateKey);
    const items: WeeklyScheduleItem[] = [];

    for (const episode of payload.data ?? []) {
      const relation =
        episode.relationships?.anime?.data ??
        episode.relationships?.media?.data;
      const animeResource = relation?.id ? includedAnime.get(relation.id) : undefined;
      if (!animeResource || animeResource.type !== "anime") continue;

      const anime = mapAnime(animeResource);
      if (!anime.titles.romaji && !anime.titles.english) continue;
      const attrs = episode.attributes ?? {};
      const number = asNumber(attrs.number) ?? asNumber(attrs.relativeNumber);
      if (!number) continue;

      items.push({
        id: asNumber(episode.id) ?? number,
        airingAt,
        episode: number,
        media: {
          // Kitsu IDs must not be interpreted by the calendar UI as AniList IDs.
          id: 0,
          animeId: anime.id,
          format: anime.format,
          status: anime.status,
          title: anime.titles,
          coverImage: {
            extraLarge: anime.cover,
            large: anime.cover,
            medium: anime.cover,
            color: null,
          },
          bannerImage: anime.banner,
          genres: anime.genres,
          hasEpisode: false,
          isDubbed: false,
        },
      });
    }

    items.sort((a, b) => a.episode - b.episode);
    dateCache.set(dateKey, { at: Date.now(), value: items });
    return items;
  })().finally(() => inFlight.delete(dateKey));

  inFlight.set(dateKey, request);
  return request;
}

export async function getKitsuTodaySchedule(now = new Date()): Promise<SlimAnime[]> {
  const todayKey = getDateKeySaoPaulo(Math.floor(now.getTime() / 1000));
  const episodes = await fetchDate(todayKey);
  const byAnime = new Map<string, SlimAnime>();

  for (const item of episodes) {
    const animeId = item.media.animeId ?? `kitsu-${item.media.id}`;
    let anime = byAnime.get(animeId);
    if (!anime) {
      anime = {
        id: animeId,
        kitsuId: item.media.id,
        titles: {
          romaji: item.media.title.romaji ?? "",
          english: item.media.title.english ?? "",
          native: item.media.title.native ?? "",
        },
        cover: item.media.coverImage?.large ?? "",
        banner: item.media.bannerImage ?? "",
        synopsis: "",
        score: null,
        genres: item.media.genres ?? [],
        format: item.media.format ?? "TV",
        status: item.media.status ?? "RELEASING",
        episodesCount: null,
        season: null,
        year: null,
        trailerId: null,
        source: "kitsu",
        hasEpisode: false,
        todayUpcomingEpisodes: [],
      };
      byAnime.set(animeId, anime);
    }
    const episode: TodayEpisodeInfo = {
      id: String(item.id),
      number: item.episode,
      airingAt: item.airingAt,
    };
    anime.todayUpcomingEpisodes!.push(episode);
  }

  return Array.from(byAnime.values()).map((anime) => {
    const sorted = [...(anime.todayUpcomingEpisodes ?? [])].sort((a, b) => a.number - b.number);
    return { ...anime, todayEpisode: sorted[0] ?? null, todayUpcomingEpisodes: sorted };
  });
}

export async function getKitsuWeeklySchedule(
  startTimestamp: number,
  endTimestamp: number,
): Promise<WeeklyScheduleItem[]> {
  const firstDate = getDateKeySaoPaulo(startTimestamp);
  const lastDate = getDateKeySaoPaulo(endTimestamp);
  const dates: string[] = [];
  for (let date = firstDate, guard = 0; date <= lastDate && guard < 8; date = addDateKey(date, 1), guard += 1) {
    dates.push(date);
  }
  const daily = await Promise.all(dates.map((date) => fetchDate(date)));
  return daily.flat().sort((a, b) => a.airingAt - b.airingAt || a.episode - b.episode);
}

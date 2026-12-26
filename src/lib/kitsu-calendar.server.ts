import type { SlimAnime, TodayEpisodeInfo } from "@/lib/types";
import { getDayKeySaoPaulo, getSaoPauloNoonTimestamp } from "@/lib/calendar-timezone";

const KITSU_API = "https://kitsu.io/api/edge";

type KitsuEpisode = {
  id: string;
  type: string;
  attributes?: {
    number?: number | null;
    airDate?: string | null;
    titles?: { en?: string | null; en_jp?: string | null; ja_jp?: string | null };
    canonicalTitle?: string | null;
  };
  relationships?: {
    media?: { data?: { id?: string; type?: string } | null };
  };
};

type KitsuAnime = {
  id: string;
  type: string;
  relationships?: {
    categories?: {
      data?: Array<{ id: string; type: string }> | null;
    };
  };
  attributes?: {
    titles?: { en?: string | null; en_jp?: string | null; ja_jp?: string | null };
    canonicalTitle?: string | null;
    synopsis?: string | null;
    description?: string | null;
    averageRating?: string | null;
    userCount?: number | null;
    startDate?: string | null;
    endDate?: string | null;
    subtype?: string | null;
    status?: string | null;
    posterImage?: { large?: string; medium?: string; original?: string; small?: string } | null;
    coverImage?: { large?: string; original?: string; small?: string } | null;
    episodeCount?: number | null;
    youtubeVideoId?: string | null;
    nsfw?: boolean | null;
  };
};

type KitsuCategory = {
  id: string;
  type: string;
  attributes?: {
    title?: string | null;
    slug?: string | null;
  };
};

type KitsuEpisodeResponse = {
  data?: KitsuEpisode[];
  included?: Array<KitsuAnime | KitsuCategory>;
  meta?: { count?: number };
  links?: { next?: string | null };
};

function dateAtSaoPauloNoonEpoch(dateKey: string): number {
  return getSaoPauloNoonTimestamp(dateKey);
}

function shiftDateKey(dateKey: string, amount: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + amount, 12));
  return date.toISOString().slice(0, 10);
}

function mapKitsuAnime(
  anime: KitsuAnime,
  categoriesById: Map<string, KitsuCategory> = new Map(),
): SlimAnime {
  const attr = anime.attributes ?? {};
  const genres = Array.from(
    new Set(
      (anime.relationships?.categories?.data ?? [])
        .map((reference) => {
          const category = categoriesById.get(reference.id);
          return (
            category?.attributes?.title?.trim() ||
            category?.attributes?.slug?.trim() ||
            ""
          );
        })
        .filter(Boolean),
    ),
  );
  const startDate = attr.startDate ? new Date(attr.startDate) : null;
  const validStartDate = startDate !== null && Number.isFinite(startDate.getTime());
  const year = validStartDate ? startDate!.getUTCFullYear() : null;
  const month = validStartDate ? startDate!.getUTCMonth() : -1;
  const season = month < 0 ? null : month < 3 ? "WINTER" : month < 6 ? "SPRING" : month < 9 ? "SUMMER" : "FALL";
  const romaji = attr.titles?.en_jp || attr.canonicalTitle || "";
  const english = attr.titles?.en || attr.canonicalTitle || romaji;

  return {
    id: `kitsu-${anime.id}`,
    kitsuId: Number(anime.id),
    titles: { romaji, english, native: attr.titles?.ja_jp || "" },
    cover: attr.posterImage?.large || attr.posterImage?.medium || attr.posterImage?.original || attr.posterImage?.small || "",
    banner: attr.coverImage?.large || attr.coverImage?.original || attr.coverImage?.small || "",
    synopsis: (attr.synopsis || attr.description || "").replace(/<[^>]*>/g, " ").trim(),
    score: attr.averageRating ? Math.round(Number(attr.averageRating)) : null,
    popularity: attr.userCount ?? null,
    genres,
    format: (attr.subtype || "TV").toUpperCase(),
    status: attr.status === "current" ? "RELEASING" : attr.status === "unreleased" || attr.status === "tba" ? "NOT_YET_RELEASED" : "FINISHED",
    episodesCount: attr.episodeCount ?? null,
    season,
    year,
    trailerId: attr.youtubeVideoId || null,
    source: "kitsu",
  };
}

async function fetchKitsuEpisodesForDate(dateKey: string): Promise<Array<{ anime: SlimAnime; episode: TodayEpisodeInfo }>> {
  const pageLimit = 20;
  const fetchPage = async (offset: number): Promise<KitsuEpisodeResponse> => {
    const params = new URLSearchParams();
    params.set("filter[airDate]", dateKey);
    params.set("include", "media.categories");
    params.set("page[limit]", String(pageLimit));
    params.set("page[offset]", String(offset));
    params.set("sort", "number");
    const response = await fetch(`${KITSU_API}/episodes?${params.toString()}`, {
      headers: {
        Accept: "application/vnd.api+json",
        "Content-Type": "application/vnd.api+json",
        "User-Agent": "Hikari/1.0 (anime catalog)",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      throw new Error(`Kitsu episodes indisponível (${response.status})`);
    }
    return (await response.json()) as KitsuEpisodeResponse;
  };

  const firstPage = await fetchPage(0);
  const reportedCount = Number(firstPage.meta?.count);
  const pageCount = Number.isFinite(reportedCount) && reportedCount > 0
    ? Math.min(5, Math.max(1, Math.ceil(reportedCount / pageLimit)))
    : firstPage.links?.next || (firstPage.data?.length ?? 0) >= pageLimit
      ? 2
      : 1;

  const additionalPages = await Promise.allSettled(
    Array.from({ length: pageCount - 1 }, (_, index) =>
      fetchPage((index + 1) * pageLimit),
    ),
  );
  const pages = [
    firstPage,
    ...additionalPages.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    ),
  ];
  const included = pages.flatMap((page) => page.included ?? []);
  const categoriesById = new Map(
    included
      .filter((item): item is KitsuCategory => item.type === "categories")
      .map((item) => [item.id, item]),
  );
  const animeById = new Map(
    included
      .filter(
        (item): item is KitsuAnime =>
          item.type === "anime" && item.attributes?.nsfw !== true,
      )
      .map((item) => [item.id, mapKitsuAnime(item, categoriesById)]),
  );

  const results: Array<{ anime: SlimAnime; episode: TodayEpisodeInfo }> = [];
  for (const item of pages.flatMap((page) => page.data ?? [])) {
    const mediaId = item.relationships?.media?.data?.id;
    const anime = mediaId ? animeById.get(mediaId) : undefined;
    const number = Number(item.attributes?.number);
    if (!anime || !Number.isInteger(number) || number < 1) continue;
    const episode: TodayEpisodeInfo = {
      id: item.id,
      number,
      airingAt: dateAtSaoPauloNoonEpoch(dateKey),
      title: item.attributes?.titles?.en || item.attributes?.canonicalTitle || item.attributes?.titles?.en_jp || null,
    };
    results.push({ anime, episode });
  }
  return results;
}

export async function fetchTodayScheduleFromKitsu(): Promise<SlimAnime[]> {
  const todayKey = getDayKeySaoPaulo(Math.floor(Date.now() / 1000));
  const entries = await fetchKitsuEpisodesForDate(todayKey);
  const byAnime = new Map<string, SlimAnime>();
  for (const { anime, episode } of entries) {
    const existing = byAnime.get(anime.id);
    if (existing) {
      existing.todayUpcomingEpisodes = [...(existing.todayUpcomingEpisodes ?? []), episode];
      existing.todayUpcomingEpisodes.sort((a, b) => a.airingAt - b.airingAt || a.number - b.number);
      existing.todayEpisode = existing.todayUpcomingEpisodes[0];
    } else {
      byAnime.set(anime.id, {
        ...anime,
        todayEpisode: episode,
        todayUpcomingEpisodes: [episode],
      });
    }
  }
  return [...byAnime.values()];
}

export async function fetchWeeklyScheduleFromKitsu(
  startTimestamp: number,
  endTimestamp: number,
): Promise<Array<{
  id: number;
  airingAt: number;
  episode: number;
  media: {
    id: number;
    animeId: string;
    title: { romaji: string; english: string; native: string };
    coverImage: { large: string; medium: string; extraLarge: string };
    bannerImage: string;
    genres: string[];
    format: string;
    status: string;
  };
}>> {
  const firstDay = getDayKeySaoPaulo(startTimestamp);
  const lastDay = getDayKeySaoPaulo(endTimestamp);
  const dates: string[] = [];
  for (let day = firstDay, guard = 0; day <= lastDay && guard < 8; day = shiftDateKey(day, 1), guard += 1) {
    dates.push(day);
  }

  const dailyResults = await Promise.all(dates.map((date) => fetchKitsuEpisodesForDate(date)));
  const output = dailyResults.flatMap((entries) =>
    entries.map(({ anime, episode }) => ({
      id: Number(episode.id) || Number(anime.kitsuId) || 0,
      airingAt: episode.airingAt,
      episode: episode.number,
      media: {
        id: 0,
        animeId: anime.id,
        title: anime.titles,
        coverImage: {
          large: anime.cover,
          medium: anime.cover,
          extraLarge: anime.cover,
        },
        bannerImage: anime.banner,
        genres: anime.genres,
        format: anime.format,
        status: anime.status,
      },
    })),
  );

  return output.sort((a, b) => a.airingAt - b.airingAt || a.episode - b.episode);
}

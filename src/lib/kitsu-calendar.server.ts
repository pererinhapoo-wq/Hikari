import type { SlimAnime, TodayEpisodeInfo } from "@/lib/types";
import { getDayKeySaoPaulo } from "@/lib/calendar-timezone";

const KITSU_API = "https://kitsu.io/api/edge";
const SAO_PAULO_OFFSET_MS = 3 * 60 * 60 * 1000;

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

type KitsuEpisodeResponse = {
  data?: KitsuEpisode[];
  included?: KitsuAnime[];
};

function dateAtSaoPauloNoonEpoch(dateKey: string): number {
  return Math.floor((Date.parse(`${dateKey}T12:00:00-03:00`)) / 1000);
}

function shiftDateKey(dateKey: string, amount: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + amount, 12));
  return date.toISOString().slice(0, 10);
}

function mapKitsuAnime(anime: KitsuAnime): SlimAnime {
  const attr = anime.attributes ?? {};
  const startDate = attr.startDate ? new Date(attr.startDate) : null;
  const validStartDate = startDate && Number.isFinite(startDate.getTime());
  const year = validStartDate ? startDate.getUTCFullYear() : null;
  const month = validStartDate ? startDate.getUTCMonth() : -1;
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
    genres: [],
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
  const params = new URLSearchParams();
  params.set("filter[airDate]", dateKey);
  params.set("include", "media");
  params.set("page[limit]", "20");
  params.set("sort", "number");
  const response = await fetch(`${KITSU_API}/episodes?${params.toString()}`, {
    headers: {
      Accept: "application/vnd.api+json",
      "Content-Type": "application/vnd.api+json",
      "User-Agent": "Hikari/1.0 (anime catalog)",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Kitsu episodes indisponível (${response.status})`);

  const payload = (await response.json()) as KitsuEpisodeResponse;
  const animeById = new Map(
    (payload.included ?? [])
      .filter((item) => item.type === "anime" && item.attributes?.nsfw !== true)
      .map((item) => [item.id, mapKitsuAnime(item)]),
  );

  const results: Array<{ anime: SlimAnime; episode: TodayEpisodeInfo }> = [];
  for (const item of payload.data ?? []) {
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
  const todayKey = getDayKeySaoPaulo(Date.now());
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

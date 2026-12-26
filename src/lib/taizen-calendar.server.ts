import type { SlimAnime } from "@/lib/types";
import type { TodayEpisodeInfo } from "@/lib/types";
import { getTodayRangeSaoPaulo } from "@/lib/calendar-timezone";

const TAIZEN_GRAPHQL = "https://taizen.moe/api/graphql";
const PAGE_SIZE = 100;

type TaizenAnime = {
  id: number;
  title?: {
    preferred?: string | null;
    romaji?: string | null;
    native?: string | null;
  } | null;
  coverImage?: {
    large?: string | null;
    medium?: string | null;
    extraLarge?: string | null;
  } | null;
  format?: string | null;
  status?: string | null;
  isAdult?: boolean | null;
  externalIds?: {
    kitsu?: number | null;
  } | null;
};

type TaizenScheduleEntry = {
  airingAt: number;
  episode: { number: number };
  anime: TaizenAnime;
};

type TaizenScheduleResponse = {
  data?: {
    airingSchedule?: {
      pageInfo?: { total?: number };
      items?: TaizenScheduleEntry[];
    } | null;
  };
  errors?: Array<{ message?: string }>;
};

export type TaizenWeeklyScheduleItem = {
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
};

async function fetchTaizenSchedulePage(
  from: number,
  to: number,
  page: number,
): Promise<{ total: number; items: TaizenScheduleEntry[] }> {
  const query = `
    query HikariAiringSchedule {
      airingSchedule(from: ${from}, to: ${to}, page: ${page}, perPage: ${PAGE_SIZE}) {
        pageInfo { total }
        items {
          airingAt
          episode { number }
          anime {
            id
            title { preferred romaji native }
            coverImage { large medium extraLarge }
            format
            status
            isAdult
            externalIds { kitsu }
          }
        }
      }
    }
  `;
  const url = new URL(TAIZEN_GRAPHQL);
  url.searchParams.set("query", query);

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "Hikari/1.0 (anime calendar)",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error(`Taizen schedule indisponível (${response.status})`);
  }

  const payload = (await response.json()) as TaizenScheduleResponse;
  if (payload.errors?.length) {
    throw new Error(
      payload.errors.map((error) => error.message || "GraphQL error").join("; "),
    );
  }

  const schedule = payload.data?.airingSchedule;
  if (!schedule) {
    throw new Error("Taizen não retornou a programação solicitada");
  }

  return {
    total: Number(schedule.pageInfo?.total) || 0,
    items: Array.isArray(schedule.items) ? schedule.items : [],
  };
}

function mapScheduleEntry(entry: TaizenScheduleEntry): TaizenWeeklyScheduleItem | null {
  const anime = entry.anime;
  const kitsuId = Number(anime?.externalIds?.kitsu);
  const episode = Number(entry.episode?.number);
  const airingAt = Number(entry.airingAt);

  // Sem ID Kitsu não há como abrir o detalhe correspondente com segurança no Hikari.
  if (
    anime?.isAdult === true ||
    !Number.isInteger(kitsuId) ||
    kitsuId <= 0 ||
    !Number.isInteger(episode) ||
    episode < 1 ||
    !Number.isFinite(airingAt) ||
    airingAt <= 0
  ) {
    return null;
  }

  const preferred = anime.title?.preferred?.trim() || "";
  const romaji = anime.title?.romaji?.trim() || preferred;
  const native = anime.title?.native?.trim() || "";

  return {
    id: anime.id * 10000 + episode,
    airingAt,
    episode,
    media: {
      id: anime.id,
      animeId: `kitsu-${kitsuId}`,
      title: {
        romaji: romaji || preferred || `Anime ${anime.id}`,
        english: preferred || romaji || `Anime ${anime.id}`,
        native,
      },
      coverImage: {
        large: anime.coverImage?.large || "",
        medium: anime.coverImage?.medium || anime.coverImage?.large || "",
        extraLarge: anime.coverImage?.extraLarge || anime.coverImage?.large || "",
      },
      bannerImage: "",
      genres: [],
      format: anime.format || "ANIME",
      status: anime.status || "RELEASING",
    },
  };
}

export async function fetchWeeklyScheduleFromTaizen(
  startTimestamp: number,
  endTimestamp: number,
): Promise<TaizenWeeklyScheduleItem[]> {
  const from = Math.floor(startTimestamp);
  const to = Math.floor(endTimestamp) + 1;
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 1 ||
    to <= from ||
    to - from > 31 * 24 * 60 * 60
  ) {
    throw new Error("Intervalo inválido para a programação Taizen");
  }

  const firstPage = await fetchTaizenSchedulePage(from, to, 1);
  const pageCount = Math.ceil(firstPage.total / PAGE_SIZE);
  if (pageCount > 500) {
    throw new Error("A programação Taizen excedeu o limite de páginas");
  }

  const remainingPages = await Promise.all(
    Array.from({ length: Math.max(0, pageCount - 1) }, (_, index) =>
      fetchTaizenSchedulePage(from, to, index + 2),
    ),
  );

  return [firstPage, ...remainingPages]
    .flatMap((page) => page.items)
    .map(mapScheduleEntry)
    .filter((item): item is TaizenWeeklyScheduleItem => item !== null)
    .sort((a, b) => a.airingAt - b.airingAt || a.episode - b.episode);
}

export async function fetchTodayScheduleFromTaizen(): Promise<SlimAnime[]> {
  const { startTimestamp, endTimestamp } = getTodayRangeSaoPaulo();
  const entries = await fetchWeeklyScheduleFromTaizen(startTimestamp, endTimestamp);
  const byAnime = new Map<string, SlimAnime>();

  for (const item of entries) {
    const animeId = item.media.animeId;
    const kitsuId = Number(animeId.replace("kitsu-", ""));
    const episode: TodayEpisodeInfo = {
      id: String(item.id),
      number: item.episode,
      airingAt: item.airingAt,
    };
    const existing = byAnime.get(animeId);

    if (existing) {
      const episodes = [...(existing.todayUpcomingEpisodes ?? []), episode]
        .sort((a, b) => a.airingAt - b.airingAt || a.number - b.number);
      existing.todayUpcomingEpisodes = episodes;
      existing.todayEpisode = episodes[0];
      continue;
    }

    byAnime.set(animeId, {
      id: animeId,
      kitsuId,
      anilistId: item.media.id,
      titles: item.media.title,
      cover: item.media.coverImage.large || item.media.coverImage.medium || "",
      banner: "",
      synopsis: "",
      score: null,
      genres: [],
      format: item.media.format,
      status: item.media.status,
      episodesCount: null,
      season: null,
      year: null,
      trailerId: null,
      source: "taizen",
      todayEpisode: episode,
      todayUpcomingEpisodes: [episode],
    });
  }

  return [...byAnime.values()].sort(
    (a, b) =>
      (a.todayEpisode?.airingAt ?? Number.MAX_SAFE_INTEGER) -
      (b.todayEpisode?.airingAt ?? Number.MAX_SAFE_INTEGER),
  );
}

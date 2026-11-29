import type { AutomaticNewsItem as NormalAutomaticNewsItem } from "@/lib/news-api";
import type { AutomaticNewsItem as AdultAutomaticNewsItem } from "@/lib/news-api-adulto-separado";
import type { AnimeInfo, NewsItem } from "@/lib/news-detail-data";

export type DetailAutomaticNewsItem =
  | NormalAutomaticNewsItem
  | AdultAutomaticNewsItem;

export const ADULT_NEWS_ID_PREFIX = "auto-adult-";

export function isAdultNewsIdentifier(id: string): boolean {
  return id.trim().startsWith(ADULT_NEWS_ID_PREFIX);
}

export function filterRelatedNewsByIsolation<
  T extends { id: string; isAdult?: boolean },
>(items: T[], currentId: string, isAdultNews: boolean): T[] {
  return items.filter((item) => {
    if (!item || item.id === currentId) {
      return false;
    }
    if (isAdultNews) {
      return item.isAdult === true;
    }
    return item.isAdult !== true && !isAdultNewsIdentifier(item.id);
  });
}

export type NewsDetailLoaderResult = {
  automaticNews: DetailAutomaticNewsItem[];
  automaticAnime: AnimeInfo | null;
  isAdultNews: boolean;
};

export type NewsDetailLoaderDeps = {
  staticNewsList?: NewsItem[];
  fetchAdultNewsFn?: () => Promise<AdultAutomaticNewsItem[]>;
  fetchAutomaticNewsFn?: () => Promise<NormalAutomaticNewsItem[]>;
  fetchAnimeInfoFn?: (animeId: number) => Promise<AnimeInfo | null>;
};

export async function resolveNewsDetailLoader(
  input: { id: string },
  deps?: NewsDetailLoaderDeps,
): Promise<NewsDetailLoaderResult> {
  const id = input.id;

  const detailDataMod =
    deps?.staticNewsList && deps?.fetchAnimeInfoFn
      ? null
      : await import("@/lib/news-detail-data");

  const staticNewsList = deps?.staticNewsList ?? detailDataMod!.NEWS;
  const fetchAnimeInfoFn =
    deps?.fetchAnimeInfoFn ??
    ((animeId: number) =>
      detailDataMod!.fetchAnimeInfoServer({ data: { animeId } }));

  /*
   * Notícias fixas não precisam consultar fontes externas.
   * Evita chamadas externas desnecessárias ao abrir qualquer notícia estática.
   */
  const staticItem = staticNewsList.find((item) => item.id === id);
  if (staticItem) {
    return {
      automaticNews: [],
      automaticAnime: null,
      isAdultNews: false,
    };
  }

  const isAdultNews = isAdultNewsIdentifier(id);

  let automaticNews: DetailAutomaticNewsItem[];
  if (isAdultNews) {
    const fetchAdultFn =
      deps?.fetchAdultNewsFn ??
      (await import("@/lib/news-api-adulto-separado")).fetchAdultNews;
    const adultItems = await fetchAdultFn();
    automaticNews = (adultItems ?? []).filter(
      (item) => item && item.isAdult === true,
    );
  } else {
    const fetchNormalFn =
      deps?.fetchAutomaticNewsFn ??
      (await import("@/lib/news-api")).fetchAutomaticNews;
    const normalItems = await fetchNormalFn();
    automaticNews = (normalItems ?? []).filter(
      (item) =>
        item &&
        item.isAdult !== true &&
        !isAdultNewsIdentifier(item.id),
    );
  }

  const automaticItem = automaticNews.find((item) => item.id === id);

  let automaticAnime: AnimeInfo | null = null;
  const preloadedInfo =
    automaticItem &&
    "animeInfo" in automaticItem &&
    (automaticItem as { animeInfo?: AnimeInfo }).animeInfo
      ? (automaticItem as { animeInfo?: AnimeInfo }).animeInfo!
      : null;

  if (
    preloadedInfo &&
    typeof preloadedInfo.id === "string" &&
    preloadedInfo.id.trim().length > 0 &&
    typeof preloadedInfo.name === "string" &&
    preloadedInfo.name.trim().length > 0 &&
    typeof preloadedInfo.synopsis === "string" &&
    preloadedInfo.synopsis.trim().length > 0 &&
    typeof preloadedInfo.season === "string" &&
    preloadedInfo.season.trim().length > 0 &&
    typeof preloadedInfo.releaseDate === "string" &&
    preloadedInfo.releaseDate.trim().length > 0
  ) {
    automaticAnime = preloadedInfo;
  } else if (automaticItem?.animeId) {
    const animeId = Number(automaticItem.animeId);
    if (Number.isInteger(animeId) && animeId > 0) {
      automaticAnime = await fetchAnimeInfoFn(animeId);
    }
  }

  return {
    automaticNews,
    automaticAnime,
    isAdultNews,
  };
}

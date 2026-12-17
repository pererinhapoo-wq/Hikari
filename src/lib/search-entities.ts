import { useHikariStore } from "@/lib/store";
import { overlayList } from "@/lib/overlay";
import { type LocalAnime } from "@/lib/types";
import {
  buildClientVisibilityContext,
  filterPublicAnimes,
  isConfirmedDonghuaOrigin,
  isPubliclyBlockedId,
} from "@/lib/public-visibility";
import { isExternalAniListEnabled } from "@/lib/anilist-mode";
import {
  searchLocalCharactersFn,
  searchLocalPeopleFn,
} from "@/lib/entity-works-fn";

const ANILIST_ENDPOINT = "https://graphql.anilist.co";
export const ENTITY_SEARCH_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos
const MAX_ENTITY_CACHE_ENTRIES = 100;

type EntityCacheEntry<T> = {
  data: T;
  timestamp: number;
};

const peopleSearchCache = new Map<string, EntityCacheEntry<SearchEntitiesResult<SearchPersonItem>>>();
const characterSearchCache = new Map<string, EntityCacheEntry<SearchEntitiesResult<SearchCharacterItem>>>();

const peopleInFlight = new Map<string, Promise<SearchEntitiesResult<SearchPersonItem>>>();
const characterInFlight = new Map<string, Promise<SearchEntitiesResult<SearchCharacterItem>>>();

function normalizeEntityQuery(q?: string): string {
  if (!q) return "";
  return q.trim().toLowerCase().replace(/\s+/g, " ");
}

function getEntityCacheKey(query: string, page: number, perPage: number): string {
  return `q=${normalizeEntityQuery(query)}|p=${page}|pp=${perPage}`;
}

function enforceEntityCacheLimit<T>(map: Map<string, EntityCacheEntry<T>>): void {
  if (map.size > MAX_ENTITY_CACHE_ENTRIES) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) {
      map.delete(firstKey);
    }
  }
}

export interface SearchCharacterItem {
  id: number;
  name: {
    full: string;
    native?: string | null;
    userPreferred?: string | null;
  };
  image?: {
    large?: string | null;
    medium?: string | null;
  } | null;
  role?: string | null;
  anime?: {
    id: number | string;
    title: string;
  } | null;
}

export interface SearchPersonItem {
  id: number;
  name: {
    full: string;
    native?: string | null;
    userPreferred?: string | null;
  };
  image?: {
    large?: string | null;
    medium?: string | null;
  } | null;
  primaryOccupations?: string[];
  role?: string | null;
  anime?: {
    id: number | string;
    title: string;
  } | null;
}

export interface SearchEntitiesResult<T> {
  items: T[];
  page: number;
  hasNext: boolean;
}

/* =========================================================================
   BUSCA DE PERSONAGENS
   - Consulta AniList GraphQL com suporte a paginação e relevância
   - Mescla com personagens do catálogo local/armazenado
   - Deduplicação estrita por ID
========================================================================= */

const CHARACTERS_QUERY = `
  query SearchCharacters($search: String, $page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      pageInfo {
        hasNextPage
      }
      characters(search: $search, sort: [FAVOURITES_DESC, SEARCH_MATCH]) {
        id
        name {
          full
          native
          userPreferred
        }
        image {
          large
          medium
        }
        media(sort: POPULARITY_DESC, perPage: 5) {
          nodes {
            id
            countryOfOrigin
            title {
              romaji
              english
              userPreferred
            }
          }
        }
      }
    }
  }
`;

export async function searchCharacters(
  query: string,
  page = 1,
  perPage = 18,
): Promise<SearchEntitiesResult<SearchCharacterItem>> {
  const clean = query.trim();
  if (!clean) {
    return { items: [], page, hasNext: false };
  }
  if (!isExternalAniListEnabled()) {
    return await searchCharactersLocalFallback(clean, page, perPage);
  }

  const cacheKey = getEntityCacheKey(clean, page, perPage);
  const cached = characterSearchCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < ENTITY_SEARCH_CACHE_TTL_MS) {
    return cached.data;
  }

  const existingInFlight = characterInFlight.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = (async (): Promise<SearchEntitiesResult<SearchCharacterItem>> => {
    try {
      const res = await fetch(ANILIST_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "Hikari/1.0 (anime streaming platform; +https://hikari.app)",
        },
        body: JSON.stringify({
          query: CHARACTERS_QUERY,
          variables: {
            search: clean,
            page,
            perPage,
          },
        }),
        signal: AbortSignal.timeout(7000),
      });

      if (!res.ok) {
        return await searchCharactersLocalFallback(clean, page, perPage);
      }

      const json = (await res.json()) as {
        data?: {
          Page?: {
            pageInfo?: { hasNextPage?: boolean };
            characters?: Array<{
              id: number;
              name?: { full?: string; native?: string; userPreferred?: string };
              image?: { large?: string; medium?: string };
              media?: {
                nodes?: Array<{
                  id: number;
                  countryOfOrigin?: string | null;
                  title?: { romaji?: string; english?: string; userPreferred?: string };
                }>;
              };
            }>;
          };
        };
      };

      const rawList = json.data?.Page?.characters ?? [];
      const hasNext = Boolean(json.data?.Page?.pageInfo?.hasNextPage);
      const localAnimes = useHikariStore.getState().animes ?? [];
      const visCtx = buildClientVisibilityContext(localAnimes);

      const items: SearchCharacterItem[] = rawList.map((c) => {
        const bestMedia = (c.media?.nodes ?? []).find(
          (node) =>
            node?.id &&
            !isConfirmedDonghuaOrigin(node.countryOfOrigin) &&
            !isPubliclyBlockedId(node.id, visCtx),
        );
        const mediaTitle =
          bestMedia?.title?.userPreferred ||
          bestMedia?.title?.romaji ||
          bestMedia?.title?.english ||
          "Anime";

        return {
          id: c.id,
          name: {
            full: c.name?.full || c.name?.userPreferred || "Personagem",
            native: c.name?.native,
            userPreferred: c.name?.userPreferred,
          },
          image: {
            large: c.image?.large,
            medium: c.image?.medium,
          },
          role: "Personagem",
          anime: bestMedia?.id
            ? {
                id: bestMedia.id,
                title: mediaTitle,
              }
            : null,
        };
      });

      let finalResult: SearchEntitiesResult<SearchCharacterItem>;
      if (page === 1) {
        const localChars = getLocalCharacters(clean);
        const seen = new Set<string>();
        const merged: SearchCharacterItem[] = [];

        for (const item of [...localChars, ...items]) {
          const key = String(item.id);
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(item);
          }
        }
        finalResult = { items: merged, page, hasNext };
      } else {
        finalResult = { items, page, hasNext };
      }

      characterSearchCache.set(cacheKey, { data: finalResult, timestamp: Date.now() });
      enforceEntityCacheLimit(characterSearchCache);
      return finalResult;
    } catch {
      return await searchCharactersLocalFallback(clean, page, perPage);
    } finally {
      characterInFlight.delete(cacheKey);
    }
  })();

  characterInFlight.set(cacheKey, promise);
  return promise;
}

function getLocalCharacters(query: string): SearchCharacterItem[] {
  try {
    const localAnimes: LocalAnime[] = useHikariStore.getState().animes ?? [];
    const normalized = query
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();

    const visCtx = buildClientVisibilityContext(localAnimes);
    const results: SearchCharacterItem[] = [];

    for (const anime of filterPublicAnimes(overlayList([], localAnimes), visCtx)) {
      if (!anime.characters || !Array.isArray(anime.characters)) continue;
      for (const char of anime.characters) {
        const nameFull = (char.name?.full || "").toLowerCase();
        const nameNative = (char.name?.native || "").toLowerCase();
        if (nameFull.includes(normalized) || nameNative.includes(normalized)) {
          results.push({
            id: char.id,
            name: {
              full: char.name.full,
              native: char.name.native,
              userPreferred: char.name.full,
            },
            image: char.image ? { large: char.image, medium: char.image } : null,
            role: char.role || "Personagem",
            anime: {
              id: anime.id,
              title: anime.titles.romaji || anime.titles.english || "Anime",
            },
          });
        }
      }
    }

    return results;
  } catch {
    return [];
  }
}

async function searchCharactersLocalFallback(
  query: string,
  page: number,
  perPage: number,
): Promise<SearchEntitiesResult<SearchCharacterItem>> {
  let dbResult: SearchEntitiesResult<SearchCharacterItem> = {
    items: [],
    page,
    hasNext: false,
  };
  try {
    dbResult = await searchLocalCharactersFn({ data: { query, page, perPage } });
  } catch {
    // fail-open para fallback em store cliente
  }

  const localStoreItems = getLocalCharacters(query);
  if (localStoreItems.length === 0) {
    return dbResult;
  }

  if (page === 1) {
    const seen = new Set<string>();
    const merged: SearchCharacterItem[] = [];
    for (const item of [...dbResult.items, ...localStoreItems]) {
      const key = String(item.id);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    return {
      items: merged.slice(0, perPage),
      page,
      hasNext: dbResult.hasNext || merged.length > perPage,
    };
  }

  if (dbResult.items.length > 0) {
    return dbResult;
  }

  const start = (page - 1) * perPage;
  const sliced = localStoreItems.slice(start, start + perPage);
  return {
    items: sliced,
    page,
    hasNext: start + perPage < localStoreItems.length,
  };
}

/* =========================================================================
   BUSCA DE PROFISSIONAIS (PEOPLE / STAFF)
   - Dubladores, Diretores, Roteiristas, Produtores e Equipe Técnica
   - Consulta AniList GraphQL Staff com ocupações e anime mais popular
========================================================================= */

const STAFF_QUERY = `
  query SearchStaff($search: String, $page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      pageInfo {
        hasNextPage
      }
      staff(search: $search, sort: [FAVOURITES_DESC, SEARCH_MATCH]) {
        id
        name {
          full
          native
          userPreferred
        }
        image {
          large
          medium
        }
        primaryOccupations
        staffMedia(sort: POPULARITY_DESC, perPage: 5) {
          edges {
            staffRole
            node {
              id
              countryOfOrigin
              title {
                romaji
                english
                userPreferred
              }
            }
          }
        }
        characterMedia(sort: POPULARITY_DESC, perPage: 5) {
          edges {
            node {
              id
              countryOfOrigin
              title {
                romaji
                english
                userPreferred
              }
            }
          }
        }
      }
    }
  }
`;

export async function searchPeople(
  query: string,
  page = 1,
  perPage = 18,
): Promise<SearchEntitiesResult<SearchPersonItem>> {
  const clean = query.trim();
  if (!clean) {
    return { items: [], page, hasNext: false };
  }
  if (!isExternalAniListEnabled()) {
    return await searchPeopleLocalFallback(clean, page, perPage);
  }

  const cacheKey = getEntityCacheKey(clean, page, perPage);
  const cached = peopleSearchCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < ENTITY_SEARCH_CACHE_TTL_MS) {
    return cached.data;
  }

  const existingInFlight = peopleInFlight.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = (async (): Promise<SearchEntitiesResult<SearchPersonItem>> => {
    try {
      const res = await fetch(ANILIST_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "Hikari/1.0 (anime streaming platform; +https://hikari.app)",
        },
        body: JSON.stringify({
          query: STAFF_QUERY,
          variables: {
            search: clean,
            page,
            perPage,
          },
        }),
        signal: AbortSignal.timeout(7000),
      });

      if (!res.ok) {
        return await searchPeopleLocalFallback(clean, page, perPage);
      }

      const json = (await res.json()) as {
        data?: {
          Page?: {
            pageInfo?: { hasNextPage?: boolean };
            staff?: Array<{
              id: number;
              name?: { full?: string; native?: string; userPreferred?: string };
              image?: { large?: string; medium?: string };
              primaryOccupations?: string[];
              staffMedia?: {
                edges?: Array<{
                  staffRole?: string;
                  node?: {
                    id: number;
                    countryOfOrigin?: string | null;
                    title?: { romaji?: string; english?: string; userPreferred?: string };
                  };
                }>;
              };
              characterMedia?: {
                edges?: Array<{
                  node?: {
                    id: number;
                    countryOfOrigin?: string | null;
                    title?: { romaji?: string; english?: string; userPreferred?: string };
                  };
                }>;
              };
            }>;
          };
        };
      };

      const rawList = json.data?.Page?.staff ?? [];
      const hasNext = Boolean(json.data?.Page?.pageInfo?.hasNextPage);
      const localAnimes = useHikariStore.getState().animes ?? [];
      const visCtx = buildClientVisibilityContext(localAnimes);

      const items: SearchPersonItem[] = rawList.map((s) => {
        const topStaffEdge = (s.staffMedia?.edges ?? []).find(
          (edge) =>
            edge?.node?.id &&
            !isConfirmedDonghuaOrigin(edge.node.countryOfOrigin) &&
            !isPubliclyBlockedId(edge.node.id, visCtx),
        );
        const topCharEdge = (s.characterMedia?.edges ?? []).find(
          (edge) =>
            edge?.node?.id &&
            !isConfirmedDonghuaOrigin(edge.node.countryOfOrigin) &&
            !isPubliclyBlockedId(edge.node.id, visCtx),
        );
        const bestMedia = topStaffEdge?.node || topCharEdge?.node;
        const mediaTitle =
          bestMedia?.title?.userPreferred ||
          bestMedia?.title?.romaji ||
          bestMedia?.title?.english ||
          "Anime";

        const role = topStaffEdge?.staffRole || (s.primaryOccupations?.[0] ? s.primaryOccupations[0] : "Equipe técnica");

        return {
          id: s.id,
          name: {
            full: s.name?.full || s.name?.userPreferred || "Profissional",
            native: s.name?.native,
            userPreferred: s.name?.userPreferred,
          },
          image: {
            large: s.image?.large,
            medium: s.image?.medium,
          },
          primaryOccupations: s.primaryOccupations || [],
          role,
          anime: bestMedia?.id
            ? {
                id: bestMedia.id,
                title: mediaTitle,
              }
            : null,
        };
      });

      let finalResult: SearchEntitiesResult<SearchPersonItem>;
      if (page === 1) {
        const localStaff = getLocalPeople(clean);
        const seen = new Set<string>();
        const merged: SearchPersonItem[] = [];

        for (const item of [...localStaff, ...items]) {
          const key = String(item.id);
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(item);
          }
        }
        finalResult = { items: merged, page, hasNext };
      } else {
        finalResult = { items, page, hasNext };
      }

      peopleSearchCache.set(cacheKey, { data: finalResult, timestamp: Date.now() });
      enforceEntityCacheLimit(peopleSearchCache);
      return finalResult;
    } catch {
      return await searchPeopleLocalFallback(clean, page, perPage);
    } finally {
      peopleInFlight.delete(cacheKey);
    }
  })();

  peopleInFlight.set(cacheKey, promise);
  return promise;
}

function getLocalPeople(query: string): SearchPersonItem[] {
  try {
    const localAnimes: LocalAnime[] = useHikariStore.getState().animes ?? [];
    const normalized = query
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();

    const visCtx = buildClientVisibilityContext(localAnimes);
    const results: SearchPersonItem[] = [];

    for (const anime of filterPublicAnimes(overlayList([], localAnimes), visCtx)) {
      if (!anime.staff || !Array.isArray(anime.staff)) continue;
      for (const st of anime.staff) {
        const nameLower = (st.name || "").toLowerCase();
        if (nameLower.includes(normalized)) {
          results.push({
            id: st.id,
            name: {
              full: st.name,
              userPreferred: st.name,
            },
            image: st.image ? { large: st.image, medium: st.image } : null,
            role: st.role || "Equipe técnica",
            primaryOccupations: [st.role || "Staff"],
            anime: {
              id: anime.id,
              title: anime.titles.romaji || anime.titles.english || "Anime",
            },
          });
        }
      }
    }

    return results;
  } catch {
    return [];
  }
}

async function searchPeopleLocalFallback(
  query: string,
  page: number,
  perPage: number,
): Promise<SearchEntitiesResult<SearchPersonItem>> {
  let dbResult: SearchEntitiesResult<SearchPersonItem> = {
    items: [],
    page,
    hasNext: false,
  };
  try {
    dbResult = await searchLocalPeopleFn({ data: { query, page, perPage } });
  } catch {
    // fail-open para fallback em store cliente
  }

  const localStoreItems = getLocalPeople(query);
  if (localStoreItems.length === 0) {
    return dbResult;
  }

  if (page === 1) {
    const seen = new Set<string>();
    const merged: SearchPersonItem[] = [];
    for (const item of [...dbResult.items, ...localStoreItems]) {
      const key = String(item.id);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    return {
      items: merged.slice(0, perPage),
      page,
      hasNext: dbResult.hasNext || merged.length > perPage,
    };
  }

  if (dbResult.items.length > 0) {
    return dbResult;
  }

  const start = (page - 1) * perPage;
  const sliced = localStoreItems.slice(start, start + perPage);
  return {
    items: sliced,
    page,
    hasNext: start + perPage < localStoreItems.length,
  };
}

const TENRAI_API = "https://api.tenrai.org/v1";
const KITSU_API = "https://kitsu.io/api/edge";

export interface StudioWorkAnime {
  id: string;
  title: string;
  cover?: string | null;
  format?: string | null;
  year?: number | string | null;
}

export interface DubladorWorkItem {
  id: string;
  anime: {
    id: string;
    title: string;
    cover?: string | null;
    year?: number | string | null;
  };
  character: {
    name: string;
    role?: string | null;
  };
}

export interface StaffWorkItem {
  id: string;
  roleLabel: string;
  anime: {
    id: string;
    title: string;
    cover?: string | null;
    year?: number | string | null;
  };
}

export interface EntityWorksData {
  kind: "studio" | "dublador" | "staff" | "person";
  name: string;
  image?: string | null;
  subtitle?: string | null;
  studioAnimes?: StudioWorkAnime[];
  dubladorWorks?: DubladorWorkItem[];
  staffWorks?: StaffWorkItem[];
  error?: string;
}

const cache = new Map<string, { data: EntityWorksData; timestamp: number }>();
const CACHE_TTL = 1000 * 60 * 15; // 15 minutos

const STUDIO_QUERY = `
  query StudioWorks($search: String, $id: Int) {
    Studio(search: $search, id: $id) {
      id
      name
      isAnimationStudio
      media(sort: [POPULARITY_DESC, START_DATE_DESC], perPage: 30) {
        nodes {
          id
          countryOfOrigin
          title {
            romaji
            english
            userPreferred
          }
          coverImage {
            large
            extraLarge
          }
          format
          startDate {
            year
          }
        }
      }
    }
  }
`;

const PERSON_WORKS_QUERY = `
  query PersonWorks($search: String, $id: Int) {
    Staff(search: $search, id: $id) {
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
      characterMedia(sort: [POPULARITY_DESC, START_DATE_DESC], perPage: 30) {
        edges {
          node {
            id
            countryOfOrigin
            title {
              romaji
              english
              userPreferred
            }
            coverImage {
              large
              extraLarge
            }
            startDate {
              year
            }
          }
          characters {
            id
            name {
              full
              userPreferred
            }
          }
          characterRole
        }
      }
      staffMedia(sort: [POPULARITY_DESC, START_DATE_DESC], perPage: 30) {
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
            coverImage {
              large
              extraLarge
            }
            startDate {
              year
            }
          }
        }
      }
    }
  }
`;

export async function getStudioWorks(
  studioName: string,
  studioId?: string | number | null,
): Promise<EntityWorksData> {
  const cleanName = studioName.trim();
  void studioId;
  const normalizedStudioName = normalizeEntityName(cleanName).replace(/^(?:the )?(?:animation )?studio /, "").trim();
  const cacheKey = `kitsu-studio:${normalizedStudioName}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) return cached.data;

  // Usa exclusivamente hikari-entities + hikari-catalog quando configurado (sem fallback externo em caso de erro).
  const localAttempt = await resolveLocalEntityWorksFirst(
    (mod) =>
      mod.fetchStudioWorksFromDb({
        data: { name: cleanName, id: studioId ?? null },
      }),
    {
      kind: "studio",
      name: cleanName,
      subtitle: "Estúdio de animação",
      studioAnimes: [],
    },
  );
  if (localAttempt.handled) {
    if (!localAttempt.data.error) {
      cache.set(cacheKey, { data: localAttempt.data, timestamp: Date.now() });
    }
    return localAttempt.data;
  }

  try {
    const searchParams = new URLSearchParams({
      q: cleanName,
      role: "studio",
      limit: "25",
      sfw: "true",
    });
    const search = await fetchPublicJson(`${TENRAI_API}/producers?${searchParams}`);
    const producers = Array.isArray(search?.data) ? search.data : [];
    const exact = producers.find((producer: any) =>
      Array.isArray(producer?.titles) &&
      producer.titles.some((title: any) => {
        const candidate = normalizeEntityName(String(title?.title ?? ""));
        const candidateWithoutStudio = candidate.replace(/^(?:the )?(?:animation )?studio /, "").trim();
        return candidate === normalizeEntityName(cleanName) ||
          candidateWithoutStudio === normalizedStudioName;
      }),
    );
    const producerId = Number(exact?.mal_id);
    if (!Number.isSafeInteger(producerId) || producerId <= 0) {
      return {
        kind: "studio",
        name: cleanName,
        subtitle: "Estúdio de animação",
        studioAnimes: [],
      };
    }

    const animeParams = new URLSearchParams({
      producers: String(producerId),
      sfw: "true",
      limit: "24",
      page: "1",
      order_by: "popularity",
      sort: "asc",
    });
    const animeResponse = await fetchPublicJson(`${TENRAI_API}/anime?${animeParams}`);
    const rows = Array.isArray(animeResponse?.data) ? animeResponse.data : [];
    const mapped = await mapMalAnimeList(rows, (row: any) => row?.mal_id);
    const studioAnimes = Array.from(mapped.values())
      .filter((anime) => Boolean(anime.id && anime.title))
      .sort((a, b) => Number(b.year ?? 0) - Number(a.year ?? 0));

    const result: EntityWorksData = {
      kind: "studio",
      name: cleanName,
      subtitle: "Estúdio de animação",
      studioAnimes,
    };
    cache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  } catch (error) {
    console.warn("[getStudioWorks] Falha ao consultar Tenrai/Kitsu:", error);
    return {
      kind: "studio",
      name: cleanName,
      subtitle: "Estúdio de animação",
      studioAnimes: [],
      error: "Não foi possível carregar as produções deste estúdio. Tente novamente.",
    };
  }
}


const personWorksCache = new Map<string, { data: EntityWorksData; timestamp: number }>();
const personWorksInFlight = new Map<string, Promise<EntityWorksData>>();
const PERSON_WORKS_TTL = 1000 * 60 * 15;

export interface EntityWorksServerBridge {
  fetchStudioWorksFromDb: (args: {
    data: { name: string; id: string | number | null };
  }) => Promise<{ configured: boolean; data: EntityWorksData | null }>;
  fetchPersonWorksFromDb: (args: {
    data: { name: string; id: string | number | null; prefer: "dublador" | "staff" };
  }) => Promise<{ configured: boolean; data: EntityWorksData | null }>;
  fetchEntitiesRuntimeConfigured: () => Promise<{ configured: boolean }>;
}

/**
 * Consulta o runtime 4-DB (hikari-entities + hikari-catalog) com falha fechada:
 * - Se configured=true, retorna sempre os dados locais (ou vazio) sem chamadas externas.
 * - Se a server function lançar erro, NUNCA faz fallback para Tenrai/Kitsu a menos
 *   que o servidor confirme explicitamente configured=false.
 */
export async function resolveLocalEntityWorksFirst(
  invoke: (
    mod: EntityWorksServerBridge,
  ) => Promise<{ configured: boolean; data: EntityWorksData | null }>,
  emptyLocalData: EntityWorksData,
  options?: {
    bridgeLoader?: () => Promise<EntityWorksServerBridge>;
    forceBrowserCheck?: boolean;
  },
): Promise<{ handled: true; data: EntityWorksData } | { handled: false }> {
  if (!options?.forceBrowserCheck && typeof window === "undefined") {
    return { handled: false };
  }

  let mod: EntityWorksServerBridge;
  try {
    mod = options?.bridgeLoader
      ? await options.bridgeLoader()
      : await import("@/lib/entity-works.server");
  } catch (error) {
    console.warn(
      "[entity-works] Falha ao carregar bridge local (bloqueando fallback externo):",
      error instanceof Error ? error.message : String(error),
    );
    return {
      handled: true,
      data: {
        ...emptyLocalData,
        error: "Não foi possível carregar os dados do catálogo local. Tente novamente.",
      },
    };
  }

  try {
    const response = await invoke(mod);
    if (response?.configured) {
      return {
        handled: true,
        data: response.data ?? emptyLocalData,
      };
    }
    return { handled: false };
  } catch (error) {
    console.warn(
      "[entity-works] Erro ao consultar hikari-entities (verificando configuração 4-DB):",
      error instanceof Error ? error.message : String(error),
    );
    try {
      const status = await mod.fetchEntitiesRuntimeConfigured();
      if (status && status.configured === false) {
        return { handled: false };
      }
    } catch {
      // Falha fechada: se não for possível confirmar configured=false, ZERO fallback externo.
    }
    return {
      handled: true,
      data: {
        ...emptyLocalData,
        error: "Não foi possível carregar os dados do catálogo local. Tente novamente.",
      },
    };
  }
}

function normalizeEntityName(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

async function fetchPublicJson(url: string): Promise<any> {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} em ${new URL(url).pathname}`);
  return response.json();
}

async function resolveTenraiPersonId(name: string): Promise<number | null> {
  const params = new URLSearchParams({ q: name });
  const json = await fetchPublicJson(`${TENRAI_API}/people?${params}`);
  const rows = Array.isArray(json?.data) ? json.data : [];
  const target = normalizeEntityName(name);
  const targetTokens = target.split(" ").filter(Boolean).sort().join(" ");
  const exact = rows.find((row: any) => {
    const candidates = [
      row?.name,
      ...(Array.isArray(row?.alternate_names) ? row.alternate_names : []),
    ].filter((value) => typeof value === "string");
    return candidates.some((candidate: string) => {
      const normalized = normalizeEntityName(candidate);
      return normalized === target ||
        normalized.split(" ").filter(Boolean).sort().join(" ") === targetTokens;
    });
  });
  const id = Number(exact?.mal_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function mapMalAnimeToKitsu(malId: number): Promise<StudioWorkAnime | null> {
  const params = new URLSearchParams({
    "filter[externalSite]": "myanimelist/anime",
    "filter[externalId]": String(malId),
    include: "item",
  });
  const json = await fetchPublicJson(`${KITSU_API}/mappings?${params}`);
  const mapping = Array.isArray(json?.data) ? json.data.find((row: any) =>
    row?.attributes?.externalSite === "myanimelist/anime" &&
    String(row?.attributes?.externalId) === String(malId) &&
    row?.relationships?.item?.data?.type === "anime",
  ) : null;
  const kitsuId = String(mapping?.relationships?.item?.data?.id ?? "");
  if (!kitsuId) return null;

  const included = Array.isArray(json?.included) ? json.included : [];
  let anime = included.find((row: any) =>
    row?.type === "anime" && String(row?.id) === kitsuId,
  );
  if (!anime) {
    const detail = await fetchPublicJson(`${KITSU_API}/anime/${encodeURIComponent(kitsuId)}`);
    anime = detail?.data?.type === "anime" ? detail.data : null;
  }
  if (!anime) return null;

  const attrs = anime.attributes ?? {};
  const titles = attrs.titles ?? {};
  const poster = attrs.posterImage ?? {};
  const title = String(
    attrs.canonicalTitle || titles.en || titles.en_jp || titles.ja_jp || "Anime",
  ).trim();
  const yearValue = attrs.startDate ? Number(String(attrs.startDate).slice(0, 4)) : null;

  return {
    id: kitsuId,
    title,
    cover: poster.large || poster.medium || poster.small || poster.original || null,
    format: attrs.subtype || "Anime",
    year: Number.isFinite(yearValue) && yearValue! > 0 ? yearValue : null,
  };
}

async function mapMalAnimeList<T>(
  rows: T[],
  getMalId: (row: T) => unknown,
): Promise<Map<number, StudioWorkAnime>> {
  const ids = Array.from(new Set(rows.map((row) => Number(getMalId(row))).filter(
    (id) => Number.isSafeInteger(id) && id > 0,
  ))).slice(0, 24);
  const mapped = new Map<number, StudioWorkAnime>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(8, ids.length) }, async () => {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      try {
        const anime = await mapMalAnimeToKitsu(id);
        if (anime) mapped.set(id, anime);
      } catch (error) {
        console.warn("[entity-works] Falha ao mapear anime MAL para Kitsu:", id, error);
      }
    }
  });
  await Promise.all(workers);
  return mapped;
}

export async function getPersonWorks(
  personName: string,
  personId?: string | number | null,
  prefer: "dublador" | "staff" = "dublador",
): Promise<EntityWorksData> {
  const cleanName = personName.trim();
  // IDs recebidos pela tela vêm do Kitsu; não são MAL People IDs.
  // Resolve sempre pelo nome exato na Tenrai para evitar consultar a pessoa errada.
  void personId;
  const cacheKey = `kitsu-person:${prefer}:${normalizeEntityName(cleanName)}`;
  const cached = personWorksCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < PERSON_WORKS_TTL) return cached.data;
  const pending = personWorksInFlight.get(cacheKey);
  if (pending) return pending;

  const request = (async (): Promise<EntityWorksData> => {
    // Usa exclusivamente hikari-entities + hikari-catalog quando configurado (sem fallback externo em caso de erro).
    const localAttempt = await resolveLocalEntityWorksFirst(
      (mod) =>
        mod.fetchPersonWorksFromDb({
          data: { name: cleanName, id: personId ?? null, prefer },
        }),
      {
        kind: prefer,
        name: cleanName,
        subtitle:
          prefer === "dublador"
            ? "Dublador(a) / Ator de voz"
            : "Direção e equipe técnica",
        dubladorWorks: [],
        staffWorks: [],
      },
    );
    if (localAttempt.handled) {
      return localAttempt.data;
    }

    try {
      const malPersonId = await resolveTenraiPersonId(cleanName);
      if (!malPersonId) {
        return {
          kind: prefer,
          name: cleanName,
          subtitle: prefer === "dublador" ? "Dublador(a) / Ator de voz" : "Direção e equipe técnica",
          dubladorWorks: [],
          staffWorks: [],
        };
      }

      const endpoint = prefer === "dublador" ? "voices" : "anime";
      const params = new URLSearchParams({ sfw: "true" });
      const json = await fetchPublicJson(`${TENRAI_API}/people/${malPersonId}/${endpoint}?${params}`);
      const rows = Array.isArray(json?.data) ? json.data : [];
      const mapped = await mapMalAnimeList(rows, (row: any) => row?.anime?.mal_id);

      if (prefer === "dublador") {
        const dubladorWorks: DubladorWorkItem[] = [];
        for (let index = 0; index < rows.length; index++) {
          const row: any = rows[index];
          const malAnimeId = Number(row?.anime?.mal_id);
          const anime = mapped.get(malAnimeId);
          if (!anime) continue;
          dubladorWorks.push({
            id: `${anime.id}-${row?.character?.mal_id ?? index}`,
            anime: {
              id: anime.id,
              title: anime.title,
              cover: anime.cover,
              year: anime.year,
            },
            character: {
              name: String(row?.character?.name || "Personagem"),
              role: String(row?.role || "Secundário"),
            },
          });
        }
        const unique = Array.from(new Map(dubladorWorks.map((work) => [work.id, work])).values());
        return {
          kind: "dublador",
          name: cleanName,
          subtitle: "Dublador(a) / Ator de voz",
          dubladorWorks: unique,
        };
      }

      const staffWorks: StaffWorkItem[] = [];
      for (let index = 0; index < rows.length; index++) {
        const row: any = rows[index];
        const malAnimeId = Number(row?.anime?.mal_id);
        const anime = mapped.get(malAnimeId);
        if (!anime) continue;
        staffWorks.push({
          id: `${anime.id}-${index}`,
          roleLabel: String(row?.position || "Equipe técnica"),
          anime: {
            id: anime.id,
            title: anime.title,
            cover: anime.cover,
            year: anime.year,
          },
        });
      }
      const unique = Array.from(new Map(staffWorks.map((work) => [work.anime.id, work])).values());
      return {
        kind: "staff",
        name: cleanName,
        subtitle: "Direção e equipe técnica",
        staffWorks: unique,
      };
    } catch (error) {
      console.warn("[getPersonWorks] Falha ao consultar Tenrai/Kitsu:", error);
      return {
        kind: prefer,
        name: cleanName,
        subtitle: prefer === "dublador" ? "Dublador(a) / Ator de voz" : "Direção e equipe técnica",
        dubladorWorks: [],
        staffWorks: [],
        error: "Não foi possível carregar os animes relacionados. Tente novamente.",
      };
    }
  })();

  personWorksInFlight.set(cacheKey, request);
  try {
    const result = await request;
    personWorksCache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  } finally {
    personWorksInFlight.delete(cacheKey);
  }
}

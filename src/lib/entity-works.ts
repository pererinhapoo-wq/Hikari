import {
  isConfirmedDonghuaOrigin,
  isPubliclyBlockedId,
} from "@/lib/public-visibility";

const ANILIST_ENDPOINT = "/api-anilist";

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
  const cacheKey = `studio:${studioId || studioName.trim().toLowerCase()}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }

  const cleanName = studioName.trim();
  const numericId = studioId ? Number(studioId) : undefined;
  const variables = Number.isFinite(numericId) && numericId! > 0
    ? { id: numericId }
    : { search: cleanName };

  try {
    const res = await fetch(ANILIST_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        query: STUDIO_QUERY,
        variables,
      }),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const json = await res.json();
    const studio = json?.data?.Studio;
    const mediaNodes: any[] = studio?.media?.nodes ?? [];

    const studioAnimes: StudioWorkAnime[] = mediaNodes
      .filter(
        (m: any) =>
          m?.id &&
          !isConfirmedDonghuaOrigin(m.countryOfOrigin) &&
          !isPubliclyBlockedId(m.id),
      )
      .map((m: any) => ({
        id: String(m.id),
        title: m.title?.romaji || m.title?.userPreferred || m.title?.english || "Anime",
        cover: m.coverImage?.large || m.coverImage?.extraLarge || null,
        format: m.format || "TV",
        year: m.startDate?.year ?? null,
      }));

    const result: EntityWorksData = {
      kind: "studio",
      name: studio?.name || cleanName,
      subtitle: studio?.isAnimationStudio ? "Estúdio Principal de Animação" : "Estúdio de Animação",
      studioAnimes,
    };

    cache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  } catch (err) {
    console.warn("[getStudioWorks] Falha ao consultar AniList:", err);
    return {
      kind: "studio",
      name: cleanName,
      subtitle: "Estúdio de animação",
      studioAnimes: [],
    };
  }
}

const TENRAI_API = "https://api.tenrai.org/v1";
const KITSU_API = "https://kitsu.io/api/edge";
const personWorksCache = new Map<string, { data: EntityWorksData; timestamp: number }>();
const personWorksInFlight = new Map<string, Promise<EntityWorksData>>();
const PERSON_WORKS_TTL = 1000 * 60 * 15;

function normalizeEntityName(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

async function fetchPublicJson(url: string): Promise<any> {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(\`HTTP \${response.status} em \${new URL(url).pathname}\`);
  return response.json();
}

async function resolveTenraiPersonId(name: string): Promise<number | null> {
  const params = new URLSearchParams({ q: name });
  const json = await fetchPublicJson(\`\${TENRAI_API}/people?\${params}\`);
  const rows = Array.isArray(json?.data) ? json.data : [];
  const exact = rows.find((row: any) =>
    normalizeEntityName(String(row?.name ?? "")) === normalizeEntityName(name),
  );
  const id = Number(exact?.mal_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function mapMalAnimeToKitsu(malId: number): Promise<StudioWorkAnime | null> {
  const params = new URLSearchParams({
    "filter[externalSite]": "myanimelist/anime",
    "filter[externalId]": String(malId),
    include: "item",
  });
  const json = await fetchPublicJson(\`\${KITSU_API}/mappings?\${params}\`);
  const mapping = Array.isArray(json?.data) ? json.data.find((row: any) =>
    row?.attributes?.externalSite === "myanimelist/anime" &&
    String(row?.attributes?.externalId) === String(malId) &&
    row?.relationships?.item?.data?.type === "anime",
  ) : null;
  const kitsuId = String(mapping?.relationships?.item?.data?.id ?? "");
  if (!kitsuId) return null;

  const included = Array.isArray(json?.included) ? json.included : [];
  const anime = included.find((row: any) =>
    row?.type === "anime" && String(row?.id) === kitsuId,
  );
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
  )));
  const mapped = new Map<number, StudioWorkAnime>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, ids.length) }, async () => {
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
  const numericId = Number(personId);
  const cacheKey = \`kitsu-person:\${prefer}:\${Number.isSafeInteger(numericId) && numericId > 0 ? numericId : normalizeEntityName(cleanName)}\`;
  const cached = personWorksCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < PERSON_WORKS_TTL) return cached.data;
  const pending = personWorksInFlight.get(cacheKey);
  if (pending) return pending;

  const request = (async (): Promise<EntityWorksData> => {
    try {
      const malPersonId =
        Number.isSafeInteger(numericId) && numericId > 0
          ? numericId
          : await resolveTenraiPersonId(cleanName);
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
      const json = await fetchPublicJson(\`\${TENRAI_API}/people/\${malPersonId}/\${endpoint}?\${params}\`);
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
            id: \`\${anime.id}-\${row?.character?.mal_id ?? index}\`,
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
          id: \`\${anime.id}-\${index}\`,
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

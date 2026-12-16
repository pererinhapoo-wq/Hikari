import {
  isConfirmedDonghuaOrigin,
  isPubliclyBlockedId,
} from "@/lib/public-visibility";
import { isExternalAniListEnabled } from "@/lib/anilist-mode";
import { getSql } from "@/lib/db";

const ANILIST_ENDPOINT = "https://graphql.anilist.co";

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
  if (!isExternalAniListEnabled()) {
    try {
      const sql = await getSql();
      const sId = studioId != null ? String(studioId) : undefined;
      const rows = await sql<{
        id: string;
        title: string;
        cover: string | null;
        format: string | null;
        year: number | null;
      }>`
        SELECT DISTINCT ca."id", ca."title", ca."cover", ca."format", ca."year"
        FROM "catalog_anime" ca
        INNER JOIN "anime_studio" ans ON ans."animeId" = ca."id"
        INNER JOIN "catalog_studio" cs ON cs."id" = ans."studioId"
        WHERE (${sId != null ? sql`cs."id" = ${sId} OR` : sql``} cs."name" ILIKE ${`%${cleanName}%`})
          AND ca."archived_at" IS NULL
        ORDER BY ca."year" DESC NULLS LAST
        LIMIT 30
      `;
      const studioAnimes: StudioWorkAnime[] = rows.map((r) => ({
        id: String(r.id),
        title: r.title || "Anime",
        cover: r.cover || null,
        format: r.format || "TV",
        year: r.year ?? null,
      }));
      const result: EntityWorksData = {
        kind: "studio",
        name: cleanName,
        subtitle: "Estúdio de animação",
        studioAnimes,
      };
      cache.set(cacheKey, { data: result, timestamp: Date.now() });
      return result;
    } catch (err) {
      console.warn("[getStudioWorks] Falha ao consultar banco local:", err);
    }

    return {
      kind: "studio",
      name: cleanName,
      subtitle: "Estúdio de animação",
      studioAnimes: [],
    };
  }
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

export async function getPersonWorks(
  personName: string,
  personId?: string | number | null,
  prefer: "dublador" | "staff" = "dublador",
): Promise<EntityWorksData> {
  const cacheKey = `person:${prefer}:${personId || personName.trim().toLowerCase()}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }

  const cleanName = personName.trim();
  if (!isExternalAniListEnabled()) {
    try {
      const sql = await getSql();
      const pId = personId != null ? String(personId) : undefined;

      if (prefer === "dublador") {
        const rows = await sql<{
          animeId: string;
          animeTitle: string;
          cover: string | null;
          year: number | null;
          charName: string;
          role: string | null;
          personName: string;
          personImage: string | null;
        }>`
          SELECT
            ca."id" AS "animeId",
            ca."title" AS "animeTitle",
            ca."cover",
            ca."year",
            cc."name" AS "charName",
            ac."role",
            cp."name" AS "personName",
            cp."imageUrl" AS "personImage"
          FROM "character_voice_actor" cva
          INNER JOIN "catalog_anime" ca ON ca."id" = cva."animeId"
          INNER JOIN "catalog_character" cc ON cc."id" = cva."characterId"
          INNER JOIN "anime_character" ac ON ac."animeId" = cva."animeId" AND ac."characterId" = cva."characterId"
          INNER JOIN "catalog_person" cp ON cp."id" = cva."personId"
          WHERE (${pId != null ? sql`cp."id" = ${pId} OR` : sql``} cp."name" ILIKE ${`%${cleanName}%`})
            AND ca."archived_at" IS NULL
          ORDER BY ca."year" DESC NULLS LAST
          LIMIT 30
        `;

        const dubladorWorks: DubladorWorkItem[] = rows.map((r, i) => ({
          id: `${r.animeId}-${i}`,
          anime: {
            id: String(r.animeId),
            title: r.animeTitle || "Anime",
            cover: r.cover || null,
            year: r.year ?? null,
          },
          character: {
            name: r.charName || "Personagem",
            role: r.role || "Secundário",
          },
        }));

        const resolvedName = rows[0]?.personName || cleanName;
        const personImage = rows[0]?.personImage || null;

        const result: EntityWorksData = {
          kind: "dublador",
          name: resolvedName,
          image: personImage,
          subtitle: "Dublador(a) / Ator de voz",
          dubladorWorks,
        };
        cache.set(cacheKey, { data: result, timestamp: Date.now() });
        return result;
      } else {
        const rows = await sql<{
          animeId: string;
          animeTitle: string;
          cover: string | null;
          year: number | null;
          role: string;
          personName: string;
          personImage: string | null;
        }>`
          SELECT
            ca."id" AS "animeId",
            ca."title" AS "animeTitle",
            ca."cover",
            ca."year",
            ast."role",
            cp."name" AS "personName",
            cp."imageUrl" AS "personImage"
          FROM "anime_staff" ast
          INNER JOIN "catalog_anime" ca ON ca."id" = ast."animeId"
          INNER JOIN "catalog_person" cp ON cp."id" = ast."personId"
          WHERE (${pId != null ? sql`cp."id" = ${pId} OR` : sql``} cp."name" ILIKE ${`%${cleanName}%`})
            AND ca."archived_at" IS NULL
          ORDER BY ca."year" DESC NULLS LAST
          LIMIT 30
        `;

        const staffWorks: StaffWorkItem[] = rows.map((r, i) => ({
          id: `${r.animeId}-${i}`,
          roleLabel: r.role || "Equipe técnica",
          anime: {
            id: String(r.animeId),
            title: r.animeTitle || "Anime",
            cover: r.cover || null,
            year: r.year ?? null,
          },
        }));

        const resolvedName = rows[0]?.personName || cleanName;
        const personImage = rows[0]?.personImage || null;

        const result: EntityWorksData = {
          kind: "staff",
          name: resolvedName,
          image: personImage,
          subtitle: "Direção e equipe técnica",
          staffWorks,
        };
        cache.set(cacheKey, { data: result, timestamp: Date.now() });
        return result;
      }
    } catch (err) {
      console.warn("[getPersonWorks] Falha ao consultar banco local:", err);
    }

    return {
      kind: prefer === "dublador" ? "dublador" : "staff",
      name: cleanName,
      subtitle:
        prefer === "dublador"
          ? "Dublador / Seiyū"
          : "Equipe Técnica / Staff",
      dubladorWorks: [],
      staffWorks: [],
    };
  }
  const numericId = personId ? Number(personId) : undefined;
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
        query: PERSON_WORKS_QUERY,
        variables,
      }),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const json = await res.json();
    const staff = json?.data?.Staff;
    const resolvedName = staff?.name?.full || staff?.name?.userPreferred || cleanName;
    const personImage = staff?.image?.large || staff?.image?.medium || null;

    const dubladorWorks: DubladorWorkItem[] = [];
    const charEdges: any[] = staff?.characterMedia?.edges ?? [];
    for (let i = 0; i < charEdges.length; i++) {
      const edge = charEdges[i];
      const node = edge?.node;
      if (!node) continue;
      if (
        isConfirmedDonghuaOrigin(node.countryOfOrigin) ||
        isPubliclyBlockedId(node.id)
      ) {
        continue;
      }
      const char = edge?.characters?.[0];
      dubladorWorks.push({
        id: `${node.id}-${char?.id || i}`,
        anime: {
          id: String(node.id),
          title: node.title?.romaji || node.title?.userPreferred || node.title?.english || "Anime",
          cover: node.coverImage?.large || node.coverImage?.extraLarge || null,
          year: node.startDate?.year ?? null,
        },
        character: {
          name: char?.name?.full || char?.name?.userPreferred || "Personagem",
          role: edge?.characterRole || "Secundário",
        },
      });
    }

    const staffWorks: StaffWorkItem[] = [];
    const staffEdges: any[] = staff?.staffMedia?.edges ?? [];
    for (let i = 0; i < staffEdges.length; i++) {
      const edge = staffEdges[i];
      const node = edge?.node;
      if (!node) continue;
      if (
        isConfirmedDonghuaOrigin(node.countryOfOrigin) ||
        isPubliclyBlockedId(node.id)
      ) {
        continue;
      }
      staffWorks.push({
        id: `${node.id}-${i}`,
        roleLabel: edge.staffRole || "Equipe técnica",
        anime: {
          id: String(node.id),
          title: node.title?.romaji || node.title?.userPreferred || node.title?.english || "Anime",
          cover: node.coverImage?.large || node.coverImage?.extraLarge || null,
          year: node.startDate?.year ?? null,
        },
      });
    }

    const result: EntityWorksData = {
      kind: prefer === "dublador" ? "dublador" : "staff",
      name: resolvedName,
      image: personImage,
      subtitle: prefer === "dublador" ? "Dublador(a) / Ator de voz" : "Direção e equipe técnica",
      dubladorWorks,
      staffWorks,
    };

    cache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  } catch (err) {
    console.warn("[getPersonWorks] Falha ao consultar AniList:", err);
    return {
      kind: prefer === "dublador" ? "dublador" : "staff",
      name: cleanName,
      subtitle: prefer === "dublador" ? "Dublador(a)" : "Equipe técnica",
      dubladorWorks: [],
      staffWorks: [],
    };
  }
}

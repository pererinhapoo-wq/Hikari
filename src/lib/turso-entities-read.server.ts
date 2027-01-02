import type { Client } from "@libsql/client/web";
import type {
  DubladorWorkItem,
  EntityWorksData,
  StaffWorkItem,
  StudioWorkAnime,
} from "@/lib/entity-works";
import {
  getTursoCatalogPrimaryClient,
  readTursoCatalogPrimaryConfig,
} from "@/lib/turso-catalog";
import {
  getTursoEntitiesClient,
  readTursoEntitiesConfig,
  type TursoEntitiesEnv,
} from "@/lib/turso-entities";
import type { AnimeCharacter, AnimeStaff } from "@/lib/types";

export interface EntitiesReadOptions {
  entitiesClientOverride?: Client | null;
  catalogClientOverride?: Client | null;
  envOverride?: TursoEntitiesEnv;
  limit?: number;
}

export interface EntitiesAnimeCreditsResult {
  studios: string[];
  companies: Array<{ id: string; name: string; role: string }>;
  characters: AnimeCharacter[];
  staff: AnimeStaff[];
  anilistId?: number;
  malId?: number;
  kitsuId?: number;
  resolvedAnimeId?: string;
}

function normalizeLookupName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function parseNumericEntityId(id: string): number {
  const match = String(id).match(/(\d+)$/);
  const num = match ? Number(match[1]) : 0;
  return Number.isSafeInteger(num) && num > 0 ? num : 0;
}

function getEntitiesClient(options?: EntitiesReadOptions): Client | null {
  if (options?.entitiesClientOverride !== undefined) {
    return options.entitiesClientOverride;
  }
  return getTursoEntitiesClient({
    ...(options?.envOverride ? { envOverride: options.envOverride } : {}),
  });
}

function getCatalogClient(options?: EntitiesReadOptions): Client | null {
  if (options?.catalogClientOverride !== undefined) {
    return options.catalogClientOverride;
  }
  return getTursoCatalogPrimaryClient({
    envOverride: options?.envOverride as Record<string, string | undefined> | undefined,
  });
}

export function isFourDbEntitiesRuntimeReady(envOverride?: TursoEntitiesEnv): boolean {
  return (
    readTursoEntitiesConfig(envOverride).configured &&
    readTursoCatalogPrimaryConfig(
      envOverride as Record<string, string | undefined> | undefined,
    ).configured
  );
}

interface CatalogAnimeSummary {
  id: string;
  title: string;
  cover: string | null;
  format: string | null;
  year: number | null;
  popularity: number;
  kitsuId: number | null;
  malId: number | null;
  anilistId: number | null;
}

async function fetchCatalogSummariesByIds(
  catalogClient: Client | null,
  animeIds: string[],
): Promise<Map<string, CatalogAnimeSummary>> {
  const result = new Map<string, CatalogAnimeSummary>();
  if (!catalogClient || animeIds.length === 0) return result;

  const unique = Array.from(new Set(animeIds.filter(Boolean)));
  const chunkSize = 80;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await catalogClient.execute({
      sql: `SELECT "id", "title", "cover", "format", "year", "popularity", "kitsuId", "malId", "anilistId"
            FROM "catalog_anime"
            WHERE "id" IN (${placeholders}) AND "hidden" = 0 AND "archived_at" IS NULL`,
      args: chunk,
    });
    for (const raw of res.rows) {
      const row = raw as Record<string, unknown>;
      const id = String(row.id ?? "");
      if (!id) continue;
      result.set(id, {
        id,
        title: String(row.title ?? "Anime"),
        cover: typeof row.cover === "string" && row.cover.trim() ? row.cover.trim() : null,
        format: typeof row.format === "string" && row.format.trim() ? row.format.trim() : null,
        year: typeof row.year === "number" ? row.year : null,
        popularity: typeof row.popularity === "number" ? row.popularity : 0,
        kitsuId: typeof row.kitsuId === "number" ? row.kitsuId : null,
        malId: typeof row.malId === "number" ? row.malId : null,
        anilistId: typeof row.anilistId === "number" ? row.anilistId : null,
      });
    }
  }
  return result;
}

async function resolveCanonicalAnimeRecord(
  catalogClient: Client | null,
  input: {
    animeId?: string;
    kitsuId?: number;
    malId?: number;
    anilistId?: number;
  },
): Promise<{
  id: string;
  kitsuId?: number;
  malId?: number;
  anilistId?: number;
} | null> {
  const cleanId = input.animeId?.trim();
  if (cleanId && catalogClient) {
    const byId = await catalogClient.execute({
      sql: `SELECT "id", "kitsuId", "malId", "anilistId"
            FROM "catalog_anime"
            WHERE "id" = ?
            LIMIT 1`,
      args: [cleanId],
    });
    if (byId.rows.length > 0) {
      const r = byId.rows[0] as Record<string, unknown>;
      return {
        id: String(r.id),
        kitsuId: typeof r.kitsuId === "number" ? r.kitsuId : undefined,
        malId: typeof r.malId === "number" ? r.malId : undefined,
        anilistId: typeof r.anilistId === "number" ? r.anilistId : undefined,
      };
    }
  }

  // Um UUID Hikari fornecido pela página é a identidade canônica.
  // Nunca substituí-lo por um ID legado encontrado via Kitsu/MAL/AniList.
  const isHikariUuid = Boolean(
    cleanId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(cleanId),
  );
  if (cleanId && isHikariUuid) {
    return {
      id: cleanId,
      kitsuId: input.kitsuId,
      malId: input.malId,
      anilistId: input.anilistId,
    };
  }

  if (catalogClient) {
    const lookupChecks: Array<{ col: "kitsuId" | "malId" | "anilistId"; val: number }> = [];
    if (input.kitsuId && input.kitsuId > 0) lookupChecks.push({ col: "kitsuId", val: input.kitsuId });
    if (input.malId && input.malId > 0) lookupChecks.push({ col: "malId", val: input.malId });
    if (input.anilistId && input.anilistId > 0) lookupChecks.push({ col: "anilistId", val: input.anilistId });

    for (const check of lookupChecks) {
      const res = await catalogClient.execute({
        sql: `SELECT "id", "kitsuId", "malId", "anilistId"
              FROM "catalog_anime"
              WHERE "${check.col}" = ?
              LIMIT 1`,
        args: [check.val],
      });
      if (res.rows.length > 0) {
        const r = res.rows[0] as Record<string, unknown>;
        return {
          id: String(r.id),
          kitsuId: typeof r.kitsuId === "number" ? r.kitsuId : undefined,
          malId: typeof r.malId === "number" ? r.malId : undefined,
          anilistId: typeof r.anilistId === "number" ? r.anilistId : undefined,
        };
      }
    }
  }

  if (cleanId) {
    return {
      id: cleanId,
      kitsuId: input.kitsuId,
      malId: input.malId,
      anilistId: input.anilistId,
    };
  }
  if (input.kitsuId && input.kitsuId > 0) {
    return {
      id: `kitsu-${input.kitsuId}`,
      kitsuId: input.kitsuId,
      malId: input.malId,
      anilistId: input.anilistId,
    };
  }
  return null;
}

/**
 * Lê personagens, dubladores, equipe técnica, estúdios e empresas diretamente de
 * hikari-entities (zero API externa, zero JOIN cross-DB).
 */
export async function getAnimeCreditsFromEntitiesDb(
  input: {
    animeId?: string;
    kitsuId?: number;
    malId?: number;
    anilistId?: number;
  },
  options?: EntitiesReadOptions,
): Promise<EntitiesAnimeCreditsResult | null> {
  const entitiesClient = getEntitiesClient(options);
  if (!entitiesClient) return null;
  const catalogClient = getCatalogClient(options);

  const canonical = await resolveCanonicalAnimeRecord(catalogClient, input);
  if (!canonical) return null;

  const [charsRes, vaRes, staffRes, studiosRes, companiesRes] = await Promise.all([
    entitiesClient.execute({
      sql: `SELECT ac."characterId", ac."role", c."name", c."nativeName", c."imageUrl"
            FROM "anime_character" ac
            INNER JOIN "catalog_character" c ON c."id" = ac."characterId"
            WHERE ac."animeId" = ?
            ORDER BY CASE ac."role" WHEN 'main' THEN 0 WHEN 'supporting' THEN 1 ELSE 2 END, c."name" ASC`,
      args: [canonical.id],
    }),
    entitiesClient.execute({
      sql: `SELECT cva."characterId", cva."personId", cva."language", p."name", p."nativeName", p."imageUrl"
            FROM "character_voice_actor" cva
            INNER JOIN "catalog_person" p ON p."id" = cva."personId"
            WHERE cva."animeId" = ?`,
      args: [canonical.id],
    }),
    entitiesClient.execute({
      sql: `SELECT s."personId", s."role", p."name", p."imageUrl"
            FROM "anime_staff" s
            INNER JOIN "catalog_person" p ON p."id" = s."personId"
            WHERE s."animeId" = ?
            ORDER BY p."name" ASC, s."role" ASC`,
      args: [canonical.id],
    }),
    entitiesClient.execute({
      sql: `SELECT st."name", ast."isMain"
            FROM "anime_studio" ast
            INNER JOIN "catalog_studio" st ON st."id" = ast."studioId"
            WHERE ast."animeId" = ?
            ORDER BY ast."isMain" DESC, st."name" ASC`,
      args: [canonical.id],
    }),
    entitiesClient.execute({
      sql: `SELECT c."id", c."name", ac."role"
            FROM "anime_company" ac
            INNER JOIN "catalog_company" c ON c."id" = ac."companyId"
            WHERE ac."animeId" = ?
            ORDER BY ac."role" ASC, c."name" ASC`,
      args: [canonical.id],
    }),
  ]);

  const vaByChar = new Map<string, AnimeCharacter["voiceActors"]>();
  for (const raw of vaRes.rows) {
    const r = raw as Record<string, unknown>;
    const charId = String(r.characterId ?? "");
    if (!charId) continue;
    const list = vaByChar.get(charId) ?? [];
    list.push({
      id: parseNumericEntityId(String(r.personId ?? "")),
      name: {
        full: String(r.name ?? ""),
        native: typeof r.nativeName === "string" && r.nativeName ? r.nativeName : undefined,
      },
      image: typeof r.imageUrl === "string" && r.imageUrl ? r.imageUrl : undefined,
      language: typeof r.language === "string" ? r.language : null,
    });
    vaByChar.set(charId, list);
  }

  const characters: AnimeCharacter[] = charsRes.rows.map((raw) => {
    const r = raw as Record<string, unknown>;
    const charId = String(r.characterId ?? "");
    const rawRole = String(r.role ?? "supporting").toUpperCase();
    const voiceActors = vaByChar.get(charId) ?? [];
    return {
      id: parseNumericEntityId(charId),
      role: rawRole,
      name: {
        full: String(r.name ?? ""),
        native: typeof r.nativeName === "string" && r.nativeName ? r.nativeName : undefined,
      },
      image: typeof r.imageUrl === "string" && r.imageUrl ? r.imageUrl : undefined,
      voiceActors,
    };
  });

  const staff: AnimeStaff[] = staffRes.rows.map((raw) => {
    const r = raw as Record<string, unknown>;
    return {
      id: parseNumericEntityId(String(r.personId ?? "")),
      role: String(r.role ?? "Equipe técnica"),
      name: String(r.name ?? ""),
      image: typeof r.imageUrl === "string" && r.imageUrl ? r.imageUrl : undefined,
    };
  });

  const studios: string[] = studiosRes.rows
    .map((raw) => String((raw as Record<string, unknown>).name ?? "").trim())
    .filter(Boolean);

  const companies = companiesRes.rows.map((raw) => {
    const r = raw as Record<string, unknown>;
    return {
      id: String(r.id ?? ""),
      name: String(r.name ?? ""),
      role: String(r.role ?? "producer"),
    };
  });

  if (
    characters.length === 0 &&
    staff.length === 0 &&
    studios.length === 0 &&
    companies.length === 0
  ) {
    return null;
  }

  return {
    studios,
    companies,
    characters,
    staff,
    anilistId: canonical.anilistId,
    malId: canonical.malId,
    kitsuId: canonical.kitsuId,
    resolvedAnimeId: canonical.id,
  };
}

/**
 * Consulta produções de um estúdio exclusivamente em hikari-entities + hikari-catalog.
 */
export async function getStudioWorksFromEntitiesDb(
  studioName: string,
  studioId?: string | number | null,
  options?: EntitiesReadOptions,
): Promise<EntityWorksData | null> {
  const entitiesClient = getEntitiesClient(options);
  if (!entitiesClient) return null;
  const catalogClient = getCatalogClient(options);
  const cleanName = studioName.trim();
  const limit = Math.max(1, Math.min(120, options?.limit ?? 60));

  let matchedStudioId: string | null = null;
  let matchedName = cleanName;
  let matchedLogo: string | null = null;

  if (studioId !== null && studioId !== undefined && String(studioId).trim()) {
    const rawId = String(studioId).trim();
    const candidates = rawId.startsWith("kitsu-studio-")
      ? [rawId]
      : [rawId, `kitsu-studio-${rawId}`];
    for (const cid of candidates) {
      const res = await entitiesClient.execute({
        sql: `SELECT "id", "name", "logoUrl" FROM "catalog_studio" WHERE "id" = ? LIMIT 1`,
        args: [cid],
      });
      if (res.rows.length > 0) {
        const r = res.rows[0] as Record<string, unknown>;
        matchedStudioId = String(r.id);
        matchedName = String(r.name ?? cleanName);
        matchedLogo = typeof r.logoUrl === "string" ? r.logoUrl : null;
        break;
      }
    }
  }

  if (!matchedStudioId && cleanName) {
    const exact = await entitiesClient.execute({
      sql: `SELECT "id", "name", "logoUrl" FROM "catalog_studio" WHERE lower("name") = lower(?) LIMIT 1`,
      args: [cleanName],
    });
    if (exact.rows.length > 0) {
      const r = exact.rows[0] as Record<string, unknown>;
      matchedStudioId = String(r.id);
      matchedName = String(r.name ?? cleanName);
      matchedLogo = typeof r.logoUrl === "string" ? r.logoUrl : null;
    } else {
      const targetNorm = normalizeLookupName(cleanName);
      const allRes = await entitiesClient.execute(
        `SELECT "id", "name", "logoUrl" FROM "catalog_studio"`,
      );
      for (const raw of allRes.rows) {
        const r = raw as Record<string, unknown>;
        if (normalizeLookupName(String(r.name ?? "")) === targetNorm) {
          matchedStudioId = String(r.id);
          matchedName = String(r.name ?? cleanName);
          matchedLogo = typeof r.logoUrl === "string" ? r.logoUrl : null;
          break;
        }
      }
    }
  }

  if (!matchedStudioId) {
    return {
      kind: "studio",
      name: cleanName,
      subtitle: "Estúdio de animação",
      studioAnimes: [],
    };
  }

  const relRes = await entitiesClient.execute({
    sql: `SELECT "animeId", "isMain" FROM "anime_studio" WHERE "studioId" = ? LIMIT ?`,
    args: [matchedStudioId, limit],
  });
  const animeIds = relRes.rows.map((raw) => String((raw as Record<string, unknown>).animeId ?? "")).filter(Boolean);
  const summaries = await fetchCatalogSummariesByIds(catalogClient, animeIds);

  const studioAnimes: StudioWorkAnime[] = animeIds
    .map((id) => summaries.get(id))
    .filter((s): s is CatalogAnimeSummary => Boolean(s))
    .sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || b.popularity - a.popularity)
    .map((s) => ({
      id: s.id,
      title: s.title,
      cover: s.cover,
      format: s.format,
      year: s.year,
    }));

  return {
    kind: "studio",
    name: matchedName,
    image: matchedLogo,
    subtitle: "Estúdio de animação",
    studioAnimes,
  };
}

/**
 * Consulta animes associados a uma empresa (producer/licensor/distributor) exclusivamente nos 4 bancos.
 */
export async function getCompanyWorksFromEntitiesDb(
  companyName: string,
  companyId?: string | number | null,
  options?: EntitiesReadOptions,
): Promise<EntityWorksData | null> {
  const entitiesClient = getEntitiesClient(options);
  if (!entitiesClient) return null;
  const catalogClient = getCatalogClient(options);
  const cleanName = companyName.trim();
  const limit = Math.max(1, Math.min(120, options?.limit ?? 60));

  let matchedCompanyId: string | null = null;
  let matchedName = cleanName;
  let matchedLogo: string | null = null;

  if (companyId !== null && companyId !== undefined && String(companyId).trim()) {
    const rawId = String(companyId).trim();
    const candidates = rawId.startsWith("kitsu-company-")
      ? [rawId]
      : [rawId, `kitsu-company-${rawId}`];
    for (const cid of candidates) {
      const res = await entitiesClient.execute({
        sql: `SELECT "id", "name", "logoUrl" FROM "catalog_company" WHERE "id" = ? LIMIT 1`,
        args: [cid],
      });
      if (res.rows.length > 0) {
        const r = res.rows[0] as Record<string, unknown>;
        matchedCompanyId = String(r.id);
        matchedName = String(r.name ?? cleanName);
        matchedLogo = typeof r.logoUrl === "string" ? r.logoUrl : null;
        break;
      }
    }
  }

  if (!matchedCompanyId && cleanName) {
    const res = await entitiesClient.execute({
      sql: `SELECT "id", "name", "logoUrl" FROM "catalog_company" WHERE lower("name") = lower(?) LIMIT 1`,
      args: [cleanName],
    });
    if (res.rows.length > 0) {
      const r = res.rows[0] as Record<string, unknown>;
      matchedCompanyId = String(r.id);
      matchedName = String(r.name ?? cleanName);
      matchedLogo = typeof r.logoUrl === "string" ? r.logoUrl : null;
    }
  }

  if (!matchedCompanyId) {
    return {
      kind: "studio",
      name: cleanName,
      subtitle: "Produtora / Empresa",
      studioAnimes: [],
    };
  }

  const relRes = await entitiesClient.execute({
    sql: `SELECT DISTINCT "animeId" FROM "anime_company" WHERE "companyId" = ? LIMIT ?`,
    args: [matchedCompanyId, limit],
  });
  const animeIds = relRes.rows.map((raw) => String((raw as Record<string, unknown>).animeId ?? "")).filter(Boolean);
  const summaries = await fetchCatalogSummariesByIds(catalogClient, animeIds);

  const studioAnimes: StudioWorkAnime[] = animeIds
    .map((id) => summaries.get(id))
    .filter((s): s is CatalogAnimeSummary => Boolean(s))
    .sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || b.popularity - a.popularity)
    .map((s) => ({
      id: s.id,
      title: s.title,
      cover: s.cover,
      format: s.format,
      year: s.year,
    }));

  return {
    kind: "studio",
    name: matchedName,
    image: matchedLogo,
    subtitle: "Produtora / Empresa",
    studioAnimes,
  };
}

/**
 * Consulta dublagens ou trabalhos de equipe técnica de uma pessoa exclusivamente em
 * hikari-entities + hikari-catalog.
 */
export async function getPersonWorksFromEntitiesDb(
  personName: string,
  personId?: string | number | null,
  prefer: "dublador" | "staff" = "dublador",
  options?: EntitiesReadOptions,
): Promise<EntityWorksData | null> {
  const entitiesClient = getEntitiesClient(options);
  if (!entitiesClient) return null;
  const catalogClient = getCatalogClient(options);
  const cleanName = personName.trim();
  const limit = Math.max(1, Math.min(120, options?.limit ?? 60));

  let matchedPersonId: string | null = null;
  let matchedName = cleanName;
  let matchedImage: string | null = null;

  if (personId !== null && personId !== undefined && String(personId).trim()) {
    const rawId = String(personId).trim();
    const candidates = rawId.startsWith("kitsu-person-")
      ? [rawId]
      : [rawId, `kitsu-person-${rawId}`];
    for (const cid of candidates) {
      const res = await entitiesClient.execute({
        sql: `SELECT "id", "name", "imageUrl" FROM "catalog_person" WHERE "id" = ? LIMIT 1`,
        args: [cid],
      });
      if (res.rows.length > 0) {
        const r = res.rows[0] as Record<string, unknown>;
        matchedPersonId = String(r.id);
        matchedName = String(r.name ?? cleanName);
        matchedImage = typeof r.imageUrl === "string" ? r.imageUrl : null;
        break;
      }
    }
  }

  if (!matchedPersonId && cleanName) {
    const exact = await entitiesClient.execute({
      sql: `SELECT "id", "name", "imageUrl" FROM "catalog_person" WHERE lower("name") = lower(?) LIMIT 1`,
      args: [cleanName],
    });
    if (exact.rows.length > 0) {
      const r = exact.rows[0] as Record<string, unknown>;
      matchedPersonId = String(r.id);
      matchedName = String(r.name ?? cleanName);
      matchedImage = typeof r.imageUrl === "string" ? r.imageUrl : null;
    } else {
      const targetNorm = normalizeLookupName(cleanName);
      const allRes = await entitiesClient.execute(
        `SELECT "id", "name", "imageUrl" FROM "catalog_person"`,
      );
      for (const raw of allRes.rows) {
        const r = raw as Record<string, unknown>;
        if (normalizeLookupName(String(r.name ?? "")) === targetNorm) {
          matchedPersonId = String(r.id);
          matchedName = String(r.name ?? cleanName);
          matchedImage = typeof r.imageUrl === "string" ? r.imageUrl : null;
          break;
        }
      }
    }
  }

  const subtitle =
    prefer === "dublador" ? "Dublador(a) / Ator de voz" : "Direção e equipe técnica";

  if (!matchedPersonId) {
    return {
      kind: prefer,
      name: cleanName,
      subtitle,
      dubladorWorks: [],
      staffWorks: [],
    };
  }

  if (prefer === "dublador") {
    const vaRes = await entitiesClient.execute({
      sql: `SELECT cva."animeId", cva."characterId", c."name" AS characterName, ac."role" AS characterRole
            FROM "character_voice_actor" cva
            INNER JOIN "catalog_character" c ON c."id" = cva."characterId"
            LEFT JOIN "anime_character" ac
              ON ac."animeId" = cva."animeId" AND ac."characterId" = cva."characterId"
            WHERE cva."personId" = ?
            LIMIT ?`,
      args: [matchedPersonId, limit],
    });
    const animeIds = vaRes.rows
      .map((raw) => String((raw as Record<string, unknown>).animeId ?? ""))
      .filter(Boolean);
    const summaries = await fetchCatalogSummariesByIds(catalogClient, animeIds);

    const dubladorWorks: DubladorWorkItem[] = [];
    const seen = new Set<string>();
    for (const raw of vaRes.rows) {
      const r = raw as Record<string, unknown>;
      const animeId = String(r.animeId ?? "");
      const charId = String(r.characterId ?? "");
      const summary = summaries.get(animeId);
      if (!summary) continue;
      const key = `${animeId}-${charId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dubladorWorks.push({
        id: key,
        anime: {
          id: summary.id,
          title: summary.title,
          cover: summary.cover,
          year: summary.year,
        },
        character: {
          name: String(r.characterName ?? "Personagem"),
          role: String(r.characterRole ?? "supporting").toUpperCase(),
        },
      });
    }

    return {
      kind: "dublador",
      name: matchedName,
      image: matchedImage,
      subtitle,
      dubladorWorks,
    };
  }

  const staffRes = await entitiesClient.execute({
    sql: `SELECT "animeId", "role" FROM "anime_staff" WHERE "personId" = ? LIMIT ?`,
    args: [matchedPersonId, limit],
  });
  const animeIds = staffRes.rows
    .map((raw) => String((raw as Record<string, unknown>).animeId ?? ""))
    .filter(Boolean);
  const summaries = await fetchCatalogSummariesByIds(catalogClient, animeIds);

  const staffWorks: StaffWorkItem[] = [];
  const seen = new Set<string>();
  for (const raw of staffRes.rows) {
    const r = raw as Record<string, unknown>;
    const animeId = String(r.animeId ?? "");
    const roleLabel = String(r.role ?? "Equipe técnica");
    const summary = summaries.get(animeId);
    if (!summary) continue;
    const key = `${animeId}-${roleLabel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    staffWorks.push({
      id: key,
      roleLabel,
      anime: {
        id: summary.id,
        title: summary.title,
        cover: summary.cover,
        year: summary.year,
      },
    });
  }

  return {
    kind: "staff",
    name: matchedName,
    image: matchedImage,
    subtitle,
    staffWorks,
  };
}

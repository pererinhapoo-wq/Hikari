import type { Client } from "@libsql/client/web";
import { getSql } from "@/lib/db";
import {
  parseSerializedRelatedEntities,
  toNumericEntityId,
} from "@/lib/catalog-metadata.server";
import type {
  DubladorWorkItem,
  EntityWorksData,
  StaffWorkItem,
  StudioWorkAnime,
} from "@/lib/entity-works";
import type {
  SearchCharacterItem,
  SearchEntitiesResult,
  SearchPersonItem,
} from "@/lib/search-entities";
import {
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  isPubliclyBlockedAnime,
  normalizeCountryOfOrigin,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";
import { getServerPublicVisibilityContext } from "@/lib/public-visibility-server";
import { parsePositiveIntId } from "@/lib/anime-identity";
import { executeTursoCatalogQuery } from "@/lib/turso-catalog";
import {
  getConfiguredCatalogReadSource,
  type CatalogReadSource,
} from "@/lib/turso-catalog-config";

export interface LocalEntityQueryOptions {
  sourceOverride?: CatalogReadSource;
  tursoClientOverride?: Client | null;
  visCtx?: VisibilityIndexContext;
  includeBlocked?: boolean;
}

type CandidateAnimeVisibility = {
  id: string;
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
  cover?: string | null;
  format?: string | null;
  year?: number | null;
  hidden?: boolean | number | null;
  archivedAt?: string | Date | null;
  countryOfOrigin?: string | null;
  duplicateOfId?: string | null;
  anilistId?: number | null;
  malId?: number | null;
  kitsuId?: number | null;
};

function stripDiacriticsLower(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

function resolveDisplayTitle(row: CandidateAnimeVisibility): string {
  const romaji = row.titleRomaji?.trim();
  const english = row.titleEnglish?.trim();
  const main = row.title?.trim();
  const native = row.titleNative?.trim();
  return romaji || main || english || native || "Anime";
}

function toNullableIntVal(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return Math.trunc(val);
  if (typeof val === "string" && /^\d+$/.test(val.trim())) return Number(val.trim());
  return null;
}

function toBoolVal(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val === 1;
  if (typeof val === "string") return val === "1" || val.toLowerCase() === "true";
  return false;
}

function formatCharacterRoleLabel(role?: string | null): string {
  const norm = (role ?? "").trim().toLowerCase();
  if (norm === "main" || norm === "principal") return "Principal";
  if (norm === "background" || norm === "extra") return "Figurante";
  return "Secundário";
}

function isVisiblePublicAnime(
  row: CandidateAnimeVisibility,
  visCtx: VisibilityIndexContext | null,
  includeBlocked: boolean,
): boolean {
  if (row.archivedAt) return false;
  if (!includeBlocked && toBoolVal(row.hidden)) return false;
  if (
    !includeBlocked &&
    visCtx &&
    isPubliclyBlockedAnime(
      {
        id: row.id,
        anilistId: row.anilistId ?? null,
        malId: row.malId ?? null,
        kitsuId: row.kitsuId ?? null,
        countryOfOrigin: normalizeCountryOfOrigin(row.countryOfOrigin),
        duplicateOfId: row.duplicateOfId ?? null,
      },
      visCtx,
    )
  ) {
    return false;
  }
  return true;
}

async function resolveVisibilityContext(
  activeSource: CatalogReadSource,
  options?: LocalEntityQueryOptions,
): Promise<VisibilityIndexContext | null> {
  if (options?.includeBlocked) return null;
  if (options?.visCtx) return options.visCtx;
  return getServerPublicVisibilityContext(undefined, {
    sourceOverride: activeSource,
  }).catch(() => EMPTY_PUBLIC_VISIBILITY_CONTEXT);
}

interface TursoAnimeMetadataRow {
  id: string;
  title: string | null;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  format: string | null;
  year: number | null;
  hidden: number | boolean | null;
  archivedAt: string | null;
  countryOfOrigin: string | null;
  duplicateOfId: string | null;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  relatedEntities: unknown;
}

async function loadTursoAnimesWithRelatedEntities(
  options?: LocalEntityQueryOptions,
): Promise<TursoAnimeMetadataRow[]> {
  try {
    const res = await executeTursoCatalogQuery(
      `SELECT
         "id", "title", "titleRomaji", "titleEnglish", "titleNative",
         "cover", "format", "year", "hidden", "archived_at",
         "country_of_origin", "duplicate_of_id",
         "anilistId", "malId", "kitsuId", "related_entities"
       FROM "catalog_anime"
       WHERE "archived_at" IS NULL`,
      [],
      { clientOverride: options?.tursoClientOverride },
    );
    return res.rows.map((r) => {
      const rec = r as Record<string, unknown>;
      return {
        id: String(rec.id ?? ""),
        title: typeof rec.title === "string" ? rec.title : null,
        titleRomaji: typeof rec.titleRomaji === "string" ? rec.titleRomaji : null,
        titleEnglish: typeof rec.titleEnglish === "string" ? rec.titleEnglish : null,
        titleNative: typeof rec.titleNative === "string" ? rec.titleNative : null,
        cover: typeof rec.cover === "string" ? rec.cover : null,
        format: typeof rec.format === "string" ? rec.format : null,
        year: toNullableIntVal(rec.year),
        hidden: typeof rec.hidden === "number" || typeof rec.hidden === "boolean" ? rec.hidden : 0,
        archivedAt: typeof rec.archived_at === "string" ? rec.archived_at : null,
        countryOfOrigin: typeof rec.country_of_origin === "string" ? rec.country_of_origin : null,
        duplicateOfId: typeof rec.duplicate_of_id === "string" ? rec.duplicate_of_id : null,
        anilistId: toNullableIntVal(rec.anilistId),
        malId: toNullableIntVal(rec.malId),
        kitsuId: toNullableIntVal(rec.kitsuId),
        relatedEntities: rec.related_entities,
      };
    });
  } catch {
    return [];
  }
}

export async function queryStudioWorksLocal(
  input: { studioName: string; studioId?: string | number | null },
  options?: LocalEntityQueryOptions,
): Promise<EntityWorksData> {
  const cleanName = input.studioName.trim();
  const cleanLower = cleanName.toLowerCase();
  const rawIdStr =
    input.studioId !== undefined && input.studioId !== null
      ? String(input.studioId).trim()
      : "";
  const targetNumId =
    rawIdStr !== "" ? (parsePositiveIntId(rawIdStr) ?? toNumericEntityId(rawIdStr)) : null;

  const activeSource = options?.sourceOverride ?? getConfiguredCatalogReadSource();
  const visCtx = await resolveVisibilityContext(activeSource, options);
  const includeBlocked = Boolean(options?.includeBlocked);

  const animeMap = new Map<string, StudioWorkAnime>();
  let resolvedName = cleanName;

  if (activeSource === "turso") {
    const rows = await loadTursoAnimesWithRelatedEntities(options);
    for (const row of rows) {
      if (!row.id || !isVisiblePublicAnime(row, visCtx, includeBlocked)) continue;
      const related = parseSerializedRelatedEntities(row.relatedEntities);
      const matchedStudio = (related.studios ?? []).find((st) => {
        if (rawIdStr && st.id && st.id.trim() === rawIdStr) return true;
        if (targetNumId !== null) {
          const stNumId = st.id ? toNumericEntityId(st.id) : toNumericEntityId(st.name);
          if (stNumId === targetNumId) return true;
        }
        return Boolean(cleanLower && st.name.trim().toLowerCase() === cleanLower);
      });
      if (!matchedStudio) continue;
      if (!resolvedName) resolvedName = matchedStudio.name;
      if (!animeMap.has(row.id)) {
        animeMap.set(row.id, {
          id: row.id,
          title: resolveDisplayTitle(row),
          cover: row.cover,
          format: row.format ?? "TV",
          year: row.year,
        });
      }
    }
  } else {
    try {
      const sql = await getSql();
      const studioRows = await sql.query<{ id: string; name: string }>(
        `SELECT "id", "name" FROM "catalog_studio";`,
      );
      const matchingStudioIds = studioRows
        .filter((st) => {
          if (rawIdStr && st.id === rawIdStr) return true;
          if (targetNumId !== null && toNumericEntityId(st.id) === targetNumId) return true;
          return Boolean(cleanLower && st.name.trim().toLowerCase() === cleanLower);
        })
        .map((st) => {
          if (!resolvedName) resolvedName = st.name;
          return st.id;
        });

      if (matchingStudioIds.length > 0) {
        const joined = await sql.query<{
          id: string;
          title: string | null;
          titleRomaji: string | null;
          titleEnglish: string | null;
          titleNative: string | null;
          cover: string | null;
          format: string | null;
          year: number | null;
          hidden: boolean | null;
          archivedAt: string | Date | null;
          countryOfOrigin: string | null;
          duplicateOfId: string | null;
          anilistId: number | null;
          malId: number | null;
          kitsuId: number | null;
        }>(
          `SELECT DISTINCT
             ca."id", ca."title", ca."titleRomaji", ca."titleEnglish", ca."titleNative",
             ca."cover", ca."format", ca."year", ca."hidden", ca."archived_at" AS "archivedAt",
             ca."country_of_origin" AS "countryOfOrigin",
             ca."duplicate_of_id" AS "duplicateOfId",
             ca."anilistId", ca."malId", ca."kitsuId"
           FROM "anime_studio" as1
           INNER JOIN "catalog_anime" ca ON ca."id" = as1."animeId"
           WHERE as1."studioId" = ANY($1::text[])
             AND ca."archived_at" IS NULL;`,
          [matchingStudioIds],
        );
        for (const row of joined) {
          if (!isVisiblePublicAnime(row, visCtx, includeBlocked)) continue;
          if (!animeMap.has(row.id)) {
            animeMap.set(row.id, {
              id: row.id,
              title: resolveDisplayTitle(row),
              cover: row.cover,
              format: row.format ?? "TV",
              year: row.year,
            });
          }
        }
      }
    } catch {
      // Fail-open se tabelas 0019 ou Neon indisponíveis
    }
  }

  const studioAnimes = Array.from(animeMap.values()).sort(
    (a, b) => Number(b.year ?? 0) - Number(a.year ?? 0) || a.title.localeCompare(b.title),
  );

  return {
    kind: "studio",
    name: resolvedName || cleanName,
    subtitle: "Estúdio de animação",
    studioAnimes,
  };
}

export async function queryPersonWorksLocal(
  input: {
    personName: string;
    personId?: string | number | null;
    prefer?: "dublador" | "staff";
  },
  options?: LocalEntityQueryOptions,
): Promise<EntityWorksData> {
  const cleanName = input.personName.trim();
  const cleanLower = cleanName.toLowerCase();
  const prefer = input.prefer ?? "dublador";
  const rawIdStr =
    input.personId !== undefined && input.personId !== null
      ? String(input.personId).trim()
      : "";
  const targetNumId =
    rawIdStr !== "" ? (parsePositiveIntId(rawIdStr) ?? toNumericEntityId(rawIdStr)) : null;

  const activeSource = options?.sourceOverride ?? getConfiguredCatalogReadSource();
  const visCtx = await resolveVisibilityContext(activeSource, options);
  const includeBlocked = Boolean(options?.includeBlocked);

  const dubladorWorks: DubladorWorkItem[] = [];
  const staffWorks: StaffWorkItem[] = [];
  const seenDubKeys = new Set<string>();
  const seenStaffKeys = new Set<string>();
  let resolvedName = cleanName;
  let resolvedImage: string | null = null;

  const matchesPerson = (
    pid: string | undefined | null,
    pNumericId: number | undefined | null,
    pname: string | undefined | null,
  ): boolean => {
    if (rawIdStr && pid && pid.trim() === rawIdStr) return true;
    if (targetNumId !== null) {
      if (typeof pNumericId === "number" && pNumericId === targetNumId) return true;
      if (pid && toNumericEntityId(pid) === targetNumId) return true;
    }
    return Boolean(cleanLower && pname && pname.trim().toLowerCase() === cleanLower);
  };

  if (activeSource === "turso") {
    const rows = await loadTursoAnimesWithRelatedEntities(options);
    for (const row of rows) {
      if (!row.id || !isVisiblePublicAnime(row, visCtx, includeBlocked)) continue;
      const related = parseSerializedRelatedEntities(row.relatedEntities);
      const animeTitle = resolveDisplayTitle(row);

      for (const ch of related.characters ?? []) {
        for (const va of ch.voiceActors ?? []) {
          if (!matchesPerson(va.id, va.numericId, va.name)) continue;
          if (!resolvedName && va.name) resolvedName = va.name;
          if (!resolvedImage && va.image) resolvedImage = va.image;
          const dubKey = `${row.id}::${ch.id}::${va.id}::${va.language ?? ""}`;
          if (seenDubKeys.has(dubKey)) continue;
          seenDubKeys.add(dubKey);
          dubladorWorks.push({
            id: `${row.id}-${ch.id}-${va.language ?? "jp"}`,
            anime: {
              id: row.id,
              title: animeTitle,
              cover: row.cover,
              year: row.year,
            },
            character: {
              name: ch.name,
              role: formatCharacterRoleLabel(ch.role),
            },
          });
        }
      }

      for (const sf of related.staff ?? []) {
        if (!matchesPerson(sf.id, sf.numericId, sf.name)) continue;
        if (!resolvedName && sf.name) resolvedName = sf.name;
        if (!resolvedImage && sf.image) resolvedImage = sf.image;
        const staffKey = `${row.id}::${sf.id}::${sf.role}`;
        if (seenStaffKeys.has(staffKey)) continue;
        seenStaffKeys.add(staffKey);
        staffWorks.push({
          id: `${row.id}-${sf.role}`,
          roleLabel: sf.role || "Equipe técnica",
          anime: {
            id: row.id,
            title: animeTitle,
            cover: row.cover,
            year: row.year,
          },
        });
      }
    }
  } else {
    try {
      const sql = await getSql();
      const peopleRows = await sql.query<{
        id: string;
        name: string;
        imageUrl: string | null;
      }>(`SELECT "id", "name", "imageUrl" FROM "catalog_person";`);

      const matchingPeople = peopleRows.filter((p) =>
        matchesPerson(p.id, null, p.name),
      );
      if (matchingPeople.length > 0) {
        const first = matchingPeople[0]!;
        if (!resolvedName) resolvedName = first.name;
        resolvedImage = matchingPeople.find((p) => Boolean(p.imageUrl))?.imageUrl ?? null;
        const personIds = matchingPeople.map((p) => p.id);

        const [vaRows, stRows] = await Promise.all([
          sql.query<{
            animeId: string;
            characterId: string;
            charName: string;
            charRole: string | null;
            language: string | null;
            title: string | null;
            titleRomaji: string | null;
            titleEnglish: string | null;
            titleNative: string | null;
            cover: string | null;
            year: number | null;
            hidden: boolean | null;
            archivedAt: string | Date | null;
            countryOfOrigin: string | null;
            duplicateOfId: string | null;
            anilistId: number | null;
            malId: number | null;
            kitsuId: number | null;
          }>(
            `SELECT
               cva."animeId", cva."characterId", cva."language",
               cc."name" AS "charName", ac."role" AS "charRole",
               ca."title", ca."titleRomaji", ca."titleEnglish", ca."titleNative",
               ca."cover", ca."year", ca."hidden", ca."archived_at" AS "archivedAt",
               ca."country_of_origin" AS "countryOfOrigin",
               ca."duplicate_of_id" AS "duplicateOfId",
               ca."anilistId", ca."malId", ca."kitsuId"
             FROM "character_voice_actor" cva
             INNER JOIN "catalog_character" cc ON cc."id" = cva."characterId"
             INNER JOIN "catalog_anime" ca ON ca."id" = cva."animeId"
             LEFT JOIN "anime_character" ac
               ON ac."animeId" = cva."animeId" AND ac."characterId" = cva."characterId"
             WHERE cva."personId" = ANY($1::text[])
               AND ca."archived_at" IS NULL;`,
            [personIds],
          ),
          sql.query<{
            animeId: string;
            role: string | null;
            title: string | null;
            titleRomaji: string | null;
            titleEnglish: string | null;
            titleNative: string | null;
            cover: string | null;
            year: number | null;
            hidden: boolean | null;
            archivedAt: string | Date | null;
            countryOfOrigin: string | null;
            duplicateOfId: string | null;
            anilistId: number | null;
            malId: number | null;
            kitsuId: number | null;
          }>(
            `SELECT
               ast."animeId", ast."role",
               ca."title", ca."titleRomaji", ca."titleEnglish", ca."titleNative",
               ca."cover", ca."year", ca."hidden", ca."archived_at" AS "archivedAt",
               ca."country_of_origin" AS "countryOfOrigin",
               ca."duplicate_of_id" AS "duplicateOfId",
               ca."anilistId", ca."malId", ca."kitsuId"
             FROM "anime_staff" ast
             INNER JOIN "catalog_anime" ca ON ca."id" = ast."animeId"
             WHERE ast."personId" = ANY($1::text[])
               AND ca."archived_at" IS NULL;`,
            [personIds],
          ),
        ]);

        for (const r of vaRows) {
          const visCandidate: CandidateAnimeVisibility = {
            id: r.animeId,
            title: r.title,
            titleRomaji: r.titleRomaji,
            titleEnglish: r.titleEnglish,
            titleNative: r.titleNative,
            cover: r.cover,
            year: r.year,
            hidden: r.hidden,
            archivedAt: r.archivedAt,
            countryOfOrigin: r.countryOfOrigin,
            duplicateOfId: r.duplicateOfId,
            anilistId: r.anilistId,
            malId: r.malId,
            kitsuId: r.kitsuId,
          };
          if (!isVisiblePublicAnime(visCandidate, visCtx, includeBlocked)) continue;
          const dubKey = `${r.animeId}::${r.characterId}::${r.language ?? ""}`;
          if (seenDubKeys.has(dubKey)) continue;
          seenDubKeys.add(dubKey);
          dubladorWorks.push({
            id: `${r.animeId}-${r.characterId}-${r.language ?? "jp"}`,
            anime: {
              id: r.animeId,
              title: resolveDisplayTitle(visCandidate),
              cover: r.cover,
              year: r.year,
            },
            character: {
              name: r.charName,
              role: formatCharacterRoleLabel(r.charRole),
            },
          });
        }

        for (const r of stRows) {
          const visCandidate: CandidateAnimeVisibility = {
            id: r.animeId,
            title: r.title,
            titleRomaji: r.titleRomaji,
            titleEnglish: r.titleEnglish,
            titleNative: r.titleNative,
            cover: r.cover,
            year: r.year,
            hidden: r.hidden,
            archivedAt: r.archivedAt,
            countryOfOrigin: r.countryOfOrigin,
            duplicateOfId: r.duplicateOfId,
            anilistId: r.anilistId,
            malId: r.malId,
            kitsuId: r.kitsuId,
          };
          if (!isVisiblePublicAnime(visCandidate, visCtx, includeBlocked)) continue;
          const role = r.role?.trim() || "Equipe técnica";
          const staffKey = `${r.animeId}::${role}`;
          if (seenStaffKeys.has(staffKey)) continue;
          seenStaffKeys.add(staffKey);
          staffWorks.push({
            id: `${r.animeId}-${role}`,
            roleLabel: role,
            anime: {
              id: r.animeId,
              title: resolveDisplayTitle(visCandidate),
              cover: r.cover,
              year: r.year,
            },
          });
        }
      }
    } catch {
      // Fail-open se tabelas 0019 ou Neon indisponíveis
    }
  }

  dubladorWorks.sort(
    (a, b) =>
      Number(b.anime.year ?? 0) - Number(a.anime.year ?? 0) ||
      a.anime.title.localeCompare(b.anime.title),
  );
  staffWorks.sort(
    (a, b) =>
      Number(b.anime.year ?? 0) - Number(a.anime.year ?? 0) ||
      a.anime.title.localeCompare(b.anime.title),
  );

  return {
    kind: prefer === "dublador" ? "dublador" : "staff",
    name: resolvedName || cleanName,
    image: resolvedImage,
    subtitle:
      prefer === "dublador"
        ? "Dublador(a) / Ator de voz"
        : "Direção e equipe técnica",
    dubladorWorks,
    staffWorks,
  };
}

export async function queryCharactersLocal(
  input: { query: string; page?: number; perPage?: number },
  options?: LocalEntityQueryOptions,
): Promise<SearchEntitiesResult<SearchCharacterItem>> {
  const normQuery = stripDiacriticsLower(input.query);
  const page = Math.max(1, input.page ?? 1);
  const perPage = Math.max(1, Math.min(48, input.perPage ?? 18));
  if (!normQuery) {
    return { items: [], page, hasNext: false };
  }

  const activeSource = options?.sourceOverride ?? getConfiguredCatalogReadSource();
  const visCtx = await resolveVisibilityContext(activeSource, options);
  const includeBlocked = Boolean(options?.includeBlocked);

  const items: SearchCharacterItem[] = [];
  const seenIds = new Set<number>();

  if (activeSource === "turso") {
    const rows = await loadTursoAnimesWithRelatedEntities(options);
    for (const row of rows) {
      if (!row.id || !isVisiblePublicAnime(row, visCtx, includeBlocked)) continue;
      const related = parseSerializedRelatedEntities(row.relatedEntities);
      const animeTitle = resolveDisplayTitle(row);
      for (const ch of related.characters ?? []) {
        const hay = stripDiacriticsLower(`${ch.name} ${ch.nativeName ?? ""}`);
        if (!hay.includes(normQuery)) continue;
        const numId = ch.numericId ?? toNumericEntityId(ch.id);
        if (seenIds.has(numId)) continue;
        seenIds.add(numId);
        items.push({
          id: numId,
          name: {
            full: ch.name,
            native: ch.nativeName ?? null,
            userPreferred: ch.name,
          },
          image: ch.image ? { large: ch.image, medium: ch.image } : null,
          role: formatCharacterRoleLabel(ch.role),
          anime: { id: row.id, title: animeTitle },
        });
      }
    }
  } else {
    try {
      const sql = await getSql();
      const rows = await sql.query<{
        charId: string;
        charName: string;
        charNative: string | null;
        charImage: string | null;
        charRole: string | null;
        animeId: string;
        title: string | null;
        titleRomaji: string | null;
        titleEnglish: string | null;
        titleNative: string | null;
        hidden: boolean | null;
        archivedAt: string | Date | null;
        countryOfOrigin: string | null;
        duplicateOfId: string | null;
        anilistId: number | null;
        malId: number | null;
        kitsuId: number | null;
      }>(
        `SELECT
           cc."id" AS "charId", cc."name" AS "charName",
           cc."nativeName" AS "charNative", cc."imageUrl" AS "charImage",
           ac."role" AS "charRole",
           ca."id" AS "animeId", ca."title", ca."titleRomaji", ca."titleEnglish", ca."titleNative",
           ca."hidden", ca."archived_at" AS "archivedAt",
           ca."country_of_origin" AS "countryOfOrigin",
           ca."duplicate_of_id" AS "duplicateOfId",
           ca."anilistId", ca."malId", ca."kitsuId"
         FROM "catalog_character" cc
         INNER JOIN "anime_character" ac ON ac."characterId" = cc."id"
         INNER JOIN "catalog_anime" ca ON ca."id" = ac."animeId"
         WHERE ca."archived_at" IS NULL;`,
      );
      for (const r of rows) {
        const visCandidate: CandidateAnimeVisibility = {
          id: r.animeId,
          title: r.title,
          titleRomaji: r.titleRomaji,
          titleEnglish: r.titleEnglish,
          titleNative: r.titleNative,
          hidden: r.hidden,
          archivedAt: r.archivedAt,
          countryOfOrigin: r.countryOfOrigin,
          duplicateOfId: r.duplicateOfId,
          anilistId: r.anilistId,
          malId: r.malId,
          kitsuId: r.kitsuId,
        };
        if (!isVisiblePublicAnime(visCandidate, visCtx, includeBlocked)) continue;
        const hay = stripDiacriticsLower(`${r.charName} ${r.charNative ?? ""}`);
        if (!hay.includes(normQuery)) continue;
        const numId = toNumericEntityId(r.charId);
        if (seenIds.has(numId)) continue;
        seenIds.add(numId);
        items.push({
          id: numId,
          name: {
            full: r.charName,
            native: r.charNative ?? null,
            userPreferred: r.charName,
          },
          image: r.charImage ? { large: r.charImage, medium: r.charImage } : null,
          role: formatCharacterRoleLabel(r.charRole),
          anime: { id: r.animeId, title: resolveDisplayTitle(visCandidate) },
        });
      }
    } catch {
      // Fail-open se tabelas 0019 ou Neon indisponíveis
    }
  }

  items.sort((a, b) => {
    const aStarts = stripDiacriticsLower(a.name.full).startsWith(normQuery) ? 0 : 1;
    const bStarts = stripDiacriticsLower(b.name.full).startsWith(normQuery) ? 0 : 1;
    return aStarts - bStarts || a.name.full.localeCompare(b.name.full);
  });

  const start = (page - 1) * perPage;
  return {
    items: items.slice(start, start + perPage),
    page,
    hasNext: start + perPage < items.length,
  };
}

export async function queryPeopleLocal(
  input: { query: string; page?: number; perPage?: number },
  options?: LocalEntityQueryOptions,
): Promise<SearchEntitiesResult<SearchPersonItem>> {
  const normQuery = stripDiacriticsLower(input.query);
  const page = Math.max(1, input.page ?? 1);
  const perPage = Math.max(1, Math.min(48, input.perPage ?? 18));
  if (!normQuery) {
    return { items: [], page, hasNext: false };
  }

  const activeSource = options?.sourceOverride ?? getConfiguredCatalogReadSource();
  const visCtx = await resolveVisibilityContext(activeSource, options);
  const includeBlocked = Boolean(options?.includeBlocked);

  const byNumId = new Map<number, SearchPersonItem>();

  const pushPersonEntry = (entry: {
    idStr: string;
    numericId?: number;
    name: string;
    nativeName?: string | null;
    image?: string | null;
    role: string;
    occupation: string;
    animeId: string;
    animeTitle: string;
  }) => {
    const hay = stripDiacriticsLower(`${entry.name} ${entry.nativeName ?? ""}`);
    if (!hay.includes(normQuery)) return;
    const numId = entry.numericId ?? toNumericEntityId(entry.idStr);
    const existing = byNumId.get(numId);
    if (!existing) {
      byNumId.set(numId, {
        id: numId,
        name: {
          full: entry.name,
          native: entry.nativeName ?? null,
          userPreferred: entry.name,
        },
        image: entry.image ? { large: entry.image, medium: entry.image } : null,
        primaryOccupations: [entry.occupation],
        role: entry.role,
        anime: { id: entry.animeId, title: entry.animeTitle },
      });
    } else if (
      existing.primaryOccupations &&
      !existing.primaryOccupations.includes(entry.occupation)
    ) {
      existing.primaryOccupations.push(entry.occupation);
    }
  };

  if (activeSource === "turso") {
    const rows = await loadTursoAnimesWithRelatedEntities(options);
    for (const row of rows) {
      if (!row.id || !isVisiblePublicAnime(row, visCtx, includeBlocked)) continue;
      const related = parseSerializedRelatedEntities(row.relatedEntities);
      const animeTitle = resolveDisplayTitle(row);

      for (const sf of related.staff ?? []) {
        pushPersonEntry({
          idStr: sf.id,
          numericId: sf.numericId,
          name: sf.name,
          image: sf.image ?? null,
          role: sf.role || "Equipe técnica",
          occupation: sf.role || "Equipe técnica",
          animeId: row.id,
          animeTitle,
        });
      }

      for (const ch of related.characters ?? []) {
        for (const va of ch.voiceActors ?? []) {
          pushPersonEntry({
            idStr: va.id,
            numericId: va.numericId,
            name: va.name,
            nativeName: va.nativeName ?? null,
            image: va.image ?? null,
            role: va.language ? `Dublador (${va.language})` : "Dublador(a)",
            occupation: "Dublador(a)",
            animeId: row.id,
            animeTitle,
          });
        }
      }
    }
  } else {
    try {
      const sql = await getSql();
      const [staffRows, vaRows] = await Promise.all([
        sql.query<{
          personId: string;
          personName: string;
          personNative: string | null;
          personImage: string | null;
          role: string | null;
          animeId: string;
          title: string | null;
          titleRomaji: string | null;
          titleEnglish: string | null;
          titleNative: string | null;
          hidden: boolean | null;
          archivedAt: string | Date | null;
          countryOfOrigin: string | null;
          duplicateOfId: string | null;
          anilistId: number | null;
          malId: number | null;
          kitsuId: number | null;
        }>(
          `SELECT
             cp."id" AS "personId", cp."name" AS "personName",
             cp."nativeName" AS "personNative", cp."imageUrl" AS "personImage",
             ast."role",
             ca."id" AS "animeId", ca."title", ca."titleRomaji", ca."titleEnglish", ca."titleNative",
             ca."hidden", ca."archived_at" AS "archivedAt",
             ca."country_of_origin" AS "countryOfOrigin",
             ca."duplicate_of_id" AS "duplicateOfId",
             ca."anilistId", ca."malId", ca."kitsuId"
           FROM "catalog_person" cp
           INNER JOIN "anime_staff" ast ON ast."personId" = cp."id"
           INNER JOIN "catalog_anime" ca ON ca."id" = ast."animeId"
           WHERE ca."archived_at" IS NULL;`,
        ),
        sql.query<{
          personId: string;
          personName: string;
          personNative: string | null;
          personImage: string | null;
          language: string | null;
          animeId: string;
          title: string | null;
          titleRomaji: string | null;
          titleEnglish: string | null;
          titleNative: string | null;
          hidden: boolean | null;
          archivedAt: string | Date | null;
          countryOfOrigin: string | null;
          duplicateOfId: string | null;
          anilistId: number | null;
          malId: number | null;
          kitsuId: number | null;
        }>(
          `SELECT
             cp."id" AS "personId", cp."name" AS "personName",
             cp."nativeName" AS "personNative", cp."imageUrl" AS "personImage",
             cva."language",
             ca."id" AS "animeId", ca."title", ca."titleRomaji", ca."titleEnglish", ca."titleNative",
             ca."hidden", ca."archived_at" AS "archivedAt",
             ca."country_of_origin" AS "countryOfOrigin",
             ca."duplicate_of_id" AS "duplicateOfId",
             ca."anilistId", ca."malId", ca."kitsuId"
           FROM "catalog_person" cp
           INNER JOIN "character_voice_actor" cva ON cva."personId" = cp."id"
           INNER JOIN "catalog_anime" ca ON ca."id" = cva."animeId"
           WHERE ca."archived_at" IS NULL;`,
        ),
      ]);

      for (const r of staffRows) {
        const visCandidate: CandidateAnimeVisibility = {
          id: r.animeId,
          title: r.title,
          titleRomaji: r.titleRomaji,
          titleEnglish: r.titleEnglish,
          titleNative: r.titleNative,
          hidden: r.hidden,
          archivedAt: r.archivedAt,
          countryOfOrigin: r.countryOfOrigin,
          duplicateOfId: r.duplicateOfId,
          anilistId: r.anilistId,
          malId: r.malId,
          kitsuId: r.kitsuId,
        };
        if (!isVisiblePublicAnime(visCandidate, visCtx, includeBlocked)) continue;
        pushPersonEntry({
          idStr: r.personId,
          name: r.personName,
          nativeName: r.personNative,
          image: r.personImage,
          role: r.role?.trim() || "Equipe técnica",
          occupation: r.role?.trim() || "Equipe técnica",
          animeId: r.animeId,
          animeTitle: resolveDisplayTitle(visCandidate),
        });
      }

      for (const r of vaRows) {
        const visCandidate: CandidateAnimeVisibility = {
          id: r.animeId,
          title: r.title,
          titleRomaji: r.titleRomaji,
          titleEnglish: r.titleEnglish,
          titleNative: r.titleNative,
          hidden: r.hidden,
          archivedAt: r.archivedAt,
          countryOfOrigin: r.countryOfOrigin,
          duplicateOfId: r.duplicateOfId,
          anilistId: r.anilistId,
          malId: r.malId,
          kitsuId: r.kitsuId,
        };
        if (!isVisiblePublicAnime(visCandidate, visCtx, includeBlocked)) continue;
        pushPersonEntry({
          idStr: r.personId,
          name: r.personName,
          nativeName: r.personNative,
          image: r.personImage,
          role: r.language ? `Dublador (${r.language})` : "Dublador(a)",
          occupation: "Dublador(a)",
          animeId: r.animeId,
          animeTitle: resolveDisplayTitle(visCandidate),
        });
      }
    } catch {
      // Fail-open se tabelas 0019 ou Neon indisponíveis
    }
  }

  const items = Array.from(byNumId.values()).sort((a, b) => {
    const aStarts = stripDiacriticsLower(a.name.full).startsWith(normQuery) ? 0 : 1;
    const bStarts = stripDiacriticsLower(b.name.full).startsWith(normQuery) ? 0 : 1;
    return aStarts - bStarts || a.name.full.localeCompare(b.name.full);
  });

  const start = (page - 1) * perPage;
  return {
    items: items.slice(start, start + perPage),
    page,
    hasNext: start + perPage < items.length,
  };
}

import type { Sql } from "@/lib/db";
import { isExternalEpisodeId } from "@/lib/episode-id";
import { getOperationsSql } from "@/lib/operations-db";

export type EpisodeHistoryEntry = {
  episodeId: string;
  seasonNumber: number;
  number: number;
};

export type CatalogAnimeIdentityRow = {
  id: string;
  title: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  banner: string | null;
  synopsis: string | null;
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  year: number | null;
  season: string | null;
  hidden?: boolean | null;
  archived_at?: string | null;
  episode_history?: unknown;
  country_of_origin?: string | null;
  duplicate_of_id?: string | null;
};

export type CatalogAnimeIdAliasRow = {
  old_id: string;
  current_id: string | null;
  anilist_id: number | null;
  mal_id: number | null;
  kitsu_id: number | null;
  title_norm: string | null;
  format: string | null;
  year: number | null;
  is_dubbed: boolean;
  episode_history: unknown;
  archived_at: string | null;
  created_at?: string | null;
  updated_at: string | null;
};

export type IdentityMatchInput = {
  id?: string | null;
  requestedId?: string | null;
  serverCatalogId?: string | null;
  anilistId?: number | null;
  malId?: number | null;
  kitsuId?: number | null;
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
  format?: string | null;
  year?: number | null;
  isDubbed?: boolean | null;
  duplicateOfId?: string | null;
  duplicate_of_id?: string | null;
  /** Kitsu import treats Kitsu ID as the authoritative external identity. */
  kitsuCatalogImport?: boolean;
};

export type CanonicalLookupResult = {
  canonicalId: string | null;
  row: CatalogAnimeIdentityRow | null;
  matchedBy: "id" | "alias" | "external_id" | "title" | null;
  resolvedFromAliasId?: string;
  aliasIds: string[];
  ambiguous: boolean;
  archivedMatchIds: string[];
};

const MAX_ALIAS_HOPS = 20;

function toEpochMs(ts: string | null | undefined): number {
  if (!ts) return 0;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

const DUB_MARKER_REGEX =
  /(?:\((?:[^)]*\b(?:dublado|dublada|dubbed|dub|dual\s*audio|audio\s*dual|pt-?br)\b[^)]*)\)|\[(?:[^\]]*\b(?:dublado|dublada|dubbed|dub|dual\s*audio|audio\s*dual|pt-?br)\b[^\]]*)\]|\b(?:dublado|dublada|dubbed|dual\s*audio|audio\s*dual)\b|\bdub\b)/gi;

const SUB_MARKER_REGEX =
  /(?:\((?:[^)]*\b(?:legendado|legendada|subbed|sub)\b[^)]*)\)|\[(?:[^\]]*\b(?:legendado|legendada|subbed|sub)\b[^\]]*)\]|\b(?:legendado|legendada|subbed)\b)/gi;

export function parsePositiveIntId(val: unknown): number | null {
  if (typeof val === "number") {
    return Number.isSafeInteger(val) && val > 0 ? val : null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function parseNullableYear(val: unknown): number | null {
  if (typeof val === "number") {
    return Number.isSafeInteger(val) && val >= 1900 && val <= 2100 ? val : null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!/^\d{4}$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return parsed >= 1900 && parsed <= 2100 ? parsed : null;
  }
  return null;
}

export function isDubbedTitleText(title: string | null | undefined): boolean {
  if (!title || typeof title !== "string") return false;
  DUB_MARKER_REGEX.lastIndex = 0;
  return DUB_MARKER_REGEX.test(title);
}

export function inferIsDubbedFromTitles(input: {
  id?: string | null;
  requestedId?: string | null;
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
  isDubbed?: boolean | null;
  duplicateOfId?: string | null;
  duplicate_of_id?: string | null;
}): boolean | null {
  if (typeof input.isDubbed === "boolean") return input.isDubbed;
  const dupOf =
    typeof input.duplicateOfId === "string"
      ? input.duplicateOfId.trim()
      : typeof input.duplicate_of_id === "string"
        ? input.duplicate_of_id.trim()
        : "";
  const ownId =
    typeof input.id === "string" && input.id.trim()
      ? input.id.trim()
      : typeof input.requestedId === "string"
        ? input.requestedId.trim()
        : "";
  if (dupOf && dupOf !== ownId) {
    return true;
  }
  const texts = [
    input.title,
    input.titleRomaji,
    input.titleEnglish,
    input.titleNative,
  ].filter((t): t is string => typeof t === "string" && t.trim().length > 0);
  if (texts.length === 0) return null;
  return texts.some((t) => isDubbedTitleText(t));
}

export function stripDiacritics(input: string): string {
  return input.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * Normalizes a title for structural identity comparison.
 * Removes ONLY audio markers (e.g. "(Dublado)", "[Dub]", "(Legendado)") and
 * normalizes whitespace/punctuation, while deliberately preserving sequel numbers,
 * Roman numerals, and subtitles ("2nd Season", "II", "Part 2", "Brotherhood", etc.).
 */
export function normalizeIdentityTitle(title: string | null | undefined): string {
  if (!title || typeof title !== "string") return "";
  let s = stripDiacritics(title).toLowerCase();
  // Remove audio tags first while retaining surrounding separators carefully
  DUB_MARKER_REGEX.lastIndex = 0;
  s = s.replace(DUB_MARKER_REGEX, " ");
  SUB_MARKER_REGEX.lastIndex = 0;
  s = s.replace(SUB_MARKER_REGEX, " ");
  // Normalize smart quotes, dashes, and separators without erasing numbers/letters
  s = s
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[·•・]/g, " ")
    // Replace isolated trailing separators left after removing "(Dublado)"
    .replace(/\s*[-–—:|/]+\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return s;
}

export function normalizeCatalogFormat(format: string | null | undefined): string {
  if (!format || typeof format !== "string") return "";
  const cleaned = stripDiacritics(format).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!cleaned) return "";
  if (cleaned === "tv_series" || cleaned === "serie" || cleaned === "series") {
    return "tv";
  }
  if (cleaned === "filme" || cleaned === "film") return "movie";
  if (cleaned === "especiais" || cleaned === "especial") return "special";
  return cleaned;
}

export function areFormatsCompatible(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const na = normalizeCatalogFormat(a);
  const nb = normalizeCatalogFormat(b);
  if (!na || !nb) return true;
  if (na === nb) return true;
  if (
    (na === "tv" && nb === "tv_short") ||
    (na === "tv_short" && nb === "tv")
  ) {
    return true;
  }
  return false;
}

export function areYearsCompatible(
  a: number | null | undefined,
  b: number | null | undefined,
): boolean {
  const ya = parseNullableYear(a);
  const yb = parseNullableYear(b);
  if (ya === null || yb === null) return true;
  return Math.abs(ya - yb) <= 1;
}

/**
 * Stricter fallback compatibility check when matching ONLY by normalized title
 * (without matching AniList/MAL/Kitsu external IDs).
 * - Never matches if known formats or years conflict.
 * - Never matches if known external IDs on both sides explicitly conflict.
 * - If either side lacks BOTH format and year, requires a non-trivial normalized
 *   title (>= 6 chars) so short/ambiguous titles never auto-associate blindly.
 */
export function isTitleFallbackCompatible(
  a: {
    titleNorms: string[];
    format?: string | null;
    year?: number | null;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
  },
  b: {
    format?: string | null;
    year?: number | null;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
  },
): boolean {
  if (!areFormatsCompatible(a.format, b.format)) return false;
  if (!areYearsCompatible(a.year, b.year)) return false;

  const aAnilist = parsePositiveIntId(a.anilistId);
  const bAnilist = parsePositiveIntId(b.anilistId);
  if (aAnilist !== null && bAnilist !== null && aAnilist !== bAnilist) return false;

  const aMal = parsePositiveIntId(a.malId);
  const bMal = parsePositiveIntId(b.malId);
  if (aMal !== null && bMal !== null && aMal !== bMal) return false;

  const aKitsu = parsePositiveIntId(a.kitsuId);
  const bKitsu = parsePositiveIntId(b.kitsuId);
  if (aKitsu !== null && bKitsu !== null && aKitsu !== bKitsu) return false;

  const hasAFormat = Boolean(normalizeCatalogFormat(a.format));
  const hasBFormat = Boolean(normalizeCatalogFormat(b.format));
  const hasAYear = parseNullableYear(a.year) !== null;
  const hasBYear = parseNullableYear(b.year) !== null;

  const formatVerified = hasAFormat && hasBFormat;
  const yearVerified = hasAYear && hasBYear;

  if (formatVerified && yearVerified) {
    return true;
  }
  if (formatVerified || yearVerified) {
    // One attribute verified and the other doesn't conflict — safe for >= 4 char titles
    return a.titleNorms.some((t) => t.length >= 4);
  }

  // Neither format nor year could be cross-checked on both sides: require distinctive title
  return a.titleNorms.some((t) => t.length >= 6);
}

export function collectNormalizedTitles(input: {
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
}): string[] {
  const set = new Set<string>();
  for (const raw of [
    input.title,
    input.titleRomaji,
    input.titleEnglish,
    input.titleNative,
  ]) {
    const norm = normalizeIdentityTitle(raw);
    if (norm) set.add(norm);
  }
  return Array.from(set);
}

export function rowIsDubbed(row: {
  id?: string | null;
  title?: string | null;
  titleRomaji?: string | null;
  titleEnglish?: string | null;
  titleNative?: string | null;
  duplicate_of_id?: string | null;
  duplicateOfId?: string | null;
  isDubbed?: boolean | null;
  is_dubbed?: boolean | null;
}): boolean {
  if (typeof row.isDubbed === "boolean") return row.isDubbed;
  if (typeof row.is_dubbed === "boolean") return row.is_dubbed;
  return Boolean(
    inferIsDubbedFromTitles({
      id: row.id,
      title: row.title,
      titleRomaji: row.titleRomaji,
      titleEnglish: row.titleEnglish,
      titleNative: row.titleNative,
      duplicateOfId: row.duplicateOfId,
      duplicate_of_id: row.duplicate_of_id,
    }),
  );
}

export function parseEpisodeHistoryArray(raw: unknown): EpisodeHistoryEntry[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      return [];
    }
  }
  const out: EpisodeHistoryEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const episodeId =
      typeof obj.episodeId === "string" ? obj.episodeId.trim() : "";
    const number = Number(obj.number);
    const seasonNumber =
      obj.seasonNumber !== undefined && obj.seasonNumber !== null
        ? Number(obj.seasonNumber)
        : 1;
    if (
      episodeId &&
      Number.isFinite(number) &&
      number >= 0 &&
      Number.isFinite(seasonNumber) &&
      seasonNumber >= 0
    ) {
      out.push({
        episodeId,
        seasonNumber: Math.trunc(seasonNumber),
        number: Math.trunc(number),
      });
    }
  }
  return out;
}

export function mergeEpisodeHistory(
  existing: EpisodeHistoryEntry[],
  incoming: EpisodeHistoryEntry[],
): EpisodeHistoryEntry[] {
  const byEpisodeId = new Map<string, EpisodeHistoryEntry>();
  for (const entry of existing) {
    if (entry.episodeId) byEpisodeId.set(entry.episodeId, entry);
  }
  for (const entry of incoming) {
    if (entry.episodeId) byEpisodeId.set(entry.episodeId, entry);
  }
  return Array.from(byEpisodeId.values());
}

export function parseSyntheticEpisodeId(
  episodeId: string | null | undefined,
): { animeId: string; number: number } | null {
  if (typeof episodeId !== "string") return null;
  const trimmed = episodeId.trim();
  if (!trimmed || isExternalEpisodeId(trimmed)) return null;
  const match = /^(.+)-ep-(\d+)$/.exec(trimmed);
  if (!match) return null;
  const animeId = match[1]?.trim() ?? "";
  const number = Number.parseInt(match[2] ?? "", 10);
  if (
    !animeId ||
    !Number.isSafeInteger(number) ||
    number < 0 ||
    /^(?:kitsu|mal|anilist|ep)$/i.test(animeId)
  ) {
    return null;
  }
  return { animeId, number };
}

type SyntheticCatalogEpisodeRow = {
  id: string;
  animeId?: string;
  seasonNumber: number | null;
  number: number;
};

function buildUnambiguousSyntheticNumberMap<T extends SyntheticCatalogEpisodeRow>(
  episodes: T[],
  episodeHistory: EpisodeHistoryEntry[] = [],
  declaredSeasonNumbers: Iterable<number> = [],
): Map<number, T> {
  const byNumber = new Map<number, T[]>();
  const distinctSeasons = new Set<number>();

  for (const s of declaredSeasonNumbers) {
    if (Number.isFinite(s) && s > 0) {
      distinctSeasons.add(Math.trunc(s));
    }
  }
  for (const ep of episodes) {
    const s = Math.trunc(Number(ep.seasonNumber ?? 1));
    const n = Math.trunc(Number(ep.number));
    distinctSeasons.add(s);
    const list = byNumber.get(n) ?? [];
    list.push(ep);
    byNumber.set(n, list);
  }
  const histSeasonsByNumber = new Map<number, Set<number>>();
  for (const entry of episodeHistory) {
    distinctSeasons.add(entry.seasonNumber);
    const set = histSeasonsByNumber.get(entry.number) ?? new Set<number>();
    set.add(entry.seasonNumber);
    histSeasonsByNumber.set(entry.number, set);
  }

  const out = new Map<number, T>();
  for (const [num, list] of byNumber.entries()) {
    if (list.length !== 1) continue;
    const ep = list[0];
    const epSeason = Math.trunc(Number(ep.seasonNumber ?? 1));
    const histSeasons = histSeasonsByNumber.get(num);
    if (histSeasons) {
      let hasDifferentSeason = false;
      for (const hs of histSeasons) {
        if (hs !== epSeason) {
          hasDifferentSeason = true;
          break;
        }
      }
      if (hasDifferentSeason) continue;
    }
    if (epSeason !== 1 && distinctSeasons.size > 1) {
      continue;
    }
    out.set(num, ep);
  }
  return out;
}

export function extractIdentityFromSnapshot(
  snapshot: unknown,
  fallbackId?: string | null,
): IdentityMatchInput {
  if (!snapshot || typeof snapshot !== "object") {
    const numericId = parsePositiveIntId(fallbackId);
    return {
      id: fallbackId ?? undefined,
      anilistId: numericId,
    };
  }
  const obj = snapshot as Record<string, unknown>;
  const anilistId =
    parsePositiveIntId(obj.anilistId) ?? parsePositiveIntId(fallbackId);
  const malId = parsePositiveIntId(obj.malId);
  const kitsuId = parsePositiveIntId(obj.kitsuId);
  const title = typeof obj.title === "string" ? obj.title : null;
  const titleRomaji =
    typeof obj.titleRomaji === "string" ? obj.titleRomaji : null;
  const titleEnglish =
    typeof obj.titleEnglish === "string" ? obj.titleEnglish : null;
  const titleNative =
    typeof obj.titleNative === "string" ? obj.titleNative : null;
  const format = typeof obj.format === "string" ? obj.format : null;
  const year = parseNullableYear(obj.year);
  const serverCatalogId =
    typeof obj.serverCatalogId === "string" && obj.serverCatalogId.trim()
      ? obj.serverCatalogId.trim()
      : null;
  const duplicateOfId =
    typeof obj.duplicateOfId === "string" && obj.duplicateOfId.trim()
      ? obj.duplicateOfId.trim()
      : typeof obj.duplicate_of_id === "string" && obj.duplicate_of_id.trim()
        ? obj.duplicate_of_id.trim()
        : null;
  const resolvedId = serverCatalogId ?? fallbackId ?? undefined;

  return {
    id: resolvedId,
    serverCatalogId,
    anilistId,
    malId,
    kitsuId,
    title,
    titleRomaji,
    titleEnglish,
    titleNative,
    format,
    year,
    duplicateOfId,
    isDubbed:
      typeof obj.isDubbed === "boolean"
        ? obj.isDubbed
        : inferIsDubbedFromTitles({
            id: resolvedId,
            title,
            titleRomaji,
            titleEnglish,
            titleNative,
            duplicateOfId,
          }),
  };
}

/**
 * Follows `catalog_anime_id_alias` from `startId` up to `MAX_ALIAS_HOPS` with
 * explicit loop detection (`visited` Set). Resolves to the final active row ID
 * in `catalog_anime` if one exists.
 */
export async function resolveAliasChainTarget(
  sql: Sql,
  startId: string,
): Promise<{
  canonicalId: string | null;
  canonicalRow: CatalogAnimeIdentityRow | null;
  visitedIds: string[];
  aliasRecords: CatalogAnimeIdAliasRow[];
  isCircular: boolean;
}> {
  const cleanStart = startId.trim();
  if (!cleanStart) {
    return {
      canonicalId: null,
      canonicalRow: null,
      visitedIds: [],
      aliasRecords: [],
      isCircular: false,
    };
  }

  const visited = new Set<string>();
  const visitedIds: string[] = [];
  const aliasRecords: CatalogAnimeIdAliasRow[] = [];
  let cursor: string | null = cleanStart;
  let isCircular = false;

  for (let hop = 0; hop < MAX_ALIAS_HOPS && cursor; hop += 1) {
    if (visited.has(cursor)) {
      isCircular = true;
      break;
    }
    visited.add(cursor);
    visitedIds.push(cursor);

    const activeRows = await sql<CatalogAnimeIdentityRow>`
      SELECT "id", "title", "anilistId", "malId", "kitsuId",
             "titleRomaji", "titleEnglish", "titleNative",
             "cover", "banner", "synopsis", "format", "status",
             "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
             "country_of_origin", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "id" = ${cursor}
        AND "archived_at" IS NULL
      LIMIT 1
    `;
    if (activeRows[0]) {
      return {
        canonicalId: activeRows[0].id,
        canonicalRow: activeRows[0],
        visitedIds,
        aliasRecords,
        isCircular,
      };
    }

    const aliasRows: CatalogAnimeIdAliasRow[] = await sql<CatalogAnimeIdAliasRow>`
      SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
             "title_norm", "format", "year", "is_dubbed", "episode_history",
             "archived_at", "created_at", "updated_at"
      FROM "catalog_anime_id_alias"
      WHERE "old_id" = ${cursor}
      LIMIT 1
    `;
    const aliasRow: CatalogAnimeIdAliasRow | undefined = aliasRows[0];
    if (!aliasRow) {
      break;
    }
    aliasRecords.push(aliasRow);
    if (!aliasRow.current_id) {
      break;
    }
    if (visited.has(aliasRow.current_id)) {
      isCircular = true;
      break;
    }
    cursor = aliasRow.current_id.trim();
  }

  return {
    canonicalId: null,
    canonicalRow: null,
    visitedIds,
    aliasRecords,
    isCircular,
  };
}

/**
 * Checks in application code (prior to DB trigger) whether writing
 * `oldId -> currentId` in `catalog_anime_id_alias` would introduce a cycle.
 */
export async function wouldCreateAliasCycle(
  sql: Sql,
  oldId: string,
  currentId: string | null,
): Promise<boolean> {
  const cleanOld = oldId.trim();
  const cleanCurrent = currentId ? currentId.trim() : null;
  if (!cleanOld || !cleanCurrent) return false;
  if (cleanOld === cleanCurrent) return true;

  let cursor: string | null = cleanCurrent;
  const visited = new Set<string>([cleanOld]);

  for (let hop = 0; hop < MAX_ALIAS_HOPS && cursor; hop += 1) {
    if (visited.has(cursor)) {
      return true;
    }
    visited.add(cursor);

    const rows: Array<{ current_id: string | null }> = await sql<{ current_id: string | null }>`
      SELECT "current_id"
      FROM "catalog_anime_id_alias"
      WHERE "old_id" = ${cursor}
      LIMIT 1
    `;
    const next: string | null = rows[0]?.current_id?.trim() ?? null;
    if (!next) break;
    if (next === cleanOld || visited.has(next)) {
      return true;
    }
    cursor = next;
  }

  return false;
}

/**
 * Safely writes or updates an alias entry `oldId -> currentId` (or tombstone if `currentId === null`),
 * preventing self-links and multi-hop cycles, and flattening any pre-existing aliases that pointed to `oldId`.
 */
export async function upsertAliasMapping(
  sql: Sql,
  params: {
    oldId: string;
    currentId: string | null;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    titleNorm?: string | null;
    format?: string | null;
    year?: number | null;
    isDubbed: boolean;
    episodeHistory?: EpisodeHistoryEntry[];
    archivedAt?: string | null;
  },
): Promise<{ written: boolean; cycleRejected: boolean }> {
  const cleanOld = params.oldId.trim();
  const cleanCurrent = params.currentId ? params.currentId.trim() : null;
  if (!cleanOld) {
    return { written: false, cycleRejected: false };
  }
  if (cleanCurrent && cleanCurrent === cleanOld) {
    return { written: false, cycleRejected: true };
  }
  if (cleanCurrent && (await wouldCreateAliasCycle(sql, cleanOld, cleanCurrent))) {
    return { written: false, cycleRejected: true };
  }

  const historyJson = JSON.stringify(params.episodeHistory ?? []);
  await sql`
    INSERT INTO "catalog_anime_id_alias" (
      "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
      "title_norm", "format", "year", "is_dubbed", "episode_history",
      "archived_at", "created_at", "updated_at"
    )
    VALUES (
      ${cleanOld},
      ${cleanCurrent},
      ${params.anilistId ?? null},
      ${params.malId ?? null},
      ${params.kitsuId ?? null},
      ${params.titleNorm ?? null},
      ${params.format ?? null},
      ${params.year ?? null},
      ${Boolean(params.isDubbed)},
      ${historyJson}::jsonb,
      ${params.archivedAt ?? null}::timestamptz,
      CURRENT_TIMESTAMP,
      CURRENT_TIMESTAMP
    )
    ON CONFLICT ("old_id") DO UPDATE SET
      "current_id" = EXCLUDED."current_id",
      "anilist_id" = COALESCE(EXCLUDED."anilist_id", "catalog_anime_id_alias"."anilist_id"),
      "mal_id" = COALESCE(EXCLUDED."mal_id", "catalog_anime_id_alias"."mal_id"),
      "kitsu_id" = COALESCE(EXCLUDED."kitsu_id", "catalog_anime_id_alias"."kitsu_id"),
      "title_norm" = COALESCE(EXCLUDED."title_norm", "catalog_anime_id_alias"."title_norm"),
      "format" = COALESCE(EXCLUDED."format", "catalog_anime_id_alias"."format"),
      "year" = COALESCE(EXCLUDED."year", "catalog_anime_id_alias"."year"),
      "is_dubbed" = EXCLUDED."is_dubbed",
      "episode_history" = CASE
        WHEN jsonb_array_length(EXCLUDED."episode_history") > 0 THEN EXCLUDED."episode_history"
        ELSE "catalog_anime_id_alias"."episode_history"
      END,
      "archived_at" = CASE
        WHEN EXCLUDED."current_id" IS NULL THEN COALESCE(EXCLUDED."archived_at", CURRENT_TIMESTAMP)
        ELSE NULL
      END,
      "updated_at" = CURRENT_TIMESTAMP
  `;

  if (cleanCurrent) {
    // Flatten existing aliases that previously pointed to cleanOld -> cleanCurrent directly
    await sql`
      UPDATE "catalog_anime_id_alias"
      SET "current_id" = ${cleanCurrent},
          "updated_at" = CURRENT_TIMESTAMP
      WHERE "current_id" = ${cleanOld}
        AND "old_id" <> ${cleanCurrent}
    `;
  }

  return { written: true, cycleRejected: false };
}

/**
 * Returns all `old_id` aliases (direct and transitive) pointing to `canonicalId`,
 * safely guarded against circular links.
 */
export async function getAllAliasIdsForCanonical(
  sql: Sql,
  canonicalId: string,
): Promise<string[]> {
  const cleanId = canonicalId.trim();
  if (!cleanId) return [];

  const collected = new Set<string>();
  let frontier = [cleanId];
  const visitedTargets = new Set<string>([cleanId]);

  for (let depth = 0; depth < MAX_ALIAS_HOPS && frontier.length > 0; depth += 1) {
    const rows = await sql<{ old_id: string }>`
      SELECT "old_id"
      FROM "catalog_anime_id_alias"
      WHERE "current_id" = ANY(${frontier})
    `;
    const nextFrontier: string[] = [];
    for (const row of rows) {
      const oldId = row.old_id?.trim();
      if (!oldId || oldId === cleanId) continue;
      if (!collected.has(oldId)) {
        collected.add(oldId);
      }
      if (!visitedTargets.has(oldId)) {
        visitedTargets.add(oldId);
        nextFrontier.push(oldId);
      }
    }
    frontier = nextFrontier;
  }

  return Array.from(collected);
}

/**
 * Finds all candidate active `catalog_anime` rows matching normalized title,
 * format, year, and dub status. Returns ambiguous=true if >1 distinct rows match.
 */
async function matchActiveCatalogByTitleAndAttributes(
  sql: Sql,
  params: {
    titles: string[];
    format?: string | null;
    year?: number | null;
    isDubbed: boolean | null;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
  },
): Promise<{
  match: CatalogAnimeIdentityRow | null;
  ambiguous: boolean;
}> {
  if (params.titles.length === 0) {
    return { match: null, ambiguous: false };
  }

  const activeRows = await sql<CatalogAnimeIdentityRow>`
    SELECT "id", "title", "anilistId", "malId", "kitsuId",
           "titleRomaji", "titleEnglish", "titleNative",
           "cover", "banner", "synopsis", "format", "status",
           "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
             "country_of_origin", "duplicate_of_id"
    FROM "catalog_anime"
    WHERE "archived_at" IS NULL
  `;

  if (activeRows.length === 0) {
    return { match: null, ambiguous: false };
  }

  const aliasTextByAnimeId = new Map<string, string[]>();
  try {
    const aliasTextRows = await sql<{ anime_id: string; alias: string }>`
      SELECT aa."anime_id", aa."alias"
      FROM "anime_alias" aa
      INNER JOIN "catalog_anime" ca ON ca."id" = aa."anime_id"
      WHERE ca."archived_at" IS NULL
    `;
    for (const r of aliasTextRows) {
      const norm = normalizeIdentityTitle(r.alias);
      if (!norm) continue;
      const list = aliasTextByAnimeId.get(r.anime_id) ?? [];
      list.push(norm);
      aliasTextByAnimeId.set(r.anime_id, list);
    }
  } catch {
    // anime_alias table might not be populated
  }

  const titleSet = new Set(params.titles);
  const candidates: CatalogAnimeIdentityRow[] = [];

  for (const row of activeRows) {
    const rowDubbed = rowIsDubbed(row);
    if (params.isDubbed !== null && rowDubbed !== params.isDubbed) {
      continue;
    }

    const rowNormTitles = collectNormalizedTitles({
      title: row.title,
      titleRomaji: row.titleRomaji,
      titleEnglish: row.titleEnglish,
      titleNative: row.titleNative,
    });
    const extraAliases = aliasTextByAnimeId.get(row.id) ?? [];
    const matchedNorms = Array.from(
      new Set([
        ...rowNormTitles.filter((t) => titleSet.has(t)),
        ...extraAliases.filter((t) => titleSet.has(t)),
      ]),
    );
    if (matchedNorms.length === 0) {
      continue;
    }

    if (
      !isTitleFallbackCompatible(
        {
          titleNorms: matchedNorms,
          format: params.format,
          year: params.year,
          anilistId: params.anilistId,
          malId: params.malId,
          kitsuId: params.kitsuId,
        },
        {
          format: row.format,
          year: row.year,
          anilistId: row.anilistId,
          malId: row.malId,
          kitsuId: row.kitsuId,
        },
      )
    ) {
      continue;
    }

    candidates.push(row);
  }

  if (candidates.length === 1) {
    return { match: candidates[0], ambiguous: false };
  }
  if (candidates.length > 1) {
    return { match: null, ambiguous: true };
  }
  return { match: null, ambiguous: false };
}

type ComparableExternalCandidate = {
  id: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  format: string | null;
  year: number | null;
  titleNorm: string;
  isDubbed: boolean;
};

function hasExternalIdConflict(
  a: { anilistId?: number | null; malId?: number | null; kitsuId?: number | null },
  b: { anilistId?: number | null; malId?: number | null; kitsuId?: number | null },
): boolean {
  const aAnilist = parsePositiveIntId(a.anilistId);
  const bAnilist = parsePositiveIntId(b.anilistId);
  if (aAnilist !== null && bAnilist !== null && aAnilist !== bAnilist) return true;

  const aMal = parsePositiveIntId(a.malId);
  const bMal = parsePositiveIntId(b.malId);
  if (aMal !== null && bMal !== null && aMal !== bMal) return true;

  const aKitsu = parsePositiveIntId(a.kitsuId);
  const bKitsu = parsePositiveIntId(b.kitsuId);
  if (aKitsu !== null && bKitsu !== null && aKitsu !== bKitsu) return true;

  return false;
}

function sharesAnyExternalId(
  a: { anilistId?: number | null; malId?: number | null; kitsuId?: number | null },
  b: { anilistId?: number | null; malId?: number | null; kitsuId?: number | null },
): boolean {
  const aAnilist = parsePositiveIntId(a.anilistId);
  const bAnilist = parsePositiveIntId(b.anilistId);
  if (aAnilist !== null && bAnilist !== null && aAnilist === bAnilist) return true;

  const aMal = parsePositiveIntId(a.malId);
  const bMal = parsePositiveIntId(b.malId);
  if (aMal !== null && bMal !== null && aMal === bMal) return true;

  const aKitsu = parsePositiveIntId(a.kitsuId);
  const bKitsu = parsePositiveIntId(b.kitsuId);
  if (aKitsu !== null && bKitsu !== null && aKitsu === bKitsu) return true;

  return false;
}

function areExternalIdentityCandidatesConflicting(
  candidates: ComparableExternalCandidate[],
): boolean {
  if (candidates.length <= 1) return false;
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i];
      const b = candidates[j];
      if (a.isDubbed !== b.isDubbed) return true;
      if (hasExternalIdConflict(a, b)) return true;
      if (!areFormatsCompatible(a.format, b.format)) return true;
      if (!areYearsCompatible(a.year, b.year)) return true;
      const aHasAnyExt = a.anilistId !== null || a.malId !== null || a.kitsuId !== null;
      const bHasAnyExt = b.anilistId !== null || b.malId !== null || b.kitsuId !== null;
      if (aHasAnyExt && bHasAnyExt && !sharesAnyExternalId(a, b)) {
        return true;
      }
    }
  }
  return false;
}

async function findMatchingTombstoneAliasesDetailed(
  sql: Sql,
  input: IdentityMatchInput,
): Promise<{
  matches: CatalogAnimeIdAliasRow[];
  extMatched: CatalogAnimeIdAliasRow[];
  titleMatched: CatalogAnimeIdAliasRow[];
  extConflict: boolean;
  titleConflict: boolean;
  conflictingCandidateIds: string[];
}> {
  const anilistId = parsePositiveIntId(input.anilistId);
  const malId = parsePositiveIntId(input.malId);
  const kitsuId = parsePositiveIntId(input.kitsuId);
  const normTitles = collectNormalizedTitles(input);

  // Explicit Kitsu imports must never be captured by AniList/MAL IDs or title matches.
  // Reuse only an active row with the exact Kitsu ID; otherwise keep the incoming Hikari UUID.
  if (input.kitsuCatalogImport && kitsuId !== null) {
    const kitsuRows = await sql<CatalogAnimeIdentityRow>`
      SELECT "id", "title", "anilistId", "malId", "kitsuId",
             "titleRomaji", "titleEnglish", "titleNative",
             "cover", "banner", "synopsis", "format", "status",
             "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
             "country_of_origin", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "kitsuId" = ${kitsuId}
        AND "archived_at" IS NULL
      LIMIT 2
    `;
    const compatibleKitsuRows = kitsuRows.filter((row) => rowIsDubbed(row) === isDubbed);
    if (compatibleKitsuRows.length === 1) {
      const row = compatibleKitsuRows[0]!;
      return {
        targetId: row.id,
        reusedOriginalId: row.id !== requestedId,
        matchedBy: "active_external",
        sourceOldIds: [],
        mergedEpisodeHistory: parseEpisodeHistoryArray(row.episode_history),
      };
    }
    if (compatibleKitsuRows.length > 1) {
      return {
        targetId: requestedId || `local-${crypto.randomUUID()}`,
        reusedOriginalId: false,
        matchedBy: "new",
        sourceOldIds: [],
        mergedEpisodeHistory: [],
        ambiguous: true,
        conflictingCandidateIds: compatibleKitsuRows.map((row) => row.id),
      };
    }

    // An AniList/MAL match may be a legacy row for this same anime. Reuse it rather
    // than creating a second active row that would violate the external-ID constraint.
    const legacyExternalRows = await sql<CatalogAnimeIdentityRow>`
      SELECT "id", "title", "anilistId", "malId", "kitsuId",
             "titleRomaji", "titleEnglish", "titleNative",
             "cover", "banner", "synopsis", "format", "status",
             "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
             "country_of_origin", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "archived_at" IS NULL
        AND (
          (${parsePositiveIntId(input.anilistId)}::integer IS NOT NULL
            AND "anilistId" = ${parsePositiveIntId(input.anilistId)})
          OR (${parsePositiveIntId(input.malId)}::integer IS NOT NULL
            AND "malId" = ${parsePositiveIntId(input.malId)})
        )
      LIMIT 3
    `;
    const compatibleLegacyRows = legacyExternalRows.filter((row) => rowIsDubbed(row) === isDubbed);
    if (compatibleLegacyRows.length === 1) {
      const row = compatibleLegacyRows[0]!;
      return {
        targetId: row.id,
        reusedOriginalId: row.id !== requestedId,
        matchedBy: "active_external",
        sourceOldIds: [],
        mergedEpisodeHistory: parseEpisodeHistoryArray(row.episode_history),
      };
    }
    if (compatibleLegacyRows.length > 1) {
      return {
        targetId: requestedId || `local-${crypto.randomUUID()}`,
        reusedOriginalId: false,
        matchedBy: "new",
        sourceOldIds: [],
        mergedEpisodeHistory: [],
        ambiguous: true,
        conflictingCandidateIds: compatibleLegacyRows.map((row) => row.id),
      };
    }

    return {
      targetId: requestedId && requestedId.toLowerCase() !== "new"
        ? requestedId
        : crypto.randomUUID(),
      reusedOriginalId: false,
      matchedBy: "new",
      sourceOldIds: [],
      mergedEpisodeHistory: [],
    };
  }
  const inputDubbed = inferIsDubbedFromTitles(input);

  const tombstones = await sql<CatalogAnimeIdAliasRow>`
    SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
           "title_norm", "format", "year", "is_dubbed", "episode_history",
           "archived_at", "created_at", "updated_at"
    FROM "catalog_anime_id_alias"
    WHERE "current_id" IS NULL
    ORDER BY COALESCE("archived_at", "updated_at") DESC
  `;

  const extMatched: CatalogAnimeIdAliasRow[] = [];
  const extConflictingRows: CatalogAnimeIdAliasRow[] = [];
  const titleMatched: CatalogAnimeIdAliasRow[] = [];
  const normSet = new Set(normTitles);

  for (const row of tombstones) {
    const dubMatches =
      inputDubbed === null ? true : Boolean(row.is_dubbed) === inputDubbed;
    if (!dubMatches) continue;

    const extMatch =
      (anilistId !== null && row.anilist_id === anilistId) ||
      (malId !== null && row.mal_id === malId) ||
      (kitsuId !== null && row.kitsu_id === kitsuId);

    if (extMatch) {
      if (
        hasExternalIdConflict(
          { anilistId, malId, kitsuId },
          { anilistId: row.anilist_id, malId: row.mal_id, kitsuId: row.kitsu_id },
        )
      ) {
        extConflictingRows.push(row);
      } else {
        extMatched.push(row);
      }
      continue;
    }

    const rowNorm = row.title_norm ? normalizeIdentityTitle(row.title_norm) : "";
    if (
      rowNorm &&
      normSet.has(rowNorm) &&
      isTitleFallbackCompatible(
        {
          titleNorms: [rowNorm],
          format: input.format,
          year: input.year,
          anilistId,
          malId,
          kitsuId,
        },
        {
          format: row.format,
          year: row.year,
          anilistId: row.anilist_id,
          malId: row.mal_id,
          kitsuId: row.kitsu_id,
        },
      )
    ) {
      titleMatched.push(row);
    }
  }

  if (extMatched.length > 0 || extConflictingRows.length > 0) {
    const extComparable: ComparableExternalCandidate[] = extMatched.map((r) => ({
      id: r.old_id,
      anilistId: parsePositiveIntId(r.anilist_id),
      malId: parsePositiveIntId(r.mal_id),
      kitsuId: parsePositiveIntId(r.kitsu_id),
      format: r.format,
      year: parseNullableYear(r.year),
      titleNorm: r.title_norm ? normalizeIdentityTitle(r.title_norm) : "",
      isDubbed: Boolean(r.is_dubbed),
    }));
    const hasConflict =
      (extConflictingRows.length > 0 && extMatched.length === 0) ||
      areExternalIdentityCandidatesConflicting(extComparable);
    if (hasConflict) {
      const conflictingIds = Array.from(
        new Set([...extMatched, ...extConflictingRows].map((r) => r.old_id)),
      );
      return {
        matches: [],
        extMatched: [],
        titleMatched: [],
        extConflict: true,
        titleConflict: false,
        conflictingCandidateIds: conflictingIds,
      };
    }
    return {
      matches: extMatched,
      extMatched,
      titleMatched: [],
      extConflict: false,
      titleConflict: false,
      conflictingCandidateIds: [],
    };
  }

  // Only return title-matched tombstones if they don't represent multiple conflicting identities
  if (titleMatched.length > 1) {
    const distinctExternalKeys = new Set(
      titleMatched
        .map((r) =>
          [
            r.anilist_id ?? "",
            r.mal_id ?? "",
            r.kitsu_id ?? "",
            normalizeCatalogFormat(r.format),
            r.year ?? "",
            r.is_dubbed ? "dub" : "sub",
          ].join("|"),
        )
        .filter((k) => k !== "|||||sub" && k !== "|||||dub"),
    );
    const distinctDubStates = new Set(titleMatched.map((r) => Boolean(r.is_dubbed)));
    if (distinctExternalKeys.size > 1 || distinctDubStates.size > 1) {
      return {
        matches: [],
        extMatched: [],
        titleMatched: [],
        extConflict: false,
        titleConflict: true,
        conflictingCandidateIds: Array.from(new Set(titleMatched.map((r) => r.old_id))),
      };
    }
  }

  return {
    matches: titleMatched,
    extMatched: [],
    titleMatched,
    extConflict: false,
    titleConflict: false,
    conflictingCandidateIds: [],
  };
}

/**
 * Finds archived tombstones in `catalog_anime_id_alias` (`current_id IS NULL`)
 * matching external IDs or unambiguous compatible title+format+year+isDubbed.
 */
export async function findMatchingTombstoneAliases(
  sql: Sql,
  input: IdentityMatchInput,
): Promise<CatalogAnimeIdAliasRow[]> {
  const detailed = await findMatchingTombstoneAliasesDetailed(sql, input);
  return detailed.matches;
}

/**
 * Resolves any identifier (direct ID, historical alias ID, external AniList/MAL/Kitsu ID,
 * or unambiguous normalized title+format+year+isDubbed) to the active canonical `catalog_anime`.
 */
export async function findCanonicalCatalogAnime(
  sql: Sql,
  input: IdentityMatchInput,
  options?: { includeUserSnapshotFallback?: boolean },
): Promise<CanonicalLookupResult> {
  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  const numericRawId = parsePositiveIntId(rawId);
  const inputDubbed = inferIsDubbedFromTitles(input);

  let resolvedFromAliasId: string | undefined;
  let lastAliasMetadata: IdentityMatchInput | null = null;
  let visitedChainIds: string[] = [];
  let rawIdChain: Awaited<ReturnType<typeof resolveAliasChainTarget>> | null =
    null;

  const candidateLookupIds = Array.from(
    new Set(
      [
        rawId,
        typeof input.serverCatalogId === "string"
          ? input.serverCatalogId.trim()
          : "",
      ].filter((id) => Boolean(id) && id.toLowerCase() !== "new"),
    ),
  );

  for (const lookupId of candidateLookupIds) {
    // 1. Direct active match
    const directRows = await sql<CatalogAnimeIdentityRow>`
      SELECT "id", "title", "anilistId", "malId", "kitsuId",
             "titleRomaji", "titleEnglish", "titleNative",
             "cover", "banner", "synopsis", "format", "status",
             "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
             "country_of_origin", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "id" = ${lookupId}
        AND "archived_at" IS NULL
      LIMIT 1
    `;
    if (directRows[0]) {
      const aliasIds = await getAllAliasIdsForCanonical(sql, directRows[0].id);
      return {
        canonicalId: directRows[0].id,
        row: directRows[0],
        matchedBy: lookupId === rawId ? "id" : "alias",
        resolvedFromAliasId:
          rawId && rawId !== directRows[0].id ? rawId : undefined,
        aliasIds,
        ambiguous: false,
        archivedMatchIds: [],
      };
    }

    // 2. Alias chain lookup
    const chain = await resolveAliasChainTarget(sql, lookupId);
    if (lookupId === rawId) {
      rawIdChain = chain;
    }
    if (visitedChainIds.length === 0) {
      visitedChainIds = chain.visitedIds;
    }
    if (chain.canonicalRow && chain.canonicalId) {
      const aliasIds = await getAllAliasIdsForCanonical(sql, chain.canonicalId);
      return {
        canonicalId: chain.canonicalId,
        row: chain.canonicalRow,
        matchedBy: "alias",
        resolvedFromAliasId: rawId || lookupId,
        aliasIds: Array.from(new Set([...aliasIds, ...chain.visitedIds])).filter(
          (x) => x !== chain.canonicalId,
        ),
        ambiguous: false,
        archivedMatchIds: [],
      };
    }
  }

  if (rawId && rawId.toLowerCase() !== "new") {
    const chain = rawIdChain ?? (await resolveAliasChainTarget(sql, rawId));
    visitedChainIds = chain.visitedIds;

    // Check if an archived tombstone row exists for rawId (to recover metadata for re-resolution)
    if (chain.aliasRecords.length > 0) {
      const tail = chain.aliasRecords[chain.aliasRecords.length - 1];
      lastAliasMetadata = {
        anilistId: tail.anilist_id,
        malId: tail.mal_id,
        kitsuId: tail.kitsu_id,
        title: tail.title_norm,
        format: tail.format,
        year: tail.year,
        isDubbed: tail.is_dubbed,
      };
    } else {
      // Fallback: check archived catalog_anime row directly in case it was archived without alias metadata
      const archivedRows = await sql<CatalogAnimeIdentityRow>`
        SELECT "id", "title", "anilistId", "malId", "kitsuId",
               "titleRomaji", "titleEnglish", "titleNative",
               "cover", "banner", "synopsis", "format", "status",
               "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
             "country_of_origin", "duplicate_of_id"
        FROM "catalog_anime"
        WHERE "id" = ${rawId}
          AND "archived_at" IS NOT NULL
        LIMIT 1
      `;
      if (archivedRows[0]) {
        lastAliasMetadata = {
          anilistId: archivedRows[0].anilistId,
          malId: archivedRows[0].malId,
          kitsuId: archivedRows[0].kitsuId,
          title: archivedRows[0].title,
          titleRomaji: archivedRows[0].titleRomaji,
          titleEnglish: archivedRows[0].titleEnglish,
          titleNative: archivedRows[0].titleNative,
          format: archivedRows[0].format,
          year: archivedRows[0].year,
          isDubbed: rowIsDubbed(archivedRows[0]),
        };
      } else if (options?.includeUserSnapshotFallback !== false) {
        // Last-resort metadata recovery for legacy hard-deleted IDs whose
        // references still preserve an animeSnapshot in user tables.
        const snapRows = await sql<{ animeSnapshot: unknown }>`
          SELECT "animeSnapshot" FROM (
            SELECT "animeSnapshot", "updatedAt" AS ts
            FROM "user_anime_tracking"
            WHERE "animeId" = ${rawId} AND "animeSnapshot" IS NOT NULL
            UNION ALL
            SELECT "animeSnapshot", "addedAt" AS ts
            FROM "user_custom_list_item"
            WHERE "animeId" = ${rawId} AND "animeSnapshot" IS NOT NULL
            UNION ALL
            SELECT "animeSnapshot", "createdAt" AS ts
            FROM "user_favorite"
            WHERE "targetType" = 'anime' AND "animeId" = ${rawId} AND "animeSnapshot" IS NOT NULL
          ) refs
          ORDER BY ts DESC
          LIMIT 1
        `;
        if (snapRows[0]?.animeSnapshot) {
          lastAliasMetadata = extractIdentityFromSnapshot(
            snapRows[0].animeSnapshot,
            rawId,
          );
        }
      }
    }
  }

  const effectiveAnilistId =
    parsePositiveIntId(input.anilistId) ??
    parsePositiveIntId(lastAliasMetadata?.anilistId) ??
    numericRawId;
  const effectiveMalId =
    parsePositiveIntId(input.malId) ??
    parsePositiveIntId(lastAliasMetadata?.malId);
  const effectiveKitsuId =
    parsePositiveIntId(input.kitsuId) ??
    parsePositiveIntId(lastAliasMetadata?.kitsuId);
  const effectiveDubbed =
    inputDubbed !== null
      ? inputDubbed
      : typeof lastAliasMetadata?.isDubbed === "boolean"
        ? lastAliasMetadata.isDubbed
        : null;
  const effectiveFormat = input.format ?? lastAliasMetadata?.format ?? null;
  const effectiveYear =
    parseNullableYear(input.year) ??
    parseNullableYear(lastAliasMetadata?.year);

  // 3. External IDs lookup among active catalog rows
  if (
    effectiveAnilistId !== null ||
    effectiveMalId !== null ||
    effectiveKitsuId !== null
  ) {
    const extRows = await sql<CatalogAnimeIdentityRow>`
      SELECT "id", "title", "anilistId", "malId", "kitsuId",
             "titleRomaji", "titleEnglish", "titleNative",
             "cover", "banner", "synopsis", "format", "status",
             "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
             "country_of_origin", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "archived_at" IS NULL
        AND (
          (${effectiveAnilistId}::integer IS NOT NULL AND "anilistId" = ${effectiveAnilistId})
          OR (${effectiveMalId}::integer IS NOT NULL AND "malId" = ${effectiveMalId})
          OR (${effectiveKitsuId}::integer IS NOT NULL AND "kitsuId" = ${effectiveKitsuId})
        )
    `;

    const compatible = extRows.filter((row) => {
      if (effectiveDubbed !== null && rowIsDubbed(row) !== effectiveDubbed) {
        return false;
      }
      return true;
    });

    const pureNumericRouteLookup =
      effectiveDubbed === null &&
      numericRawId !== null &&
      input.title === undefined &&
      input.titleRomaji === undefined &&
      input.titleEnglish === undefined &&
      input.titleNative === undefined;

    const resolvedCompatible =
      compatible.length > 1 && pureNumericRouteLookup
        ? (() => {
            const nonDubbed = compatible.filter((row) => !rowIsDubbed(row));
            return nonDubbed.length === 1 ? nonDubbed : compatible;
          })()
        : compatible;

    if (resolvedCompatible.length === 1) {
      const target = resolvedCompatible[0];
      const aliasIds = await getAllAliasIdsForCanonical(sql, target.id);
      if (rawId && rawId !== target.id) {
        resolvedFromAliasId = rawId;
      }
      return {
        canonicalId: target.id,
        row: target,
        matchedBy: "external_id",
        resolvedFromAliasId,
        aliasIds,
        ambiguous: false,
        archivedMatchIds: visitedChainIds,
      };
    }
    if (resolvedCompatible.length > 1) {
      return {
        canonicalId: null,
        row: null,
        matchedBy: null,
        aliasIds: [],
        ambiguous: true,
        archivedMatchIds: visitedChainIds,
      };
    }
  }

  // 4. Unambiguous normalized title + format + year + isDubbed fallback
  const candidateTitles = Array.from(
    new Set([
      ...collectNormalizedTitles(input),
      ...(lastAliasMetadata ? collectNormalizedTitles(lastAliasMetadata) : []),
    ]),
  );

  if (candidateTitles.length > 0) {
    const titleMatch = await matchActiveCatalogByTitleAndAttributes(sql, {
      titles: candidateTitles,
      format: effectiveFormat,
      year: effectiveYear,
      isDubbed: effectiveDubbed,
      anilistId: effectiveAnilistId,
      malId: effectiveMalId,
      kitsuId: effectiveKitsuId,
    });
    if (titleMatch.ambiguous) {
      return {
        canonicalId: null,
        row: null,
        matchedBy: null,
        aliasIds: [],
        ambiguous: true,
        archivedMatchIds: visitedChainIds,
      };
    }
    if (titleMatch.match) {
      const target = titleMatch.match;
      const aliasIds = await getAllAliasIdsForCanonical(sql, target.id);
      if (rawId && rawId !== target.id) {
        resolvedFromAliasId = rawId;
      }
      return {
        canonicalId: target.id,
        row: target,
        matchedBy: "title",
        resolvedFromAliasId,
        aliasIds,
        ambiguous: false,
        archivedMatchIds: visitedChainIds,
      };
    }
  }

  return {
    canonicalId: null,
    row: null,
    matchedBy: null,
    aliasIds: [],
    ambiguous: false,
    archivedMatchIds: visitedChainIds,
  };
}

/**
 * Given any route or stored anime ID, resolves the full list of candidate IDs
 * (`canonicalId` + all known aliases + matching numeric external IDs) so
 * comments, watched status, and playback lookups seamlessly span old and new IDs.
 */
export async function resolveAnimeCandidateIdsFromDb(
  sql: Sql,
  inputId: string,
  options?: { includeUserSnapshotFallback?: boolean },
): Promise<{
  canonicalId: string;
  candidateIds: string[];
  resolvedFromAliasId?: string;
  row: CatalogAnimeIdentityRow | null;
}> {
  const cleanId = inputId.trim();
  if (!cleanId) {
    return { canonicalId: "", candidateIds: [], row: null };
  }

  const lookup = await findCanonicalCatalogAnime(
    sql,
    { id: cleanId },
    { includeUserSnapshotFallback: options?.includeUserSnapshotFallback },
  );
  const ids = new Set<string>([cleanId]);

  if (lookup.canonicalId && lookup.row) {
    ids.add(lookup.canonicalId);
    for (const a of lookup.aliasIds) ids.add(a);
    if (!rowIsDubbed(lookup.row)) {
      if (lookup.row.anilistId) ids.add(String(lookup.row.anilistId));
      if (lookup.row.malId) ids.add(String(lookup.row.malId));
      if (lookup.row.kitsuId) ids.add(String(lookup.row.kitsuId));
    }
    return {
      canonicalId: lookup.canonicalId,
      candidateIds: Array.from(ids),
      resolvedFromAliasId:
        lookup.canonicalId !== cleanId ? cleanId : undefined,
      row: lookup.row,
    };
  }

  // Also include forward & backward aliases when no active catalog row exists
  const chain = await resolveAliasChainTarget(sql, cleanId);
  for (const v of chain.visitedIds) ids.add(v);
  const terminalId =
    chain.visitedIds.length > 0
      ? chain.visitedIds[chain.visitedIds.length - 1]
      : cleanId;
  const backAliases = await getAllAliasIdsForCanonical(sql, cleanId);
  for (const a of backAliases) ids.add(a);
  if (terminalId !== cleanId) {
    const terminalBackAliases = await getAllAliasIdsForCanonical(sql, terminalId);
    for (const a of terminalBackAliases) ids.add(a);
  }

  return {
    canonicalId: cleanId,
    candidateIds: Array.from(ids),
    row: null,
  };
}

export async function snapshotCatalogEpisodesMap(
  sql: Sql,
  animeId: string,
): Promise<EpisodeHistoryEntry[]> {
  const cleanId = animeId.trim();
  if (!cleanId) return [];
  const rows = await sql<{
    id: string;
    seasonNumber: number | null;
    number: number;
  }>`
    SELECT "id", "seasonNumber", "number"
    FROM "catalog_episode"
    WHERE "animeId" = ${cleanId}
  `;
  return rows.map((r) => ({
    episodeId: r.id,
    seasonNumber: Number(r.seasonNumber ?? 1),
    number: Number(r.number),
  }));
}

/**
 * Discovers existing orphaned references in `user_anime_tracking`,
 * `user_custom_list_item`, and `user_favorite` whose `animeId` does not
 * match any active `catalog_anime` (and is not yet aliased to an active anime),
 * and whose snapshot or numeric ID unambiguously matches the provided anime.
 */
export async function discoverMatchingOrphanIdsFromUserTables(
  sql: Sql,
  target: IdentityMatchInput & { canonicalId: string },
): Promise<string[]> {
  const normTitles = new Set(collectNormalizedTitles(target));
  const targetDubbed = inferIsDubbedFromTitles(target);
  const anilistId = parsePositiveIntId(target.anilistId);
  const malId = parsePositiveIntId(target.malId);
  const kitsuId = parsePositiveIntId(target.kitsuId);

  const orphanRows = await sql<{
    animeId: string;
    animeSnapshot: unknown;
  }>`
    WITH all_refs AS (
      SELECT DISTINCT ON ("animeId") "animeId", "animeSnapshot"
      FROM "user_anime_tracking"
      UNION ALL
      SELECT DISTINCT ON ("animeId") "animeId", "animeSnapshot"
      FROM "user_custom_list_item"
      UNION ALL
      SELECT DISTINCT ON ("animeId") "animeId", "animeSnapshot"
      FROM "user_favorite"
      WHERE "targetType" = 'anime' AND "animeId" IS NOT NULL
    )
    SELECT DISTINCT ON (r."animeId") r."animeId", r."animeSnapshot"
    FROM all_refs r
    LEFT JOIN "catalog_anime" ca
      ON ca."id" = r."animeId" AND ca."archived_at" IS NULL
    WHERE ca."id" IS NULL
      AND r."animeId" <> ${target.canonicalId}
  `;

  if (orphanRows.length === 0) return [];

  // Exclude IDs already aliased to another DIFFERENT active anime
  const activeAliases = await sql<{ old_id: string; current_id: string }>`
    SELECT a."old_id", a."current_id"
    FROM "catalog_anime_id_alias" a
    INNER JOIN "catalog_anime" ca
      ON ca."id" = a."current_id" AND ca."archived_at" IS NULL
    WHERE a."current_id" IS NOT NULL
      AND a."current_id" <> ${target.canonicalId}
  `;
  const claimedByOther = new Set(activeAliases.map((a) => a.old_id));

  const matchedIds = new Set<string>();

  for (const row of orphanRows) {
    const candidateId = row.animeId?.trim();
    if (!candidateId || claimedByOther.has(candidateId)) continue;

    const snap = extractIdentityFromSnapshot(row.animeSnapshot, candidateId);
    const snapDubbed = inferIsDubbedFromTitles(snap);
    if (
      targetDubbed !== null &&
      snapDubbed !== null &&
      snapDubbed !== targetDubbed
    ) {
      continue;
    }

    const extMatch =
      (anilistId !== null && snap.anilistId === anilistId) ||
      (malId !== null && snap.malId === malId) ||
      (kitsuId !== null && snap.kitsuId === kitsuId);

    if (extMatch) {
      matchedIds.add(candidateId);
      continue;
    }

    const snapTitles = collectNormalizedTitles(snap);
    const matchedNorms = snapTitles.filter((t) => normTitles.has(t));
    if (
      matchedNorms.length > 0 &&
      isTitleFallbackCompatible(
        {
          titleNorms: matchedNorms,
          format: target.format,
          year: target.year,
          anilistId,
          malId,
          kitsuId,
        },
        {
          format: snap.format,
          year: snap.year,
          anilistId: snap.anilistId,
          malId: snap.malId,
          kitsuId: snap.kitsuId,
        },
      )
    ) {
      matchedIds.add(candidateId);
    }
  }

  return Array.from(matchedIds);
}

export type ReregistrationTargetResolution = {
  targetId: string;
  reusedOriginalId: boolean;
  matchedBy: "active_id" | "active_alias" | "active_external" | "active_title" | "archived_reuse" | "tombstone_reuse" | "new";
  sourceOldIds: string[];
  mergedEpisodeHistory: EpisodeHistoryEntry[];
  ambiguous?: boolean;
  conflictingCandidateIds?: string[];
};

/**
 * Classifica sintaticamente formatos de IDs temporários e de rascunho de interface:
 * - "local-*" (rascunho/estado local do editor, ex.: local-UUID)
 * - "temp-*" (estado volátil de preview, ex.: temp-timestamp)
 * - "new" (marcador de rota de criação)
 * - strings vazias ou apenas espaços
 *
 * NOTA DE ARQUITETURA:
 * Esta função é um classificador sintático de formato de string.
 * Na resolução canônica de banco de dados, a existência real de um registro ativo
 * em catalog_anime sempre tem precedência sobre o prefixo: se "local-123" já existe
 * persistido no catálogo, é reconhecido como identidade válida persistente e preservado em todas as edições.
 */
export function isTemporaryAnimeId(id: unknown): boolean {
  if (typeof id !== "string") return false;
  const clean = id.trim().toLowerCase();
  if (!clean || clean === "new") return true;
  return clean.startsWith("local-") || clean.startsWith("temp-");
}

/**
 * Resolves the canonical internal ID to use when an admin creates, saves, or imports an anime.
 * Order of precedence:
 * 1. Se o ID recebido existe como registro ativo no catálogo (inclusive local-* persistido), reutilizá-lo imediatamente.
 * 2. Se for temporário/inexistente no banco: procurar aliases, identificadores externos ou título via findCanonicalCatalogAnime.
 * 3. Correspondência EXATA por identificadores externos (AniList/MAL/Kitsu) em registros arquivados OU tombstones (catalog_anime_id_alias),
 *    priorizando sempre correspondência exata de ID externo sobre fallback por título.
 * 4. Registro arquivado correspondente exatamente ao requestedId (quando compatível e não contradito por ID externo).
 * 5. Fallback seguro por título normalizado + formato + ano + isDubbed em registros arquivados ou tombstones, abortando em ambiguidade.
 * 6. Criar novo ID somente quando nenhuma identidade existente (ou segura) for encontrada.
 */
export async function resolveReregistrationTargetId(
  sql: Sql,
  input: IdentityMatchInput & { requestedId?: string },
  options?: { includeUserSnapshotFallback?: boolean },
): Promise<ReregistrationTargetResolution> {
  const requestedId = (input.requestedId ?? input.id ?? "").trim();
  const isDubbed = Boolean(
    inferIsDubbedFromTitles({
      id: input.id ?? requestedId,
      requestedId,
      title: input.title,
      titleRomaji: input.titleRomaji,
      titleEnglish: input.titleEnglish,
      titleNative: input.titleNative,
      isDubbed: input.isDubbed,
      duplicateOfId: input.duplicateOfId,
      duplicate_of_id: input.duplicate_of_id,
    }),
  );
  const anilistId = parsePositiveIntId(input.anilistId);
  const malId = parsePositiveIntId(input.malId);
  const kitsuId = parsePositiveIntId(input.kitsuId);
  const normTitles = collectNormalizedTitles(input);

  // 1. Se o ID recebido existe como registro ativo, reutilizá-lo.
  // Validação real de existência no banco tem precedência sobre classificação de formato temporário.
  // A string literal "new" nunca deve ser tratada como chave primária nem consultada como registro existente.
  if (requestedId && requestedId.toLowerCase() !== "new") {
    const activeExact = await sql<CatalogAnimeIdentityRow>`
      SELECT "id", "title", "anilistId", "malId", "kitsuId",
             "titleRomaji", "titleEnglish", "titleNative",
             "cover", "banner", "synopsis", "format", "status",
             "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
             "country_of_origin", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "id" = ${requestedId}
        AND "archived_at" IS NULL
      LIMIT 1
    `;
    if (activeExact[0]) {
      const prevHist = parseEpisodeHistoryArray(activeExact[0].episode_history);
      return {
        targetId: activeExact[0].id,
        reusedOriginalId: false,
        matchedBy: "active_id",
        sourceOldIds: [],
        mergedEpisodeHistory: prevHist,
      };
    }
  }

  // 2. Verificar correspondência ativa via aliases, identificadores externos ou título.
  // Retornar imediatamente apenas em match direto por ID ou alias ativo;
  // matches por external_id/title serão confrontados com registros arquivados/tombstones
  // para evitar sequestro de IDs externos pertencentes a outra obra ativa.
  const activeCanonical = await findCanonicalCatalogAnime(sql, {
    ...input,
    id: requestedId,
    isDubbed,
  }, options);
  const returnActiveCanonical = (): ReregistrationTargetResolution => {
    const matchedBy =
      activeCanonical.matchedBy === "id"
        ? "active_id"
        : activeCanonical.matchedBy === "alias"
          ? "active_alias"
          : activeCanonical.matchedBy === "external_id"
            ? "active_external"
            : "active_title";
    const sourceOldIds = Array.from(
      new Set([
        ...(requestedId &&
        requestedId.toLowerCase() !== "new" &&
        requestedId !== activeCanonical.canonicalId
          ? [requestedId]
          : []),
        ...activeCanonical.aliasIds,
      ]),
    );
    return {
      targetId: activeCanonical.canonicalId!,
      reusedOriginalId: activeCanonical.canonicalId !== requestedId,
      matchedBy,
      sourceOldIds,
      mergedEpisodeHistory: parseEpisodeHistoryArray(
        activeCanonical.row?.episode_history,
      ),
    };
  };

  if (
    activeCanonical.canonicalId &&
    activeCanonical.row &&
    (activeCanonical.matchedBy === "id" || activeCanonical.matchedBy === "alias")
  ) {
    return returnActiveCanonical();
  }

  // 3. Buscar registros arquivados e tombstones históricos
  const archivedRows = await sql<CatalogAnimeIdentityRow>`
    SELECT "id", "title", "anilistId", "malId", "kitsuId",
           "titleRomaji", "titleEnglish", "titleNative",
           "cover", "banner", "synopsis", "format", "status",
           "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
             "country_of_origin", "duplicate_of_id"
    FROM "catalog_anime"
    WHERE "archived_at" IS NOT NULL
    ORDER BY "archived_at" DESC
  `;

  const archivedById = new Map<string, CatalogAnimeIdentityRow>(
    archivedRows.map((r) => [r.id, r]),
  );

  // Carregar IDs externos preservados nos tombstones correspondentes aos registros arquivados
  // (pois o arquivamento zera anilistId/malId/kitsuId em catalog_anime)
  const archivedExtFromTombstones = new Map<
    string,
    { anilistId: number | null; malId: number | null; kitsuId: number | null }
  >();
  if (archivedRows.length > 0) {
    const archivedIds = archivedRows.map((r) => r.id);
    const archivedAliasRows = await sql<{
      old_id: string;
      anilist_id: number | null;
      mal_id: number | null;
      kitsu_id: number | null;
    }>`
      SELECT "old_id", "anilist_id", "mal_id", "kitsu_id"
      FROM "catalog_anime_id_alias"
      WHERE "old_id" = ANY(${archivedIds})
    `;
    for (const a of archivedAliasRows) {
      archivedExtFromTombstones.set(a.old_id, {
        anilistId: parsePositiveIntId(a.anilist_id),
        malId: parsePositiveIntId(a.mal_id),
        kitsuId: parsePositiveIntId(a.kitsu_id),
      });
    }
  }

  const buildNewSafeResult = (
    ambiguous = false,
    conflictingCandidateIds?: string[],
  ): ReregistrationTargetResolution => {
    const isVolatilePattern =
      !requestedId ||
      requestedId.toLowerCase() === "new" ||
      requestedId.toLowerCase().startsWith("temp-");
    const requestedOccupiedByArchived = Boolean(
      requestedId && archivedById.has(requestedId),
    );
    const safeTargetId =
      isVolatilePattern || requestedOccupiedByArchived || activeCanonical.ambiguous
        ? `local-${crypto.randomUUID()}`
        : requestedId;

    return {
      targetId: safeTargetId,
      reusedOriginalId: false,
      matchedBy: "new",
      sourceOldIds: [],
      mergedEpisodeHistory: [],
      ...(ambiguous ? { ambiguous: true } : {}),
      ...(conflictingCandidateIds && conflictingCandidateIds.length > 0
        ? { conflictingCandidateIds }
        : {}),
    };
  };

  if (activeCanonical.ambiguous) {
    return buildNewSafeResult(true);
  }

  const tombstoneDetail = await findMatchingTombstoneAliasesDetailed(sql, {
    ...input,
    id: requestedId,
    isDubbed,
  });

  const compatibleArchivedByExt: CatalogAnimeIdentityRow[] = [];
  const conflictingArchivedByExt: CatalogAnimeIdentityRow[] = [];
  const compatibleArchivedByTitle: CatalogAnimeIdentityRow[] = [];
  let requestedArchivedMatch: CatalogAnimeIdentityRow | null = null;

  for (const row of archivedRows) {
    if (rowIsDubbed(row) !== isDubbed) continue;

    const tombExt = archivedExtFromTombstones.get(row.id);
    const rowAnilistId = parsePositiveIntId(row.anilistId) ?? tombExt?.anilistId ?? null;
    const rowMalId = parsePositiveIntId(row.malId) ?? tombExt?.malId ?? null;
    const rowKitsuId = parsePositiveIntId(row.kitsuId) ?? tombExt?.kitsuId ?? null;

    if (requestedId && row.id === requestedId) {
      const conflictingExt = hasExternalIdConflict(
        { anilistId, malId, kitsuId },
        { anilistId: rowAnilistId, malId: rowMalId, kitsuId: rowKitsuId },
      );
      if (!conflictingExt) {
        requestedArchivedMatch = row;
      }
    }

    // Correspondência direta de ID externo ainda presente na linha arquivada
    const directExtMatch =
      (anilistId !== null && row.anilistId === anilistId) ||
      (malId !== null && row.malId === malId) ||
      (kitsuId !== null && row.kitsuId === kitsuId);

    if (directExtMatch) {
      if (
        hasExternalIdConflict(
          { anilistId, malId, kitsuId },
          { anilistId: rowAnilistId, malId: rowMalId, kitsuId: rowKitsuId },
        )
      ) {
        conflictingArchivedByExt.push(row);
      } else {
        compatibleArchivedByExt.push(row);
      }
      continue;
    }

    if (normTitles.length > 0) {
      const rowNorms = collectNormalizedTitles(row);
      const normSet = new Set(normTitles);
      const matchedNorms = rowNorms.filter((t) => normSet.has(t));
      if (
        matchedNorms.length > 0 &&
        isTitleFallbackCompatible(
          {
            titleNorms: matchedNorms,
            format: input.format,
            year: input.year,
            anilistId,
            malId,
            kitsuId,
          },
          {
            format: row.format,
            year: row.year,
            anilistId: rowAnilistId,
            malId: rowMalId,
            kitsuId: rowKitsuId,
          },
        )
      ) {
        compatibleArchivedByTitle.push(row);
      }
    }
  }

  if (activeCanonical.canonicalId && activeCanonical.row) {
    const activeRow = activeCanonical.row;
    const normInputSet = new Set(normTitles);
    const activeExtHits =
      (anilistId !== null && activeRow.anilistId === anilistId ? 1 : 0) +
      (malId !== null && activeRow.malId === malId ? 1 : 0) +
      (kitsuId !== null && activeRow.kitsuId === kitsuId ? 1 : 0);
    const activeTitleHit = collectNormalizedTitles(activeRow).some((t) =>
      normInputSet.has(t),
    );

    const hasExplicitRequestedArchivedOverride = (() => {
      if (!requestedArchivedMatch) return false;
      const tombExt = archivedExtFromTombstones.get(requestedArchivedMatch.id);
      const reqExt = {
        anilistId:
          parsePositiveIntId(requestedArchivedMatch.anilistId) ??
          tombExt?.anilistId ??
          null,
        malId:
          parsePositiveIntId(requestedArchivedMatch.malId) ??
          tombExt?.malId ??
          null,
        kitsuId:
          parsePositiveIntId(requestedArchivedMatch.kitsuId) ??
          tombExt?.kitsuId ??
          null,
      };
      return !sharesAnyExternalId(activeRow, reqExt);
    })();

    const hasStrongerArchivedExtCandidate =
      !tombstoneDetail.extConflict &&
      (() => {
        const candidates: Array<{
          anilistId: number | null;
          malId: number | null;
          kitsuId: number | null;
          titleHit: boolean;
        }> = [
          ...compatibleArchivedByExt.map((r) => {
            const tombExt = archivedExtFromTombstones.get(r.id);
            return {
              anilistId: parsePositiveIntId(r.anilistId) ?? tombExt?.anilistId ?? null,
              malId: parsePositiveIntId(r.malId) ?? tombExt?.malId ?? null,
              kitsuId: parsePositiveIntId(r.kitsuId) ?? tombExt?.kitsuId ?? null,
              titleHit: collectNormalizedTitles(r).some((t) => normInputSet.has(t)),
            };
          }),
          ...tombstoneDetail.extMatched.map((t) => {
            const tombTitle = t.title_norm ? normalizeIdentityTitle(t.title_norm) : "";
            return {
              anilistId: parsePositiveIntId(t.anilist_id),
              malId: parsePositiveIntId(t.mal_id),
              kitsuId: parsePositiveIntId(t.kitsu_id),
              titleHit: Boolean(tombTitle && normInputSet.has(tombTitle)),
            };
          }),
        ];

        for (const c of candidates) {
          if (sharesAnyExternalId(activeRow, c)) continue;
          if (activeCanonical.matchedBy === "title") {
            return true;
          }
          const cExtHits =
            (anilistId !== null && c.anilistId === anilistId ? 1 : 0) +
            (malId !== null && c.malId === malId ? 1 : 0) +
            (kitsuId !== null && c.kitsuId === kitsuId ? 1 : 0);
          if (
            cExtHits > activeExtHits ||
            (cExtHits === activeExtHits && c.titleHit && !activeTitleHit)
          ) {
            return true;
          }
        }
        return false;
      })();

    if (!hasExplicitRequestedArchivedOverride && !hasStrongerArchivedExtCandidate) {
      return returnActiveCanonical();
    }
  }

  // 3A. PRIORIDADE MÁXIMA NA REATIVAÇÃO: correspondência exata por ID externo
  // em tombstones (catalog_anime_id_alias) ou archivedRows com external IDs.
  // Isso sempre precede qualquer fallback por título em archivedRows.
  const hasExternalCandidateSignal =
    tombstoneDetail.extConflict ||
    tombstoneDetail.extMatched.length > 0 ||
    compatibleArchivedByExt.length > 0 ||
    conflictingArchivedByExt.length > 0;

  if (hasExternalCandidateSignal) {
    if (
      tombstoneDetail.extConflict ||
      (conflictingArchivedByExt.length > 0 &&
        compatibleArchivedByExt.length === 0 &&
        tombstoneDetail.extMatched.length === 0)
    ) {
      const conflictIds = Array.from(
        new Set([
          ...tombstoneDetail.conflictingCandidateIds,
          ...conflictingArchivedByExt.map((r) => r.id),
        ]),
      );
      return buildNewSafeResult(true, conflictIds);
    }

    // Verificar quais old_id de tombstones não estão ocupados por registros ATIVOS no catálogo
    const candidateTombstoneIds = Array.from(
      new Set(tombstoneDetail.extMatched.map((t) => t.old_id)),
    );
    const activeOccupiedIds = new Set<string>();
    if (candidateTombstoneIds.length > 0) {
      const activeRows = await sql<{ id: string }>`
        SELECT "id" FROM "catalog_anime"
        WHERE "id" = ANY(${candidateTombstoneIds})
          AND "archived_at" IS NULL
      `;
      for (const ar of activeRows) {
        activeOccupiedIds.add(ar.id);
      }
    }

    const reusableExtTombstones = tombstoneDetail.extMatched.filter(
      (t) => !activeOccupiedIds.has(t.old_id),
    );

    if (compatibleArchivedByExt.length === 0 && reusableExtTombstones.length === 0) {
      return buildNewSafeResult(
        true,
        tombstoneDetail.extMatched.map((t) => t.old_id),
      );
    }

    // Checar consistência cruzada entre archivedRows com external ID e tombstones com external ID
    const comparableExtCandidates: ComparableExternalCandidate[] = [
      ...compatibleArchivedByExt.map((r) => {
        const tombExt = archivedExtFromTombstones.get(r.id);
        return {
          id: r.id,
          anilistId: parsePositiveIntId(r.anilistId) ?? tombExt?.anilistId ?? null,
          malId: parsePositiveIntId(r.malId) ?? tombExt?.malId ?? null,
          kitsuId: parsePositiveIntId(r.kitsuId) ?? tombExt?.kitsuId ?? null,
          format: r.format,
          year: parseNullableYear(r.year),
          titleNorm: normalizeIdentityTitle(r.title || r.titleRomaji || r.titleEnglish || r.titleNative),
          isDubbed: rowIsDubbed(r),
        };
      }),
      ...reusableExtTombstones.map((t) => ({
        id: t.old_id,
        anilistId: parsePositiveIntId(t.anilist_id),
        malId: parsePositiveIntId(t.mal_id),
        kitsuId: parsePositiveIntId(t.kitsu_id),
        format: t.format,
        year: parseNullableYear(t.year),
        titleNorm: t.title_norm ? normalizeIdentityTitle(t.title_norm) : "",
        isDubbed: Boolean(t.is_dubbed),
      })),
    ];

    if (areExternalIdentityCandidatesConflicting(comparableExtCandidates)) {
      return buildNewSafeResult(
        true,
        Array.from(new Set(comparableExtCandidates.map((c) => c.id))),
      );
    }

    let chosenId: string | null = null;
    let matchedBy: "archived_reuse" | "tombstone_reuse" = "tombstone_reuse";

    if (compatibleArchivedByExt.length > 0) {
      const chosenRow =
        compatibleArchivedByExt.find((r) => r.id === requestedId) ??
        compatibleArchivedByExt[0];
      chosenId = chosenRow.id;
      matchedBy = "archived_reuse";
    } else {
      const tombMatchingArchivedRow = reusableExtTombstones.find((t) => {
        const arch = archivedById.get(t.old_id);
        return Boolean(arch && rowIsDubbed(arch) === isDubbed);
      });
      const preferredTomb =
        reusableExtTombstones.find(
          (t) => t.old_id === requestedId && archivedById.has(t.old_id),
        ) ??
        tombMatchingArchivedRow ??
        reusableExtTombstones.find((t) => t.old_id === requestedId) ??
        reusableExtTombstones[0];
      chosenId = preferredTomb?.old_id ?? null;
      matchedBy = chosenId && archivedById.has(chosenId) ? "archived_reuse" : "tombstone_reuse";
    }

    if (chosenId) {
      let mergedHistory: EpisodeHistoryEntry[] = [];
      const chosenArchivedRow = archivedById.get(chosenId);
      if (chosenArchivedRow) {
        mergedHistory = mergeEpisodeHistory(
          mergedHistory,
          parseEpisodeHistoryArray(chosenArchivedRow.episode_history),
        );
      }
      const sourceOldIds = new Set<string>();
      for (const r of compatibleArchivedByExt) {
        mergedHistory = mergeEpisodeHistory(
          mergedHistory,
          parseEpisodeHistoryArray(r.episode_history),
        );
        if (r.id !== chosenId) sourceOldIds.add(r.id);
      }
      for (const t of reusableExtTombstones) {
        mergedHistory = mergeEpisodeHistory(
          mergedHistory,
          parseEpisodeHistoryArray(t.episode_history),
        );
        if (t.old_id !== chosenId) sourceOldIds.add(t.old_id);
      }
      // Apenas incluir requestedId em sourceOldIds se ele não pertencer a outro registro incompatível
      if (
        requestedId &&
        requestedId.toLowerCase() !== "new" &&
        requestedId !== chosenId &&
        !activeOccupiedIds.has(requestedId) &&
        !archivedById.has(requestedId)
      ) {
        sourceOldIds.add(requestedId);
      }

      return {
        targetId: chosenId,
        reusedOriginalId: true,
        matchedBy,
        sourceOldIds: Array.from(sourceOldIds),
        mergedEpisodeHistory: mergedHistory,
      };
    }
  }

  // 4. Correspondência direta pelo requestedId em registro arquivado (sem ID externo conflitante)
  if (requestedArchivedMatch) {
    let mergedHistory = parseEpisodeHistoryArray(requestedArchivedMatch.episode_history);
    const relatedTomb = tombstoneDetail.titleMatched.filter(
      (t) => t.old_id === requestedArchivedMatch!.id,
    );
    for (const t of relatedTomb) {
      mergedHistory = mergeEpisodeHistory(
        mergedHistory,
        parseEpisodeHistoryArray(t.episode_history),
      );
    }
    return {
      targetId: requestedArchivedMatch.id,
      reusedOriginalId: true,
      matchedBy: "archived_reuse",
      sourceOldIds: [],
      mergedEpisodeHistory: mergedHistory,
    };
  }

  // 5. Fallback seguro por título normalizado + formato + ano + isDubbed
  if (tombstoneDetail.titleConflict) {
    return buildNewSafeResult(true, tombstoneDetail.conflictingCandidateIds);
  }

  let archivedCandidates = compatibleArchivedByTitle;
  if (compatibleArchivedByTitle.length > 1) {
    const distinctKeys = new Set(
      compatibleArchivedByTitle.map((r) => {
        const tombExt = archivedExtFromTombstones.get(r.id);
        return [
          parsePositiveIntId(r.anilistId) ?? tombExt?.anilistId ?? "",
          parsePositiveIntId(r.malId) ?? tombExt?.malId ?? "",
          parsePositiveIntId(r.kitsuId) ?? tombExt?.kitsuId ?? "",
          normalizeCatalogFormat(r.format),
          r.year ?? "",
        ].join("|");
      }),
    );
    if (distinctKeys.size > 1) {
      return buildNewSafeResult(
        true,
        compatibleArchivedByTitle.map((r) => r.id),
      );
    }
    archivedCandidates = [compatibleArchivedByTitle[0]];
  }

  const titleTombstones = tombstoneDetail.titleMatched;

  // Verificar se archivedCandidates e titleTombstones divergem entre si
  if (archivedCandidates.length > 0 && titleTombstones.length > 0) {
    const combinedComparable: ComparableExternalCandidate[] = [
      ...archivedCandidates.map((r) => {
        const tombExt = archivedExtFromTombstones.get(r.id);
        return {
          id: r.id,
          anilistId: parsePositiveIntId(r.anilistId) ?? tombExt?.anilistId ?? null,
          malId: parsePositiveIntId(r.malId) ?? tombExt?.malId ?? null,
          kitsuId: parsePositiveIntId(r.kitsuId) ?? tombExt?.kitsuId ?? null,
          format: r.format,
          year: parseNullableYear(r.year),
          titleNorm: normalizeIdentityTitle(r.title || r.titleRomaji || r.titleEnglish || r.titleNative),
          isDubbed: rowIsDubbed(r),
        };
      }),
      ...titleTombstones.map((t) => ({
        id: t.old_id,
        anilistId: parsePositiveIntId(t.anilist_id),
        malId: parsePositiveIntId(t.mal_id),
        kitsuId: parsePositiveIntId(t.kitsu_id),
        format: t.format,
        year: parseNullableYear(t.year),
        titleNorm: t.title_norm ? normalizeIdentityTitle(t.title_norm) : "",
        isDubbed: Boolean(t.is_dubbed),
      })),
    ];
    if (areExternalIdentityCandidatesConflicting(combinedComparable)) {
      return buildNewSafeResult(
        true,
        Array.from(new Set(combinedComparable.map((c) => c.id))),
      );
    }
  }

  if (archivedCandidates.length > 0) {
    const chosen =
      archivedCandidates.find((r) => r.id === requestedId) ??
      archivedCandidates[0];
    let mergedHistory = parseEpisodeHistoryArray(chosen.episode_history);
    const sourceOldIds = new Set<string>();
    for (const c of archivedCandidates) {
      mergedHistory = mergeEpisodeHistory(
        mergedHistory,
        parseEpisodeHistoryArray(c.episode_history),
      );
      if (c.id !== chosen.id) sourceOldIds.add(c.id);
    }
    for (const t of titleTombstones) {
      mergedHistory = mergeEpisodeHistory(
        mergedHistory,
        parseEpisodeHistoryArray(t.episode_history),
      );
      if (t.old_id !== chosen.id) sourceOldIds.add(t.old_id);
    }
    if (
      requestedId &&
      requestedId.toLowerCase() !== "new" &&
      requestedId !== chosen.id &&
      !archivedById.has(requestedId)
    ) {
      sourceOldIds.add(requestedId);
    }
    return {
      targetId: chosen.id,
      reusedOriginalId: true,
      matchedBy: "archived_reuse",
      sourceOldIds: Array.from(sourceOldIds),
      mergedEpisodeHistory: mergedHistory,
    };
  }

  // Fallback para tombstones encontrados apenas por título compatível
  if (titleTombstones.length > 0) {
    const tombIds = Array.from(new Set(titleTombstones.map((t) => t.old_id)));
    const activeRows = await sql<{ id: string }>`
      SELECT "id" FROM "catalog_anime"
      WHERE "id" = ANY(${tombIds}) AND "archived_at" IS NULL
    `;
    const activeSet = new Set(activeRows.map((r) => r.id));
    const reusableTitleTombstones = titleTombstones.filter(
      (t) => !activeSet.has(t.old_id),
    );
    const reusableTombstoneId = reusableTitleTombstones[0]?.old_id ?? null;

    if (reusableTombstoneId) {
      let mergedHistory: EpisodeHistoryEntry[] = [];
      const sourceOldIds = new Set<string>();
      for (const t of reusableTitleTombstones) {
        mergedHistory = mergeEpisodeHistory(
          mergedHistory,
          parseEpisodeHistoryArray(t.episode_history),
        );
        if (t.old_id !== reusableTombstoneId) sourceOldIds.add(t.old_id);
      }
      if (
        requestedId &&
        requestedId.toLowerCase() !== "new" &&
        requestedId !== reusableTombstoneId &&
        !activeSet.has(requestedId) &&
        !archivedById.has(requestedId)
      ) {
        sourceOldIds.add(requestedId);
      }

      return {
        targetId: reusableTombstoneId,
        reusedOriginalId: true,
        matchedBy: "tombstone_reuse",
        sourceOldIds: Array.from(sourceOldIds),
        mergedEpisodeHistory: mergedHistory,
      };
    }
  }

  // 6. Criar novo ID somente quando nenhuma identidade existente for encontrada.
  return buildNewSafeResult(false);
}

/**
 * Reconciles user references (`user_anime_tracking`, `user_custom_list_item`,
 * `user_favorite`, `user_episode_progress`, `user_watched_episode`, `comment`,
 * `comment_typing` and OPERATIONS `notification`) from all `oldIds` to `canonicalId`.
 * Safe against SQL 21000 / 23505 conflicts and CHECK constraints.
 */
export async function reconcileAnimeIdentityReferences(
  sql: Sql,
  params: {
    canonicalId: string;
    oldIds: string[];
    canonicalSnapshot?: Record<string, unknown> | null;
    episodeHistory?: EpisodeHistoryEntry[];
    commentsSql?: Sql | null;
  },
): Promise<{
  migratedTrackingUsers: number;
  migratedListItems: number;
  migratedFavorites: number;
  migratedProgressRows: number;
  migratedWatchedRows: number;
  migratedComments: number;
  migratedNotifications: number;
  migratedCharacters: number;
  migratedVoiceActors: number;
  migratedStudios: number;
  migratedCompanies: number;
  migratedStaff: number;
  migratedSearchAliases: number;
}> {
  const canonicalId = params.canonicalId.trim();
  const rawSourceIds = Array.from(
    new Set(
      params.oldIds
        .map((x) => x.trim())
        .filter((x) => x.length > 0 && x !== canonicalId),
    ),
  );

  if (!canonicalId) {
    return {
      migratedTrackingUsers: 0,
      migratedListItems: 0,
      migratedFavorites: 0,
      migratedProgressRows: 0,
      migratedWatchedRows: 0,
      migratedComments: 0,
      migratedNotifications: 0,
      migratedCharacters: 0,
      migratedVoiceActors: 0,
      migratedStudios: 0,
      migratedCompanies: 0,
      migratedStaff: 0,
      migratedSearchAliases: 0,
    };
  }

  // Enforce strict Sub/Dub isolation across sourceIds and detect whether canonicalId exists in catalog_anime
  const inspectIds = Array.from(new Set([canonicalId, ...rawSourceIds]));
  const [inspectCatalogRows, inspectAliasRows] = await Promise.all([
    sql<{
      id: string;
      title: string | null;
      titleRomaji: string | null;
      titleEnglish: string | null;
      titleNative: string | null;
      duplicate_of_id: string | null;
    }>`
      SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "id" = ANY(${inspectIds})
    `,
    sql<{ old_id: string; is_dubbed: boolean | null }>`
      SELECT "old_id", "is_dubbed"
      FROM "catalog_anime_id_alias"
      WHERE "old_id" = ANY(${inspectIds})
    `,
  ]);

  const catalogInfoById = new Map(inspectCatalogRows.map((r) => [r.id, r]));
  const aliasDubById = new Map(
    inspectAliasRows.map((a) => [a.old_id, a.is_dubbed]),
  );
  const canonicalCatalogRow = catalogInfoById.get(canonicalId) ?? null;

  const targetIsDubbed: boolean | null = canonicalCatalogRow
    ? Boolean(inferIsDubbedFromTitles(canonicalCatalogRow))
    : typeof aliasDubById.get(canonicalId) === "boolean"
      ? (aliasDubById.get(canonicalId) ?? null)
      : params.canonicalSnapshot
        ? inferIsDubbedFromTitles({
            id: canonicalId,
            title:
              typeof params.canonicalSnapshot.title === "string"
                ? params.canonicalSnapshot.title
                : undefined,
            titleRomaji:
              typeof params.canonicalSnapshot.titleRomaji === "string"
                ? params.canonicalSnapshot.titleRomaji
                : undefined,
            titleEnglish:
              typeof params.canonicalSnapshot.titleEnglish === "string"
                ? params.canonicalSnapshot.titleEnglish
                : undefined,
            titleNative:
              typeof params.canonicalSnapshot.titleNative === "string"
                ? params.canonicalSnapshot.titleNative
                : undefined,
            isDubbed:
              typeof params.canonicalSnapshot.isDubbed === "boolean"
                ? params.canonicalSnapshot.isDubbed
                : undefined,
          })
        : null;

  const sourceIds = rawSourceIds.filter((sid) => {
    const catRow = catalogInfoById.get(sid);
    const aliasDub = aliasDubById.get(sid);
    const srcIsDubbed: boolean | null = catRow
      ? Boolean(inferIsDubbedFromTitles(catRow))
      : typeof aliasDub === "boolean"
        ? aliasDub
        : inferIsDubbedFromTitles({ id: sid });
    if (
      targetIsDubbed !== null &&
      srcIsDubbed !== null &&
      srcIsDubbed !== targetIsDubbed
    ) {
      return false;
    }
    return true;
  });

  const allIds = [canonicalId, ...sourceIds];
  const snapshotJson = params.canonicalSnapshot
    ? JSON.stringify(params.canonicalSnapshot)
    : null;

  let migratedTrackingUsers = 0;
  let migratedListItems = 0;
  let migratedFavorites = 0;
  let migratedCharacters = 0;
  let migratedVoiceActors = 0;
  let migratedStudios = 0;
  let migratedCompanies = 0;
  let migratedStaff = 0;
  let migratedSearchAliases = 0;

  if (sourceIds.length > 0) {
  // 1. Reconcile user_anime_tracking
  const trackingRows = await sql<{
    userId: string;
    animeId: string;
    status: string;
    score: string | number | null;
    episodesWatched: number;
    animeSnapshot: unknown;
    startedAt: string | null;
    completedAt: string | null;
    createdAt: string;
    updatedAt: string;
  }>`
    SELECT "userId", "animeId", "status", "score", "episodesWatched",
           "animeSnapshot", "startedAt"::text, "completedAt"::text,
           "createdAt"::text, "updatedAt"::text
    FROM "user_anime_tracking"
    WHERE "animeId" = ANY(${allIds})
    ORDER BY "updatedAt" DESC, "createdAt" ASC
  `;

  const trackingByUser = new Map<string, typeof trackingRows>();
  for (const row of trackingRows) {
    const group = trackingByUser.get(row.userId) ?? [];
    group.push(row);
    trackingByUser.set(row.userId, group);
  }

  for (const [userId, group] of trackingByUser.entries()) {
    const hasNonCanonical = group.some((r) => r.animeId !== canonicalId);
    if (!hasNonCanonical && group.length <= 1) continue;

    migratedTrackingUsers += 1;
    // group is sorted by updatedAt DESC
    const freshest = group[0];
    const maxEpisodes = Math.max(...group.map((r) => Number(r.episodesWatched ?? 0)));
    const firstNonNullScore =
      group.find((r) => r.score !== null && r.score !== undefined)?.score ?? null;
    const minCreatedAt = group
      .map((r) => r.createdAt)
      .sort()[0] ?? freshest.createdAt;
    const startedDates = group
      .map((r) => r.startedAt)
      .filter((d): d is string => Boolean(d))
      .sort();
    const completedDates = group
      .map((r) => r.completedAt)
      .filter((d): d is string => Boolean(d))
      .sort();
    const STATUS_RANK: Record<string, number> = {
      completed: 5,
      watching: 4,
      on_hold: 3,
      dropped: 2,
      planning: 1,
    };
    const mergedStatus =
      group
        .slice()
        .sort((a, b) => {
          const rankDiff =
            (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0);
          if (rankDiff !== 0) return rankDiff;
          return toEpochMs(b.updatedAt) - toEpochMs(a.updatedAt);
        })[0]?.status || "planning";
    const mergedSnapObj =
      params.canonicalSnapshot ??
      (group.find((r) => r.animeSnapshot && typeof r.animeSnapshot === "object")
        ?.animeSnapshot as Record<string, unknown> | undefined) ??
      null;
    const mergedSnapJson = mergedSnapObj ? JSON.stringify(mergedSnapObj) : null;

    await sql`
      DELETE FROM "user_anime_tracking"
      WHERE "userId" = ${userId}
        AND "animeId" = ANY(${allIds})
    `;

    await sql`
      INSERT INTO "user_anime_tracking" (
        "userId", "animeId", "status", "score", "episodesWatched",
        "animeSnapshot", "startedAt", "completedAt", "createdAt", "updatedAt"
      )
      VALUES (
        ${userId},
        ${canonicalId},
        ${mergedStatus},
        ${firstNonNullScore},
        ${maxEpisodes},
        ${mergedSnapJson}::jsonb,
        ${startedDates[0] ?? null}::timestamptz,
        ${completedDates[completedDates.length - 1] ?? null}::timestamptz,
        ${minCreatedAt}::timestamptz,
        CURRENT_TIMESTAMP
      )
      ON CONFLICT ("userId", "animeId") DO UPDATE SET
        "status" = EXCLUDED."status",
        "score" = COALESCE(EXCLUDED."score", "user_anime_tracking"."score"),
        "episodesWatched" = GREATEST("user_anime_tracking"."episodesWatched", EXCLUDED."episodesWatched"),
        "animeSnapshot" = COALESCE(EXCLUDED."animeSnapshot", "user_anime_tracking"."animeSnapshot"),
        "startedAt" = COALESCE("user_anime_tracking"."startedAt", EXCLUDED."startedAt"),
        "completedAt" = COALESCE(EXCLUDED."completedAt", "user_anime_tracking"."completedAt"),
        "updatedAt" = CURRENT_TIMESTAMP
    `;
  }

  // 2. Reconcile user_custom_list_item
  const listItemRows = await sql<{
    listId: string;
    animeId: string;
    position: number;
    animeSnapshot: unknown;
    addedAt: string;
  }>`
    SELECT "listId", "animeId", "position", "animeSnapshot", "addedAt"::text
    FROM "user_custom_list_item"
    WHERE "animeId" = ANY(${allIds})
    ORDER BY "position" ASC, "addedAt" ASC
  `;

  const itemsByList = new Map<string, typeof listItemRows>();
  for (const row of listItemRows) {
    const group = itemsByList.get(row.listId) ?? [];
    group.push(row);
    itemsByList.set(row.listId, group);
  }

  for (const [listId, group] of itemsByList.entries()) {
    const hasNonCanonical = group.some((r) => r.animeId !== canonicalId);
    if (!hasNonCanonical) continue;

    migratedListItems += 1;
    const canonicalRow = group.find((r) => r.animeId === canonicalId);
    const keepPosition =
      canonicalRow?.position ?? Math.min(...group.map((r) => Number(r.position ?? 0)));
    const keepAddedAt =
      canonicalRow?.addedAt ??
      group.map((r) => r.addedAt).sort()[0] ??
      new Date().toISOString();
    const keepSnapshot =
      snapshotJson ??
      (canonicalRow?.animeSnapshot
        ? JSON.stringify(canonicalRow.animeSnapshot)
        : group[0]?.animeSnapshot
          ? JSON.stringify(group[0].animeSnapshot)
          : null);

    await sql`
      DELETE FROM "user_custom_list_item"
      WHERE "listId" = ${listId}
        AND "animeId" = ANY(${allIds})
    `;

    await sql`
      INSERT INTO "user_custom_list_item" (
        "listId", "animeId", "position", "animeSnapshot", "addedAt"
      )
      VALUES (
        ${listId},
        ${canonicalId},
        ${keepPosition},
        ${keepSnapshot}::jsonb,
        ${keepAddedAt}::timestamptz
      )
      ON CONFLICT ("listId", "animeId") DO UPDATE SET
        "animeSnapshot" = COALESCE(EXCLUDED."animeSnapshot", "user_custom_list_item"."animeSnapshot")
    `;
  }

  // 3. Reconcile user_favorite
  const favRows = await sql<{
    id: string;
    userId: string;
    animeId: string;
    position: number;
    animeSnapshot: unknown;
    createdAt: string;
  }>`
    SELECT "id", "userId", "animeId", "position", "animeSnapshot", "createdAt"::text
    FROM "user_favorite"
    WHERE "targetType" = 'anime'
      AND "animeId" = ANY(${allIds})
    ORDER BY "position" ASC, "createdAt" ASC
  `;

  const favsByUser = new Map<string, typeof favRows>();
  for (const row of favRows) {
    const group = favsByUser.get(row.userId) ?? [];
    group.push(row);
    favsByUser.set(row.userId, group);
  }

  for (const [, group] of favsByUser.entries()) {
    const hasNonCanonical = group.some((r) => r.animeId !== canonicalId);
    if (!hasNonCanonical) continue;

    migratedFavorites += 1;
    const canonicalRow = group.find((r) => r.animeId === canonicalId);
    const winner = canonicalRow ?? group[0];
    const loserIds = group.filter((r) => r.id !== winner.id).map((r) => r.id);

    if (loserIds.length > 0) {
      await sql`
        DELETE FROM "user_favorite"
        WHERE "id" = ANY(${loserIds})
      `;
    }

    const updatedSnap =
      snapshotJson ??
      (winner.animeSnapshot ? JSON.stringify(winner.animeSnapshot) : null);

    await sql`
      UPDATE "user_favorite"
      SET "animeId" = ${canonicalId},
          "animeSnapshot" = COALESCE(${updatedSnap}::jsonb, "animeSnapshot")
      WHERE "id" = ${winner.id}
    `;
  }
  }

  const allIdSet = new Set(allIds);
  const existingPointingAliases = await getAllAliasIdsForCanonical(sql, canonicalId);
  for (const a of existingPointingAliases) {
    allIdSet.add(a);
  }
  const episodeLookupAnimeIds = Array.from(allIdSet);

  // 4. Build episode remapping table from episodeHistory (+ DB history) -> current active catalog_episode
  const [animeHistRows, aliasHistRows, currentEpisodes, seasonRows] =
    await Promise.all([
      sql<{ episode_history: unknown }>`
        SELECT "episode_history"
        FROM "catalog_anime"
        WHERE "id" = ANY(${episodeLookupAnimeIds})
      `,
      sql<{ episode_history: unknown }>`
        SELECT "episode_history"
        FROM "catalog_anime_id_alias"
        WHERE "old_id" = ANY(${episodeLookupAnimeIds})
           OR "current_id" = ${canonicalId}
      `,
      sql<{
        id: string;
        seasonNumber: number | null;
        number: number;
      }>`
        SELECT "id", "seasonNumber", "number"
        FROM "catalog_episode"
        WHERE "animeId" = ${canonicalId}
      `,
      sql<{ number: number }>`
        SELECT "number"
        FROM "catalog_season"
        WHERE "animeId" = ${canonicalId}
      `,
    ]);

  let combinedHistory: EpisodeHistoryEntry[] = params.episodeHistory
    ? [...params.episodeHistory]
    : [];
  for (const row of [...animeHistRows, ...aliasHistRows]) {
    combinedHistory = mergeEpisodeHistory(
      combinedHistory,
      parseEpisodeHistoryArray(row.episode_history),
    );
  }

  const oldEpMeta = new Map<string, { seasonNumber: number; number: number }>();
  for (const entry of combinedHistory) {
    oldEpMeta.set(entry.episodeId, {
      seasonNumber: entry.seasonNumber,
      number: entry.number,
    });
  }

  const activeEpIdSet = new Set(currentEpisodes.map((ep) => ep.id));
  const bySeasonNum = new Map<string, string>();
  for (const ep of currentEpisodes) {
    const s = Number(ep.seasonNumber ?? 1);
    const n = Number(ep.number);
    bySeasonNum.set(`${s}:${n}`, ep.id);
  }

  const unambiguousSyntheticByNum = buildUnambiguousSyntheticNumberMap(
    currentEpisodes,
    combinedHistory,
    seasonRows.map((s) => Number(s.number)),
  );

  const mapEpisodeId = (oldEpId: string): string => {
    if (activeEpIdSet.has(oldEpId)) {
      return oldEpId;
    }
    const meta = oldEpMeta.get(oldEpId);
    if (meta) {
      const exact = bySeasonNum.get(`${meta.seasonNumber}:${meta.number}`);
      if (exact) return exact;
    }
    const syn = parseSyntheticEpisodeId(oldEpId);
    if (syn && allIdSet.has(syn.animeId)) {
      const unambiguous = unambiguousSyntheticByNum.get(syn.number);
      if (unambiguous) {
        return unambiguous.id;
      }
      if (syn.animeId !== canonicalId) {
        return `${canonicalId}-ep-${syn.number}`;
      }
    }
    return oldEpId;
  };

  // 5. Reconcile user_episode_progress safely in JS before delete+insert
  const progressRows = await sql<{
    userId: string;
    animeId: string;
    episodeId: string;
    episodeNumber: number;
    currentTime: number;
    duration: number | null;
    accumulatedTime: number;
    accumulatedRemainderMs: number;
    autoCompleteSuppressed: boolean;
    playbackSessionId: string | null;
    updatedAt: string;
  }>`
    SELECT "userId", "animeId", "episodeId", "episodeNumber",
           "currentTime", "duration", "accumulatedTime",
           "accumulatedRemainderMs", "autoCompleteSuppressed",
           "playbackSessionId", "updatedAt"::text
    FROM "user_episode_progress"
    WHERE "animeId" = ANY(${allIds})
    ORDER BY "updatedAt" DESC
  `;

  let migratedProgressRows = 0;
  if (progressRows.length > 0) {
    type ProgressAgg = (typeof progressRows)[number] & {
      needsRewrite: boolean;
    };
    const groupedProgress = new Map<string, ProgressAgg>();

    for (const row of progressRows) {
      const mappedEpId = mapEpisodeId(row.episodeId);
      const key = `${row.userId}::${mappedEpId}`;
      const needsRewrite =
        row.animeId !== canonicalId || mappedEpId !== row.episodeId;

      const existing = groupedProgress.get(key);
      if (!existing) {
        groupedProgress.set(key, {
          ...row,
          animeId: canonicalId,
          episodeId: mappedEpId,
          needsRewrite,
        });
      } else {
        const durations = [existing.duration, row.duration].filter(
          (d): d is number => typeof d === "number" && Number.isFinite(d) && d > 0,
        );
        const mergedDuration =
          durations.length > 0 ? Math.max(...durations) : null;
        let mergedCurrent = Math.max(
          Number(existing.currentTime ?? 0),
          Number(row.currentTime ?? 0),
        );
        let mergedAccumulated = Math.max(
          Number(existing.accumulatedTime ?? 0),
          Number(row.accumulatedTime ?? 0),
        );
        if (mergedDuration !== null) {
          mergedCurrent = Math.min(mergedCurrent, mergedDuration);
          mergedAccumulated = Math.min(mergedAccumulated, mergedDuration);
        }
        groupedProgress.set(key, {
          userId: existing.userId,
          animeId: canonicalId,
          episodeId: mappedEpId,
          episodeNumber: Math.max(
            Number(existing.episodeNumber ?? 0),
            Number(row.episodeNumber ?? 0),
          ),
          currentTime: mergedCurrent,
          duration: mergedDuration,
          accumulatedTime: mergedAccumulated,
          accumulatedRemainderMs: Math.min(
            999,
            Math.max(
              Number(existing.accumulatedRemainderMs ?? 0),
              Number(row.accumulatedRemainderMs ?? 0),
            ),
          ),
          autoCompleteSuppressed:
            Boolean(existing.autoCompleteSuppressed) ||
            Boolean(row.autoCompleteSuppressed),
          playbackSessionId:
            existing.playbackSessionId ?? row.playbackSessionId ?? null,
          updatedAt:
            toEpochMs(existing.updatedAt) >= toEpochMs(row.updatedAt)
              ? existing.updatedAt
              : row.updatedAt,
          needsRewrite: true,
        });
      }
    }

    const anyProgressNeedsRewrite = Array.from(groupedProgress.values()).some(
      (g) => g.needsRewrite,
    );

    if (anyProgressNeedsRewrite) {
      await sql`
        DELETE FROM "user_episode_progress"
        WHERE "animeId" = ANY(${allIds})
      `;

      for (const item of groupedProgress.values()) {
        const safeDuration =
          item.duration !== null && Number(item.duration) > 0
            ? Math.trunc(Number(item.duration))
            : null;
        let safeCurrent = Math.max(0, Math.trunc(Number(item.currentTime ?? 0)));
        let safeAccumulated = Math.max(
          0,
          Math.trunc(Number(item.accumulatedTime ?? 0)),
        );
        if (safeDuration !== null) {
          safeCurrent = Math.min(safeCurrent, safeDuration);
          safeAccumulated = Math.min(safeAccumulated, safeDuration);
        }
        const safeRemainder = Math.max(
          0,
          Math.min(999, Math.trunc(Number(item.accumulatedRemainderMs ?? 0))),
        );

        await sql`
          INSERT INTO "user_episode_progress" (
            "userId", "animeId", "episodeId", "episodeNumber",
            "currentTime", "duration", "accumulatedTime",
            "accumulatedRemainderMs", "autoCompleteSuppressed",
            "playbackSessionId", "updatedAt"
          )
          VALUES (
            ${item.userId},
            ${canonicalId},
            ${item.episodeId},
            ${Math.max(0, Math.trunc(Number(item.episodeNumber ?? 0)))},
            ${safeCurrent},
            ${safeDuration},
            ${safeAccumulated},
            ${safeRemainder},
            ${Boolean(item.autoCompleteSuppressed)},
            ${item.playbackSessionId},
            ${item.updatedAt}::timestamptz
          )
        `;
        migratedProgressRows += 1;
      }
    }
  }

  // 6. Reconcile user_watched_episode safely in JS before delete+insert
  const watchedRows = await sql<{
    userId: string;
    animeId: string;
    episodeId: string;
    episodeNumber: number;
    origin: string;
    watchedAt: string;
  }>`
    SELECT "userId", "animeId", "episodeId", "episodeNumber", "origin", "watchedAt"::text
    FROM "user_watched_episode"
    WHERE "animeId" = ANY(${allIds})
    ORDER BY "watchedAt" DESC
  `;

  let migratedWatchedRows = 0;
  if (watchedRows.length > 0) {
    type WatchedAgg = (typeof watchedRows)[number] & { needsRewrite: boolean };
    const groupedWatched = new Map<string, WatchedAgg>();

    for (const row of watchedRows) {
      const mappedEpId = mapEpisodeId(row.episodeId);
      const key = `${row.userId}::${mappedEpId}`;
      const needsRewrite =
        row.animeId !== canonicalId || mappedEpId !== row.episodeId;

      const existing = groupedWatched.get(key);
      if (!existing) {
        groupedWatched.set(key, {
          ...row,
          animeId: canonicalId,
          episodeId: mappedEpId,
          needsRewrite,
        });
      } else {
        groupedWatched.set(key, {
          userId: existing.userId,
          animeId: canonicalId,
          episodeId: mappedEpId,
          episodeNumber: Math.max(
            Number(existing.episodeNumber ?? 0),
            Number(row.episodeNumber ?? 0),
          ),
          origin:
            existing.origin === "playback" || row.origin === "playback"
              ? "playback"
              : "manual",
          watchedAt:
            toEpochMs(existing.watchedAt) >= toEpochMs(row.watchedAt)
              ? existing.watchedAt
              : row.watchedAt,
          needsRewrite: true,
        });
      }
    }

    const anyWatchedNeedsRewrite = Array.from(groupedWatched.values()).some(
      (g) => g.needsRewrite,
    );

    if (anyWatchedNeedsRewrite) {
      await sql`
        DELETE FROM "user_watched_episode"
        WHERE "animeId" = ANY(${allIds})
      `;

      for (const item of groupedWatched.values()) {
        await sql`
          INSERT INTO "user_watched_episode" (
            "userId", "animeId", "episodeId", "episodeNumber", "origin", "watchedAt"
          )
          VALUES (
            ${item.userId},
            ${canonicalId},
            ${item.episodeId},
            ${Math.max(0, Math.trunc(Number(item.episodeNumber ?? 0)))},
            ${item.origin === "playback" ? "playback" : "manual"},
            ${item.watchedAt}::timestamptz
          )
        `;
        migratedWatchedRows += 1;
      }
    }
  }

  // 7. Reconcile comment/comment_typing in COMMENTS and notification in OPERATIONS
  let migratedComments = 0;
  const { getCommentsSql, readCommentsDatabaseUrl } = await import(
    "@/lib/comments-db"
  );
  const resolvedCommentsSql =
    params.commentsSql !== undefined
      ? params.commentsSql
      : readCommentsDatabaseUrl()
        ? await getCommentsSql()
        : null;

  if (resolvedCommentsSql) {
    const commentRows = await resolvedCommentsSql<{
      id: string;
      animeId: string;
      episodeId: string;
    }>`
      SELECT "id", "animeId", "episodeId"
      FROM "comment"
      WHERE "animeId" = ANY(${allIds})
    `;
    const commentsToUpdate = commentRows
      .map((c) => ({
        id: c.id,
        animeId: c.animeId,
        episodeId: c.episodeId,
        mappedEp: mapEpisodeId(c.episodeId),
      }))
      .filter((c) => c.animeId !== canonicalId || c.mappedEp !== c.episodeId);

    if (commentsToUpdate.length > 0 || sourceIds.length > 0) {
      const { assertCommentsWritesAllowed } = await import(
        "@/lib/settings/comments-maintenance.server"
      );
      await assertCommentsWritesAllowed(sql);
    }

    for (const c of commentsToUpdate) {
      await resolvedCommentsSql`
        UPDATE "comment"
        SET "animeId" = ${canonicalId},
            "episodeId" = ${c.mappedEp}
        WHERE "id" = ${c.id}
      `;
      migratedComments += 1;
    }

    if (sourceIds.length > 0) {
      await resolvedCommentsSql`
        DELETE FROM "comment_typing"
        WHERE "animeId" = ANY(${sourceIds})
      `;
    }
  }

  const notificationsSql = process.env.NODE_ENV === "test" ? sql : await getOperationsSql();
  const notifRows = await notificationsSql<{
    id: string;
    animeId: string;
    episodeId: string | null;
  }>`
    SELECT "id", "animeId", "episodeId"
    FROM "notification"
    WHERE "animeId" = ANY(${allIds})
  `;
  let migratedNotifications = 0;
  for (const n of notifRows) {
    const mappedEp = n.episodeId ? mapEpisodeId(n.episodeId) : null;
    if (n.animeId !== canonicalId || mappedEp !== n.episodeId) {
      await notificationsSql`
        UPDATE "notification"
        SET "animeId" = ${canonicalId},
            "episodeId" = ${mappedEp}
        WHERE "id" = ${n.id}
      `;
      migratedNotifications += 1;
    }
  }

  // 8. Reconcile unauthenticated/lightweight `progress` table rows when episode IDs changed
  const progressEpPairsMap = new Map<string, { oldEpId: string; newEpId: string }>();
  for (const oldEpId of oldEpMeta.keys()) {
    const mappedEp = mapEpisodeId(oldEpId);
    if (mappedEp !== oldEpId) {
      progressEpPairsMap.set(oldEpId, { oldEpId, newEpId: mappedEp });
    }
  }
  for (const aid of episodeLookupAnimeIds) {
    for (const [epNum, ep] of unambiguousSyntheticByNum.entries()) {
      const synId = `${aid}-ep-${epNum}`;
      if (synId !== ep.id && !activeEpIdSet.has(synId)) {
        progressEpPairsMap.set(synId, { oldEpId: synId, newEpId: ep.id });
      }
    }
  }
  await remapSimpleProgressEpisodeIds(sql, Array.from(progressEpPairsMap.values()));

  // 9. Reconcile related catalog entities when canonicalId exists in catalog_anime
  // Order is strict: parent anime_character BEFORE child character_voice_actor,
  // and delete character_voice_actor BEFORE deleting anime_character (composite FK).
  if (sourceIds.length > 0 && canonicalCatalogRow !== null) {
    // 9a. anime_character
    const charSrcCountRows = await sql<{ count: number }>`
      SELECT count(*)::int AS count
      FROM "anime_character"
      WHERE "animeId" = ANY(${sourceIds})
    `;
    migratedCharacters = Number(charSrcCountRows[0]?.count ?? 0);
    if (migratedCharacters > 0) {
      await sql`
        INSERT INTO "anime_character" ("animeId", "characterId", "role", "createdAt")
        SELECT
          ${canonicalId},
          src."characterId",
          CASE MAX(
            CASE src."role"
              WHEN 'main' THEN 3
              WHEN 'supporting' THEN 2
              ELSE 1
            END
          )
            WHEN 3 THEN 'main'
            WHEN 2 THEN 'supporting'
            ELSE 'background'
          END,
          MIN(src."createdAt")
        FROM "anime_character" src
        WHERE src."animeId" = ANY(${sourceIds})
        GROUP BY src."characterId"
        ON CONFLICT ("animeId", "characterId") DO UPDATE SET
          "role" = CASE
            WHEN (
              CASE "anime_character"."role"
                WHEN 'main' THEN 3
                WHEN 'supporting' THEN 2
                ELSE 1
              END
            ) >= (
              CASE EXCLUDED."role"
                WHEN 'main' THEN 3
                WHEN 'supporting' THEN 2
                ELSE 1
              END
            )
            THEN "anime_character"."role"
            ELSE EXCLUDED."role"
          END
      `;
    }

    // 9b. character_voice_actor (copy BEFORE deleting source anime_character!)
    const vaSrcCountRows = await sql<{ count: number }>`
      SELECT count(*)::int AS count
      FROM "character_voice_actor"
      WHERE "animeId" = ANY(${sourceIds})
    `;
    migratedVoiceActors = Number(vaSrcCountRows[0]?.count ?? 0);
    if (migratedVoiceActors > 0) {
      await sql`
        INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language", "createdAt")
        SELECT
          ${canonicalId},
          cva."characterId",
          cva."personId",
          cva."language",
          MIN(cva."createdAt")
        FROM "character_voice_actor" cva
        INNER JOIN "anime_character" ac_target
          ON ac_target."animeId" = ${canonicalId}
         AND ac_target."characterId" = cva."characterId"
        WHERE cva."animeId" = ANY(${sourceIds})
        GROUP BY cva."characterId", cva."personId", cva."language"
        ON CONFLICT ("animeId", "characterId", "personId", "language") DO NOTHING
      `;

      await sql`
        DELETE FROM "character_voice_actor"
        WHERE "animeId" = ANY(${sourceIds})
      `;
    }

    if (migratedCharacters > 0) {
      await sql`
        DELETE FROM "anime_character"
        WHERE "animeId" = ANY(${sourceIds})
      `;
    }

    // 9c. anime_studio
    const studioSrcCountRows = await sql<{ count: number }>`
      SELECT count(*)::int AS count
      FROM "anime_studio"
      WHERE "animeId" = ANY(${sourceIds})
    `;
    migratedStudios = Number(studioSrcCountRows[0]?.count ?? 0);
    if (migratedStudios > 0) {
      await sql`
        INSERT INTO "anime_studio" ("animeId", "studioId", "isMain", "createdAt")
        SELECT
          ${canonicalId},
          src."studioId",
          BOOL_OR(COALESCE(src."isMain", true)),
          MIN(src."createdAt")
        FROM "anime_studio" src
        WHERE src."animeId" = ANY(${sourceIds})
        GROUP BY src."studioId"
        ON CONFLICT ("animeId", "studioId") DO UPDATE SET
          "isMain" = ("anime_studio"."isMain" OR EXCLUDED."isMain")
      `;

      await sql`
        DELETE FROM "anime_studio"
        WHERE "animeId" = ANY(${sourceIds})
      `;
    }

    // 9d. anime_company
    const companySrcCountRows = await sql<{ count: number }>`
      SELECT count(*)::int AS count
      FROM "anime_company"
      WHERE "animeId" = ANY(${sourceIds})
    `;
    migratedCompanies = Number(companySrcCountRows[0]?.count ?? 0);
    if (migratedCompanies > 0) {
      await sql`
        INSERT INTO "anime_company" ("animeId", "companyId", "role", "createdAt")
        SELECT
          ${canonicalId},
          src."companyId",
          src."role",
          MIN(src."createdAt")
        FROM "anime_company" src
        WHERE src."animeId" = ANY(${sourceIds})
        GROUP BY src."companyId", src."role"
        ON CONFLICT ("animeId", "companyId", "role") DO NOTHING
      `;

      await sql`
        DELETE FROM "anime_company"
        WHERE "animeId" = ANY(${sourceIds})
      `;
    }

    // 9e. anime_staff
    const staffSrcCountRows = await sql<{ count: number }>`
      SELECT count(*)::int AS count
      FROM "anime_staff"
      WHERE "animeId" = ANY(${sourceIds})
    `;
    migratedStaff = Number(staffSrcCountRows[0]?.count ?? 0);
    if (migratedStaff > 0) {
      await sql`
        INSERT INTO "anime_staff" ("animeId", "personId", "role", "createdAt")
        SELECT
          ${canonicalId},
          src."personId",
          src."role",
          MIN(src."createdAt")
        FROM "anime_staff" src
        WHERE src."animeId" = ANY(${sourceIds})
        GROUP BY src."personId", src."role"
        ON CONFLICT ("animeId", "personId", "role") DO NOTHING
      `;

      await sql`
        DELETE FROM "anime_staff"
        WHERE "animeId" = ANY(${sourceIds})
      `;
    }

    // 9f. anime_alias (search aliases)
    try {
      const aliasSrcCountRows = await sql<{ count: number }>`
        SELECT count(*)::int AS count
        FROM "anime_alias"
        WHERE "anime_id" = ANY(${sourceIds})
      `;
      migratedSearchAliases = Number(aliasSrcCountRows[0]?.count ?? 0);
      if (migratedSearchAliases > 0) {
        await sql`
          INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
          SELECT
            ${canonicalId},
            MIN(src."alias"),
            src."alias_norm"
          FROM "anime_alias" src
          WHERE src."anime_id" = ANY(${sourceIds})
          GROUP BY src."alias_norm"
          ON CONFLICT ("anime_id", "alias_norm") DO NOTHING
        `;

        await sql`
          DELETE FROM "anime_alias"
          WHERE "anime_id" = ANY(${sourceIds})
        `;
      }
    } catch (err: unknown) {
      if ((err as { code?: string } | null)?.code !== "42P01") {
        throw err;
      }
    }
  }

  return {
    migratedTrackingUsers,
    migratedListItems,
    migratedFavorites,
    migratedProgressRows,
    migratedWatchedRows,
    migratedComments,
    migratedNotifications,
    migratedCharacters,
    migratedVoiceActors,
    migratedStudios,
    migratedCompanies,
    migratedStaff,
    migratedSearchAliases,
  };
}

/**
 * Called when an episode is created/upserted in `catalog_episode`.
 * Looks up historical `episode_history` on `catalog_anime` and all alias records
 * pointing to `animeId`, finds any old episodeId matching `(seasonNumber, number)`,
 * and remaps `user_episode_progress`, `user_watched_episode`, `comment`, and `notification`.
 */
export async function reconcileEpisodeIdentityReferences(
  sql: Sql,
  params: {
    animeId: string;
    episodeId: string;
    seasonNumber: number;
    number: number;
    commentsSql?: Sql | null;
  },
): Promise<{ remappedOldEpisodeIds: string[] }> {
  const animeId = params.animeId.trim();
  const episodeId = params.episodeId.trim();
  const seasonNumber = Math.trunc(params.seasonNumber);
  const number = Math.trunc(params.number);

  if (!animeId || !episodeId) {
    return { remappedOldEpisodeIds: [] };
  }

  const [canonicalAnimeRows, activeEpisodes, seasonRows] = await Promise.all([
    sql<CatalogAnimeIdentityRow>`
      SELECT "id", "title", "anilistId", "malId", "kitsuId",
             "titleRomaji", "titleEnglish", "titleNative",
             "cover", "banner", "synopsis", "format", "status",
             "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
             "country_of_origin", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "id" = ${animeId}
      LIMIT 1
    `,
    sql<{ id: string; seasonNumber: number | null; number: number }>`
      SELECT "id", "seasonNumber", "number"
      FROM "catalog_episode"
      WHERE "animeId" = ${animeId}
    `,
    sql<{ number: number }>`
      SELECT "number"
      FROM "catalog_season"
      WHERE "animeId" = ${animeId}
    `,
  ]);

  const aliasIds = await getAllAliasIdsForCanonical(sql, animeId);
  const aliasRows =
    aliasIds.length > 0
      ? await sql<{ episode_history: unknown }>`
          SELECT "episode_history"
          FROM "catalog_anime_id_alias"
          WHERE "old_id" = ANY(${aliasIds})
        `
      : [];

  let combinedHistory: EpisodeHistoryEntry[] = [];
  for (const row of [...canonicalAnimeRows, ...aliasRows]) {
    combinedHistory = mergeEpisodeHistory(
      combinedHistory,
      parseEpisodeHistoryArray(row.episode_history),
    );
  }

  const matchingOldSet = new Set<string>(
    combinedHistory
      .filter(
        (entry) =>
          entry.seasonNumber === seasonNumber &&
          entry.number === number &&
          entry.episodeId !== episodeId,
      )
      .map((entry) => entry.episodeId),
  );

  // Inclui IDs sintéticos (<animeId>-ep-<number>) apenas quando não houver ambiguidade multi-temporada
  // e mantendo estrito isolamento Sub/Dub.
  const unambiguousSyn = buildUnambiguousSyntheticNumberMap(
    activeEpisodes,
    combinedHistory,
    seasonRows.map((s) => Number(s.number)),
  );
  const unambiguousSlotEp = unambiguousSyn.get(number);
  const matchesTargetSlot =
    unambiguousSlotEp &&
    Math.trunc(Number(unambiguousSlotEp.seasonNumber ?? 1)) === seasonNumber &&
    unambiguousSlotEp.id === episodeId;
  const canonicalAnimeRow = canonicalAnimeRows[0] ?? null;
  const canonicalIsDubbed = canonicalAnimeRow
    ? rowIsDubbed(canonicalAnimeRow)
    : false;
  const safeExternalCandidateIds: string[] = [];
  if (canonicalAnimeRow && !canonicalIsDubbed) {
    if (canonicalAnimeRow.anilistId) {
      safeExternalCandidateIds.push(String(canonicalAnimeRow.anilistId));
    }
    if (canonicalAnimeRow.malId) {
      safeExternalCandidateIds.push(`mal-${canonicalAnimeRow.malId}`);
    }
    if (canonicalAnimeRow.kitsuId) {
      safeExternalCandidateIds.push(`kitsu-${canonicalAnimeRow.kitsuId}`);
    }
  }
  const activeIdSet = new Set(activeEpisodes.map((e) => e.id));
  const syntheticCandidateAnimeIds = Array.from(
    new Set([animeId, ...aliasIds, ...safeExternalCandidateIds]),
  );

  if (matchesTargetSlot) {
    for (const synAnimeId of syntheticCandidateAnimeIds) {
      const synId = `${synAnimeId}-ep-${number}`;
      if (synId !== episodeId && !activeIdSet.has(synId)) {
        matchingOldSet.add(synId);
      }
    }
  }

  const matchingOldEpisodeIds = Array.from(matchingOldSet);

  if (matchingOldEpisodeIds.length === 0) {
    return { remappedOldEpisodeIds: [] };
  }

  const candidateAnimeIds = Array.from(
    new Set([animeId, ...aliasIds, ...safeExternalCandidateIds]),
  );
  const candidateEpisodeIds = [episodeId, ...matchingOldEpisodeIds];

  // Remap user_episode_progress safely (merge duplicates per userId before delete+insert)
  const progRows = await sql<{
    userId: string;
    animeId: string;
    episodeId: string;
    episodeNumber: number;
    currentTime: number;
    duration: number | null;
    accumulatedTime: number;
    accumulatedRemainderMs: number;
    autoCompleteSuppressed: boolean;
    playbackSessionId: string | null;
    updatedAt: string;
  }>`
    SELECT "userId", "animeId", "episodeId", "episodeNumber",
           "currentTime", "duration", "accumulatedTime",
           "accumulatedRemainderMs", "autoCompleteSuppressed",
           "playbackSessionId", "updatedAt"::text
    FROM "user_episode_progress"
    WHERE "animeId" = ANY(${candidateAnimeIds})
      AND "episodeId" = ANY(${candidateEpisodeIds})
    ORDER BY "updatedAt" DESC
  `;

  if (progRows.length > 0) {
    const byUser = new Map<string, typeof progRows>();
    for (const r of progRows) {
      const list = byUser.get(r.userId) ?? [];
      list.push(r);
      byUser.set(r.userId, list);
    }

    for (const [userId, group] of byUser.entries()) {
      const needsRemap = group.some(
        (r) => r.animeId !== animeId || r.episodeId !== episodeId,
      );
      if (!needsRemap) continue;

      const durations = group
        .map((r) => r.duration)
        .filter((d): d is number => typeof d === "number" && d > 0);
      const mergedDuration = durations.length > 0 ? Math.max(...durations) : null;
      let mergedCurrent = Math.max(...group.map((r) => Number(r.currentTime ?? 0)));
      let mergedAccum = Math.max(
        ...group.map((r) => Number(r.accumulatedTime ?? 0)),
      );
      if (mergedDuration !== null) {
        mergedCurrent = Math.min(mergedCurrent, mergedDuration);
        mergedAccum = Math.min(mergedAccum, mergedDuration);
      }
      const freshest = group[0];

      await sql`
        DELETE FROM "user_episode_progress"
        WHERE "userId" = ${userId}
          AND "animeId" = ANY(${candidateAnimeIds})
          AND "episodeId" = ANY(${candidateEpisodeIds})
      `;

      await sql`
        INSERT INTO "user_episode_progress" (
          "userId", "animeId", "episodeId", "episodeNumber",
          "currentTime", "duration", "accumulatedTime",
          "accumulatedRemainderMs", "autoCompleteSuppressed",
          "playbackSessionId", "updatedAt"
        )
        VALUES (
          ${userId},
          ${animeId},
          ${episodeId},
          ${number},
          ${Math.max(0, Math.trunc(mergedCurrent))},
          ${mergedDuration !== null ? Math.trunc(mergedDuration) : null},
          ${Math.max(0, Math.trunc(mergedAccum))},
          ${Math.max(0, Math.min(999, Math.max(...group.map((r) => Number(r.accumulatedRemainderMs ?? 0)))))},
          ${group.some((r) => Boolean(r.autoCompleteSuppressed))},
          ${freshest.playbackSessionId},
          ${freshest.updatedAt}::timestamptz
        )
      `;
    }
  }

  // Remap user_watched_episode safely
  const watchedRows = await sql<{
    userId: string;
    animeId: string;
    episodeId: string;
    episodeNumber: number;
    origin: string;
    watchedAt: string;
  }>`
    SELECT "userId", "animeId", "episodeId", "episodeNumber", "origin", "watchedAt"::text
    FROM "user_watched_episode"
    WHERE "animeId" = ANY(${candidateAnimeIds})
      AND "episodeId" = ANY(${candidateEpisodeIds})
    ORDER BY "watchedAt" DESC
  `;

  if (watchedRows.length > 0) {
    const byUser = new Map<string, typeof watchedRows>();
    for (const r of watchedRows) {
      const list = byUser.get(r.userId) ?? [];
      list.push(r);
      byUser.set(r.userId, list);
    }

    for (const [userId, group] of byUser.entries()) {
      const needsRemap = group.some(
        (r) => r.animeId !== animeId || r.episodeId !== episodeId,
      );
      if (!needsRemap) continue;

      const freshest = group[0];
      const origin = group.some((r) => r.origin === "playback")
        ? "playback"
        : "manual";

      await sql`
        DELETE FROM "user_watched_episode"
        WHERE "userId" = ${userId}
          AND "animeId" = ANY(${candidateAnimeIds})
          AND "episodeId" = ANY(${candidateEpisodeIds})
      `;

      await sql`
        INSERT INTO "user_watched_episode" (
          "userId", "animeId", "episodeId", "episodeNumber", "origin", "watchedAt"
        )
        VALUES (
          ${userId},
          ${animeId},
          ${episodeId},
          ${number},
          ${origin},
          ${freshest.watchedAt}::timestamptz
        )
      `;
    }
  }

  const { getCommentsSql, readCommentsDatabaseUrl } = await import(
    "@/lib/comments-db"
  );
  const resolvedCommentsSql =
    params.commentsSql !== undefined
      ? params.commentsSql
      : readCommentsDatabaseUrl()
        ? await getCommentsSql()
        : null;

  if (resolvedCommentsSql) {
    const { assertCommentsWritesAllowed } = await import(
      "@/lib/settings/comments-maintenance.server"
    );
    await assertCommentsWritesAllowed(sql);

    await resolvedCommentsSql`
      UPDATE "comment"
      SET "animeId" = ${animeId},
          "episodeId" = ${episodeId}
      WHERE "animeId" = ANY(${candidateAnimeIds})
        AND "episodeId" = ANY(${matchingOldEpisodeIds})
    `;
  }

  const notificationsSql = process.env.NODE_ENV === "test" ? sql : await getOperationsSql();
  await notificationsSql`
    UPDATE "notification"
    SET "animeId" = ${animeId},
        "episodeId" = ${episodeId}
    WHERE "animeId" = ANY(${candidateAnimeIds})
      AND "episodeId" = ANY(${matchingOldEpisodeIds})
  `;

  await remapSimpleProgressEpisodeIds(
    sql,
    matchingOldEpisodeIds.map((oldEpId) => ({ oldEpId, newEpId: episodeId })),
  );

  return { remappedOldEpisodeIds: matchingOldEpisodeIds };
}

export async function remapSimpleProgressEpisodeIds(
  sql: Sql,
  pairs: Array<{ oldEpId: string; newEpId: string }>,
): Promise<void> {
  const directNext = new Map<string, string>();
  for (const p of pairs) {
    const oldEp = p.oldEpId?.trim();
    const newEp = p.newEpId?.trim();
    if (oldEp && newEp && oldEp !== newEp) {
      directNext.set(oldEp, newEp);
    }
  }
  if (directNext.size === 0) return;

  const validPairs: Array<{ oldEpId: string; newEpId: string }> = [];
  for (const [oldEpId] of directNext.entries()) {
    let terminal = directNext.get(oldEpId)!;
    const seen = new Set<string>([oldEpId]);
    while (directNext.has(terminal) && !seen.has(terminal)) {
      seen.add(terminal);
      terminal = directNext.get(terminal)!;
    }
    if (terminal && terminal !== oldEpId) {
      validPairs.push({ oldEpId, newEpId: terminal });
    }
  }
  if (validPairs.length === 0) return;

  for (const { oldEpId, newEpId } of validPairs) {
    const existing = await sql<{
      user_key: string;
      episode_id: string;
      position: number;
      duration: number;
      updated_at: string;
    }>`
      SELECT "user_key", "episode_id", "position", "duration", "updated_at"::text
      FROM "progress"
      WHERE "episode_id" IN (${oldEpId}, ${newEpId})
      ORDER BY "updated_at" DESC
    `;

    if (existing.length === 0) continue;

    const byUser = new Map<string, typeof existing>();
    for (const r of existing) {
      const list = byUser.get(r.user_key) ?? [];
      list.push(r);
      byUser.set(r.user_key, list);
    }

    for (const [userKey, group] of byUser.entries()) {
      if (!group.some((r) => r.episode_id === oldEpId)) continue;
      const mergedDuration = Math.max(
        0,
        ...group.map((r) => Math.trunc(Number(r.duration ?? 0))),
      );
      let mergedPosition = Math.max(
        0,
        ...group.map((r) => Math.trunc(Number(r.position ?? 0))),
      );
      if (mergedDuration > 0) {
        mergedPosition = Math.min(mergedPosition, mergedDuration);
      }
      const freshest = group[0];

      // Grava/mescla primeiro o destino (newEpId) com ON CONFLICT para preservar maior progresso e data mais recente,
      // e só depois remove o registro antigo (oldEpId), evitando perda de dados mesmo fora de transação.
      await sql`
        INSERT INTO "progress" ("user_key", "episode_id", "position", "duration", "updated_at")
        VALUES (
          ${userKey},
          ${newEpId},
          ${mergedPosition},
          ${mergedDuration},
          ${freshest.updated_at}::timestamptz
        )
        ON CONFLICT ("user_key", "episode_id") DO UPDATE SET
          "position" = CASE
            WHEN GREATEST("progress"."duration", EXCLUDED."duration") > 0
              THEN LEAST(
                GREATEST("progress"."position", EXCLUDED."position"),
                GREATEST("progress"."duration", EXCLUDED."duration")
              )
            ELSE GREATEST("progress"."position", EXCLUDED."position")
          END,
          "duration" = GREATEST("progress"."duration", EXCLUDED."duration"),
          "updated_at" = GREATEST("progress"."updated_at", EXCLUDED."updated_at")
      `;

      await sql`
        DELETE FROM "progress"
        WHERE "user_key" = ${userKey}
          AND "episode_id" = ${oldEpId}
      `;
    }
  }
}

export type ResolvedCatalogMetadata = {
  requestedId: string;
  canonicalId: string;
  isActive: boolean;
  isDubbed: boolean;
  title: string;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  banner: string | null;
  synopsis: string | null;
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  year: number | null;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
};

function toResolvedCatalogMetadata(
  requestedId: string,
  row: CatalogAnimeIdentityRow,
  isActive: boolean,
): ResolvedCatalogMetadata {
  return {
    requestedId,
    canonicalId: row.id,
    isActive,
    isDubbed: rowIsDubbed(row),
    title: row.title,
    titleRomaji: row.titleRomaji,
    titleEnglish: row.titleEnglish,
    titleNative: row.titleNative,
    cover: row.cover,
    banner: row.banner,
    synopsis: row.synopsis ?? null,
    format: row.format,
    status: row.status,
    episodesCount: row.episodesCount,
    year: row.year,
    anilistId: row.anilistId,
    malId: row.malId,
    kitsuId: row.kitsuId,
  };
}

/**
 * Batch-resolves catalog metadata for a list of `animeId`s (which may include
 * old/deleted IDs, alias chains, archived IDs, or external prefix IDs).
 * Prioritizes active `catalog_anime` rows (both direct & via `catalog_anime_id_alias`),
 * respects Sub/Dub isolation, guards against cycles up to MAX_ALIAS_HOPS,
 * and only falls back to archived/tombstone metadata with `isActive: false` when
 * no active target exists.
 */
export async function resolveCatalogMetadataMap(
  sql: Sql,
  rawIds: Array<string | null | undefined>,
  snapshotsById?: Map<string, unknown>,
): Promise<Map<string, ResolvedCatalogMetadata>> {
  const uniqueIds = Array.from(
    new Set(
      rawIds
        .map((x) => (typeof x === "string" ? x.trim() : ""))
        .filter(Boolean),
    ),
  );
  const result = new Map<string, ResolvedCatalogMetadata>();
  if (uniqueIds.length === 0) return result;

  const extraServerIds: string[] = [];
  if (snapshotsById) {
    for (const id of uniqueIds) {
      const snap = snapshotsById.get(id);
      if (snap && typeof snap === "object" && !Array.isArray(snap)) {
        const srv = (snap as Record<string, unknown>).serverCatalogId;
        if (typeof srv === "string" && srv.trim() && !uniqueIds.includes(srv.trim())) {
          extraServerIds.push(srv.trim());
        }
      }
    }
  }
  const initialLookupIds = Array.from(new Set([...uniqueIds, ...extraServerIds]));

  // 1. Direct lookup on catalog_anime (both active & archived)
  const directRows = await sql<CatalogAnimeIdentityRow>`
    SELECT "id", "title", "anilistId", "malId", "kitsuId",
           "titleRomaji", "titleEnglish", "titleNative",
           "cover", "banner", "synopsis", "format", "status",
           "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
           "country_of_origin", "duplicate_of_id"
    FROM "catalog_anime"
    WHERE "id" = ANY(${initialLookupIds})
  `;

  const rowById = new Map<string, CatalogAnimeIdentityRow>();
  for (const r of directRows) {
    rowById.set(r.id, r);
  }

  // 2. Follow alias chains up to MAX_ALIAS_HOPS for any requested ID missing or archived
  const unresolvedForAlias = initialLookupIds.filter((id) => {
    const row = rowById.get(id);
    return !row || row.archived_at !== null;
  });

  const aliasChainTargetById = new Map<string, string>();
  const tombstoneById = new Map<string, CatalogAnimeIdAliasRow>();
  const edges = new Map<string, CatalogAnimeIdAliasRow>();

  if (unresolvedForAlias.length > 0) {
    let frontier = [...unresolvedForAlias];
    const visited = new Set<string>(frontier);
    const allChainNodes = new Set<string>(frontier);

    for (let depth = 0; depth < MAX_ALIAS_HOPS && frontier.length > 0; depth += 1) {
      const aliasRows = await sql<CatalogAnimeIdAliasRow>`
        SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
               "title_norm", "format", "year", "is_dubbed", "episode_history",
               "archived_at", "created_at", "updated_at"
        FROM "catalog_anime_id_alias"
        WHERE "old_id" = ANY(${frontier})
      `;
      const nextFrontier: string[] = [];
      for (const a of aliasRows) {
        edges.set(a.old_id, a);
        const curId = a.current_id?.trim() || null;
        if (curId) {
          allChainNodes.add(curId);
          if (!visited.has(curId)) {
            visited.add(curId);
            nextFrontier.push(curId);
          }
        }
      }
      frontier = nextFrontier;
    }

    const missingNodeIds = Array.from(allChainNodes).filter(
      (id) => !rowById.has(id),
    );
    if (missingNodeIds.length > 0) {
      const nodeRows = await sql<CatalogAnimeIdentityRow>`
        SELECT "id", "title", "anilistId", "malId", "kitsuId",
               "titleRomaji", "titleEnglish", "titleNative",
               "cover", "banner", "synopsis", "format", "status",
               "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
               "country_of_origin", "duplicate_of_id"
        FROM "catalog_anime"
        WHERE "id" = ANY(${missingNodeIds})
      `;
      for (const r of nodeRows) {
        rowById.set(r.id, r);
      }
    }

    for (const startId of unresolvedForAlias) {
      let cur: string | null = startId;
      const seen = new Set<string>();
      let lastRow: CatalogAnimeIdAliasRow | undefined;
      let resolvedTarget: string | null = null;
      let circular = false;

      for (let hop = 0; hop <= MAX_ALIAS_HOPS && cur; hop += 1) {
        if (seen.has(cur)) {
          circular = true;
          break;
        }
        seen.add(cur);

        const existingRow = rowById.get(cur);
        if (cur !== startId && existingRow && existingRow.archived_at === null) {
          resolvedTarget = existingRow.id;
          break;
        }

        const edge = edges.get(cur);
        if (!edge) {
          if (cur !== startId) {
            resolvedTarget = cur;
          }
          break;
        }
        lastRow = edge;
        if (!edge.current_id) {
          cur = null;
          break;
        }
        const nextId = edge.current_id.trim();
        if (seen.has(nextId)) {
          circular = true;
          break;
        }
        cur = nextId;
      }

      if (!circular && resolvedTarget && resolvedTarget !== startId) {
        aliasChainTargetById.set(startId, resolvedTarget);
      }
      if (lastRow) {
        tombstoneById.set(startId, lastRow);
      }
    }
  }

  // 3. External ID fallback (and serverCatalogId check) for IDs still without an active catalog row
  const stillMissingActive = uniqueIds.filter((id) => {
    const direct = rowById.get(id);
    if (direct && direct.archived_at === null) return false;
    const aliasedId = aliasChainTargetById.get(id);
    const aliasedRow = aliasedId ? rowById.get(aliasedId) : undefined;
    if (aliasedRow && aliasedRow.archived_at === null) return false;
    return true;
  });

  const extMatchByRequestedId = new Map<string, CatalogAnimeIdentityRow>();
  const hintByReq = new Map<
    string,
    {
      anilistId: number | null;
      malId: number | null;
      kitsuId: number | null;
      isDubbedHint: boolean | null;
      format: string | null;
      year: number | null;
      titles: string[];
    }
  >();

  if (stillMissingActive.length > 0) {
    const anilistLookups: number[] = [];
    const malLookups: number[] = [];
    const kitsuLookups: number[] = [];

    for (const id of stillMissingActive) {
      const rawSnap = snapshotsById?.get(id);
      const parsedFromSnap = extractIdentityFromSnapshot(rawSnap ?? null, id);
      const direct = rowById.get(id);
      const tomb = tombstoneById.get(id);

      const dubbedHint: boolean | null = direct
        ? rowIsDubbed(direct)
        : tomb
          ? Boolean(tomb.is_dubbed)
          : typeof parsedFromSnap.isDubbed === "boolean"
            ? parsedFromSnap.isDubbed
            : null;

      // Check snapshot serverCatalogId if it resolves cleanly to an active row with compatible Sub/Dub & format/year
      const srvId = parsedFromSnap.serverCatalogId?.trim() || null;
      if (srvId && srvId !== id) {
        const srvTargetId = aliasChainTargetById.get(srvId) ?? srvId;
        const srvRow = rowById.get(srvTargetId);
        if (
          srvRow &&
          srvRow.archived_at === null &&
          (dubbedHint === null || rowIsDubbed(srvRow) === dubbedHint) &&
          !hasExternalIdConflict(parsedFromSnap, srvRow) &&
          areFormatsCompatible(parsedFromSnap.format, srvRow.format) &&
          areYearsCompatible(parsedFromSnap.year, srvRow.year)
        ) {
          extMatchByRequestedId.set(id, srvRow);
          continue;
        }
      }

      const aId =
        parsePositiveIntId(direct?.anilistId) ??
        parsePositiveIntId(tomb?.anilist_id) ??
        parsePositiveIntId(parsedFromSnap.anilistId);
      const mId =
        parsePositiveIntId(direct?.malId) ??
        parsePositiveIntId(tomb?.mal_id) ??
        parsePositiveIntId(parsedFromSnap.malId);
      const kId =
        parsePositiveIntId(direct?.kitsuId) ??
        parsePositiveIntId(tomb?.kitsu_id) ??
        parsePositiveIntId(parsedFromSnap.kitsuId);

      const format = direct?.format ?? tomb?.format ?? parsedFromSnap.format ?? null;
      const year =
        parseNullableYear(direct?.year) ??
        parseNullableYear(tomb?.year) ??
        parseNullableYear(parsedFromSnap.year);

      const titles = Array.from(
        new Set([
          ...(direct ? collectNormalizedTitles(direct) : []),
          ...(tomb?.title_norm ? [normalizeIdentityTitle(tomb.title_norm)].filter(Boolean) : []),
          ...collectNormalizedTitles(parsedFromSnap),
        ]),
      );

      hintByReq.set(id, {
        anilistId: aId,
        malId: mId,
        kitsuId: kId,
        isDubbedHint: dubbedHint,
        format,
        year,
        titles,
      });

      if (aId) anilistLookups.push(aId);
      if (mId) malLookups.push(mId);
      if (kId) kitsuLookups.push(kId);
    }

    if (anilistLookups.length > 0 || malLookups.length > 0 || kitsuLookups.length > 0) {
      const extCandidates = await sql<CatalogAnimeIdentityRow>`
        SELECT "id", "title", "anilistId", "malId", "kitsuId",
               "titleRomaji", "titleEnglish", "titleNative",
               "cover", "banner", "synopsis", "format", "status",
               "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
               "country_of_origin", "duplicate_of_id"
        FROM "catalog_anime"
        WHERE "archived_at" IS NULL
          AND (
            (${anilistLookups.length > 0}::boolean AND "anilistId" = ANY(${anilistLookups}))
            OR (${malLookups.length > 0}::boolean AND "malId" = ANY(${malLookups}))
            OR (${kitsuLookups.length > 0}::boolean AND "kitsuId" = ANY(${kitsuLookups}))
          )
      `;

      for (const reqId of stillMissingActive) {
        if (extMatchByRequestedId.has(reqId)) continue;
        const ref = hintByReq.get(reqId);
        if (!ref) continue;
        if (ref.anilistId === null && ref.malId === null && ref.kitsuId === null) continue;

        const matching = extCandidates.filter((c) => {
          const idMatches =
            (ref.anilistId !== null && c.anilistId === ref.anilistId) ||
            (ref.malId !== null && c.malId === ref.malId) ||
            (ref.kitsuId !== null && c.kitsuId === ref.kitsuId);
          if (!idMatches) return false;
          if (hasExternalIdConflict(ref, c)) return false;
          if (ref.isDubbedHint !== null) {
            return rowIsDubbed(c) === ref.isDubbedHint;
          }
          return true;
        });

        if (matching.length === 1) {
          extMatchByRequestedId.set(reqId, matching[0]);
        } else if (matching.length > 1 && ref.isDubbedHint === null) {
          const nonDub = matching.filter((m) => !rowIsDubbed(m));
          if (nonDub.length === 1) {
            extMatchByRequestedId.set(reqId, nonDub[0]);
          }
        }
      }
    }

    // 4. Unambiguous normalized title + format + year + isDubbed fallback when no external IDs exist
    const titleFallbackIds = stillMissingActive.filter((reqId) => {
      if (extMatchByRequestedId.has(reqId)) return false;
      const ref = hintByReq.get(reqId);
      if (!ref) return false;
      if (ref.anilistId !== null || ref.malId !== null || ref.kitsuId !== null) {
        return false;
      }
      return ref.titles.length > 0;
    });

    if (titleFallbackIds.length > 0) {
      const allActive = await sql<CatalogAnimeIdentityRow>`
        SELECT "id", "title", "anilistId", "malId", "kitsuId",
               "titleRomaji", "titleEnglish", "titleNative",
               "cover", "banner", "synopsis", "format", "status",
               "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
               "country_of_origin", "duplicate_of_id"
        FROM "catalog_anime"
        WHERE "archived_at" IS NULL
      `;

      const activeNormMap = new Map<string, string[]>();
      for (const row of allActive) {
        activeNormMap.set(row.id, collectNormalizedTitles(row));
      }

      for (const reqId of titleFallbackIds) {
        const ref = hintByReq.get(reqId);
        if (!ref) continue;
        const refTitleSet = new Set(ref.titles);
        const matches = allActive.filter((cand) => {
          if (ref.isDubbedHint !== null && rowIsDubbed(cand) !== ref.isDubbedHint) {
            return false;
          }
          const candTitles = activeNormMap.get(cand.id) ?? [];
          const matchedNorms = candTitles.filter((t) => refTitleSet.has(t));
          if (matchedNorms.length === 0) return false;
          return isTitleFallbackCompatible(
            {
              titleNorms: matchedNorms,
              format: ref.format,
              year: ref.year,
            },
            {
              format: cand.format,
              year: cand.year,
              anilistId: cand.anilistId,
              malId: cand.malId,
              kitsuId: cand.kitsuId,
            },
          );
        });

        // Strictly require a single unambiguous candidate; never guess between multiple
        if (matches.length === 1) {
          extMatchByRequestedId.set(reqId, matches[0]);
        }
      }
    }
  }

  for (const reqId of uniqueIds) {
    const direct = rowById.get(reqId);
    if (direct && direct.archived_at === null) {
      result.set(reqId, toResolvedCatalogMetadata(reqId, direct, true));
      continue;
    }

    const aliasedId = aliasChainTargetById.get(reqId);
    const aliasedRow = aliasedId ? rowById.get(aliasedId) : undefined;
    if (aliasedRow && aliasedRow.archived_at === null) {
      result.set(reqId, toResolvedCatalogMetadata(reqId, aliasedRow, true));
      continue;
    }

    const extMatch = extMatchByRequestedId.get(reqId);
    if (extMatch && extMatch.archived_at === null) {
      result.set(reqId, toResolvedCatalogMetadata(reqId, extMatch, true));
      continue;
    }

    // Fallback to archived catalog_anime row if no active catalog entry exists
    const archivedOrTerm = aliasedRow ?? direct;
    if (archivedOrTerm) {
      result.set(reqId, toResolvedCatalogMetadata(reqId, archivedOrTerm, false));
      continue;
    }
  }

  return result;
}

/**
 * Resolves all equivalent `episodeId`s (active + historical `episode_history`)
 * for a given `(candidateAnimeIds, episodeId)` by matching `(seasonNumber, number)`.
 */
export async function resolveEquivalentEpisodeIdsFromDb(
  sql: Sql,
  candidateAnimeIds: string[],
  episodeId: string,
  episodesSql: Sql = sql,
): Promise<{ canonicalEpisodeId: string; candidateEpisodeIds: string[] }> {
  const cleanEpId = episodeId.trim();
  const cleanAnimeIds = Array.from(
    new Set(candidateAnimeIds.map((x) => x.trim()).filter(Boolean)),
  );
  if (!cleanEpId) {
    return { canonicalEpisodeId: "", candidateEpisodeIds: [] };
  }
  if (cleanAnimeIds.length === 0) {
    return { canonicalEpisodeId: cleanEpId, candidateEpisodeIds: [cleanEpId] };
  }

  const [activeEpisodes, animeHistRows, aliasHistRows, seasonRows] = await Promise.all([
    episodesSql<{ id: string; animeId: string; seasonNumber: number | null; number: number }>`
      SELECT "id", "animeId", "seasonNumber", "number"
      FROM "catalog_episode"
      WHERE "animeId" = ANY(${cleanAnimeIds})
    `,
    sql<{ episode_history: unknown }>`
      SELECT "episode_history"
      FROM "catalog_anime"
      WHERE "id" = ANY(${cleanAnimeIds})
    `,
    sql<{ episode_history: unknown }>`
      SELECT "episode_history"
      FROM "catalog_anime_id_alias"
      WHERE "old_id" = ANY(${cleanAnimeIds})
         OR "current_id" = ANY(${cleanAnimeIds})
    `,
    episodesSql<{ number: number }>`
      SELECT "number"
      FROM "catalog_season"
      WHERE "animeId" = ANY(${cleanAnimeIds})
    `,
  ]);

  let targetKey: { seasonNumber: number; number: number } | null = null;
  const activeMatch = activeEpisodes.find((ep) => ep.id === cleanEpId);
  if (activeMatch) {
    targetKey = {
      seasonNumber: Math.trunc(Number(activeMatch.seasonNumber ?? 1)),
      number: Math.trunc(Number(activeMatch.number)),
    };
  }

  let combinedHistory: EpisodeHistoryEntry[] = [];
  for (const row of [...animeHistRows, ...aliasHistRows]) {
    combinedHistory = mergeEpisodeHistory(
      combinedHistory,
      parseEpisodeHistoryArray(row.episode_history),
    );
  }

  if (!targetKey) {
    const histMatch = combinedHistory.find((entry) => entry.episodeId === cleanEpId);
    if (histMatch) {
      targetKey = {
        seasonNumber: histMatch.seasonNumber,
        number: histMatch.number,
      };
    }
  }

  const cleanAnimeIdSet = new Set(cleanAnimeIds);
  const unambiguousSynMap = buildUnambiguousSyntheticNumberMap(
    activeEpisodes,
    combinedHistory,
    seasonRows.map((s) => Number(s.number)),
  );
  const parsedSyn = parseSyntheticEpisodeId(cleanEpId);
  const synBelongsToAnime = Boolean(parsedSyn && cleanAnimeIdSet.has(parsedSyn.animeId));

  if (!targetKey && parsedSyn && synBelongsToAnime) {
    const synActive = unambiguousSynMap.get(parsedSyn.number);
    if (synActive) {
      targetKey = {
        seasonNumber: Math.trunc(Number(synActive.seasonNumber ?? 1)),
        number: Math.trunc(Number(synActive.number)),
      };
    }
  }

  if (!targetKey) {
    if (parsedSyn && synBelongsToAnime) {
      const equivalentSynIds = new Set<string>([cleanEpId]);
      for (const aid of cleanAnimeIds) {
        equivalentSynIds.add(`${aid}-ep-${parsedSyn.number}`);
      }
      return {
        canonicalEpisodeId: cleanEpId,
        candidateEpisodeIds: Array.from(equivalentSynIds),
      };
    }
    return { canonicalEpisodeId: cleanEpId, candidateEpisodeIds: [cleanEpId] };
  }

  const equivalentIds = new Set<string>([cleanEpId]);
  let canonicalEpId: string | null = null;

  for (const ep of activeEpisodes) {
    const s = Math.trunc(Number(ep.seasonNumber ?? 1));
    const n = Math.trunc(Number(ep.number));
    if (s === targetKey.seasonNumber && n === targetKey.number) {
      equivalentIds.add(ep.id);
      if (!canonicalEpId || ep.animeId === cleanAnimeIds[0]) {
        canonicalEpId = ep.id;
      }
    }
  }

  for (const entry of combinedHistory) {
    if (
      entry.seasonNumber === targetKey.seasonNumber &&
      entry.number === targetKey.number
    ) {
      equivalentIds.add(entry.episodeId);
    }
  }

  const slotUnambiguousEp = unambiguousSynMap.get(targetKey.number);
  if (
    slotUnambiguousEp &&
    Math.trunc(Number(slotUnambiguousEp.seasonNumber ?? 1)) ===
      targetKey.seasonNumber
  ) {
    for (const aid of cleanAnimeIds) {
      equivalentIds.add(`${aid}-ep-${targetKey.number}`);
    }
  }

  return {
    canonicalEpisodeId: canonicalEpId || cleanEpId,
    candidateEpisodeIds: Array.from(equivalentIds),
  };
}

/**
 * Batch-resolves historical or synthetic `episodeId`s for progress draining
 * (`cron.drain-progress`) back to the single unambiguous active `catalog_episode.id`.
 * Never remaps when target is missing, inactive, or ambiguous across seasons/works.
 */
export async function resolveCanonicalProgressEpisodeIdsBatch(
  sql: Sql,
  rawEpisodeIds: string[],
): Promise<Map<string, string>> {
  const uniqueIds = Array.from(
    new Set(
      rawEpisodeIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    ),
  );
  const remapped = new Map<string, string>();
  if (uniqueIds.length === 0) return remapped;

  // 1. Direct active episodes need no remapping
  const directActiveRows = await sql<{ id: string }>`
    SELECT "id"
    FROM "catalog_episode"
    WHERE "id" = ANY(${uniqueIds})
  `;
  const directActiveSet = new Set(directActiveRows.map((r) => r.id));
  const unresolvedIds = uniqueIds.filter((id) => !directActiveSet.has(id));
  if (unresolvedIds.length === 0) return remapped;

  const syntheticByEpId = new Map<
    string,
    { animeId: string; number: number }
  >();
  const syntheticAnimeIdsSet = new Set<string>();
  for (const epId of unresolvedIds) {
    const parsed = parseSyntheticEpisodeId(epId);
    if (parsed) {
      syntheticByEpId.set(epId, parsed);
      syntheticAnimeIdsSet.add(parsed.animeId);
    }
  }
  const syntheticAnimeIds = Array.from(syntheticAnimeIdsSet);

  // 2. Batch lookup of episode_history in catalog_anime & catalog_anime_id_alias
  const [histAnimeRows, histAliasRows, synDirectAnimeRows, synDirectAliasRows] =
    await Promise.all([
      sql<{
        id: string;
        anilistId: number | null;
        malId: number | null;
        kitsuId: number | null;
        title: string;
        titleRomaji: string | null;
        titleEnglish: string | null;
        titleNative: string | null;
        duplicate_of_id: string | null;
        archived_at: string | null;
        episode_history: unknown;
      }>`
        SELECT "id", "anilistId", "malId", "kitsuId",
               "title", "titleRomaji", "titleEnglish", "titleNative",
               "duplicate_of_id", "archived_at", "episode_history"
        FROM "catalog_anime"
        WHERE "episode_history" IS NOT NULL
          AND jsonb_typeof("episode_history") = 'array'
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements("episode_history") AS elem
            WHERE elem->>'episodeId' = ANY(${unresolvedIds})
          )
      `,
      sql<{
        old_id: string;
        current_id: string | null;
        anilist_id: number | null;
        mal_id: number | null;
        kitsu_id: number | null;
        title_norm: string | null;
        format: string | null;
        year: number | null;
        is_dubbed: boolean;
        episode_history: unknown;
      }>`
        SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
               "title_norm", "format", "year", "is_dubbed", "episode_history"
        FROM "catalog_anime_id_alias"
        WHERE "episode_history" IS NOT NULL
          AND jsonb_typeof("episode_history") = 'array'
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements("episode_history") AS elem
            WHERE elem->>'episodeId' = ANY(${unresolvedIds})
          )
      `,
      syntheticAnimeIds.length > 0
        ? sql<{
            id: string;
            archived_at: string | null;
            episode_history: unknown;
          }>`
            SELECT "id", "archived_at", "episode_history"
            FROM "catalog_anime"
            WHERE "id" = ANY(${syntheticAnimeIds})
          `
        : Promise.resolve([]),
      syntheticAnimeIds.length > 0
        ? sql<{
            old_id: string;
            current_id: string | null;
            anilist_id: number | null;
            mal_id: number | null;
            kitsu_id: number | null;
            is_dubbed: boolean;
            episode_history: unknown;
          }>`
            SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
                   "is_dubbed", "episode_history"
            FROM "catalog_anime_id_alias"
            WHERE "old_id" = ANY(${syntheticAnimeIds})
          `
        : Promise.resolve([]),
    ]);

  // Follow alias chains in batch for any referenced old/current anime IDs
  const seedAliasIds = new Set<string>(syntheticAnimeIds);
  for (const r of histAnimeRows) {
    if (r.archived_at !== null) seedAliasIds.add(r.id);
  }
  for (const a of histAliasRows) {
    seedAliasIds.add(a.old_id);
    if (a.current_id) seedAliasIds.add(a.current_id);
  }
  for (const a of synDirectAliasRows) {
    if (a.current_id) seedAliasIds.add(a.current_id);
  }

  const aliasEdges = new Map<string, string | null>();
  for (const a of [...histAliasRows, ...synDirectAliasRows]) {
    aliasEdges.set(a.old_id, a.current_id);
  }

  let frontier = Array.from(seedAliasIds).filter((id) => !aliasEdges.has(id));
  for (const a of [...histAliasRows, ...synDirectAliasRows]) {
    if (a.current_id && !aliasEdges.has(a.current_id)) {
      frontier.push(a.current_id);
    }
  }
  frontier = Array.from(new Set(frontier));
  const visitedEdges = new Set<string>(aliasEdges.keys());

  for (let depth = 0; depth < MAX_ALIAS_HOPS && frontier.length > 0; depth += 1) {
    const edgeRows = await sql<{ old_id: string; current_id: string | null }>`
      SELECT "old_id", "current_id"
      FROM "catalog_anime_id_alias"
      WHERE "old_id" = ANY(${frontier})
    `;
    const next: string[] = [];
    for (const id of frontier) {
      visitedEdges.add(id);
    }
    for (const edge of edgeRows) {
      aliasEdges.set(edge.old_id, edge.current_id);
      if (edge.current_id && !visitedEdges.has(edge.current_id)) {
        next.push(edge.current_id);
      }
    }
    frontier = Array.from(new Set(next));
  }

  const resolveChainTarget = (startId: string): string => {
    let cur: string | null = startId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const next = aliasEdges.get(cur);
      if (next === undefined || next === null) break;
      cur = next;
    }
    return cur || startId;
  };

  // External fallback for synthetic prefix IDs like "154587", "mal-20", "kitsu-42" (Sub-only)
  const synExtAnilist = new Set<number>();
  const synExtMal = new Set<number>();
  const synExtKitsu = new Set<number>();
  for (const rawAid of syntheticAnimeIds) {
    const directNum = parsePositiveIntId(rawAid);
    if (directNum !== null) synExtAnilist.add(directNum);
    const malM = /^mal-(\d+)$/i.exec(rawAid);
    if (malM) {
      const n = parsePositiveIntId(malM[1]);
      if (n !== null) synExtMal.add(n);
    }
    const kitsuM = /^kitsu-(\d+)$/i.exec(rawAid);
    if (kitsuM) {
      const n = parsePositiveIntId(kitsuM[1]);
      if (n !== null) synExtKitsu.add(n);
    }
  }

  const candidateAnimeLookupIds = new Set<string>(syntheticAnimeIds);
  for (const r of histAnimeRows) {
    candidateAnimeLookupIds.add(r.id);
    candidateAnimeLookupIds.add(resolveChainTarget(r.id));
  }
  for (const a of [...histAliasRows, ...synDirectAliasRows]) {
    candidateAnimeLookupIds.add(a.old_id);
    if (a.current_id) {
      candidateAnimeLookupIds.add(a.current_id);
      candidateAnimeLookupIds.add(resolveChainTarget(a.current_id));
    }
    candidateAnimeLookupIds.add(resolveChainTarget(a.old_id));
  }
  for (const r of synDirectAnimeRows) {
    candidateAnimeLookupIds.add(r.id);
    candidateAnimeLookupIds.add(resolveChainTarget(r.id));
  }

  const extAnilistArr = Array.from(synExtAnilist);
  const extMalArr = Array.from(synExtMal);
  const extKitsuArr = Array.from(synExtKitsu);
  const lookupIdsArr = Array.from(candidateAnimeLookupIds);

  const candidateCatalogRows =
    lookupIdsArr.length > 0 ||
    extAnilistArr.length > 0 ||
    extMalArr.length > 0 ||
    extKitsuArr.length > 0
      ? await sql<CatalogAnimeIdentityRow>`
          SELECT "id", "title", "anilistId", "malId", "kitsuId",
                 "titleRomaji", "titleEnglish", "titleNative",
                 "cover", "banner", "synopsis", "format", "status",
                 "episodesCount", "year", "season", "hidden", "archived_at", "episode_history",
                 "country_of_origin", "duplicate_of_id"
          FROM "catalog_anime"
          WHERE "archived_at" IS NULL
            AND (
              (${lookupIdsArr.length > 0}::boolean AND "id" = ANY(${lookupIdsArr}))
              OR (${extAnilistArr.length > 0}::boolean AND "anilistId" = ANY(${extAnilistArr}))
              OR (${extMalArr.length > 0}::boolean AND "malId" = ANY(${extMalArr}))
              OR (${extKitsuArr.length > 0}::boolean AND "kitsuId" = ANY(${extKitsuArr}))
            )
        `
      : [];

  const activeCatalogById = new Map<string, CatalogAnimeIdentityRow>();
  for (const row of candidateCatalogRows) {
    activeCatalogById.set(row.id, row);
  }
  const activeAnimeIds = Array.from(activeCatalogById.keys());
  if (activeAnimeIds.length === 0) return remapped;

  const [activeEpisodes, activeSeasons, allActiveAliases] = await Promise.all([
    sql<{ id: string; animeId: string; seasonNumber: number | null; number: number }>`
      SELECT "id", "animeId", "seasonNumber", "number"
      FROM "catalog_episode"
      WHERE "animeId" = ANY(${activeAnimeIds})
    `,
    sql<{ animeId: string; number: number }>`
      SELECT "animeId", "number"
      FROM "catalog_season"
      WHERE "animeId" = ANY(${activeAnimeIds})
    `,
    sql<{ current_id: string | null; episode_history: unknown }>`
      SELECT "current_id", "episode_history"
      FROM "catalog_anime_id_alias"
      WHERE "current_id" = ANY(${activeAnimeIds})
    `,
  ]);

  const activeEpBySlot = new Map<string, string>();
  const episodesByAnime = new Map<
    string,
    Array<{ id: string; animeId: string; seasonNumber: number | null; number: number }>
  >();
  for (const ep of activeEpisodes) {
    const s = Math.trunc(Number(ep.seasonNumber ?? 1));
    const n = Math.trunc(Number(ep.number));
    activeEpBySlot.set(`${ep.animeId}::${s}::${n}`, ep.id);
    const list = episodesByAnime.get(ep.animeId) ?? [];
    list.push(ep);
    episodesByAnime.set(ep.animeId, list);
  }

  const seasonsByAnime = new Map<string, number[]>();
  for (const s of activeSeasons) {
    const list = seasonsByAnime.get(s.animeId) ?? [];
    list.push(Number(s.number));
    seasonsByAnime.set(s.animeId, list);
  }

  const historyByAnime = new Map<string, EpisodeHistoryEntry[]>();
  const addAnimeHistory = (animeId: string, rawHist: unknown) => {
    const parsed = parseEpisodeHistoryArray(rawHist);
    if (parsed.length === 0) return;
    historyByAnime.set(
      animeId,
      mergeEpisodeHistory(historyByAnime.get(animeId) ?? [], parsed),
    );
  };
  for (const r of activeCatalogById.values()) {
    addAnimeHistory(r.id, r.episode_history);
  }
  for (const a of allActiveAliases) {
    if (a.current_id) addAnimeHistory(a.current_id, a.episode_history);
  }

  // Index episode_history matches per unresolved oldEpId -> set of active target epIds
  const unresolvedSet = new Set(unresolvedIds);
  const historyTargetsByOldEp = new Map<string, Set<string>>();
  const recordHistoryTarget = (
    rawOldAnimeId: string | null | undefined,
    rawHistory: unknown,
  ) => {
    if (!rawOldAnimeId) return;
    const resolvedAnimeId = resolveChainTarget(rawOldAnimeId);
    if (!activeCatalogById.has(resolvedAnimeId)) return;
    const entries = parseEpisodeHistoryArray(rawHistory);
    for (const entry of entries) {
      if (!unresolvedSet.has(entry.episodeId)) continue;
      const targetEpId = activeEpBySlot.get(
        `${resolvedAnimeId}::${entry.seasonNumber}::${entry.number}`,
      );
      if (!targetEpId) continue;
      const targets = historyTargetsByOldEp.get(entry.episodeId) ?? new Set<string>();
      targets.add(targetEpId);
      historyTargetsByOldEp.set(entry.episodeId, targets);
    }
  };

  for (const r of histAnimeRows) {
    recordHistoryTarget(r.id, r.episode_history);
  }
  for (const a of histAliasRows) {
    recordHistoryTarget(a.current_id ?? a.old_id, a.episode_history);
  }

  // Precompute unambiguous synthetic maps for each active anime
  const synMapByActiveAnime = new Map<
    string,
    Map<number, { id: string; seasonNumber: number | null; number: number }>
  >();
  for (const activeId of activeAnimeIds) {
    synMapByActiveAnime.set(
      activeId,
      buildUnambiguousSyntheticNumberMap(
        episodesByAnime.get(activeId) ?? [],
        historyByAnime.get(activeId) ?? [],
        seasonsByAnime.get(activeId) ?? [],
      ),
    );
  }

  for (const rawEpId of unresolvedIds) {
    const histTargets = historyTargetsByOldEp.get(rawEpId);
    if (histTargets && histTargets.size > 0) {
      if (histTargets.size === 1) {
        const [onlyTarget] = Array.from(histTargets);
        if (onlyTarget && onlyTarget !== rawEpId) {
          remapped.set(rawEpId, onlyTarget);
        }
      }
      continue;
    }

    const parsedSyn = syntheticByEpId.get(rawEpId);
    if (!parsedSyn) continue;

    const matchedActiveIds = new Set<string>();
    const chainTarget = resolveChainTarget(parsedSyn.animeId);
    if (activeCatalogById.has(chainTarget)) {
      matchedActiveIds.add(chainTarget);
    }
    if (activeCatalogById.has(parsedSyn.animeId)) {
      matchedActiveIds.add(parsedSyn.animeId);
    }
    if (matchedActiveIds.size === 0) {
      const directNum = parsePositiveIntId(parsedSyn.animeId);
      const malM = /^mal-(\d+)$/i.exec(parsedSyn.animeId);
      const malNum = malM ? parsePositiveIntId(malM[1]) : null;
      const kitsuM = /^kitsu-(\d+)$/i.exec(parsedSyn.animeId);
      const kitsuNum = kitsuM ? parsePositiveIntId(kitsuM[1]) : null;

      if (directNum !== null || malNum !== null || kitsuNum !== null) {
        for (const row of activeCatalogById.values()) {
          if (rowIsDubbed(row)) continue;
          if (
            (directNum !== null && row.anilistId === directNum) ||
            (malNum !== null && row.malId === malNum) ||
            (kitsuNum !== null && row.kitsuId === kitsuNum)
          ) {
            matchedActiveIds.add(row.id);
          }
        }
      }
    }

    if (matchedActiveIds.size !== 1) continue;
    const [onlyAnimeId] = Array.from(matchedActiveIds);
    const synEp = synMapByActiveAnime.get(onlyAnimeId)?.get(parsedSyn.number);
    if (synEp && synEp.id !== rawEpId) {
      remapped.set(rawEpId, synEp.id);
    }
  }

  return remapped;
}

export interface ResolvedRelatedVoiceActor {
  personId: string;
  name: string;
  nativeName: string | null;
  imageUrl: string | null;
  language: string;
}

export interface ResolvedRelatedCharacter {
  characterId: string;
  name: string;
  nativeName: string | null;
  imageUrl: string | null;
  description: string | null;
  role: "main" | "supporting" | "background";
  voiceActors: ResolvedRelatedVoiceActor[];
}

export interface ResolvedRelatedStudio {
  studioId: string;
  name: string;
  logoUrl: string | null;
  establishedYear: number | null;
  description: string | null;
  isMain: boolean;
}

export interface ResolvedRelatedCompany {
  companyId: string;
  name: string;
  logoUrl: string | null;
  website: string | null;
  role: "producer" | "licensor" | "distributor";
}

export interface ResolvedRelatedStaff {
  personId: string;
  name: string;
  nativeName: string | null;
  imageUrl: string | null;
  role: string;
}

export interface ResolvedRelatedSearchAlias {
  alias: string;
  aliasNorm: string;
}

export interface ResolvedAnimeRelatedEntities {
  found: boolean;
  canonicalId: string | null;
  archived: boolean;
  resolvedAnimeIds: string[];
  characters: ResolvedRelatedCharacter[];
  studios: ResolvedRelatedStudio[];
  companies: ResolvedRelatedCompany[];
  staff: ResolvedRelatedStaff[];
  searchAliases: ResolvedRelatedSearchAlias[];
}

const CHARACTER_ROLE_RANK: Record<string, number> = {
  main: 3,
  supporting: 2,
  background: 1,
};

function normalizeCharacterRole(
  role: unknown,
): "main" | "supporting" | "background" {
  if (role === "main" || role === "supporting" || role === "background") {
    return role;
  }
  return "supporting";
}

function normalizeCompanyRole(
  role: unknown,
): "producer" | "licensor" | "distributor" {
  if (role === "producer" || role === "licensor" || role === "distributor") {
    return role;
  }
  return "producer";
}

/**
 * Strictly read-only resolver for all anime related entities (`anime_character`,
 * `character_voice_actor`, `anime_studio`, `anime_company`, `anime_staff`, `anime_alias`).
 * Follows multi-hop alias chains, enforces Sub/Dub isolation, respects `includeArchived`,
 * and deduplicates pre-migration records deterministically without performing any DB writes.
 */
export async function resolveAnimeRelatedEntitiesFromDb(
  sql: Sql,
  rawAnimeId: string,
  options?: {
    includeArchived?: boolean;
    isDubbed?: boolean | null;
  },
): Promise<ResolvedAnimeRelatedEntities> {
  const cleanId = typeof rawAnimeId === "string" ? rawAnimeId.trim() : "";
  const emptyResult: ResolvedAnimeRelatedEntities = {
    found: false,
    canonicalId: null,
    archived: false,
    resolvedAnimeIds: [],
    characters: [],
    studios: [],
    companies: [],
    staff: [],
    searchAliases: [],
  };
  if (!cleanId) return emptyResult;

  const includeArchived = Boolean(options?.includeArchived);
  const requestedDubFlag =
    typeof options?.isDubbed === "boolean" ? options.isDubbed : null;

  // 1. Resolve canonical identity via alias chain + active catalog lookup
  const [chain, directCatalogRows, activeLookup] = await Promise.all([
    resolveAliasChainTarget(sql, cleanId),
    sql<{
      id: string;
      title: string;
      titleRomaji: string | null;
      titleEnglish: string | null;
      titleNative: string | null;
      archived_at: string | null;
      duplicate_of_id: string | null;
    }>`
      SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative",
             "archived_at"::text, "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "id" = ${cleanId}
      LIMIT 1
    `,
    findCanonicalCatalogAnime(sql, { id: cleanId }),
  ]);

  let canonicalId: string | null = activeLookup.canonicalId;
  let canonicalArchived = false;
  let canonicalIsDubbed: boolean | null = activeLookup.row
    ? Boolean(inferIsDubbedFromTitles(activeLookup.row))
    : null;

  if (!canonicalId) {
    const chainTarget = chain.canonicalId?.trim() || null;
    const probeIds = Array.from(
      new Set([chainTarget, cleanId].filter((v): v is string => Boolean(v))),
    );
    const probeRows =
      probeIds.length > 0
        ? await sql<{
            id: string;
            title: string;
            titleRomaji: string | null;
            titleEnglish: string | null;
            titleNative: string | null;
            archived_at: string | null;
            duplicate_of_id: string | null;
          }>`
            SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative",
                   "archived_at"::text, "duplicate_of_id"
            FROM "catalog_anime"
            WHERE "id" = ANY(${probeIds})
          `
        : [];
    const probeById = new Map(probeRows.map((r) => [r.id, r]));
    const matchedRow =
      (chainTarget ? probeById.get(chainTarget) : undefined) ??
      probeById.get(cleanId) ??
      directCatalogRows[0] ??
      null;

    if (matchedRow) {
      canonicalId = matchedRow.id;
      canonicalArchived = matchedRow.archived_at !== null;
      canonicalIsDubbed = Boolean(inferIsDubbedFromTitles(matchedRow));
    }
  }

  if (!canonicalId) {
    return emptyResult;
  }

  if (canonicalArchived && !includeArchived) {
    return {
      ...emptyResult,
      canonicalId,
      archived: true,
    };
  }

  const effectiveIsDubbed =
    requestedDubFlag !== null ? requestedDubFlag : canonicalIsDubbed;

  if (
    requestedDubFlag !== null &&
    canonicalIsDubbed !== null &&
    canonicalIsDubbed !== requestedDubFlag
  ) {
    return emptyResult;
  }

  // 2. Collect all historical alias IDs pointing to canonicalId (+ visited chain IDs)
  const backAliases = await getAllAliasIdsForCanonical(sql, canonicalId);
  const rawCandidateIds = Array.from(
    new Set([canonicalId, cleanId, ...chain.visitedIds, ...backAliases]),
  );

  // Filter candidate IDs strictly by Sub/Dub compatibility so opposite versions never leak
  const [candidateCatalogRows, candidateAliasRows] = await Promise.all([
    sql<{
      id: string;
      title: string;
      titleRomaji: string | null;
      titleEnglish: string | null;
      titleNative: string | null;
      duplicate_of_id: string | null;
      archived_at: string | null;
    }>`
      SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative",
             "duplicate_of_id", "archived_at"::text
      FROM "catalog_anime"
      WHERE "id" = ANY(${rawCandidateIds})
    `,
    sql<{ old_id: string; is_dubbed: boolean | null }>`
      SELECT "old_id", "is_dubbed"
      FROM "catalog_anime_id_alias"
      WHERE "old_id" = ANY(${rawCandidateIds})
    `,
  ]);

  const candCatMap = new Map(candidateCatalogRows.map((r) => [r.id, r]));
  const candAliasDubMap = new Map(
    candidateAliasRows.map((a) => [a.old_id, a.is_dubbed]),
  );

  const safeCandidateIds = rawCandidateIds.filter((cid) => {
    const cat = candCatMap.get(cid);
    const aliasDub = candAliasDubMap.get(cid);
    const cidIsDubbed: boolean | null = cat
      ? Boolean(inferIsDubbedFromTitles(cat))
      : typeof aliasDub === "boolean"
        ? aliasDub
        : inferIsDubbedFromTitles({ id: cid });
    if (
      effectiveIsDubbed !== null &&
      cidIsDubbed !== null &&
      cidIsDubbed !== effectiveIsDubbed
    ) {
      return false;
    }
    return true;
  });

  if (safeCandidateIds.length === 0) {
    return emptyResult;
  }

  // 3. Batch-query all related entity tables read-only
  const [charRows, vaRows, studioRows, companyRows, staffRows, searchAliasRows] =
    await Promise.all([
      sql<{
        animeId: string;
        characterId: string;
        role: string;
        name: string;
        nativeName: string | null;
        imageUrl: string | null;
        description: string | null;
      }>`
        SELECT
          ac."animeId",
          ac."characterId",
          ac."role",
          cc."name",
          cc."nativeName",
          cc."imageUrl",
          cc."description"
        FROM "anime_character" ac
        INNER JOIN "catalog_character" cc ON cc."id" = ac."characterId"
        WHERE ac."animeId" = ANY(${safeCandidateIds})
        ORDER BY
          CASE WHEN ac."animeId" = ${canonicalId} THEN 0 ELSE 1 END,
          CASE ac."role"
            WHEN 'main' THEN 1
            WHEN 'supporting' THEN 2
            ELSE 3
          END,
          cc."name" ASC
      `,
      sql<{
        animeId: string;
        characterId: string;
        personId: string;
        language: string;
        name: string;
        nativeName: string | null;
        imageUrl: string | null;
      }>`
        SELECT
          cva."animeId",
          cva."characterId",
          cva."personId",
          cva."language",
          cp."name",
          cp."nativeName",
          cp."imageUrl"
        FROM "character_voice_actor" cva
        INNER JOIN "catalog_person" cp ON cp."id" = cva."personId"
        WHERE cva."animeId" = ANY(${safeCandidateIds})
        ORDER BY
          CASE WHEN cva."animeId" = ${canonicalId} THEN 0 ELSE 1 END,
          CASE
            WHEN LOWER(cva."language") LIKE '%portugu%' OR LOWER(cva."language") LIKE '%pt%' THEN 0
            WHEN LOWER(cva."language") LIKE '%japan%' THEN 1
            ELSE 2
          END,
          cp."name" ASC
      `,
      sql<{
        animeId: string;
        studioId: string;
        isMain: boolean;
        name: string;
        logoUrl: string | null;
        establishedYear: number | null;
        description: string | null;
      }>`
        SELECT
          ans."animeId",
          ans."studioId",
          ans."isMain",
          cs."name",
          cs."logoUrl",
          cs."establishedYear",
          cs."description"
        FROM "anime_studio" ans
        INNER JOIN "catalog_studio" cs ON cs."id" = ans."studioId"
        WHERE ans."animeId" = ANY(${safeCandidateIds})
        ORDER BY
          ans."isMain" DESC,
          CASE WHEN ans."animeId" = ${canonicalId} THEN 0 ELSE 1 END,
          cs."name" ASC
      `,
      sql<{
        animeId: string;
        companyId: string;
        role: string;
        name: string;
        logoUrl: string | null;
        website: string | null;
      }>`
        SELECT
          aco."animeId",
          aco."companyId",
          aco."role",
          cco."name",
          cco."logoUrl",
          cco."website"
        FROM "anime_company" aco
        INNER JOIN "catalog_company" cco ON cco."id" = aco."companyId"
        WHERE aco."animeId" = ANY(${safeCandidateIds})
        ORDER BY
          aco."role" ASC,
          CASE WHEN aco."animeId" = ${canonicalId} THEN 0 ELSE 1 END,
          cco."name" ASC
      `,
      sql<{
        animeId: string;
        personId: string;
        role: string;
        name: string;
        nativeName: string | null;
        imageUrl: string | null;
      }>`
        SELECT
          ast."animeId",
          ast."personId",
          ast."role",
          cp."name",
          cp."nativeName",
          cp."imageUrl"
        FROM "anime_staff" ast
        INNER JOIN "catalog_person" cp ON cp."id" = ast."personId"
        WHERE ast."animeId" = ANY(${safeCandidateIds})
        ORDER BY
          CASE WHEN ast."animeId" = ${canonicalId} THEN 0 ELSE 1 END,
          ast."role" ASC,
          cp."name" ASC
      `,
      sql<{ anime_id: string; alias: string; alias_norm: string }>`
        SELECT "anime_id", "alias", "alias_norm"
        FROM "anime_alias"
        WHERE "anime_id" = ANY(${safeCandidateIds})
        ORDER BY
          CASE WHEN "anime_id" = ${canonicalId} THEN 0 ELSE 1 END,
          "alias" ASC
      `.catch((err: unknown) => {
        if ((err as { code?: string } | null)?.code === "42P01") {
          return [];
        }
        throw err;
      }),
    ]);

  // 4. Deduplicate deterministically across alias + canonical rows
  const vaByCharMap = new Map<string, Map<string, ResolvedRelatedVoiceActor>>();
  for (const va of vaRows) {
    let charVas = vaByCharMap.get(va.characterId);
    if (!charVas) {
      charVas = new Map();
      vaByCharMap.set(va.characterId, charVas);
    }
    const vaKey = `${va.personId}::${va.language.trim().toLowerCase()}`;
    if (!charVas.has(vaKey)) {
      charVas.set(vaKey, {
        personId: va.personId,
        name: va.name,
        nativeName: va.nativeName,
        imageUrl: va.imageUrl,
        language: va.language,
      });
    }
  }

  const charMap = new Map<string, ResolvedRelatedCharacter>();
  for (const ch of charRows) {
    const role = normalizeCharacterRole(ch.role);
    const existing = charMap.get(ch.characterId);
    if (!existing) {
      charMap.set(ch.characterId, {
        characterId: ch.characterId,
        name: ch.name,
        nativeName: ch.nativeName,
        imageUrl: ch.imageUrl,
        description: ch.description,
        role,
        voiceActors: Array.from(vaByCharMap.get(ch.characterId)?.values() ?? []),
      });
    } else if (
      (CHARACTER_ROLE_RANK[role] ?? 0) >
      (CHARACTER_ROLE_RANK[existing.role] ?? 0)
    ) {
      existing.role = role;
    }
  }

  const characters = Array.from(charMap.values()).sort((a, b) => {
    const rankDiff =
      (CHARACTER_ROLE_RANK[b.role] ?? 0) - (CHARACTER_ROLE_RANK[a.role] ?? 0);
    if (rankDiff !== 0) return rankDiff;
    return a.name.localeCompare(b.name);
  });

  const studioMap = new Map<string, ResolvedRelatedStudio>();
  for (const st of studioRows) {
    const existing = studioMap.get(st.studioId);
    if (!existing) {
      studioMap.set(st.studioId, {
        studioId: st.studioId,
        name: st.name,
        logoUrl: st.logoUrl,
        establishedYear: st.establishedYear,
        description: st.description,
        isMain: Boolean(st.isMain),
      });
    } else if (st.isMain) {
      existing.isMain = true;
    }
  }
  const studios = Array.from(studioMap.values()).sort((a, b) => {
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const companyMap = new Map<string, ResolvedRelatedCompany>();
  for (const co of companyRows) {
    const role = normalizeCompanyRole(co.role);
    const key = `${co.companyId}::${role}`;
    if (!companyMap.has(key)) {
      companyMap.set(key, {
        companyId: co.companyId,
        name: co.name,
        logoUrl: co.logoUrl,
        website: co.website,
        role,
      });
    }
  }
  const companies = Array.from(companyMap.values());

  const staffMap = new Map<string, ResolvedRelatedStaff>();
  for (const sf of staffRows) {
    const key = `${sf.personId}::${sf.role.trim().toLowerCase()}`;
    if (!staffMap.has(key)) {
      staffMap.set(key, {
        personId: sf.personId,
        name: sf.name,
        nativeName: sf.nativeName,
        imageUrl: sf.imageUrl,
        role: sf.role,
      });
    }
  }
  const staff = Array.from(staffMap.values());

  const searchAliasMap = new Map<string, ResolvedRelatedSearchAlias>();
  for (const al of searchAliasRows) {
    const norm = al.alias_norm.trim().toLowerCase();
    if (!norm) continue;
    if (!searchAliasMap.has(norm)) {
      searchAliasMap.set(norm, {
        alias: al.alias,
        aliasNorm: norm,
      });
    }
  }
  const searchAliases = Array.from(searchAliasMap.values());

  return {
    found: true,
    canonicalId,
    archived: canonicalArchived,
    resolvedAnimeIds: safeCandidateIds,
    characters,
    studios,
    companies,
    staff,
    searchAliases,
  };
}

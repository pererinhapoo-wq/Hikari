import { createHash } from "node:crypto";
import { z } from "zod";
import { type Sql, withTransaction } from "@/lib/db";
import {
  findCanonicalCatalogAnime,
  inferIsDubbedFromTitles,
  normalizeIdentityTitle,
  parsePositiveIntId,
  resolveAnimeRelatedEntitiesFromDb,
  rowIsDubbed,
} from "@/lib/anime-identity";
import { normalizeCountryOfOrigin } from "@/lib/public-visibility";

export interface NormalizedRecoveryVoiceActor {
  externalId: string | null;
  name: string;
  nativeName: string | null;
  imageUrl: string | null;
  biography: string | null;
  language: string;
}

export interface NormalizedRecoveryCharacter {
  externalId: string | null;
  name: string;
  nativeName: string | null;
  imageUrl: string | null;
  description: string | null;
  role: "main" | "supporting" | "background";
  voiceActors: NormalizedRecoveryVoiceActor[];
}

export interface NormalizedRecoveryStaff {
  externalId: string | null;
  name: string;
  nativeName: string | null;
  imageUrl: string | null;
  biography: string | null;
  role: string;
}

export interface NormalizedRecoveryStudio {
  externalId: string | null;
  name: string;
  isMain: boolean;
  logoUrl: string | null;
  establishedYear: number | null;
  description: string | null;
}

export interface NormalizedRecoveryCompany {
  externalId: string | null;
  name: string;
  role: "producer" | "licensor" | "distributor";
  logoUrl: string | null;
  website: string | null;
}

export interface NormalizedRecoveryAnimeRecord {
  id: string;
  serverCatalogId: string | null;
  resolvedAliasIds: string[];
  title: string | null;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  duplicateOfId: string | null;
  genres: string[];
  tags: string[];
  synonyms: string[];
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  season: string | null;
  year: number | null;
  trailerId: string | null;
  countryOfOrigin: string | null;
  popularity: number | null;
  trending: number | null;
  characters: NormalizedRecoveryCharacter[];
  staff: NormalizedRecoveryStaff[];
  studios: NormalizedRecoveryStudio[];
  companies: NormalizedRecoveryCompany[];
}

export interface InvalidRecoveryRecord {
  index: number;
  id: string;
  title: string;
  reason: string;
}

export interface UnmatchedRecoveryRecord {
  id: string;
  title: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  reason: string;
}

export interface AmbiguousRecoveryRecord {
  id: string;
  title: string;
  reason: string;
}

export interface PlannedAnimeRecoveryItem {
  animeId: string;
  backupId: string;
  title: string;
  matchedBy: string;
  fieldsToRestore: string[];
  scalarPatch: {
    genres: string[] | null;
    status: string | null;
    statusFrom: string | null;
    format: string | null;
    episodesCount: number | null;
    season: string | null;
    year: number | null;
    trailerId: string | null;
    countryOfOrigin: string | null;
    popularity: number | null;
    trending: number | null;
    anilistId: number | null;
    malId: number | null;
    kitsuId: number | null;
    searchBlobAddition: string | null;
    tagsRestored: string[];
  };
  missingCharacters: NormalizedRecoveryCharacter[];
  missingVoiceActors: Array<{
    targetCharacterId: string;
    characterName: string;
    characterRole: "main" | "supporting" | "background";
    characterNativeName: string | null;
    characterImageUrl: string | null;
    characterDescription: string | null;
    va: NormalizedRecoveryVoiceActor;
  }>;
  missingStaff: NormalizedRecoveryStaff[];
  missingStudios: NormalizedRecoveryStudio[];
  missingCompanies: NormalizedRecoveryCompany[];
  missingAliases: Array<{ alias: string; aliasNorm: string }>;
}

export interface MetadataRecoveryPlan {
  counts: {
    totalRecords: number;
    validCount: number;
    invalidCount: number;
    matchedCount: number;
    toRecoverCount: number;
    alreadyCompleteCount: number;
    unmatchedCount: number;
    ambiguousCount: number;
    fieldsSummary: {
      genres: number;
      tags: number;
      status: number;
      characters: number;
      voiceActors: number;
      staff: number;
      studios: number;
      companies: number;
      aliases: number;
      otherMetadata: number;
    };
  };
  details: {
    recoverableAnimes: Array<{
      id: string;
      backupId: string;
      title: string;
      matchedBy: string;
      fieldsToRestore: string[];
      statusTransition?: { from: string | null; to: string } | null;
      counts: {
        genres: number;
        tags: number;
        characters: number;
        voiceActors: number;
        staff: number;
        studios: number;
        companies: number;
        aliases: number;
      };
    }>;
    unmatchedRecords: UnmatchedRecoveryRecord[];
    ambiguousRecords: AmbiguousRecoveryRecord[];
    invalidRecords: InvalidRecoveryRecord[];
  };
  plans: PlannedAnimeRecoveryItem[];
}

export interface MetadataRecoveryExecutionResult {
  animesRecovered: number;
  alreadyComplete: number;
  unmatched: number;
  ambiguous: number;
  invalid: number;
  affectedAnimeIds: string[];
  fieldsRestored: {
    genres: number;
    tags: number;
    status: number;
    characters: number;
    voiceActors: number;
    staff: number;
    studios: number;
    companies: number;
    aliases: number;
    otherMetadata: number;
  };
}

interface CatalogAnimeRecoveryDbRow {
  id: string;
  title: string;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  season: string | null;
  year: number | null;
  genres: string[] | null;
  trailerId: string | null;
  country_of_origin: string | null;
  popularity: number | null;
  trending: number | null;
  search_blob: string | null;
  manual_fields: string[] | null;
  duplicate_of_id: string | null;
}

const KNOWN_ANIME_STATUSES = new Set([
  "FINISHED",
  "RELEASING",
  "NOT_YET_RELEASED",
  "CANCELLED",
  "HIATUS",
]);

function cleanNonEmptyString(val: unknown, maxLen = 2048): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function cleanImageUrl(val: unknown): string | null {
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed || trimmed.startsWith("blob:")) return null;
    return trimmed.slice(0, 2048);
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const obj = val as Record<string, unknown>;
    return (
      cleanImageUrl(obj.extraLarge) ??
      cleanImageUrl(obj.large) ??
      cleanImageUrl(obj.medium) ??
      cleanImageUrl(obj.url) ??
      null
    );
  }
  return null;
}

function extractPersonName(rawName: unknown, rawNative?: unknown): { full: string | null; native: string | null } {
  if (typeof rawName === "string") {
    return {
      full: cleanNonEmptyString(rawName, 255),
      native: cleanNonEmptyString(rawNative, 255),
    };
  }
  if (rawName && typeof rawName === "object" && !Array.isArray(rawName)) {
    const obj = rawName as Record<string, unknown>;
    const full =
      cleanNonEmptyString(obj.full, 255) ??
      cleanNonEmptyString(obj.userPreferred, 255) ??
      cleanNonEmptyString(
        [cleanNonEmptyString(obj.first, 120), cleanNonEmptyString(obj.last, 120)]
          .filter(Boolean)
          .join(" "),
        255,
      ) ??
      cleanNonEmptyString(obj.name, 255);
    const native =
      cleanNonEmptyString(obj.native, 255) ??
      cleanNonEmptyString(rawNative, 255);
    return { full, native };
  }
  return { full: null, native: null };
}

function normalizeCharacterRole(val: unknown): "main" | "supporting" | "background" {
  if (typeof val !== "string") return "supporting";
  const lower = val.trim().toLowerCase();
  if (lower === "main" || lower === "principal") return "main";
  if (lower === "background" || lower === "extra" || lower === "figurante") return "background";
  return "supporting";
}

function normalizeCompanyRole(val: unknown): "producer" | "licensor" | "distributor" {
  if (typeof val !== "string") return "producer";
  const lower = val.trim().toLowerCase();
  if (lower === "licensor" || lower === "licenciador") return "licensor";
  if (lower === "distributor" || lower === "distribuidor") return "distributor";
  return "producer";
}

function normalizeEntityExternalId(prefix: "char" | "person" | "studio" | "company", rawId: unknown): string | null {
  if (typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0) {
    return `${prefix}-${rawId}`;
  }
  if (typeof rawId === "string") {
    const trimmed = rawId.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      return `${prefix}-${trimmed}`;
    }
    return trimmed.slice(0, 128);
  }
  return null;
}

function deterministicEntityId(prefix: "char" | "person" | "studio" | "company", name: string): string {
  const norm = normalizeIdentityTitle(name) || name.trim().toLowerCase();
  const hash = createHash("sha1").update(`${prefix}:${norm}`).digest("hex").slice(0, 16);
  return `${prefix}-${hash}`;
}

function normalizeStatusString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (KNOWN_ANIME_STATUSES.has(upper)) return upper;
  if (upper === "EM EXIBIÇÃO" || upper === "EM EXIBICAO" || upper === "AIRING") return "RELEASING";
  if (upper === "FINALIZADO" || upper === "COMPLETO" || upper === "COMPLETED") return "FINISHED";
  if (upper === "ANUNCIADO" || upper === "EM BREVE" || upper === "UPCOMING") return "NOT_YET_RELEASED";
  if (upper === "CANCELADO") return "CANCELLED";
  if (upper === "EM HIATO" || upper === "HIATO") return "HIATUS";
  return trimmed.slice(0, 32);
}

function normalizeStringList(raw: unknown, maxLen = 64): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    let val: string | null = null;
    if (typeof item === "string") {
      val = cleanNonEmptyString(item, maxLen);
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      val = cleanNonEmptyString(obj.name ?? obj.alias ?? obj.title, maxLen);
    }
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
  }
  return out;
}

function normalizeVoiceActors(rawChar: Record<string, unknown>): NormalizedRecoveryVoiceActor[] {
  const list: unknown[] = [];
  if (Array.isArray(rawChar.voiceActors)) {
    list.push(...rawChar.voiceActors);
  }
  if (rawChar.voiceActor && typeof rawChar.voiceActor === "object") {
    list.push(rawChar.voiceActor);
  }
  const seen = new Set<string>();
  const out: NormalizedRecoveryVoiceActor[] = [];

  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const vaObj = item as Record<string, unknown>;
    const { full, native } = extractPersonName(vaObj.name, vaObj.nativeName);
    if (!full) continue;
    const language = cleanNonEmptyString(vaObj.language ?? vaObj.languageV2, 64) ?? "Japanese";
    const externalId = normalizeEntityExternalId("person", vaObj.id ?? vaObj.personId);
    const dedupeKey = `${externalId ?? normalizeIdentityTitle(full)}::${language.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      externalId,
      name: full,
      nativeName: native,
      imageUrl: cleanImageUrl(vaObj.imageUrl ?? vaObj.image),
      biography: cleanNonEmptyString(vaObj.biography, 4000),
      language,
    });
  }
  return out;
}

function normalizeCharacters(rawCharacters: unknown): NormalizedRecoveryCharacter[] {
  let rawEntries: unknown[] = [];
  if (Array.isArray(rawCharacters)) {
    rawEntries = rawCharacters;
  } else if (rawCharacters && typeof rawCharacters === "object") {
    const obj = rawCharacters as Record<string, unknown>;
    if (Array.isArray(obj.edges)) {
      rawEntries = obj.edges;
    } else if (Array.isArray(obj.nodes)) {
      rawEntries = obj.nodes;
    }
  }

  const out: NormalizedRecoveryCharacter[] = [];
  const seen = new Set<string>();

  for (const entry of rawEntries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawObj = entry as Record<string, unknown>;
    const node =
      rawObj.node && typeof rawObj.node === "object" && !Array.isArray(rawObj.node)
        ? (rawObj.node as Record<string, unknown>)
        : rawObj;
    const { full, native } = extractPersonName(node.name, node.nativeName);
    if (!full) continue;

    const externalId = normalizeEntityExternalId("char", node.id ?? rawObj.characterId);
    const role = normalizeCharacterRole(rawObj.role ?? node.role);
    const mergedCharObj: Record<string, unknown> = {
      ...node,
      voiceActors: rawObj.voiceActors ?? node.voiceActors,
      voiceActor: rawObj.voiceActor ?? node.voiceActor,
    };
    const voiceActors = normalizeVoiceActors(mergedCharObj);
    const dedupeKey = externalId ?? normalizeIdentityTitle(full) ?? full.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    out.push({
      externalId,
      name: full,
      nativeName: native,
      imageUrl: cleanImageUrl(node.imageUrl ?? node.image),
      description: cleanNonEmptyString(node.description, 4000),
      role,
      voiceActors,
    });
  }

  return out;
}

function normalizeStaff(
  rawStaff: unknown,
  rawDirector: unknown,
  rawDirectors: unknown,
): NormalizedRecoveryStaff[] {
  let rawEntries: unknown[] = [];
  if (Array.isArray(rawStaff)) {
    rawEntries = rawStaff;
  } else if (rawStaff && typeof rawStaff === "object") {
    const obj = rawStaff as Record<string, unknown>;
    if (Array.isArray(obj.edges)) {
      rawEntries = obj.edges;
    } else if (Array.isArray(obj.nodes)) {
      rawEntries = obj.nodes;
    }
  }

  const out: NormalizedRecoveryStaff[] = [];
  const seen = new Set<string>();

  const pushEntry = (item: {
    externalId: string | null;
    name: string;
    nativeName: string | null;
    imageUrl: string | null;
    biography: string | null;
    role: string;
  }) => {
    const key = `${item.externalId ?? normalizeIdentityTitle(item.name)}::${item.role.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };

  for (const entry of rawEntries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawObj = entry as Record<string, unknown>;
    const node =
      rawObj.node && typeof rawObj.node === "object" && !Array.isArray(rawObj.node)
        ? (rawObj.node as Record<string, unknown>)
        : rawObj;
    const { full, native } = extractPersonName(node.name, node.nativeName);
    if (!full) continue;
    const role = cleanNonEmptyString(rawObj.role ?? node.role, 128) ?? "Staff";
    pushEntry({
      externalId: normalizeEntityExternalId("person", node.id ?? rawObj.personId),
      name: full,
      nativeName: native,
      imageUrl: cleanImageUrl(node.imageUrl ?? node.image),
      biography: cleanNonEmptyString(node.biography, 4000),
      role,
    });
  }

  const extraDirectors = [
    ...(typeof rawDirector === "string" ? [rawDirector] : []),
    ...(Array.isArray(rawDirectors) ? rawDirectors : []),
  ];
  for (const dir of extraDirectors) {
    const dirName = typeof dir === "string" ? cleanNonEmptyString(dir, 255) : null;
    if (!dirName) continue;
    const dirNorm = normalizeIdentityTitle(dirName);
    const alreadyHasDirector = out.some(
      (s) =>
        normalizeIdentityTitle(s.name) === dirNorm &&
        s.role.toLowerCase().includes("director"),
    );
    if (!alreadyHasDirector) {
      pushEntry({
        externalId: null,
        name: dirName,
        nativeName: null,
        imageUrl: null,
        biography: null,
        role: "Director",
      });
    }
  }

  return out;
}

function normalizeStudios(rawStudios: unknown): NormalizedRecoveryStudio[] {
  let rawEntries: unknown[] = [];
  if (Array.isArray(rawStudios)) {
    rawEntries = rawStudios;
  } else if (rawStudios && typeof rawStudios === "object") {
    const obj = rawStudios as Record<string, unknown>;
    if (Array.isArray(obj.edges)) {
      rawEntries = obj.edges;
    } else if (Array.isArray(obj.nodes)) {
      rawEntries = obj.nodes;
    }
  }

  const out: NormalizedRecoveryStudio[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    if (typeof entry === "string") {
      const name = cleanNonEmptyString(entry, 160);
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        externalId: null,
        name,
        isMain: out.length === 0,
        logoUrl: null,
        establishedYear: null,
        description: null,
      });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawObj = entry as Record<string, unknown>;
    const node =
      rawObj.node && typeof rawObj.node === "object" && !Array.isArray(rawObj.node)
        ? (rawObj.node as Record<string, unknown>)
        : rawObj;
    const name = cleanNonEmptyString(node.name, 160);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const establishedYear =
      typeof node.establishedYear === "number" && Number.isSafeInteger(node.establishedYear)
        ? node.establishedYear
        : null;
    out.push({
      externalId: normalizeEntityExternalId("studio", node.id ?? rawObj.studioId),
      name,
      isMain: typeof rawObj.isMain === "boolean" ? rawObj.isMain : typeof node.isMain === "boolean" ? node.isMain : out.length === 0,
      logoUrl: cleanImageUrl(node.logoUrl ?? node.logo),
      establishedYear,
      description: cleanNonEmptyString(node.description, 2000),
    });
  }

  return out;
}

function normalizeCompanies(
  rawCompanies: unknown,
  rawProducers: unknown,
  rawLicensors: unknown,
  rawDistributors: unknown,
): NormalizedRecoveryCompany[] {
  const out: NormalizedRecoveryCompany[] = [];
  const seen = new Set<string>();

  const pushCompany = (co: NormalizedRecoveryCompany) => {
    const key = `${co.name.toLowerCase()}::${co.role}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(co);
  };

  if (Array.isArray(rawCompanies)) {
    for (const item of rawCompanies) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const name = cleanNonEmptyString(obj.name, 160);
      if (!name) continue;
      pushCompany({
        externalId: normalizeEntityExternalId("company", obj.id ?? obj.companyId),
        name,
        role: normalizeCompanyRole(obj.role),
        logoUrl: cleanImageUrl(obj.logoUrl ?? obj.logo),
        website: cleanNonEmptyString(obj.website, 512),
      });
    }
  }

  for (const name of normalizeStringList(rawProducers, 160)) {
    pushCompany({
      externalId: null,
      name,
      role: "producer",
      logoUrl: null,
      website: null,
    });
  }
  for (const name of normalizeStringList(rawLicensors, 160)) {
    pushCompany({
      externalId: null,
      name,
      role: "licensor",
      logoUrl: null,
      website: null,
    });
  }
  for (const name of normalizeStringList(rawDistributors, 160)) {
    pushCompany({
      externalId: null,
      name,
      role: "distributor",
      logoUrl: null,
      website: null,
    });
  }

  return out;
}

const baseIdentitySchema = z.object({
  id: z.string().trim().min(1, "id do anime é obrigatório").max(128),
  anilistId: z.number().int().positive().nullable(),
  malId: z.number().int().positive().nullable(),
  kitsuId: z.number().int().positive().nullable(),
});

function parseRecoveryRecord(
  raw: unknown,
  index: number,
): { ok: true; record: NormalizedRecoveryAnimeRecord } | { ok: false; invalid: InvalidRecoveryRecord } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      invalid: {
        index,
        id: `#${index + 1}`,
        title: `Registro #${index + 1}`,
        reason: "Registro inválido: esperado objeto JSON.",
      },
    };
  }

  const item = raw as Record<string, unknown>;
  const titleObj =
    item.title && typeof item.title === "object" && !Array.isArray(item.title)
      ? (item.title as Record<string, unknown>)
      : item.titles && typeof item.titles === "object" && !Array.isArray(item.titles)
        ? (item.titles as Record<string, unknown>)
        : null;
  const plainTitle = typeof item.title === "string" ? cleanNonEmptyString(item.title, 255) : null;

  const titleRomaji =
    cleanNonEmptyString(item.titleRomaji, 255) ??
    cleanNonEmptyString(titleObj?.romaji, 255) ??
    (item.titleEnglish === undefined && item.titleNative === undefined ? plainTitle : null);
  const titleEnglish =
    cleanNonEmptyString(item.titleEnglish, 255) ??
    cleanNonEmptyString(titleObj?.english, 255);
  const titleNative =
    cleanNonEmptyString(item.titleNative, 255) ??
    cleanNonEmptyString(titleObj?.native, 255);
  const title = plainTitle ?? titleRomaji ?? titleEnglish ?? titleNative ?? null;

  const rawIdStr =
    typeof item.id === "number" && Number.isSafeInteger(item.id) && item.id > 0
      ? String(item.id)
      : typeof item.id === "string"
        ? item.id.trim()
        : "";

  const startDateObj =
    item.startDate && typeof item.startDate === "object" && !Array.isArray(item.startDate)
      ? (item.startDate as Record<string, unknown>)
      : null;

  const looksLikeAniListShape = Boolean(
    titleObj ||
      item.coverImage !== undefined ||
      startDateObj ||
      item.idMal !== undefined ||
      item.averageScore !== undefined,
  );

  const explicitAnilistId = parsePositiveIntId(item.anilistId);
  const explicitMalId = parsePositiveIntId(item.malId ?? item.idMal);
  const explicitKitsuId = parsePositiveIntId(item.kitsuId);

  const inferredAnilistId =
    explicitAnilistId ??
    (looksLikeAniListShape && typeof item.id === "number" ? parsePositiveIntId(item.id) : null) ??
    parsePositiveIntId(rawIdStr) ??
    (rawIdStr.startsWith("anilist-") ? parsePositiveIntId(rawIdStr.slice(8)) : null);
  const inferredMalId =
    explicitMalId ??
    (rawIdStr.startsWith("mal-") ? parsePositiveIntId(rawIdStr.slice(4)) : null);
  const inferredKitsuId =
    explicitKitsuId ??
    (rawIdStr.startsWith("kitsu-") ? parsePositiveIntId(rawIdStr.slice(6)) : null);

  const fallbackId =
    rawIdStr ||
    (inferredAnilistId ? String(inferredAnilistId) : "") ||
    (inferredMalId ? `mal-${inferredMalId}` : "") ||
    (inferredKitsuId ? `kitsu-${inferredKitsuId}` : "");

  const idValidation = baseIdentitySchema.safeParse({
    id: fallbackId,
    anilistId: inferredAnilistId,
    malId: inferredMalId,
    kitsuId: inferredKitsuId,
  });

  if (!idValidation.success) {
    return {
      ok: false,
      invalid: {
        index,
        id: fallbackId || `#${index + 1}`,
        title: title || `Registro #${index + 1}`,
        reason: idValidation.error.issues[0]?.message || "Identificador inválido.",
      },
    };
  }

  const trailerObj =
    item.trailer && typeof item.trailer === "object" && !Array.isArray(item.trailer)
      ? (item.trailer as Record<string, unknown>)
      : null;

  const rawYear =
    item.year !== undefined
      ? item.year
      : item.seasonYear !== undefined
        ? item.seasonYear
        : startDateObj?.year;
  const parsedYear =
    typeof rawYear === "number" && Number.isSafeInteger(rawYear) && rawYear >= 1900 && rawYear <= 2100
      ? rawYear
      : null;

  const rawEpCount = item.episodesCount !== undefined ? item.episodesCount : item.episodes;
  const parsedEpCount =
    typeof rawEpCount === "number" && Number.isSafeInteger(rawEpCount) && rawEpCount >= 0
      ? rawEpCount
      : null;

  const rawPop = typeof item.popularity === "number" && Number.isSafeInteger(item.popularity) && item.popularity >= 0
    ? item.popularity
    : null;
  const rawTrend = typeof item.trending === "number" && Number.isSafeInteger(item.trending) && item.trending >= 0
    ? item.trending
    : null;

  const resolvedAliasIds = normalizeStringList(item.resolvedAliasIds, 128);
  const synonyms = Array.from(
    new Set([
      ...normalizeStringList(item.synonyms, 200),
      ...normalizeStringList(item.customSynonyms, 200),
      ...normalizeStringList(item.aliases, 200),
      ...normalizeStringList(item.searchAliases, 200),
    ]),
  );

  const record: NormalizedRecoveryAnimeRecord = {
    id: idValidation.data.id,
    serverCatalogId: cleanNonEmptyString(item.serverCatalogId, 128),
    resolvedAliasIds,
    title,
    titleRomaji,
    titleEnglish,
    titleNative,
    anilistId: idValidation.data.anilistId,
    malId: idValidation.data.malId,
    kitsuId: idValidation.data.kitsuId,
    duplicateOfId: cleanNonEmptyString(item.duplicateOfId ?? item.duplicate_of_id, 128),
    genres: normalizeStringList(item.genres, 64),
    tags: normalizeStringList(item.tags, 64),
    synonyms,
    format: cleanNonEmptyString(item.format, 32),
    status: normalizeStatusString(item.status),
    episodesCount: parsedEpCount,
    season: cleanNonEmptyString(item.season, 32),
    year: parsedYear,
    trailerId:
      cleanNonEmptyString(item.trailerId, 255) ??
      (trailerObj?.site === "youtube" ? cleanNonEmptyString(trailerObj.id, 255) : null),
    countryOfOrigin: normalizeCountryOfOrigin(
      cleanNonEmptyString(item.countryOfOrigin ?? item.country_of_origin, 16),
    ),
    popularity: rawPop,
    trending: rawTrend,
    characters: normalizeCharacters(item.characters),
    staff: normalizeStaff(item.staff, item.director, item.directors),
    studios: normalizeStudios(item.studios),
    companies: normalizeCompanies(
      item.companies,
      item.producers,
      item.licensors,
      item.distributors,
    ),
  };

  return { ok: true, record };
}

function hasExternalIdConflict(
  backup: { anilistId: number | null; malId: number | null; kitsuId: number | null },
  dbRow: { anilistId: number | null; malId: number | null; kitsuId: number | null },
): boolean {
  if (backup.anilistId !== null && dbRow.anilistId !== null && backup.anilistId !== dbRow.anilistId) {
    return true;
  }
  if (backup.malId !== null && dbRow.malId !== null && backup.malId !== dbRow.malId) {
    return true;
  }
  if (backup.kitsuId !== null && dbRow.kitsuId !== null && backup.kitsuId !== dbRow.kitsuId) {
    return true;
  }
  return false;
}

function shouldRecoverStatus(
  currentStatusRaw: string | null | undefined,
  backupStatusRaw: string | null | undefined,
): boolean {
  const backupStatus = normalizeStatusString(backupStatusRaw);
  if (!backupStatus) return false;
  const currentStatus = normalizeStatusString(currentStatusRaw);
  if (!currentStatus) return true;
  if (currentStatus === backupStatus) return false;
  if (currentStatus === "NOT_YET_RELEASED") {
    return (
      backupStatus === "RELEASING" ||
      backupStatus === "FINISHED" ||
      backupStatus === "CANCELLED" ||
      backupStatus === "HIATUS"
    );
  }
  if (currentStatus === "RELEASING") {
    return (
      backupStatus === "FINISHED" ||
      backupStatus === "CANCELLED" ||
      backupStatus === "HIATUS"
    );
  }
  return false;
}

async function resolveRecoveryAnimeTarget(
  sql: Sql,
  record: NormalizedRecoveryAnimeRecord,
): Promise<
  | { status: "matched"; row: CatalogAnimeRecoveryDbRow; matchedBy: string }
  | { status: "ambiguous"; reason: string }
  | { status: "unmatched"; reason: string }
> {
  const isDubbed = inferIsDubbedFromTitles({
    id: record.id,
    title: record.title,
    titleRomaji: record.titleRomaji,
    titleEnglish: record.titleEnglish,
    titleNative: record.titleNative,
    duplicateOfId: record.duplicateOfId,
  });

  // 1. Preferential match via external IDs (AniList / MAL / Kitsu) or canonical alias lookup
  const probeIds = Array.from(
    new Set(
      [record.id, record.serverCatalogId, ...record.resolvedAliasIds].filter(
        (v): v is string => Boolean(v && v.trim()),
      ),
    ),
  );

  // Check if external IDs match different active rows (ambiguity / conflict)
  if (record.anilistId !== null || record.malId !== null || record.kitsuId !== null) {
    const extCandidates = await sql<CatalogAnimeRecoveryDbRow>`
      SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative",
             "anilistId", "malId", "kitsuId", "format", "status", "episodesCount",
             "season", "year", "genres", "trailerId", "country_of_origin",
             "popularity", "trending", "search_blob", "manual_fields", "duplicate_of_id"
      FROM "catalog_anime"
      WHERE "archived_at" IS NULL
        AND (
          (${record.anilistId}::integer IS NOT NULL AND "anilistId" = ${record.anilistId})
          OR (${record.malId}::integer IS NOT NULL AND "malId" = ${record.malId})
          OR (${record.kitsuId}::integer IS NOT NULL AND "kitsuId" = ${record.kitsuId})
        )
    `;

    const compatibleExt = extCandidates.filter((row) => {
      if (isDubbed !== null && rowIsDubbed(row) !== isDubbed) return false;
      return true;
    });

    if (compatibleExt.length > 1) {
      return {
        status: "ambiguous",
        reason: "Múltiplos animes ativos correspondem aos IDs externos (AniList/MAL/Kitsu).",
      };
    }

    if (compatibleExt.length === 1) {
      const candidate = compatibleExt[0];
      if (hasExternalIdConflict(record, candidate)) {
        return {
          status: "ambiguous",
          reason: "Conflito entre AniList ID / MAL ID / Kitsu ID do backup e o registro existente.",
        };
      }
      return { status: "matched", row: candidate, matchedBy: "external_id" };
    }
  }

  // 2. Try canonical lookup with id / serverCatalogId / resolvedAliasIds / reliable title + anime_alias
  const lookupInputs = [
    ...probeIds.map((pid) => ({
      id: pid,
      anilistId: record.anilistId,
      malId: record.malId,
      kitsuId: record.kitsuId,
      title: record.title,
      titleRomaji: record.titleRomaji,
      titleEnglish: record.titleEnglish,
      titleNative: record.titleNative,
      format: record.format,
      year: record.year,
      isDubbed,
      duplicateOfId: record.duplicateOfId,
    })),
    ...record.synonyms.slice(0, 6).map((syn) => ({
      id: record.id,
      anilistId: record.anilistId,
      malId: record.malId,
      kitsuId: record.kitsuId,
      title: syn,
      titleRomaji: record.titleRomaji,
      titleEnglish: record.titleEnglish,
      titleNative: record.titleNative,
      format: record.format,
      year: record.year,
      isDubbed,
      duplicateOfId: record.duplicateOfId,
    })),
  ];

  const matchedCandidateIds = new Set<string>();
  let firstMatchedBy = "id";

  for (const input of lookupInputs) {
    const res = await findCanonicalCatalogAnime(sql, input);
    if (res.ambiguous) {
      return {
        status: "ambiguous",
        reason: "Correspondência ambígua detectada por título ou alias no catálogo.",
      };
    }
    if (res.canonicalId && res.row && !res.row.archived_at) {
      if (matchedCandidateIds.size === 0) {
        firstMatchedBy = res.matchedBy ?? "id";
      }
      matchedCandidateIds.add(res.canonicalId);
      if (matchedCandidateIds.size > 1) {
        return {
          status: "ambiguous",
          reason: "Múltiplos animes distintos encontrados através dos aliases informados.",
        };
      }
    }
  }

  const onlyId = Array.from(matchedCandidateIds)[0];
  if (!onlyId) {
    return {
      status: "unmatched",
      reason: "Nenhum anime ativo correspondente encontrado no catálogo.",
    };
  }

  const rows = await sql<CatalogAnimeRecoveryDbRow>`
    SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative",
           "anilistId", "malId", "kitsuId", "format", "status", "episodesCount",
           "season", "year", "genres", "trailerId", "country_of_origin",
           "popularity", "trending", "search_blob", "manual_fields", "duplicate_of_id"
    FROM "catalog_anime"
    WHERE "id" = ${onlyId}
      AND "archived_at" IS NULL
    LIMIT 1
  `;

  const row = rows[0];
  if (!row) {
    return {
      status: "unmatched",
      reason: "Nenhum anime ativo correspondente encontrado no catálogo.",
    };
  }

  if (hasExternalIdConflict(record, row)) {
    return {
      status: "ambiguous",
      reason: "Conflito de ID externo (AniList/MAL/Kitsu) com o registro correspondente.",
    };
  }

  if (isDubbed !== null && rowIsDubbed(row) !== isDubbed) {
    return {
      status: "ambiguous",
      reason: "Divergência de versão Sub/Dub com o anime encontrado.",
    };
  }

  return { status: "matched", row, matchedBy: firstMatchedBy };
}

export async function buildMetadataRecoveryPlan(
  sql: Sql,
  rawAnimes: unknown[],
): Promise<MetadataRecoveryPlan> {
  const validRecords: NormalizedRecoveryAnimeRecord[] = [];
  const invalidRecords: InvalidRecoveryRecord[] = [];

  for (let i = 0; i < rawAnimes.length; i++) {
    const parsed = parseRecoveryRecord(rawAnimes[i], i);
    if (!parsed.ok) {
      invalidRecords.push(parsed.invalid);
    } else {
      validRecords.push(parsed.record);
    }
  }

  // Preload occupied external IDs so we never assign a conflicting ID
  const occupiedAnilistMap = new Map<number, string>();
  const occupiedMalMap = new Map<number, string>();
  const occupiedKitsuMap = new Map<number, string>();

  const extUsedRows = await sql<{
    id: string;
    anilistId: number | null;
    malId: number | null;
    kitsuId: number | null;
  }>`
    SELECT "id", "anilistId", "malId", "kitsuId"
    FROM "catalog_anime"
    WHERE "anilistId" IS NOT NULL OR "malId" IS NOT NULL OR "kitsuId" IS NOT NULL
  `;
  for (const r of extUsedRows) {
    if (r.anilistId !== null) occupiedAnilistMap.set(r.anilistId, r.id);
    if (r.malId !== null) occupiedMalMap.set(r.malId, r.id);
    if (r.kitsuId !== null) occupiedKitsuMap.set(r.kitsuId, r.id);
  }

  const unmatchedRecords: UnmatchedRecoveryRecord[] = [];
  const ambiguousRecords: AmbiguousRecoveryRecord[] = [];
  const plans: PlannedAnimeRecoveryItem[] = [];
  const recoverableAnimes: MetadataRecoveryPlan["details"]["recoverableAnimes"] = [];

  let matchedCount = 0;
  let alreadyCompleteCount = 0;
  const seenTargetIds = new Set<string>();

  const fieldsSummary = {
    genres: 0,
    tags: 0,
    status: 0,
    characters: 0,
    voiceActors: 0,
    staff: 0,
    studios: 0,
    companies: 0,
    aliases: 0,
    otherMetadata: 0,
  };

  for (const record of validRecords) {
    const displayTitle =
      record.titleRomaji || record.titleEnglish || record.titleNative || record.title || record.id;

    const resolution = await resolveRecoveryAnimeTarget(sql, record);
    if (resolution.status === "ambiguous") {
      ambiguousRecords.push({
        id: record.id,
        title: displayTitle,
        reason: resolution.reason,
      });
      continue;
    }
    if (resolution.status === "unmatched") {
      unmatchedRecords.push({
        id: record.id,
        title: displayTitle,
        anilistId: record.anilistId,
        malId: record.malId,
        kitsuId: record.kitsuId,
        reason: resolution.reason,
      });
      continue;
    }

    const dbRow = resolution.row;
    if (seenTargetIds.has(dbRow.id)) {
      ambiguousRecords.push({
        id: record.id,
        title: displayTitle,
        reason: `Registro duplicado no arquivo para o mesmo anime (${dbRow.id}). Ignorado para segurança.`,
      });
      continue;
    }
    seenTargetIds.add(dbRow.id);
    matchedCount++;

    const manualFields = new Set(
      Array.isArray(dbRow.manual_fields)
        ? dbRow.manual_fields.map((f) => String(f).trim())
        : [],
    );

    const related = await resolveAnimeRelatedEntitiesFromDb(sql, dbRow.id, {
      includeArchived: false,
      isDubbed: rowIsDubbed(dbRow),
    }).catch(() => null);

    const fieldsToRestore: string[] = [];

    // 1. Scalar & array metadata (preserving populated & manual fields; NEVER touching cover/banner/synopsis/titles/score)
    const dbGenres = Array.isArray(dbRow.genres)
      ? dbRow.genres.map((g) => g.trim()).filter(Boolean)
      : [];
    const genresToSet =
      dbGenres.length === 0 && !manualFields.has("genres") && record.genres.length > 0
        ? record.genres
        : null;
    if (genresToSet) {
      fieldsToRestore.push("Gêneros");
      fieldsSummary.genres++;
    }

    const currentSearchBlob = (dbRow.search_blob || "").toLowerCase();
    const missingTags = record.tags.filter((tag) => {
      const tNorm = tag.trim().toLowerCase();
      return tNorm && !currentSearchBlob.includes(tNorm);
    });
    const extraSearchTokens = [
      ...missingTags,
      ...(genresToSet ?? []).filter((g) => !currentSearchBlob.includes(g.toLowerCase())),
    ];
    const searchBlobAddition =
      extraSearchTokens.length > 0
        ? Array.from(new Set(extraSearchTokens.map((t) => t.trim().toLowerCase()))).join(" ")
        : null;
    if (missingTags.length > 0) {
      fieldsToRestore.push("Tags");
      fieldsSummary.tags++;
    }

    const statusToSet =
      !manualFields.has("status") && shouldRecoverStatus(dbRow.status, record.status)
        ? record.status!
        : null;
    if (statusToSet) {
      fieldsToRestore.push("Status");
      fieldsSummary.status++;
    }

    const formatToSet =
      !manualFields.has("format") && !dbRow.format?.trim() && record.format
        ? record.format
        : null;
    const episodesCountToSet =
      !manualFields.has("episodesCount") &&
      (dbRow.episodesCount === null || dbRow.episodesCount === undefined) &&
      record.episodesCount !== null
        ? record.episodesCount
        : null;
    const seasonToSet =
      !manualFields.has("season") && !dbRow.season?.trim() && record.season
        ? record.season
        : null;
    const yearToSet =
      !manualFields.has("year") &&
      (dbRow.year === null || dbRow.year === undefined) &&
      record.year !== null
        ? record.year
        : null;
    const trailerIdToSet =
      !manualFields.has("trailerId") && !dbRow.trailerId?.trim() && record.trailerId
        ? record.trailerId
        : null;
    const countryToSet =
      !manualFields.has("country_of_origin") &&
      !dbRow.country_of_origin?.trim() &&
      record.countryOfOrigin
        ? record.countryOfOrigin
        : null;
    const popularityToSet =
      (dbRow.popularity === null || dbRow.popularity === undefined) && record.popularity !== null
        ? record.popularity
        : null;
    const trendingToSet =
      (dbRow.trending === null || dbRow.trending === undefined) && record.trending !== null
        ? record.trending
        : null;

    const anilistIdToSet =
      dbRow.anilistId === null &&
      record.anilistId !== null &&
      (!occupiedAnilistMap.has(record.anilistId) || occupiedAnilistMap.get(record.anilistId) === dbRow.id)
        ? record.anilistId
        : null;
    if (anilistIdToSet !== null) occupiedAnilistMap.set(anilistIdToSet, dbRow.id);

    const malIdToSet =
      dbRow.malId === null &&
      record.malId !== null &&
      (!occupiedMalMap.has(record.malId) || occupiedMalMap.get(record.malId) === dbRow.id)
        ? record.malId
        : null;
    if (malIdToSet !== null) occupiedMalMap.set(malIdToSet, dbRow.id);

    const kitsuIdToSet =
      dbRow.kitsuId === null &&
      record.kitsuId !== null &&
      (!occupiedKitsuMap.has(record.kitsuId) || occupiedKitsuMap.get(record.kitsuId) === dbRow.id)
        ? record.kitsuId
        : null;
    if (kitsuIdToSet !== null) occupiedKitsuMap.set(kitsuIdToSet, dbRow.id);

    const hasOtherMeta =
      formatToSet !== null ||
      episodesCountToSet !== null ||
      seasonToSet !== null ||
      yearToSet !== null ||
      trailerIdToSet !== null ||
      countryToSet !== null ||
      popularityToSet !== null ||
      trendingToSet !== null ||
      anilistIdToSet !== null ||
      malIdToSet !== null ||
      kitsuIdToSet !== null;

    if (hasOtherMeta) {
      const metaLabels: string[] = [];
      if (formatToSet) metaLabels.push("Formato");
      if (episodesCountToSet !== null) metaLabels.push("Total de Episódios");
      if (seasonToSet || yearToSet !== null) metaLabels.push("Temporada/Ano");
      if (trailerIdToSet) metaLabels.push("Trailer");
      if (countryToSet) metaLabels.push("País");
      if (anilistIdToSet !== null || malIdToSet !== null || kitsuIdToSet !== null) {
        metaLabels.push("IDs Externos");
      }
      if (popularityToSet !== null || trendingToSet !== null) {
        metaLabels.push("Popularidade/Tendência");
      }
      fieldsToRestore.push(...metaLabels);
      fieldsSummary.otherMetadata++;
    }

    // 2. Characters & Voice Actors
    const existingChars = related?.characters ?? [];
    const existingCharById = new Map(existingChars.map((c) => [c.characterId, c]));
    const existingCharByName = new Map(
      existingChars.map((c) => [normalizeIdentityTitle(c.name) || c.name.toLowerCase(), c]),
    );
    const existingVaKeys = new Set<string>();
    for (const c of existingChars) {
      for (const va of c.voiceActors) {
        const langNorm = va.language.trim().toLowerCase() || "japanese";
        existingVaKeys.add(`${c.characterId}::id::${va.personId}::${langNorm}`);
        existingVaKeys.add(
          `${c.characterId}::name::${normalizeIdentityTitle(va.name) || va.name.toLowerCase()}::${langNorm}`,
        );
      }
    }

    const missingCharacters: NormalizedRecoveryCharacter[] = [];
    const missingVoiceActors: PlannedAnimeRecoveryItem["missingVoiceActors"] = [];
    const queuedVaKeys = new Set<string>();

    for (const ch of record.characters) {
      const chNameNorm = normalizeIdentityTitle(ch.name) || ch.name.toLowerCase();
      const matchedDbChar =
        (ch.externalId ? existingCharById.get(ch.externalId) : undefined) ??
        existingCharByName.get(chNameNorm);

      const targetCharId =
        matchedDbChar?.characterId ??
        ch.externalId ??
        deterministicEntityId("char", ch.name);

      if (!matchedDbChar) {
        missingCharacters.push({
          ...ch,
          externalId: targetCharId,
        });
      }

      for (const va of ch.voiceActors) {
        const langNorm = va.language.trim().toLowerCase() || "japanese";
        const vaNameNorm = normalizeIdentityTitle(va.name) || va.name.toLowerCase();
        const targetPersonId = va.externalId ?? deterministicEntityId("person", va.name);
        const byIdKey = `${targetCharId}::id::${targetPersonId}::${langNorm}`;
        const byNameKey = `${targetCharId}::name::${vaNameNorm}::${langNorm}`;

        if (
          existingVaKeys.has(byIdKey) ||
          existingVaKeys.has(byNameKey) ||
          queuedVaKeys.has(byIdKey) ||
          queuedVaKeys.has(byNameKey)
        ) {
          continue;
        }
        queuedVaKeys.add(byIdKey);
        queuedVaKeys.add(byNameKey);

        missingVoiceActors.push({
          targetCharacterId: targetCharId,
          characterName: matchedDbChar?.name ?? ch.name,
          characterRole: matchedDbChar?.role ?? ch.role,
          characterNativeName: ch.nativeName,
          characterImageUrl: ch.imageUrl,
          characterDescription: ch.description,
          va: {
            ...va,
            externalId: targetPersonId,
          },
        });
      }
    }

    if (missingCharacters.length > 0) {
      fieldsToRestore.push(`Personagens (+${missingCharacters.length})`);
      fieldsSummary.characters += missingCharacters.length;
    }
    if (missingVoiceActors.length > 0) {
      fieldsToRestore.push(`Elenco/Dubladores (+${missingVoiceActors.length})`);
      fieldsSummary.voiceActors += missingVoiceActors.length;
    }

    // 3. Staff & Direction
    const existingStaff = related?.staff ?? [];
    const existingStaffKeys = new Set<string>();
    for (const sf of existingStaff) {
      const roleNorm = sf.role.trim().toLowerCase();
      const nameNorm = normalizeIdentityTitle(sf.name) || sf.name.toLowerCase();
      existingStaffKeys.add(`id::${sf.personId}::${roleNorm}`);
      existingStaffKeys.add(`name::${nameNorm}::${roleNorm}`);
    }

    const missingStaff: NormalizedRecoveryStaff[] = [];
    for (const sf of record.staff) {
      const roleNorm = sf.role.trim().toLowerCase();
      const nameNorm = normalizeIdentityTitle(sf.name) || sf.name.toLowerCase();
      const targetPersonId = sf.externalId ?? deterministicEntityId("person", sf.name);
      if (
        existingStaffKeys.has(`id::${targetPersonId}::${roleNorm}`) ||
        existingStaffKeys.has(`name::${nameNorm}::${roleNorm}`)
      ) {
        continue;
      }
      existingStaffKeys.add(`id::${targetPersonId}::${roleNorm}`);
      existingStaffKeys.add(`name::${nameNorm}::${roleNorm}`);
      missingStaff.push({
        ...sf,
        externalId: targetPersonId,
      });
    }

    if (missingStaff.length > 0) {
      const hasDirector = missingStaff.some((s) => s.role.toLowerCase().includes("director"));
      fieldsToRestore.push(
        hasDirector
          ? `Direção & Equipe Técnica (+${missingStaff.length})`
          : `Equipe Técnica (+${missingStaff.length})`,
      );
      fieldsSummary.staff += missingStaff.length;
    }

    // 4. Studios
    const existingStudioNames = new Set(
      (related?.studios ?? []).map((s) => s.name.trim().toLowerCase()),
    );
    const missingStudios: NormalizedRecoveryStudio[] = [];
    for (const st of record.studios) {
      const key = st.name.trim().toLowerCase();
      if (!key || existingStudioNames.has(key)) continue;
      existingStudioNames.add(key);
      missingStudios.push({
        ...st,
        externalId: st.externalId ?? deterministicEntityId("studio", st.name),
      });
    }
    if (missingStudios.length > 0) {
      fieldsToRestore.push(`Estúdios (+${missingStudios.length})`);
      fieldsSummary.studios += missingStudios.length;
    }

    // 5. Companies
    const existingCompanyKeys = new Set(
      (related?.companies ?? []).map((c) => `${c.name.trim().toLowerCase()}::${c.role}`),
    );
    const missingCompanies: NormalizedRecoveryCompany[] = [];
    for (const co of record.companies) {
      const key = `${co.name.trim().toLowerCase()}::${co.role}`;
      if (existingCompanyKeys.has(key)) continue;
      existingCompanyKeys.add(key);
      missingCompanies.push({
        ...co,
        externalId: co.externalId ?? deterministicEntityId("company", co.name),
      });
    }
    if (missingCompanies.length > 0) {
      fieldsToRestore.push(`Produtoras/Licenciadoras (+${missingCompanies.length})`);
      fieldsSummary.companies += missingCompanies.length;
    }

    // 6. Aliases / Synonyms
    const existingAliasNorms = new Set(
      (related?.searchAliases ?? []).map((a) => a.aliasNorm.toLowerCase()),
    );
    const missingAliases: Array<{ alias: string; aliasNorm: string }> = [];
    for (const syn of record.synonyms) {
      const aliasNorm = normalizeIdentityTitle(syn);
      if (!aliasNorm || existingAliasNorms.has(aliasNorm)) continue;
      existingAliasNorms.add(aliasNorm);
      missingAliases.push({ alias: syn, aliasNorm });
    }
    if (missingAliases.length > 0) {
      fieldsToRestore.push(`Sinônimos/Aliases (+${missingAliases.length})`);
      fieldsSummary.aliases += missingAliases.length;
    }

    if (fieldsToRestore.length === 0) {
      alreadyCompleteCount++;
      continue;
    }

    const targetTitle =
      dbRow.title?.trim() ||
      dbRow.titleRomaji?.trim() ||
      dbRow.titleEnglish?.trim() ||
      displayTitle;

    plans.push({
      animeId: dbRow.id,
      backupId: record.id,
      title: targetTitle,
      matchedBy: resolution.matchedBy,
      fieldsToRestore,
      scalarPatch: {
        genres: genresToSet,
        status: statusToSet,
        statusFrom: dbRow.status ?? null,
        format: formatToSet,
        episodesCount: episodesCountToSet,
        season: seasonToSet,
        year: yearToSet,
        trailerId: trailerIdToSet,
        countryOfOrigin: countryToSet,
        popularity: popularityToSet,
        trending: trendingToSet,
        anilistId: anilistIdToSet,
        malId: malIdToSet,
        kitsuId: kitsuIdToSet,
        searchBlobAddition,
        tagsRestored: missingTags,
      },
      missingCharacters,
      missingVoiceActors,
      missingStaff,
      missingStudios,
      missingCompanies,
      missingAliases,
    });

    recoverableAnimes.push({
      id: dbRow.id,
      backupId: record.id,
      title: targetTitle,
      matchedBy: resolution.matchedBy,
      fieldsToRestore,
      statusTransition: statusToSet ? { from: dbRow.status ?? null, to: statusToSet } : null,
      counts: {
        genres: genresToSet?.length ?? 0,
        tags: missingTags.length,
        characters: missingCharacters.length,
        voiceActors: missingVoiceActors.length,
        staff: missingStaff.length,
        studios: missingStudios.length,
        companies: missingCompanies.length,
        aliases: missingAliases.length,
      },
    });
  }

  return {
    counts: {
      totalRecords: rawAnimes.length,
      validCount: validRecords.length,
      invalidCount: invalidRecords.length,
      matchedCount,
      toRecoverCount: plans.length,
      alreadyCompleteCount,
      unmatchedCount: unmatchedRecords.length,
      ambiguousCount: ambiguousRecords.length,
      fieldsSummary,
    },
    details: {
      recoverableAnimes,
      unmatchedRecords,
      ambiguousRecords,
      invalidRecords,
    },
    plans,
  };
}

async function upsertCatalogCharacter(
  tx: Sql,
  char: {
    id: string;
    name: string;
    nativeName: string | null;
    imageUrl: string | null;
    description: string | null;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO "catalog_character" ("id", "name", "nativeName", "imageUrl", "description", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("id") DO UPDATE
     SET
       "name" = COALESCE(NULLIF("catalog_character"."name", ''), EXCLUDED."name"),
       "nativeName" = COALESCE(NULLIF("catalog_character"."nativeName", ''), EXCLUDED."nativeName"),
       "imageUrl" = COALESCE(NULLIF("catalog_character"."imageUrl", ''), EXCLUDED."imageUrl"),
       "description" = COALESCE(NULLIF("catalog_character"."description", ''), EXCLUDED."description"),
       "updatedAt" = CURRENT_TIMESTAMP;`,
    [char.id, char.name, char.nativeName, char.imageUrl, char.description],
  );
}

async function upsertCatalogPerson(
  tx: Sql,
  person: {
    id: string;
    name: string;
    nativeName: string | null;
    imageUrl: string | null;
    biography: string | null;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO "catalog_person" ("id", "name", "nativeName", "imageUrl", "biography", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("id") DO UPDATE
     SET
       "name" = COALESCE(NULLIF("catalog_person"."name", ''), EXCLUDED."name"),
       "nativeName" = COALESCE(NULLIF("catalog_person"."nativeName", ''), EXCLUDED."nativeName"),
       "imageUrl" = COALESCE(NULLIF("catalog_person"."imageUrl", ''), EXCLUDED."imageUrl"),
       "biography" = COALESCE(NULLIF("catalog_person"."biography", ''), EXCLUDED."biography"),
       "updatedAt" = CURRENT_TIMESTAMP;`,
    [person.id, person.name, person.nativeName, person.imageUrl, person.biography],
  );
}

async function upsertCatalogStudio(
  tx: Sql,
  studio: NormalizedRecoveryStudio,
): Promise<string> {
  const existingByName = await tx.query<{ id: string }>(
    `SELECT "id" FROM "catalog_studio" WHERE LOWER(TRIM("name")) = LOWER(TRIM($1)) LIMIT 1;`,
    [studio.name],
  );
  if (existingByName[0]) {
    return existingByName[0].id;
  }

  const candidateId = studio.externalId ?? deterministicEntityId("studio", studio.name);
  await tx.query(
    `INSERT INTO "catalog_studio" ("id", "name", "logoUrl", "establishedYear", "description", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT DO NOTHING;`,
    [candidateId, studio.name, studio.logoUrl, studio.establishedYear, studio.description],
  );

  const afterRows = await tx.query<{ id: string }>(
    `SELECT "id" FROM "catalog_studio" WHERE "id" = $1 OR LOWER(TRIM("name")) = LOWER(TRIM($2)) LIMIT 1;`,
    [candidateId, studio.name],
  );
  return afterRows[0]?.id ?? candidateId;
}

async function upsertCatalogCompany(
  tx: Sql,
  company: NormalizedRecoveryCompany,
): Promise<string> {
  const existingByName = await tx.query<{ id: string }>(
    `SELECT "id" FROM "catalog_company" WHERE LOWER(TRIM("name")) = LOWER(TRIM($1)) LIMIT 1;`,
    [company.name],
  );
  if (existingByName[0]) {
    return existingByName[0].id;
  }

  const candidateId = company.externalId ?? deterministicEntityId("company", company.name);
  await tx.query(
    `INSERT INTO "catalog_company" ("id", "name", "logoUrl", "website", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT DO NOTHING;`,
    [candidateId, company.name, company.logoUrl, company.website],
  );

  const afterRows = await tx.query<{ id: string }>(
    `SELECT "id" FROM "catalog_company" WHERE "id" = $1 OR LOWER(TRIM("name")) = LOWER(TRIM($2)) LIMIT 1;`,
    [candidateId, company.name],
  );
  return afterRows[0]?.id ?? candidateId;
}

export async function executeMetadataRecovery(
  _sql: Sql,
  rawAnimes: unknown[],
  options?: {
    withTransactionOverride?: typeof withTransaction;
  },
): Promise<MetadataRecoveryExecutionResult> {
  const runTransaction = options?.withTransactionOverride ?? withTransaction;

  const fieldsRestored = {
    genres: 0,
    tags: 0,
    status: 0,
    characters: 0,
    voiceActors: 0,
    staff: 0,
    studios: 0,
    companies: 0,
    aliases: 0,
    otherMetadata: 0,
  };
  const affectedAnimeIds = new Set<string>();

  const txSummary = await runTransaction(async (tx) => {
    const planResult = await buildMetadataRecoveryPlan(tx, rawAnimes);

    for (const item of planResult.plans) {
        const sp = item.scalarPatch;
        const hasScalarUpdate =
          sp.genres !== null ||
          sp.status !== null ||
          sp.format !== null ||
          sp.episodesCount !== null ||
          sp.season !== null ||
          sp.year !== null ||
          sp.trailerId !== null ||
          sp.countryOfOrigin !== null ||
          sp.popularity !== null ||
          sp.trending !== null ||
          sp.anilistId !== null ||
          sp.malId !== null ||
          sp.kitsuId !== null ||
          sp.searchBlobAddition !== null;

        if (hasScalarUpdate) {
          await tx.query(
            `UPDATE "catalog_anime"
             SET
               "genres" = CASE
                 WHEN $1::text[] IS NOT NULL AND cardinality(COALESCE("genres", '{}'::text[])) = 0
                 THEN $1::text[]
                 ELSE "genres"
               END,
               "status" = CASE
                 WHEN $2::text IS NOT NULL THEN $2::text
                 ELSE "status"
               END,
               "format" = COALESCE(NULLIF("format", ''), $3::text),
               "episodesCount" = COALESCE("episodesCount", $4::integer),
               "season" = COALESCE(NULLIF("season", ''), $5::text),
               "year" = COALESCE("year", $6::integer),
               "trailerId" = COALESCE(NULLIF("trailerId", ''), $7::text),
               "country_of_origin" = COALESCE(NULLIF("country_of_origin", ''), $8::text),
               "popularity" = COALESCE("popularity", $9::integer),
               "trending" = COALESCE("trending", $10::integer),
               "anilistId" = COALESCE("anilistId", $11::integer),
               "malId" = COALESCE("malId", $12::integer),
               "kitsuId" = COALESCE("kitsuId", $13::integer),
               "search_blob" = CASE
                 WHEN $14::text IS NOT NULL AND $14::text <> '' THEN
                   TRIM(COALESCE("search_blob", '') || ' ' || $14::text)
                 ELSE "search_blob"
               END,
               "updatedAt" = CURRENT_TIMESTAMP
             WHERE "id" = $15;`,
            [
              sp.genres,
              sp.status,
              sp.format,
              sp.episodesCount,
              sp.season,
              sp.year,
              sp.trailerId,
              sp.countryOfOrigin,
              sp.popularity,
              sp.trending,
              sp.anilistId,
              sp.malId,
              sp.kitsuId,
              sp.searchBlobAddition,
              item.animeId,
            ],
          );

          if (sp.genres !== null) fieldsRestored.genres++;
          if (sp.tagsRestored.length > 0) fieldsRestored.tags++;
          if (sp.status !== null) fieldsRestored.status++;
          if (
            sp.format !== null ||
            sp.episodesCount !== null ||
            sp.season !== null ||
            sp.year !== null ||
            sp.trailerId !== null ||
            sp.countryOfOrigin !== null ||
            sp.popularity !== null ||
            sp.trending !== null ||
            sp.anilistId !== null ||
            sp.malId !== null ||
            sp.kitsuId !== null
          ) {
            fieldsRestored.otherMetadata++;
          }
        }

        // Characters (must be inserted BEFORE character_voice_actor due to FK)
        for (const ch of item.missingCharacters) {
          const charId = ch.externalId ?? deterministicEntityId("char", ch.name);
          await upsertCatalogCharacter(tx, {
            id: charId,
            name: ch.name,
            nativeName: ch.nativeName,
            imageUrl: ch.imageUrl,
            description: ch.description,
          });
          await tx.query(
            `INSERT INTO "anime_character" ("animeId", "characterId", "role", "createdAt")
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT ("animeId", "characterId") DO NOTHING;`,
            [item.animeId, charId, ch.role],
          );
          fieldsRestored.characters++;
        }

        // Voice actors
        for (const vaEntry of item.missingVoiceActors) {
          // Ensure character & anime_character exist in case backup supplied VA for a character not yet linked
          await upsertCatalogCharacter(tx, {
            id: vaEntry.targetCharacterId,
            name: vaEntry.characterName,
            nativeName: vaEntry.characterNativeName,
            imageUrl: vaEntry.characterImageUrl,
            description: vaEntry.characterDescription,
          });
          await tx.query(
            `INSERT INTO "anime_character" ("animeId", "characterId", "role", "createdAt")
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT ("animeId", "characterId") DO NOTHING;`,
            [item.animeId, vaEntry.targetCharacterId, vaEntry.characterRole],
          );

          const personId =
            vaEntry.va.externalId ?? deterministicEntityId("person", vaEntry.va.name);
          await upsertCatalogPerson(tx, {
            id: personId,
            name: vaEntry.va.name,
            nativeName: vaEntry.va.nativeName,
            imageUrl: vaEntry.va.imageUrl,
            biography: vaEntry.va.biography,
          });
          await tx.query(
            `INSERT INTO "character_voice_actor" ("animeId", "characterId", "personId", "language", "createdAt")
             VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
             ON CONFLICT ("animeId", "characterId", "personId", "language") DO NOTHING;`,
            [item.animeId, vaEntry.targetCharacterId, personId, vaEntry.va.language],
          );
          fieldsRestored.voiceActors++;
        }

        // Staff & direction
        for (const sf of item.missingStaff) {
          const personId = sf.externalId ?? deterministicEntityId("person", sf.name);
          await upsertCatalogPerson(tx, {
            id: personId,
            name: sf.name,
            nativeName: sf.nativeName,
            imageUrl: sf.imageUrl,
            biography: sf.biography,
          });
          await tx.query(
            `INSERT INTO "anime_staff" ("animeId", "personId", "role", "createdAt")
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT ("animeId", "personId", "role") DO NOTHING;`,
            [item.animeId, personId, sf.role],
          );
          fieldsRestored.staff++;
        }

        // Studios
        for (const st of item.missingStudios) {
          const studioId = await upsertCatalogStudio(tx, st);
          await tx.query(
            `INSERT INTO "anime_studio" ("animeId", "studioId", "isMain", "createdAt")
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT ("animeId", "studioId") DO NOTHING;`,
            [item.animeId, studioId, st.isMain],
          );
          fieldsRestored.studios++;
        }

        // Companies
        for (const co of item.missingCompanies) {
          const companyId = await upsertCatalogCompany(tx, co);
          await tx.query(
            `INSERT INTO "anime_company" ("animeId", "companyId", "role", "createdAt")
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
             ON CONFLICT ("animeId", "companyId", "role") DO NOTHING;`,
            [item.animeId, companyId, co.role],
          );
          fieldsRestored.companies++;
        }

        // Aliases
        for (const al of item.missingAliases) {
          await tx.query(
            `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
             VALUES ($1, $2, $3)
             ON CONFLICT ("anime_id", "alias_norm") DO NOTHING;`,
            [item.animeId, al.alias, al.aliasNorm],
          );
          fieldsRestored.aliases++;
        }

        // Touch updatedAt on catalog_anime when only relational entities were added so Turso/caches detect update
        if (!hasScalarUpdate) {
          await tx.query(
            `UPDATE "catalog_anime" SET "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1;`,
            [item.animeId],
          );
        }

        affectedAnimeIds.add(item.animeId);
      }

    return {
      animesRecovered: planResult.plans.length,
      alreadyComplete: planResult.counts.alreadyCompleteCount,
      unmatched: planResult.counts.unmatchedCount,
      ambiguous: planResult.counts.ambiguousCount,
      invalid: planResult.counts.invalidCount,
    };
  });

  return {
    ...txSummary,
    affectedAnimeIds: Array.from(affectedAnimeIds),
    fieldsRestored,
  };
}

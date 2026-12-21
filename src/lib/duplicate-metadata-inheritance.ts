import type { Anime, AnimeCharacter, FuzzyDate } from "@/lib/types";

export const MAX_DUPLICATE_INHERITANCE_DEPTH = 4;

type VoiceActorEntry = AnimeCharacter["voiceActors"][number];

const DUBBED_TITLE_SUFFIX_RE =
  /\s*(?:\((?:dublado|dublada|dub)\)|[-–—]\s*(?:dublado|dublada|dub)|(?:dublado|dublada|dub))\s*$/i;

/**
 * Remove o sufixo "Dublado" / "Dublada" / "Dub" do final de um título
 * exclusivamente para buscas externas de enriquecimento em memória.
 */
export function stripDubbedTitleSuffix(title?: string | null): string {
  if (typeof title !== "string") return "";
  let cleaned = title.trim();
  if (!cleaned) return "";
  for (let i = 0; i < 3; i++) {
    const next = cleaned.replace(DUBBED_TITLE_SUFFIX_RE, "").trim();
    if (!next || next === cleaned) break;
    cleaned = next;
  }
  return cleaned;
}

export function categorizeVoiceLanguage(
  language?: string | null,
): "pt" | "ja" | "en" | "other" {
  const low = (language ?? "").trim().toLowerCase();
  if (
    low.includes("portugu") ||
    low.includes("brazil") ||
    low.includes("brasil") ||
    low === "pt" ||
    low === "pt-br" ||
    low === "pt_br"
  ) {
    return "pt";
  }
  if (low === "" || low.includes("japan") || low.includes("japon") || low === "ja") {
    return "ja";
  }
  if (low.includes("english") || low.includes("ingl") || low === "en") {
    return "en";
  }
  return "other";
}

function normalizeEntityName(name?: string | null): string {
  return (name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function cloneVoiceActors(vas?: AnimeCharacter["voiceActors"]): AnimeCharacter["voiceActors"] {
  if (!Array.isArray(vas)) return [];
  return vas.map((va) => ({
    ...(va.id !== undefined ? { id: va.id } : {}),
    name: {
      full: va.name?.full ?? "",
      ...(va.name?.native ? { native: va.name.native } : {}),
    },
    ...(va.image ? { image: va.image } : {}),
    language: va.language ?? null,
  }));
}

function cloneCharacter(char: AnimeCharacter): AnimeCharacter {
  return {
    id: char.id,
    role: char.role,
    name: {
      full: char.name?.full ?? "",
      ...(char.name?.native ? { native: char.name.native } : {}),
    },
    ...(char.image ? { image: char.image } : {}),
    ...(char.voiceActor
      ? {
          voiceActor: {
            id: char.voiceActor.id,
            name: {
              full: char.voiceActor.name?.full ?? "",
              ...(char.voiceActor.name?.native
                ? { native: char.voiceActor.name.native }
                : {}),
            },
            ...(char.voiceActor.image ? { image: char.voiceActor.image } : {}),
            language: char.voiceActor.language ?? null,
          },
        }
      : {}),
    voiceActors: cloneVoiceActors(char.voiceActors),
  };
}

function mergeVoiceActorsPreservingOwn(
  ownVas: AnimeCharacter["voiceActors"] | undefined,
  inheritedVas: AnimeCharacter["voiceActors"] | undefined,
): AnimeCharacter["voiceActors"] {
  const own = cloneVoiceActors(ownVas);
  const inherited = cloneVoiceActors(inheritedVas);
  if (own.length === 0) return inherited;
  if (inherited.length === 0) return own;

  const seenKeys = new Set<string>();
  const result: VoiceActorEntry[] = [];

  const vaKey = (va: VoiceActorEntry): string => {
    const langCat = categorizeVoiceLanguage(va.language);
    const normName = normalizeEntityName(va.name?.full || va.name?.native);
    return `${normName || String(va.id ?? "")}::${langCat}`;
  };

  for (const va of own) {
    const key = vaKey(va);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      result.push(va);
    }
  }

  for (const va of inherited) {
    const key = vaKey(va);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      result.push(va);
    }
  }

  return result;
}

/**
 * Mescla personagens em modo estritamente somente leitura:
 * - Preserva todos os personagens e dubladores próprios da versão Dublada (incluindo PT-BR).
 * - Completa apenas dubladores ausentes (ex.: japoneses) e personagens faltantes da obra original.
 */
export function mergeCharacterListsPreservingOwn(
  ownChars?: AnimeCharacter[],
  inheritedChars?: AnimeCharacter[],
): AnimeCharacter[] | undefined {
  const own = Array.isArray(ownChars) ? ownChars : [];
  const inherited = Array.isArray(inheritedChars) ? inheritedChars : [];

  if (own.length === 0) {
    return inherited.length > 0 ? inherited.map(cloneCharacter) : ownChars;
  }
  if (inherited.length === 0) {
    return own.map(cloneCharacter);
  }

  const inheritedByName = new Map<string, AnimeCharacter>();
  const inheritedById = new Map<number, AnimeCharacter>();
  for (const ch of inherited) {
    const norm = normalizeEntityName(ch.name?.full || ch.name?.native);
    if (norm && !inheritedByName.has(norm)) {
      inheritedByName.set(norm, ch);
    }
    if (typeof ch.id === "number" && ch.id > 0 && !inheritedById.has(ch.id)) {
      inheritedById.set(ch.id, ch);
    }
  }

  const usedInheritedKeys = new Set<string>();
  const merged: AnimeCharacter[] = [];

  for (const ownChar of own) {
    const norm = normalizeEntityName(ownChar.name?.full || ownChar.name?.native);
    const matched =
      (norm ? inheritedByName.get(norm) : undefined) ??
      (ownChar.id > 0 ? inheritedById.get(ownChar.id) : undefined);

    if (matched) {
      const mNorm = normalizeEntityName(matched.name?.full || matched.name?.native);
      if (mNorm) usedInheritedKeys.add(mNorm);
      if (matched.id > 0) usedInheritedKeys.add(`id:${matched.id}`);
    }

    const cloned = cloneCharacter(ownChar);
    if (matched) {
      if (!cloned.image && matched.image) {
        cloned.image = matched.image;
      }
      if (!cloned.name.native && matched.name?.native) {
        cloned.name.native = matched.name.native;
      }
      if (!cloned.role && matched.role) {
        cloned.role = matched.role;
      }
      cloned.voiceActors = mergeVoiceActorsPreservingOwn(
        cloned.voiceActors,
        matched.voiceActors,
      );
    }
    merged.push(cloned);
  }

  for (const inh of inherited) {
    const norm = normalizeEntityName(inh.name?.full || inh.name?.native);
    if ((norm && usedInheritedKeys.has(norm)) || (inh.id > 0 && usedInheritedKeys.has(`id:${inh.id}`))) {
      continue;
    }
    merged.push(cloneCharacter(inh));
  }

  return merged;
}

function hasFuzzyDateValue(date?: FuzzyDate | null): boolean {
  if (!date || typeof date !== "object") return false;
  return Boolean(
    (typeof date.year === "number" && date.year > 0) ||
      (typeof date.month === "number" && date.month > 0) ||
      (typeof date.day === "number" && date.day > 0),
  );
}

function hasMeaningfulSeasonNav(
  nav?: Anime["seasonNavigation"],
): boolean {
  if (!nav) return false;
  return Boolean(
    (Array.isArray(nav.items) && nav.items.length > 1) ||
      nav.previous ||
      nav.next,
  );
}

function extractSourceExternalIds(
  source: Partial<Anime>,
): Anime["sourceExternalIds"] | undefined {
  const anilistId =
    typeof source.anilistId === "number" && source.anilistId > 0
      ? source.anilistId
      : source.sourceExternalIds?.anilistId;
  const malId =
    typeof source.malId === "number" && source.malId > 0
      ? source.malId
      : source.sourceExternalIds?.malId;
  const kitsuId =
    typeof source.kitsuId === "number" && source.kitsuId > 0
      ? source.kitsuId
      : source.sourceExternalIds?.kitsuId;

  if (!anilistId && !malId && !kitsuId) return undefined;
  return {
    ...(anilistId ? { anilistId } : {}),
    ...(malId ? { malId } : {}),
    ...(kitsuId ? { kitsuId } : {}),
  };
}

/**
 * Mescla metadados herdados da obra original em `target` em modo estritamente somente leitura:
 * - Campos próprios preenchidos em `target` sempre prevalecem.
 * - `id`, `serverCatalogId`, `duplicateOfId`, `anilistId`, `malId`, `kitsuId`, `seasons`,
 *   `streamingEpisodes`, `hasEpisode`, `isDubbed`, `hidden` e `showInRecent` do `target` nunca
 *   são sobrescritos ou mesclados com os da obra original.
 */
export function mergeInheritedAnimeMetadata(
  target: Anime,
  source: Partial<Anime> | null | undefined,
): Anime {
  if (!source) return target;

  const targetCover = target.cover?.trim() || "";
  const sourceCover = source.cover?.trim() || "";
  const targetBanner = target.banner?.trim() || "";
  const sourceBanner = source.banner?.trim() || "";

  const resolvedBanner = targetBanner || sourceBanner;
  const resolvedMobileBanner = target.resolvedMobileBanner?.url
    ? target.resolvedMobileBanner
    : !targetBanner && source.resolvedMobileBanner?.url
      ? { ...source.resolvedMobileBanner }
      : target.resolvedMobileBanner;

  const targetRomaji = target.titles?.romaji?.trim() || "";
  const targetEnglish = target.titles?.english?.trim() || "";
  const targetNative = target.titles?.native?.trim() || "";

  const incomingSourceExt = extractSourceExternalIds(source);
  const mergedSourceExternalIds =
    target.sourceExternalIds || incomingSourceExt
      ? {
          ...(incomingSourceExt ?? {}),
          ...(target.sourceExternalIds ?? {}),
        }
      : undefined;

  const hasOwnGenres = Array.isArray(target.genres) && target.genres.length > 0;
  const hasOwnStudios = Array.isArray(target.studios) && target.studios.length > 0;
  const hasOwnStaff = Array.isArray(target.staff) && target.staff.length > 0;
  const hasOwnProducers = Array.isArray(target.producers) && target.producers.length > 0;
  const hasOwnLicensors = Array.isArray(target.licensors) && target.licensors.length > 0;
  const hasOwnTags = Array.isArray(target.tags) && target.tags.length > 0;
  const hasOwnSynonyms = Array.isArray(target.synonyms) && target.synonyms.length > 0;
  const hasOwnCustomSynonyms =
    Array.isArray(target.customSynonyms) && target.customSynonyms.length > 0;
  const hasOwnImages = Array.isArray(target.images) && target.images.length > 0;
  const hasOwnRelations = Array.isArray(target.relations) && target.relations.length > 0;
  const hasOwnRecommendations =
    Array.isArray(target.recommendations) && target.recommendations.length > 0;

  return {
    ...target,
    id: target.id,
    anilistId: target.anilistId,
    malId: target.malId,
    kitsuId: target.kitsuId,
    duplicateOfId: target.duplicateOfId,
    serverCatalogId: target.serverCatalogId,
    resolvedFromAliasId: target.resolvedFromAliasId,
    resolvedAliasIds: target.resolvedAliasIds,
    seasons: target.seasons,
    streamingEpisodes: target.streamingEpisodes ?? [],
    hasEpisode: target.hasEpisode,
    isDubbed: target.isDubbed,
    hidden: target.hidden,
    showInRecent: target.showInRecent,
    ...(mergedSourceExternalIds ? { sourceExternalIds: mergedSourceExternalIds } : {}),
    titles: {
      romaji: targetRomaji || source.titles?.romaji?.trim() || "",
      english: targetEnglish || source.titles?.english?.trim() || "",
      native: targetNative || source.titles?.native?.trim() || "",
    },
    cover: targetCover || sourceCover,
    banner: resolvedBanner,
    ...(resolvedMobileBanner ? { resolvedMobileBanner } : {}),
    synopsis: target.synopsis?.trim() ? target.synopsis : (source.synopsis?.trim() || ""),
    score: typeof target.score === "number" ? target.score : (source.score ?? null),
    popularity: target.popularity ?? source.popularity ?? null,
    trending: target.trending ?? source.trending ?? null,
    favourites: target.favourites ?? source.favourites ?? null,
    genres: hasOwnGenres ? target.genres : (Array.isArray(source.genres) ? [...source.genres] : []),
    format: target.format?.trim() ? target.format : (source.format?.trim() || ""),
    status: target.status?.trim() ? target.status : (source.status?.trim() || ""),
    episodesCount: target.episodesCount ?? source.episodesCount ?? null,
    season: target.season?.trim() ? target.season : (source.season?.trim() || null),
    year: target.year ?? source.year ?? null,
    trailerId: target.trailerId?.trim() ? target.trailerId : (source.trailerId?.trim() || null),
    color: target.color?.trim() ? target.color : (source.color ?? null),
    isAdult: target.isAdult !== undefined ? target.isAdult : source.isAdult,
    countryOfOrigin: target.countryOfOrigin ?? source.countryOfOrigin ?? null,
    duration: target.duration ?? source.duration ?? null,
    originSource: target.originSource?.trim() ? target.originSource : (source.originSource ?? null),
    rating: target.rating?.trim() ? target.rating : (source.rating ?? null),
    broadcast: target.broadcast?.trim() ? target.broadcast : (source.broadcast ?? null),
    startDate: hasFuzzyDateValue(target.startDate)
      ? target.startDate
      : hasFuzzyDateValue(source.startDate)
        ? { ...source.startDate }
        : (target.startDate ?? source.startDate ?? null),
    endDate: hasFuzzyDateValue(target.endDate)
      ? target.endDate
      : hasFuzzyDateValue(source.endDate)
        ? { ...source.endDate }
        : (target.endDate ?? source.endDate ?? null),
    tags: hasOwnTags
      ? target.tags
      : Array.isArray(source.tags) && source.tags.length > 0
        ? [...source.tags]
        : target.tags,
    synonyms: hasOwnSynonyms
      ? target.synonyms
      : Array.isArray(source.synonyms) && source.synonyms.length > 0
        ? [...source.synonyms]
        : target.synonyms,
    customSynonyms: hasOwnCustomSynonyms
      ? target.customSynonyms
      : Array.isArray(source.customSynonyms) && source.customSynonyms.length > 0
        ? [...source.customSynonyms]
        : target.customSynonyms,
    images: hasOwnImages
      ? target.images
      : Array.isArray(source.images) && source.images.length > 0
        ? [...source.images]
        : target.images,
    relations: hasOwnRelations
      ? target.relations
      : Array.isArray(source.relations) && source.relations.length > 0
        ? source.relations.map((r) => ({ ...r }))
        : target.relations,
    recommendations: hasOwnRecommendations
      ? target.recommendations
      : Array.isArray(source.recommendations)
        ? source.recommendations.map((rec) => ({ ...rec }))
        : [],
    studios: hasOwnStudios
      ? target.studios
      : Array.isArray(source.studios)
        ? [...source.studios]
        : [],
    producers: hasOwnProducers
      ? target.producers
      : Array.isArray(source.producers) && source.producers.length > 0
        ? [...source.producers]
        : target.producers,
    licensors: hasOwnLicensors
      ? target.licensors
      : Array.isArray(source.licensors) && source.licensors.length > 0
        ? [...source.licensors]
        : target.licensors,
    staff: hasOwnStaff
      ? target.staff
      : Array.isArray(source.staff)
        ? source.staff.map((st) => ({ ...st }))
        : [],
    characters: mergeCharacterListsPreservingOwn(target.characters, source.characters),
    ...(hasMeaningfulSeasonNav(target.seasonNavigation)
      ? { seasonNavigation: target.seasonNavigation }
      : hasMeaningfulSeasonNav(source.seasonNavigation)
        ? { seasonNavigation: source.seasonNavigation }
        : {}),
  };
}

export function needsRichMetadataEnrichment(anime: Partial<Anime>): boolean {
  return (
    !anime.banner?.trim() ||
    anime.score == null ||
    !Array.isArray(anime.genres) ||
    anime.genres.length === 0 ||
    anime.year == null ||
    !anime.season?.trim() ||
    anime.duration == null ||
    !anime.originSource?.trim() ||
    !hasFuzzyDateValue(anime.startDate) ||
    !Array.isArray(anime.tags) ||
    anime.tags.length === 0 ||
    !Array.isArray(anime.images) ||
    anime.images.length === 0 ||
    !Array.isArray(anime.recommendations) ||
    anime.recommendations.length === 0 ||
    !Array.isArray(anime.studios) ||
    anime.studios.length === 0 ||
    !Array.isArray(anime.characters) ||
    anime.characters.length === 0 ||
    !Array.isArray(anime.staff) ||
    anime.staff.length === 0
  );
}

export function resolveExternalLookupIdFromSource(
  duplicateOfId?: string | null,
  source?: Partial<Anime> | null,
): string | null {
  const fromSourceAnilist =
    source?.anilistId ?? source?.sourceExternalIds?.anilistId;
  if (typeof fromSourceAnilist === "number" && fromSourceAnilist > 0) {
    return String(Math.trunc(fromSourceAnilist));
  }
  const fromSourceMal = source?.malId ?? source?.sourceExternalIds?.malId;
  if (typeof fromSourceMal === "number" && fromSourceMal > 0) {
    return `mal-${Math.trunc(fromSourceMal)}`;
  }
  const fromSourceKitsu = source?.kitsuId ?? source?.sourceExternalIds?.kitsuId;
  if (typeof fromSourceKitsu === "number" && fromSourceKitsu > 0) {
    return `kitsu-${Math.trunc(fromSourceKitsu)}`;
  }

  const raw = duplicateOfId?.trim() || "";
  if (!raw) return null;
  if (
    /^(anilist-)?\d+$/.test(raw) ||
    /^mal-\d+$/i.test(raw) ||
    /^kitsu-\d+$/i.test(raw)
  ) {
    return raw;
  }
  return null;
}

export interface DuplicateInheritanceDeps {
  readLocalById: (
    id: string,
    visitedDuplicateIds: Set<string>,
  ) => Promise<Anime | null>;
  resolveExternalById?: ((externalId: string) => Promise<Anime | null>) | null;
  visitedDuplicateIds?: Set<string>;
  maxDepth?: number;
}

/**
 * Resolve centralizadamente a herança somente leitura via `duplicateOfId`
 * para qualquer leitor (PostgreSQL ou Turso), com proteção contra ciclos e
 * sem nunca alterar episódios/temporadas ou gravar no banco.
 */
export async function resolveDuplicateOfInheritance(
  target: Anime,
  deps: DuplicateInheritanceDeps,
): Promise<Anime> {
  const rawDupId = target.duplicateOfId?.trim() || "";
  if (!rawDupId) {
    return target;
  }

  const maxDepth = deps.maxDepth ?? MAX_DUPLICATE_INHERITANCE_DEPTH;
  const visited = new Set<string>(deps.visitedDuplicateIds ?? []);
  visited.add(target.id);
  if (target.serverCatalogId?.trim()) {
    visited.add(target.serverCatalogId.trim());
  }

  if (visited.has(rawDupId) || visited.size > maxDepth) {
    return target;
  }

  let current = target;
  let dbSource: Anime | null = null;
  try {
    dbSource = await deps.readLocalById(rawDupId, visited);
  } catch {
    dbSource = null;
  }

  if (dbSource) {
    current = mergeInheritedAnimeMetadata(current, dbSource);
  }

  const externalLookupId = resolveExternalLookupIdFromSource(
    rawDupId,
    dbSource ?? current,
  );

  if (
    externalLookupId &&
    deps.resolveExternalById &&
    needsRichMetadataEnrichment(current)
  ) {
    try {
      const externalDetail = await deps.resolveExternalById(externalLookupId);
      if (externalDetail) {
        current = mergeInheritedAnimeMetadata(current, externalDetail);
      }
    } catch {
      // fail-open: mantém os metadados já herdados do banco local
    }
  }

  return current;
}

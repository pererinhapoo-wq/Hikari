import { normalizeIdentityTitle } from "@/lib/anime-identity";
import type {
  CatalogAnimeAliasRecord,
  CatalogAnimeIdAliasRecord,
  CatalogAnimeRecord,
  EntityAnimeCharacterRelation,
  EntityAnimeCompanyRelation,
  EntityAnimeStaffRelation,
  EntityAnimeStudioRelation,
  EntityCharacterRecord,
  EntityCharacterVoiceActorRelation,
  EntityCompanyRecord,
  EntityPersonRecord,
  EntityStudioRecord,
  EpisodeRecord,
  EpisodeSeasonRecord,
  KitsuAnimeAttributes,
  KitsuEpisodeAttributes,
  KitsuResource,
  MappedAnimeBundle,
} from "./types";

export const KITSU_UNAVAILABLE_FIELDS = [
  "episode_sources (URLs de streaming próprias do Hikari)",
  "catalog_episode.videoUrl..videoUrl5",
  "catalog_episode.audio (status sub/dub PT-BR do Hikari)",
  "catalog_episode.opening_start_seconds / opening_end_seconds",
  "catalog_episode.badge_lancamento / badge_novo / badge_final",
  "catalog_anime.country_of_origin",
  "catalog_anime.trending (ranking efêmero separado)",
  "catalog_studio.logoUrl / establishedYear / description",
  "catalog_company.logoUrl / website",
  "catalog_person.nativeName",
] as const;

export const KITSU_UNRECONSTRUCTABLE_RELATIONS = [
  "Agrupamento de múltiplas temporadas Kitsu em um único animeId com seasonNumber > 1",
  "Vínculo automático entre episódios legados sem ID kitsu-ep-{kitsuId}-{number} e episode_sources existentes",
  "Papéis de animeProductions fora de studio/producer/licensor/distributor",
  "Relações com MAL/AniList quando ausentes no recurso /mappings do Kitsu",
] as const;

export function kitsuAnimeCanonicalId(kitsuId: number): string {
  return `kitsu-${kitsuId}`;
}

export function kitsuEpisodeCanonicalId(kitsuId: number, episodeNumber: number): string {
  return `kitsu-ep-${kitsuId}-${episodeNumber}`;
}

export function kitsuCharacterCanonicalId(kitsuCharId: string | number): string {
  return `kitsu-char-${String(kitsuCharId).trim()}`;
}

export function kitsuPersonCanonicalId(kitsuPersonId: string | number): string {
  return `kitsu-person-${String(kitsuPersonId).trim()}`;
}

export function kitsuStudioCanonicalId(kitsuProducerId: string | number): string {
  return `kitsu-studio-${String(kitsuProducerId).trim()}`;
}

export function kitsuCompanyCanonicalId(kitsuProducerId: string | number): string {
  return `kitsu-company-${String(kitsuProducerId).trim()}`;
}

function stripHtmlText(input: unknown): string {
  if (typeof input !== "string") return "";
  return input
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function parsePositiveInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function mapKitsuStatus(status?: string | null): string | null {
  const clean = (status ?? "").trim().toLowerCase();
  if (!clean) return null;
  if (clean === "current") return "RELEASING";
  if (clean === "finished") return "FINISHED";
  if (clean === "unreleased" || clean === "tba" || clean === "upcoming") {
    return "NOT_YET_RELEASED";
  }
  return clean.toUpperCase();
}

function mapKitsuFormat(subtype?: string | null): string | null {
  const clean = (subtype ?? "").trim().toUpperCase();
  return clean || null;
}

function parseStartDateYearSeason(startDate?: string | null): {
  year: number | null;
  season: string | null;
} {
  if (!startDate || typeof startDate !== "string") {
    return { year: null, season: null };
  }
  const parsed = new Date(startDate);
  if (Number.isNaN(parsed.getTime())) {
    return { year: null, season: null };
  }
  const year = parsed.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1900 || year > 2100) {
    return { year: null, season: null };
  }
  const month = parsed.getUTCMonth();
  let season: string;
  if (month <= 2) season = "WINTER";
  else if (month <= 5) season = "SPRING";
  else if (month <= 8) season = "SUMMER";
  else season = "FALL";
  return { year, season };
}

function mapKitsuCharacterRole(rawRole?: string | null): "main" | "supporting" | "background" {
  const normalized = (rawRole ?? "").trim().toLowerCase();
  if (normalized === "main") return "main";
  if (normalized === "background") return "background";
  return "supporting";
}

function mapKitsuVoiceLocale(rawLocale?: string | null): string {
  const clean = (rawLocale ?? "").trim().toLowerCase().replace("-", "_");
  switch (clean) {
    case "ja_jp":
    case "ja":
      return "Japanese";
    case "pt_br":
      return "Portuguese (Brazil)";
    case "pt":
    case "pt_pt":
      return "Portuguese";
    case "en":
    case "en_us":
    case "en_gb":
      return "English";
    case "es":
    case "es_es":
    case "es_la":
      return "Spanish";
    case "fr":
    case "fr_fr":
      return "French";
    case "de":
    case "de_de":
      return "German";
    case "it":
    case "it_it":
      return "Italian";
    case "ko":
    case "ko_kr":
      return "Korean";
    case "zh":
    case "zh_cn":
    case "zh_tw":
      return "Chinese";
    default:
      return clean || "Unknown";
  }
}

function mapKitsuCompanyRole(
  rawRole?: string | null,
): "studio" | "producer" | "licensor" | "distributor" | null {
  const normalized = (rawRole ?? "").trim().toLowerCase();
  if (normalized === "studio") return "studio";
  if (normalized === "producer" || normalized === "production") return "producer";
  if (normalized === "licensor") return "licensor";
  if (normalized === "distributor") return "distributor";
  return null;
}

function pickBestImage(
  image:
    | string
    | {
        original?: string | null;
        large?: string | null;
        medium?: string | null;
        small?: string | null;
      }
    | null
    | undefined,
  prefer: "poster" | "banner" | "person",
): string | null {
  if (typeof image === "string") {
    const clean = image.trim();
    return clean && /^https?:\/\//i.test(clean) ? clean : null;
  }
  if (!image) return null;
  const candidates =
    prefer === "banner"
      ? [image.original, image.large, image.medium, image.small]
      : prefer === "person"
        ? [image.large, image.original, image.medium, image.small]
        : [image.large, image.medium, image.original, image.small];
  for (const url of candidates) {
    const clean = typeof url === "string" ? url.trim() : "";
    if (clean && /^https?:\/\//i.test(clean)) {
      return clean;
    }
  }
  return null;
}

function isExternalKitsuImage(url: string | null): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.includes("kitsu.");
  } catch {
    return false;
  }
}

function buildIncludedIndex(included: KitsuResource[]): Map<string, KitsuResource> {
  const map = new Map<string, KitsuResource>();
  for (const item of included) {
    if (item?.type && item?.id) {
      map.set(`${item.type}:${item.id}`, item);
    }
  }
  return map;
}

export interface MapKitsuAnimeBundleInput {
  anime: KitsuResource<KitsuAnimeAttributes>;
  animeIncluded: KitsuResource[];
  charactersData?: KitsuResource[];
  charactersIncluded?: KitsuResource[];
  staffData?: KitsuResource[];
  staffIncluded?: KitsuResource[];
  productionsData?: KitsuResource[];
  productionsIncluded?: KitsuResource[];
  episodesData?: KitsuResource<KitsuEpisodeAttributes>[];
}

export function mapKitsuAnimeBundle(input: MapKitsuAnimeBundleInput): MappedAnimeBundle {
  const kitsuId = parsePositiveInt(input.anime.id);
  if (!kitsuId) {
    throw new Error(`ID Kitsu inválido para anime: "${String(input.anime.id)}"`);
  }

  const animeId = kitsuAnimeCanonicalId(kitsuId);
  const attrs = input.anime.attributes ?? {};
  const animeInc = buildIncludedIndex(input.animeIncluded ?? []);
  const warnings: string[] = [];

  // External IDs strictly from Kitsu /mappings (never AniList/Jikan calls)
  let malId: number | null = null;
  let anilistId: number | null = null;
  const mappingRefs = input.anime.relationships?.mappings?.data;
  const mappingList = Array.isArray(mappingRefs) ? mappingRefs : [];
  for (const ref of mappingList) {
    const mapping = animeInc.get(`${ref.type}:${ref.id}`);
    const mAttrs = (mapping?.attributes ?? {}) as Record<string, unknown>;
    const site = String(mAttrs.externalSite ?? "").trim().toLowerCase();
    const extId = parsePositiveInt(mAttrs.externalId);
    if (!extId) continue;
    if (site === "myanimelist/anime" && malId === null) {
      malId = extId;
    } else if (site === "anilist/anime" && anilistId === null) {
      anilistId = extId;
    }
  }

  // Genres & Categories union
  const genreSet = new Set<string>();
  for (const relName of ["genres", "categories"] as const) {
    const refs = input.anime.relationships?.[relName]?.data;
    const refList = Array.isArray(refs) ? refs : [];
    for (const ref of refList) {
      const resource = animeInc.get(`${ref.type}:${ref.id}`);
      const rAttrs = (resource?.attributes ?? {}) as Record<string, unknown>;
      const label = String(rAttrs.title ?? rAttrs.name ?? "").trim();
      if (label) genreSet.add(label);
    }
  }
  const genres = Array.from(genreSet).sort((a, b) => a.localeCompare(b));

  const titleRomaji = (attrs.titles?.en_jp ?? "").trim() || (attrs.canonicalTitle ?? "").trim() || null;
  const titleEnglish = (attrs.titles?.en ?? attrs.titles?.en_us ?? "").trim() || null;
  const titleNative = (attrs.titles?.ja_jp ?? "").trim() || null;
  const primaryTitle =
    (attrs.canonicalTitle ?? "").trim() ||
    titleRomaji ||
    titleEnglish ||
    titleNative ||
    `Anime ${kitsuId}`;

  const cover = pickBestImage(attrs.posterImage, "poster");
  const banner = pickBestImage(attrs.coverImage, "banner");
  const synopsis = stripHtmlText(attrs.synopsis || attrs.description) || null;
  const format = mapKitsuFormat(attrs.subtype);
  const status = mapKitsuStatus(attrs.status);
  const episodesCount = parsePositiveInt(attrs.episodeCount);
  const { year, season } = parseStartDateYearSeason(attrs.startDate);
  const trailerId = typeof attrs.youtubeVideoId === "string" && attrs.youtubeVideoId.trim()
    ? attrs.youtubeVideoId.trim()
    : null;
  const parsedScore = attrs.averageRating !== null && attrs.averageRating !== undefined
    ? Number(attrs.averageRating)
    : Number.NaN;
  const score = Number.isFinite(parsedScore) && parsedScore >= 0
    ? Math.min(100, Math.round(parsedScore))
    : null;
  const popularity = typeof attrs.userCount === "number" && Number.isFinite(attrs.userCount)
    ? Math.max(0, Math.round(attrs.userCount))
    : null;

  // Aliases
  const aliasCandidates = [
    primaryTitle,
    titleRomaji,
    titleEnglish,
    titleNative,
    ...(Array.isArray(attrs.abbreviatedTitles) ? attrs.abbreviatedTitles : []),
  ];
  const aliasMap = new Map<string, CatalogAnimeAliasRecord>();
  for (const rawAlias of aliasCandidates) {
    const clean = typeof rawAlias === "string" ? rawAlias.trim() : "";
    if (!clean) continue;
    const norm = normalizeIdentityTitle(clean);
    if (!norm || aliasMap.has(norm)) continue;
    aliasMap.set(norm, {
      anime_id: animeId,
      alias: clean,
      alias_norm: norm,
    });
  }
  const aliases = Array.from(aliasMap.values());

  const titleNorm = normalizeIdentityTitle(primaryTitle);
  const searchBlob = Array.from(
    new Set(
      [
        primaryTitle,
        titleRomaji,
        titleEnglish,
        titleNative,
        ...aliases.map((a) => a.alias),
        ...genres,
      ]
        .map((v) => (typeof v === "string" ? v.trim() : ""))
        .filter(Boolean),
    ),
  ).join(" ");

  const anime: CatalogAnimeRecord = {
    id: animeId,
    title: primaryTitle,
    anilistId,
    malId,
    kitsuId,
    titleRomaji,
    titleEnglish,
    titleNative,
    cover,
    banner,
    synopsis,
    format,
    status,
    episodesCount,
    year,
    season,
    genres,
    trailerId,
    title_norm: titleNorm,
    search_blob: searchBlob,
    hidden: attrs.nsfw === true ? 1 : 0,
    score,
    popularity,
    trending: null,
    country_of_origin: null,
  };

  // Preserve numeric Kitsu ID alias lookup -> canonical kitsu-{id}
  const idAliases: CatalogAnimeIdAliasRecord[] = [
    {
      old_id: String(kitsuId),
      current_id: animeId,
      anilist_id: anilistId,
      mal_id: malId,
      kitsu_id: kitsuId,
      title_norm: titleNorm,
      format,
      year,
      is_dubbed: 0,
    },
  ];

  // Track external image URLs
  let externalImageUrls = 0;
  if (isExternalKitsuImage(cover)) externalImageUrls += 1;
  if (isExternalKitsuImage(banner)) externalImageUrls += 1;

  // Entities: Characters, People (Voice Actors & Staff), Studios, Companies
  const charMap = new Map<string, EntityCharacterRecord>();
  const animeCharMap = new Map<string, EntityAnimeCharacterRelation>();
  const personMap = new Map<string, EntityPersonRecord>();
  const vaMap = new Map<string, EntityCharacterVoiceActorRelation>();
  const staffMap = new Map<string, EntityAnimeStaffRelation>();
  const studioMap = new Map<string, EntityStudioRecord>();
  const animeStudioMap = new Map<string, EntityAnimeStudioRelation>();
  const companyMap = new Map<string, EntityCompanyRecord>();
  const animeCompanyMap = new Map<string, EntityAnimeCompanyRelation>();
  const unmappedProductionRoles: string[] = [];

  const charInc = buildIncludedIndex(input.charactersIncluded ?? []);
  for (const mc of input.charactersData ?? []) {
    const charRef = mc.relationships?.character?.data;
    if (!charRef || Array.isArray(charRef)) continue;
    const ch = charInc.get(`${charRef.type}:${charRef.id}`);
    if (!ch?.id) continue;

    const cAttrs = (ch.attributes ?? {}) as Record<string, unknown>;
    const cNames = (cAttrs.names ?? {}) as Record<string, unknown>;
    const cName = stripHtmlText(cAttrs.canonicalName || cAttrs.name || cNames.en);
    if (!cName) continue;

    const charId = kitsuCharacterCanonicalId(ch.id);
    const charImage = pickBestImage(
      cAttrs.image as { original?: string; large?: string; medium?: string; small?: string } | undefined,
      "person",
    );
    if (isExternalKitsuImage(charImage) && !charMap.has(charId)) {
      externalImageUrls += 1;
    }

    charMap.set(charId, {
      id: charId,
      name: cName,
      nativeName: typeof cNames.ja_jp === "string" && cNames.ja_jp.trim() ? cNames.ja_jp.trim() : null,
      imageUrl: charImage,
      description: stripHtmlText(cAttrs.description) || null,
    });

    const mcAttrs = (mc.attributes ?? {}) as Record<string, unknown>;
    const role = mapKitsuCharacterRole(typeof mcAttrs.role === "string" ? mcAttrs.role : null);
    animeCharMap.set(`${animeId}::${charId}`, { animeId, characterId: charId, role });

    const voicesRaw = mc.relationships?.voices?.data;
    const voices = Array.isArray(voicesRaw) ? voicesRaw : [];
    for (const vr of voices) {
      const casting = charInc.get(`${vr.type}:${vr.id}`);
      const personRef = casting?.relationships?.person?.data;
      if (!personRef || Array.isArray(personRef)) continue;
      const person = charInc.get(`${personRef.type}:${personRef.id}`);
      if (!person?.id) continue;

      const pAttrs = (person.attributes ?? {}) as Record<string, unknown>;
      const pName = stripHtmlText(pAttrs.name || pAttrs.canonicalName);
      if (!pName) continue;

      const personId = kitsuPersonCanonicalId(person.id);
      const personImage = pickBestImage(
        pAttrs.image as { original?: string; large?: string; medium?: string; small?: string } | undefined,
        "person",
      );
      if (isExternalKitsuImage(personImage) && !personMap.has(personId)) {
        externalImageUrls += 1;
      }

      if (!personMap.has(personId)) {
        personMap.set(personId, {
          id: personId,
          name: pName,
          nativeName: null,
          imageUrl: personImage,
          biography: stripHtmlText(pAttrs.description) || null,
        });
      }

      const castAttrs = (casting?.attributes ?? {}) as Record<string, unknown>;
      const language = mapKitsuVoiceLocale(typeof castAttrs.locale === "string" ? castAttrs.locale : null);
      const vaKey = `${animeId}::${charId}::${personId}::${language}`;
      vaMap.set(vaKey, { animeId, characterId: charId, personId, language });
    }
  }

  const staffInc = buildIncludedIndex(input.staffIncluded ?? []);
  for (const st of input.staffData ?? []) {
    const personRef = st.relationships?.person?.data;
    if (!personRef || Array.isArray(personRef)) continue;
    const person = staffInc.get(`${personRef.type}:${personRef.id}`);
    if (!person?.id) continue;

    const pAttrs = (person.attributes ?? {}) as Record<string, unknown>;
    const pName = stripHtmlText(pAttrs.name || pAttrs.canonicalName);
    if (!pName) continue;

    const personId = kitsuPersonCanonicalId(person.id);
    const personImage = pickBestImage(
      pAttrs.image as { original?: string; large?: string; medium?: string; small?: string } | undefined,
      "person",
    );
    if (isExternalKitsuImage(personImage) && !personMap.has(personId)) {
      externalImageUrls += 1;
    }

    if (!personMap.has(personId)) {
      personMap.set(personId, {
        id: personId,
        name: pName,
        nativeName: null,
        imageUrl: personImage,
        biography: stripHtmlText(pAttrs.description) || null,
      });
    }

    const stAttrs = (st.attributes ?? {}) as Record<string, unknown>;
    const role = typeof stAttrs.role === "string" && stAttrs.role.trim()
      ? stAttrs.role.trim()
      : "Staff";
    staffMap.set(`${animeId}::${personId}::${role}`, { animeId, personId, role });
  }

  const prodInc = buildIncludedIndex(input.productionsIncluded ?? []);
  let studioOrder = 0;
  for (const prod of input.productionsData ?? []) {
    const compRef = prod.relationships?.company?.data;
    if (!compRef || Array.isArray(compRef)) continue;
    const producer = prodInc.get(`${compRef.type}:${compRef.id}`);
    if (!producer?.id) continue;

    const prodAttrs = (prod.attributes ?? {}) as Record<string, unknown>;
    const companyAttrs = (producer.attributes ?? {}) as Record<string, unknown>;
    const name = typeof companyAttrs.name === "string" ? companyAttrs.name.trim() : "";
    if (!name) continue;

    const rawRole = typeof prodAttrs.role === "string" ? prodAttrs.role : null;
    const mappedRole = mapKitsuCompanyRole(rawRole);
    if (!mappedRole) {
      if (rawRole) {
        unmappedProductionRoles.push(rawRole.trim().toLowerCase());
        warnings.push(`Papel de produção Kitsu não mapeado: "${rawRole}" (${name})`);
      }
      continue;
    }

    if (mappedRole === "studio") {
      const studioId = kitsuStudioCanonicalId(producer.id);
      if (!studioMap.has(studioId)) {
        studioMap.set(studioId, {
          id: studioId,
          name,
          logoUrl: null,
          establishedYear: null,
          description: null,
        });
      }
      animeStudioMap.set(`${animeId}::${studioId}`, {
        animeId,
        studioId,
        isMain: studioOrder === 0 ? 1 : 0,
      });
      studioOrder += 1;
    } else {
      const companyId = kitsuCompanyCanonicalId(producer.id);
      if (!companyMap.has(companyId)) {
        companyMap.set(companyId, {
          id: companyId,
          name,
          logoUrl: null,
          website: null,
        });
      }
      animeCompanyMap.set(`${animeId}::${companyId}::${mappedRole}`, {
        animeId,
        companyId,
        role: mappedRole,
      });
    }
  }

  // Episodes & Seasons (NEVER invent streaming URLs!)
  const episodeMap = new Map<number, EpisodeRecord>();
  let missingEpisodeAirdates = 0;
  let missingEpisodeSynopses = 0;
  const rawEpisodes = input.episodesData ?? [];
  for (let idx = 0; idx < rawEpisodes.length; idx += 1) {
    const ep = rawEpisodes[idx];
    const eAttrs = ep.attributes ?? {};
    const number = parsePositiveInt(eAttrs.number);
    if (!number || episodeMap.has(number)) {
      if (!number) {
        warnings.push(`Episódio Kitsu ${ep.id} sem número válido ignorado.`);
      }
      continue;
    }
    const title =
      (eAttrs.canonicalTitle ?? "").trim() ||
      (eAttrs.titles?.en_us ?? "").trim() ||
      (eAttrs.titles?.en_jp ?? "").trim() ||
      (eAttrs.titles?.ja_jp ?? "").trim() ||
      null;
    const duration =
      typeof eAttrs.length === "number" && Number.isFinite(eAttrs.length) && eAttrs.length > 0
        ? `${Math.round(eAttrs.length)} min`
        : null;
    const epSynopsis = stripHtmlText(eAttrs.synopsis || eAttrs.description) || null;
    const airdate =
      typeof eAttrs.airdate === "string" && eAttrs.airdate.trim()
        ? eAttrs.airdate.trim()
        : null;

    if (!airdate) missingEpisodeAirdates += 1;
    if (!epSynopsis) missingEpisodeSynopses += 1;

    episodeMap.set(number, {
      id: kitsuEpisodeCanonicalId(kitsuId, number),
      animeId,
      seasonNumber: 1,
      number,
      title,
      duration,
      synopsis: epSynopsis,
      thumbnail: pickBestImage(eAttrs.thumbnail, "banner"),
      published: 1,
      publishedAt: airdate,
    });
  }

  const episodes = Array.from(episodeMap.values()).sort((a, b) => a.number - b.number);
  const seasons: EpisodeSeasonRecord[] =
    episodes.length > 0
      ? [
          {
            animeId,
            number: 1,
            title: "Temporada 1",
            position: 0,
          },
        ]
      : [];

  return {
    kitsuId,
    anime,
    aliases,
    idAliases,
    characters: Array.from(charMap.values()),
    animeCharacters: Array.from(animeCharMap.values()),
    people: Array.from(personMap.values()),
    voiceActors: Array.from(vaMap.values()),
    studios: Array.from(studioMap.values()),
    animeStudios: Array.from(animeStudioMap.values()),
    companies: Array.from(companyMap.values()),
    animeCompanies: Array.from(animeCompanyMap.values()),
    staff: Array.from(staffMap.values()),
    seasons,
    episodes,
    warnings,
    coverage: {
      hasMalId: malId !== null,
      hasAnilistId: anilistId !== null,
      hasCover: cover !== null,
      hasBanner: banner !== null,
      hasSynopsis: synopsis !== null,
      hasSeasonAndYear: year !== null && season !== null,
      externalImageUrls,
      unmappedProductionRoles,
      missingEpisodeAirdates,
      missingEpisodeSynopses,
      unavailableFields: [...KITSU_UNAVAILABLE_FIELDS],
    },
  };
}

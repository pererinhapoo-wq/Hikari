#!/usr/bin/env node

/**
 * Motor de Importação e Atualização Manual da AniList — HIKARI
 *
 * Sincroniza dados da AniList para o Neon PostgreSQL e invalida seletivamente
 * os caches do Upstash Redis (via SCAN não-bloqueante e contadores atômicos).
 *
 * Fluxos manuais suportados:
 *  - Atualização de anúncios (`--mode=announcements` / `--announcements`):
 *    Quase diária. Importa novos animes anunciados (NOT_YET_RELEASED), confirmações
 *    de novas temporadas/continuações (UPDATED_AT_DESC) e títulos previstos para
 *    temporadas futuras (Inverno, Primavera, Verão e Outono).
 *  - Atualização completa (`--mode=full` / `--full`):
 *    Trimestral. Importa rankings/listas (trending, popular, top, recent), todas as
 *    temporadas (ano anterior, atual e próximo) e calendário de episódios (14 dias UTC).
 *  - Modo `--test`:
 *    Execução dry-run / somente leitura no banco e no Redis, com limite global de
 *    registros e teto rígido de requisições HTTP à AniList.
 *
 * Proteções preservadas:
 *  - Advisory Lock PostgreSQL (849201) na mesma sessão do PoolClient.
 *  - Deduplicação segura entre `anilistId`, `malId` e `id` (evita violação de
 *    `catalog_anime_malId_key` sem apagar ou duplicar registros).
 *  - Preservação integral de `manual_fields` e imagens customizadas.
 *  - Checkpoints retomáveis e idempotência por página/etapa.
 *
 * Uso:
 *   node scripts/anilist-sync.mjs --mode=announcements [--test] [--limit=N]
 *   node scripts/anilist-sync.mjs --mode=full [--test] [--limit=N]
 */

import { pathToFileURL } from "node:url";
import pg from "pg";
import { Redis } from "@upstash/redis";

export const ANILIST_GRAPHQL_URL = "https://graphql.anilist.co";
export const EXTERNAL_ANILIST_DISABLED_MESSAGE =
  "Consumo externo da API do AniList desativado por configuração (ANILIST_EXTERNAL_ENABLED=false).";
export function isExternalAniListEnabled() {
  return String(process.env.ANILIST_EXTERNAL_ENABLED ?? "").trim().toLowerCase() === "true";
}
export const RATE_LIMIT_DELAY_MS = 650;
export const ADVISORY_LOCK_ID = 849201;
export const MAX_TEST_LIMIT = 20;
export const MAX_TEST_REQUESTS = 3;
export const INCREMENTAL_OVERLAP_SECONDS = 86400; // 24h de segurança
export const DEFAULT_SCHEDULE_DAYS_FORWARD = 90; // Horizonte trimestral (~3 meses)

export const INITIAL_STAGES = [
  "trending",
  "popular",
  "top",
  "recent",
  "seasons",
  "schedule",
];

export const FULL_STAGES = [...INITIAL_STAGES];

export const INCREMENTAL_STAGES = [
  "incremental",
  "trending_refresh",
  "popular_refresh",
  "seasons",
  "schedule",
];

export const ANNOUNCEMENTS_STAGES = [
  "incremental",
  "announced_new",
  "future_seasons",
];

export const SCHEDULE_STAGES = ["schedule"];

async function delay(ms) {
  if (!ms || ms <= 0) return;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Converte valores armazenados em admin_settings (JSON stringificado ou texto plano).
 */
export function parseAdminSettingValue(rawValue) {
  if (rawValue === null || rawValue === undefined) return null;
  if (typeof rawValue !== "string") return rawValue;
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

export function computeTitleNorm(title) {
  return String(title || "").trim().toLowerCase();
}

export function computeSearchBlob(title, titleRomaji, titleEnglish, titleNative) {
  return [title, titleRomaji, titleEnglish, titleNative]
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export const DUB_MARKER_REGEX =
  /(?:\((?:[^)]*\b(?:dublado|dublada|dubbed|dub|dual\s*audio|audio\s*dual|pt-?br)\b[^)]*)\)|\[(?:[^\]]*\b(?:dublado|dublada|dubbed|dub|dual\s*audio|audio\s*dual|pt-?br)\b[^\]]*)\]|\b(?:dublado|dublada|dubbed|dual\s*audio|audio\s*dual)\b|\bdub\b)/gi;

export const SUB_MARKER_REGEX =
  /(?:\((?:[^)]*\b(?:legendado|legendada|subbed|sub)\b[^)]*)\)|\[(?:[^\]]*\b(?:legendado|legendada|subbed|sub)\b[^\]]*)\]|\b(?:legendado|legendada|subbed)\b)/gi;

export function stripDiacritics(input) {
  return String(input || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function parsePositiveIntId(val) {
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

export function parseNullableYear(val) {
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

export function isDubbedText(text) {
  if (!text || typeof text !== "string") return false;
  DUB_MARKER_REGEX.lastIndex = 0;
  return DUB_MARKER_REGEX.test(text);
}

export function rowIsDubbed(row) {
  if (!row || typeof row !== "object") return false;
  const dupOf =
    typeof row.duplicate_of_id === "string"
      ? row.duplicate_of_id.trim()
      : typeof row.duplicateOfId === "string"
        ? row.duplicateOfId.trim()
        : "";
  const ownId = typeof row.id === "string" ? row.id.trim() : "";
  if (dupOf && dupOf !== ownId) {
    return true;
  }
  if (typeof row.is_dubbed === "boolean" && row.is_dubbed) return true;
  if (typeof row.isDubbed === "boolean" && row.isDubbed) return true;
  return [row.title, row.titleRomaji, row.titleEnglish, row.titleNative].some((t) =>
    isDubbedText(t)
  );
}

/**
 * Normaliza título preservando números de temporada, romanos e subtítulos,
 * removendo apenas marcadores de áudio (Dublado/Legendado) e pontuação redundante.
 */
export function normalizeIdentityTitle(title) {
  if (!title || typeof title !== "string") return "";
  let s = stripDiacritics(title).toLowerCase();
  DUB_MARKER_REGEX.lastIndex = 0;
  s = s.replace(DUB_MARKER_REGEX, " ");
  SUB_MARKER_REGEX.lastIndex = 0;
  s = s.replace(SUB_MARKER_REGEX, " ");
  s = s
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[·•・]/g, " ")
    .replace(/\s*[-–—:|/]+\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return s;
}

export function normalizeCatalogFormat(format) {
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

export function areFormatsCompatible(a, b) {
  const na = normalizeCatalogFormat(a);
  const nb = normalizeCatalogFormat(b);
  if (!na || !nb) return true;
  if (na === nb) return true;
  if ((na === "tv" && nb === "tv_short") || (na === "tv_short" && nb === "tv")) {
    return true;
  }
  return false;
}

export function areYearsCompatible(a, b) {
  const ya = parseNullableYear(a);
  const yb = parseNullableYear(b);
  if (ya === null || yb === null) return true;
  return Math.abs(ya - yb) <= 1;
}

export function isTitleFallbackCompatible(a, b) {
  if (!areFormatsCompatible(a.format, b.format)) return false;
  if (!areYearsCompatible(a.year, b.year)) return false;

  const aAnilist = parsePositiveIntId(a.anilistId);
  const bAnilist = parsePositiveIntId(b.anilistId);
  if (aAnilist !== null && bAnilist !== null && aAnilist !== bAnilist) return false;

  const aMal = parsePositiveIntId(a.malId);
  const bMal = parsePositiveIntId(b.malId);
  if (aMal !== null && bMal !== null && aMal !== bMal) return false;

  const hasAFormat = Boolean(normalizeCatalogFormat(a.format));
  const hasBFormat = Boolean(normalizeCatalogFormat(b.format));
  const hasAYear = parseNullableYear(a.year) !== null;
  const hasBYear = parseNullableYear(b.year) !== null;

  const formatVerified = hasAFormat && hasBFormat;
  const yearVerified = hasAYear && hasBYear;

  const titleNorms = Array.isArray(a.titleNorms) ? a.titleNorms : [];
  if (formatVerified && yearVerified) return true;
  if (formatVerified || yearVerified) {
    return titleNorms.some((t) => t.length >= 4);
  }
  return titleNorms.some((t) => t.length >= 6);
}

export function resolveMediaYear(media) {
  const sy = parseNullableYear(media?.seasonYear);
  if (sy !== null) return sy;
  const sd = parseNullableYear(media?.startDate?.year);
  return sd;
}

export function collectMediaAliases(media) {
  const rawCandidates = [
    media?.title?.romaji,
    media?.title?.english,
    media?.title?.native,
    ...(Array.isArray(media?.synonyms) ? media.synonyms : []),
  ];
  const byNorm = new Map();
  for (const raw of rawCandidates) {
    if (typeof raw !== "string") continue;
    const alias = raw.trim();
    if (!alias || isDubbedText(alias)) continue;
    const aliasNorm = normalizeIdentityTitle(alias);
    if (!aliasNorm || aliasNorm.length < 2) continue;
    if (!byNorm.has(aliasNorm)) {
      byNorm.set(aliasNorm, { alias, aliasNorm });
    }
  }
  return Array.from(byNorm.values());
}

export function extractAniListRelations(media) {
  const edges = Array.isArray(media?.relations?.edges) ? media.relations.edges : [];
  const relations = [];
  const prequels = [];
  const sequels = [];
  let missingTargetCount = 0;

  for (const edge of edges) {
    if (!edge || typeof edge !== "object") continue;
    const node = edge.node;
    if (!node || typeof node !== "object") {
      missingTargetCount++;
      continue;
    }
    if (node.type && node.type !== "ANIME") continue;

    const relationType =
      typeof edge.relationType === "string" ? edge.relationType.trim().toUpperCase() : "";
    const nodeId = parsePositiveIntId(node.id);
    if (!relationType || nodeId === null) {
      missingTargetCount++;
      continue;
    }

    const entry = {
      relationType,
      id: nodeId,
      idMal: parsePositiveIntId(node.idMal),
      format: typeof node.format === "string" ? node.format : null,
      status: typeof node.status === "string" ? node.status : null,
      season: typeof node.season === "string" ? node.season : null,
      seasonYear: resolveMediaYear(node),
      countryOfOrigin:
        typeof node.countryOfOrigin === "string" ? node.countryOfOrigin : null,
      title: {
        romaji: node.title?.romaji?.trim() || null,
        english: node.title?.english?.trim() || null,
        native: node.title?.native?.trim() || null,
      },
    };
    relations.push(entry);
    if (relationType === "PREQUEL") prequels.push(entry);
    else if (relationType === "SEQUEL") sequels.push(entry);
  }

  const hasAmbiguousContinuity =
    prequels.length > 1 || sequels.length > 1 || missingTargetCount > 0;

  return {
    relations,
    prequels,
    sequels,
    hasAmbiguousContinuity,
  };
}

export function isValidImageUrl(url) {
  if (!url || typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("blob:")) return false;
  if (lower.startsWith("data:") && trimmed.length > 2048) return false;
  return true;
}

export function isRemoteDefaultCdn(url) {
  if (!url || typeof url !== "string") return false;
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    return (
      host === "s4.anilist.co" ||
      host.endsWith(".anilist.co") ||
      host === "cdn.myanimelist.net" ||
      host.endsWith(".myanimelist.net") ||
      host === "media.kitsu.app" ||
      host.endsWith(".kitsu.app") ||
      host === "media.kitsu.io" ||
      host.endsWith(".kitsu.io")
    );
  } catch {
    return false;
  }
}

/**
 * Alinhado a src/lib/types.ts:
 * - Qualquer URL válida fora dos CDNs padrão (AniList/MAL/Kitsu) é considerada personalizada.
 * - Quando remoteDefaultUrl é informado e diferente do URL do CDN padrão salvo, também preserva
 *   se remoteDefaultUrl for diferente (quando explicitamente comparado). Na ausência de comparação,
 *   URLs de CDNs padrão só são travadas se a flag manual ("cover"/"banner") estiver presente.
 */
export function isCustomImageUrl(candidateUrl, remoteDefaultUrl = null) {
  if (!candidateUrl || typeof candidateUrl !== "string") return false;
  const trimmedCandidate = candidateUrl.trim();
  if (!trimmedCandidate || !isValidImageUrl(trimmedCandidate)) return false;

  if (!isRemoteDefaultCdn(trimmedCandidate)) {
    return true;
  }

  if (remoteDefaultUrl !== null && remoteDefaultUrl !== undefined) {
    const trimmedRemote = String(remoteDefaultUrl).trim();
    if (!trimmedRemote) return true;
    return trimmedCandidate !== trimmedRemote;
  }

  return false;
}

/**
 * Resolve todos os campos persistidos de um anime preservando campos manuais individuais
 * gravados por src/routes/api/admin/catalog-anime.ts e imagens customizadas.
 */
export function resolveCatalogAnimeFields(media, existingRow = null) {
  const anilistId = media.id;
  const incomingRomaji = media.title?.romaji?.trim() || null;
  const incomingEnglish = media.title?.english?.trim() || null;
  const incomingNative = media.title?.native?.trim() || null;
  const incomingTitle =
    incomingEnglish || incomingRomaji || incomingNative || `Anime ${anilistId}`;

  const malId = media.idMal || null;
  const incomingCover =
    media.coverImage?.extraLarge || media.coverImage?.large || null;
  const incomingBanner = media.bannerImage || null;
  const incomingSynopsis = media.description
    ? media.description.replace(/<[^>]*>?/gm, "").trim() || null
    : null;
  const format = media.format || null;
  const status = media.status || null;
  const episodesCount =
    typeof media.episodes === "number" ? media.episodes : null;
  const year = resolveMediaYear(media);
  const season = media.season || null;
  const score =
    typeof media.averageScore === "number" ? media.averageScore : null;
  const popularity =
    typeof media.popularity === "number" ? media.popularity : null;
  const trending =
    typeof media.trending === "number" ? media.trending : null;
  const genres = Array.isArray(media.genres) ? media.genres.filter(Boolean) : [];
  const trailerId = media.trailer?.id || null;
  const rawOrigin =
    typeof media.countryOfOrigin === "string"
      ? media.countryOfOrigin.trim().toUpperCase()
      : "";
  const incomingOrigin = /^[A-Z]{2,3}$/.test(rawOrigin) ? rawOrigin : null;

  if (!existingRow) {
    const titleNorm = computeTitleNorm(incomingTitle);
    const searchBlob = computeSearchBlob(
      incomingTitle,
      incomingRomaji,
      incomingEnglish,
      incomingNative
    );
    return {
      internalId: `anilist-${anilistId}`,
      anilistId,
      malId,
      title: incomingTitle,
      titleRomaji: incomingRomaji,
      titleEnglish: incomingEnglish,
      titleNative: incomingNative,
      cover: incomingCover,
      banner: incomingBanner,
      synopsis: incomingSynopsis,
      format,
      status,
      episodesCount,
      year,
      season,
      score,
      popularity,
      trending,
      genres,
      trailerId,
      countryOfOrigin: incomingOrigin,
      titleNorm,
      searchBlob,
    };
  }

  const manualFields = Array.isArray(existingRow.manual_fields)
    ? existingRow.manual_fields
    : [];

  const manualTitle = manualFields.includes("title");
  const manualRomaji = manualFields.includes("titleRomaji");
  const manualEnglish = manualFields.includes("titleEnglish");
  const manualNative = manualFields.includes("titleNative");
  const manualSynopsis = manualFields.includes("synopsis");
  const manualCover = manualFields.includes("cover");
  const manualBanner = manualFields.includes("banner");

  const existingCover = existingRow.cover || null;
  const existingBanner = existingRow.banner || null;

  const preserveCover =
    manualCover ||
    (existingCover && isValidImageUrl(existingCover) && !isRemoteDefaultCdn(existingCover));
  const preserveBanner =
    manualBanner ||
    (existingBanner && isValidImageUrl(existingBanner) && !isRemoteDefaultCdn(existingBanner));

  const finalCover = preserveCover ? existingCover : incomingCover || existingCover;
  const finalBanner = preserveBanner ? existingBanner : incomingBanner || existingBanner;

  const resolvedTitle = manualTitle
    ? existingRow.title
    : incomingTitle || existingRow.title;
  const resolvedRomaji = manualRomaji
    ? existingRow.titleRomaji
    : incomingRomaji || existingRow.titleRomaji;
  const resolvedEnglish = manualEnglish
    ? existingRow.titleEnglish
    : incomingEnglish || existingRow.titleEnglish;
  const resolvedNative = manualNative
    ? existingRow.titleNative
    : incomingNative || existingRow.titleNative;
  const resolvedSynopsis = manualSynopsis
    ? existingRow.synopsis
    : incomingSynopsis || existingRow.synopsis;

  const titleNorm = computeTitleNorm(resolvedTitle);
  const searchBlob = computeSearchBlob(
    resolvedTitle,
    resolvedRomaji,
    resolvedEnglish,
    resolvedNative
  );

  return {
    internalId: existingRow.id,
    anilistId,
    malId,
    title: resolvedTitle,
    titleRomaji: resolvedRomaji,
    titleEnglish: resolvedEnglish,
    titleNative: resolvedNative,
    cover: finalCover,
    banner: finalBanner,
    synopsis: resolvedSynopsis,
    format,
    status,
    episodesCount,
    year,
    season,
    score,
    popularity,
    trending,
    genres,
    trailerId,
    countryOfOrigin:
      incomingOrigin ??
      (typeof existingRow.country_of_origin === "string" &&
      /^[A-Z]{2,3}$/.test(existingRow.country_of_origin.trim().toUpperCase())
        ? existingRow.country_of_origin.trim().toUpperCase()
        : null),
    titleNorm,
    searchBlob,
  };
}

const ANILIST_RELATIONS_FRAGMENT = `
      synonyms
      startDate {
        year
        month
        day
      }
      relations {
        edges {
          relationType(version: 2)
          node {
            id
            idMal
            type
            format
            status
            season
            seasonYear
            startDate {
              year
            }
            countryOfOrigin
            title {
              romaji
              english
              native
            }
          }
        }
      }`;

// 1. Query válida para Listagens / Rankings / Varredura Incremental (UPDATED_AT_DESC)
export const MEDIA_LIST_QUERY = `
query MediaListQuery($page: Int, $perPage: Int, $sort: [MediaSort]) {
  Page(page: $page, perPage: $perPage) {
    pageInfo {
      hasNextPage
      currentPage
      lastPage
    }
    media(type: ANIME, sort: $sort) {
      id
      idMal
      updatedAt
      title {
        romaji
        english
        native
      }
      coverImage {
        extraLarge
        large
        color
      }
      bannerImage
      description(asHtml: false)
      countryOfOrigin
      format
      status
      episodes
      season
      seasonYear
      averageScore
      popularity
      trending
      genres
      tags {
        name
        isMediaSpoiler
      }
      trailer {
        id
        site
        thumbnail
      }
      studios(isMain: true) {
        nodes {
          name
        }
      }
      nextAiringEpisode {
        episode
        airingAt
      }${ANILIST_RELATIONS_FRAGMENT}
    }
  }
}
`;

// 2. Query para Cobertura de Temporadas por Estação e Ano
export const SEASON_QUERY = `
query SeasonQuery($season: MediaSeason, $year: Int, $page: Int, $perPage: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo {
      hasNextPage
    }
    media(type: ANIME, season: $season, seasonYear: $year, sort: [POPULARITY_DESC]) {
      id
      idMal
      updatedAt
      title {
        romaji
        english
        native
      }
      coverImage {
        extraLarge
        large
        color
      }
      bannerImage
      description(asHtml: false)
      countryOfOrigin
      format
      status
      episodes
      season
      seasonYear
      averageScore
      popularity
      trending
      genres
      tags {
        name
        isMediaSpoiler
      }
      trailer {
        id
        site
        thumbnail
      }
      studios(isMain: true) {
        nodes {
          name
        }
      }
      nextAiringEpisode {
        episode
        airingAt
      }${ANILIST_RELATIONS_FRAGMENT}
    }
  }
}
`;

// 3. Query para Calendário (Airing Schedules completos em janela UTC)
export const AIRING_SCHEDULE_QUERY = `
query AiringScheduleQuery($start: Int, $end: Int, $page: Int, $perPage: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo {
      hasNextPage
    }
    airingSchedules(airingAt_greater: $start, airingAt_lesser: $end, sort: TIME) {
      id
      airingAt
      timeUntilAiring
      episode
      media {
        id
        idMal
        updatedAt
        countryOfOrigin
        format
        status
        episodes
        season
        seasonYear
        averageScore
        popularity
        trending
        description(asHtml: false)
        title {
          romaji
          english
          native
        }
        coverImage {
          extraLarge
          large
          color
        }
        bannerImage
        genres
        tags {
          name
          isMediaSpoiler
        }
        trailer {
          id
          site
          thumbnail
        }
        studios(isMain: true) {
          nodes {
            name
          }
        }
        nextAiringEpisode {
          episode
          airingAt
        }${ANILIST_RELATIONS_FRAGMENT}
      }
    }
  }
}
`;

// 4. Query para Animes Anunciados / Novas Temporadas & Continuações (NOT_YET_RELEASED)
export const ANNOUNCED_MEDIA_QUERY = `
query AnnouncedMediaQuery($page: Int, $perPage: Int, $sort: [MediaSort]) {
  Page(page: $page, perPage: $perPage) {
    pageInfo {
      hasNextPage
      currentPage
      lastPage
    }
    media(type: ANIME, status: NOT_YET_RELEASED, sort: $sort) {
      id
      idMal
      updatedAt
      title {
        romaji
        english
        native
      }
      coverImage {
        extraLarge
        large
        color
      }
      bannerImage
      description(asHtml: false)
      countryOfOrigin
      format
      status
      episodes
      season
      seasonYear
      averageScore
      popularity
      trending
      genres
      tags {
        name
        isMediaSpoiler
      }
      trailer {
        id
        site
        thumbnail
      }
      studios(isMain: true) {
        nodes {
          name
        }
      }
      nextAiringEpisode {
        episode
        airingAt
      }${ANILIST_RELATIONS_FRAGMENT}
    }
  }
}
`;

function parseRetryAfterMs(headers, fallbackMs, retryAfterScaleMs) {
  const rawHeader =
    typeof headers?.get === "function"
      ? headers.get("retry-after")
      : headers?.["retry-after"];
  if (rawHeader !== undefined && rawHeader !== null && String(rawHeader).trim() !== "") {
    const seconds = Number(String(rawHeader).trim());
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.ceil(seconds * retryAfterScaleMs);
    }
    const parsedDate = Date.parse(String(rawHeader));
    if (Number.isFinite(parsedDate)) {
      const diffMs = Math.max(1000, parsedDate - Date.now());
      return retryAfterScaleMs === 1000 ? diffMs : Math.max(1, retryAfterScaleMs);
    }
  }
  return fallbackMs;
}

export async function fetchAniListWithRetry(
  query,
  variables = {},
  {
    retries = 4,
    fetchImpl = globalThis.fetch,
    rateLimitDelayMs = RATE_LIMIT_DELAY_MS,
    backoffBaseMs = rateLimitDelayMs > 0 ? 2000 : 1,
    retryAfterScaleMs = rateLimitDelayMs > 0 ? 1000 : 1,
    onRetry = null,
    onRequest = null,
    onResponse = null,
  } = {}
) {
  let lastError = null;

  const readRateLimitHeaders = (headers) => {
    const getHeader = (name) => {
      if (!headers) return null;
      if (typeof headers.get === "function") return headers.get(name);
      return headers[name] ?? headers[name.toLowerCase()] ?? null;
    };
    const parseNum = (val) => {
      if (val === null || val === undefined || String(val).trim() === "") return null;
      const n = Number(String(val).trim());
      return Number.isFinite(n) ? n : null;
    };
    return {
      limit: parseNum(getHeader("x-ratelimit-limit")),
      remaining: parseNum(getHeader("x-ratelimit-remaining")),
      reset: parseNum(getHeader("x-ratelimit-reset")),
      retryAfter: getHeader("retry-after"),
    };
  };

  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      if (attempt === 0) {
        await delay(rateLimitDelayMs);
      }

      onRequest?.({ variables, attempt });

      if (fetchImpl === fetch && !isExternalAniListEnabled()) {
        throw new Error(EXTERNAL_ANILIST_DISABLED_MESSAGE);
      }

      const res = await fetchImpl(ANILIST_GRAPHQL_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "HikariPeriodicSync/2.0 (+https://hikari.app)",
        },
        body: JSON.stringify({ query, variables }),
      });

      const rateInfo = readRateLimitHeaders(res.headers);
      onResponse?.({ status: res.status, ...rateInfo });

      if (res.status === 429) {
        const progressiveMs = backoffBaseMs * Math.pow(2, attempt);
        const waitMs = parseRetryAfterMs(res.headers, progressiveMs, retryAfterScaleMs);
        lastError = new Error("AniList HTTP error 429 (Rate Limited)");
        console.warn(
          `[anilist-sync] Rate limit (429) atingido na tentativa ${attempt + 1}/${retries}. Aguardando ${waitMs}ms...`
        );
        onRetry?.({ attempt: attempt + 1, status: 429, waitMs, reason: "rate_limit" });
        if (attempt < retries - 1) {
          await delay(waitMs);
          continue;
        }
        throw lastError;
      }

      if (!res.ok) {
        throw new Error(`AniList HTTP error ${res.status}`);
      }

      let json;
      try {
        json = await res.json();
      } catch (parseErr) {
        throw new Error(`Resposta JSON inválida da AniList: ${parseErr?.message || parseErr}`);
      }

      if (!json || typeof json !== "object") {
        throw new Error("Resposta da AniList vazia ou não é um objeto JSON.");
      }

      if (Array.isArray(json.errors) && json.errors.length > 0) {
        const msg = json.errors[0]?.message || "Erro desconhecido GraphQL";
        if (!json.data) {
          throw new Error(`AniList GraphQL error: ${msg}`);
        }
        onResponse?.({ status: res.status, ...rateInfo, graphqlWarning: msg });
        console.warn(`[anilist-sync] Aviso da API AniList: ${msg}`);
      }

      if (!json.data || typeof json.data !== "object") {
        throw new Error("Resposta da AniList não contém campo 'data' válido.");
      }

      return json.data;
    } catch (err) {
      lastError = err;
      console.warn(
        `[anilist-sync] Tentativa ${attempt + 1}/${retries} falhou: ${err?.message || err}`
      );
      if (attempt < retries - 1) {
        const waitMs = backoffBaseMs * Math.pow(2, attempt);
        onRetry?.({
          attempt: attempt + 1,
          status: null,
          waitMs,
          reason: err?.message || "network_error",
        });
        await delay(waitMs);
      }
    }
  }

  throw lastError ?? new Error("Falha ao consultar AniList após múltiplas tentativas.");
}

/**
 * Realiza varredura e remoção segura de chaves Redis via SCAN paginado (não-bloqueante).
 */
export async function scanAndDeleteByPattern(redis, pattern) {
  if (!redis) return 0;
  let cursor = "0";
  const foundKeys = new Set();
  let iterations = 0;

  try {
    do {
      iterations++;
      if (iterations > 500) break;
      const res = await redis.scan(cursor, { match: pattern, count: 100 });

      if (Array.isArray(res)) {
        cursor = String(res[0]);
        if (Array.isArray(res[1])) {
          for (const k of res[1]) foundKeys.add(k);
        }
      } else if (res && typeof res === "object") {
        cursor = String(res.cursor ?? "0");
        if (Array.isArray(res.keys)) {
          for (const k of res.keys) foundKeys.add(k);
        }
      } else {
        break;
      }
    } while (cursor !== "0" && cursor !== 0);

    if (foundKeys.size > 0) {
      const keys = Array.from(foundKeys);
      const BATCH_SIZE = 100;
      for (let i = 0; i < keys.length; i += BATCH_SIZE) {
        const batch = keys.slice(i, i + BATCH_SIZE);
        await redis.del(...batch);
      }
    }
    return foundKeys.size;
  } catch (err) {
    console.warn(
      `[anilist-sync] Aviso ao executar SCAN/DEL para padrão '${pattern}':`,
      err?.message || err
    );
    return 0;
  }
}

function buildSeasonCombinations(currentYear) {
  const targetYears = [currentYear - 1, currentYear, currentYear + 1];
  const seasons = ["WINTER", "SPRING", "SUMMER", "FALL"];
  const combos = [];
  for (const yr of targetYears) {
    for (const seas of seasons) {
      combos.push({ year: yr, season: seas });
    }
  }
  return combos;
}

export function buildFutureSeasonCombinations(date = new Date()) {
  const currentYear = date.getUTCFullYear();
  const month = date.getUTCMonth(); // 0..11
  const seasons = ["WINTER", "SPRING", "SUMMER", "FALL"];
  const currentSeasonIdx =
    month <= 2 ? 0 : month <= 5 ? 1 : month <= 8 ? 2 : 3;
  const combos = [];
  for (let i = currentSeasonIdx; i < seasons.length; i++) {
    combos.push({ year: currentYear, season: seasons[i] });
  }
  for (const seas of seasons) {
    combos.push({ year: currentYear + 1, season: seas });
  }
  return combos;
}

function resolveRequestedMode(args, options) {
  if (typeof options.mode === "string") {
    const m = options.mode.trim().toLowerCase();
    if (m === "announcements" || m === "full" || m === "schedule") return m;
  }
  const modeArg = args.find((a) => a.startsWith("--mode="));
  if (modeArg) {
    const val = modeArg.split("=")[1]?.trim().toLowerCase();
    if (val === "announcements" || val === "full" || val === "schedule") return val;
  }
  if (args.includes("--announcements")) return "announcements";
  if (args.includes("--full")) return "full";
  if (args.includes("--schedule")) return "schedule";
  return null;
}

export async function runSync(options = {}) {
  const args = options.argv ?? process.argv.slice(2);
  const isTestRun = args.includes("--test");
  const isDryRunFlag = options.dryRun === true || args.includes("--dry-run");
  const isFullDryRun = isDryRunFlag && !isTestRun;
  const isDryRun = isTestRun || isFullDryRun;
  const requestedMode = resolveRequestedMode(args, options);

  const limitArgIndex = args.findIndex((a) => a.startsWith("--limit="));
  const parsedLimitArg =
    limitArgIndex !== -1 ? parseInt(args[limitArgIndex].split("=")[1], 10) : NaN;
  const limitParam = isTestRun
    ? Math.min(
        Math.max(1, Number.isFinite(parsedLimitArg) ? parsedLimitArg : 5),
        MAX_TEST_LIMIT
      )
    : Number.isFinite(parsedLimitArg) && parsedLimitArg > 0
      ? parsedLimitArg
      : null;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (!options.fetchImpl && !isExternalAniListEnabled()) {
    throw new Error(EXTERNAL_ANILIST_DISABLED_MESSAGE);
  }
  const rateLimitDelayMs = options.rateLimitDelayMs ?? RATE_LIMIT_DELAY_MS;
  const backoffBaseMs =
    options.backoffBaseMs ?? (rateLimitDelayMs > 0 ? 2000 : 1);
  const retryAfterScaleMs =
    options.retryAfterScaleMs ?? (rateLimitDelayMs > 0 ? 1000 : 1);
  const nowProvider = options.now ?? (() => new Date());
  const retryCount = options.retries ?? 4;
  const runClockStart = Date.now();
  const timeBudgetMs =
    typeof options.timeBudgetMs === "number" && options.timeBudgetMs > 0
      ? options.timeBudgetMs
      : null;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
  const isTimeBudgetExceeded = () =>
    timeBudgetMs !== null && Date.now() - runClockStart >= timeBudgetMs;

  const DATABASE_URL = process.env.DATABASE_URL;
  const UPSTASH_REDIS_REST_URL = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const UPSTASH_REDIS_REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  const UPSTASH_REDIS_REST_URL_PUBLIC_2 =
    process.env.UPSTASH_REDIS_REST_URL_PUBLIC_2?.trim();
  const UPSTASH_REDIS_REST_TOKEN_PUBLIC_2 =
    process.env.UPSTASH_REDIS_REST_TOKEN_PUBLIC_2?.trim();
  const UPSTASH_REDIS_REST_URL_PUBLIC_3 =
    process.env.UPSTASH_REDIS_REST_URL_PUBLIC_3?.trim();
  const UPSTASH_REDIS_REST_TOKEN_PUBLIC_3 =
    process.env.UPSTASH_REDIS_REST_TOKEN_PUBLIC_3?.trim();

  console.log("=======================================================");
  console.log("[anilist-sync] Importação Manual da AniList (Hikari)");
  console.log(
    `[anilist-sync] Execução: ${isTestRun ? "TESTE (DRY-RUN / SOMENTE LEITURA)" : isFullDryRun ? "SIMULAÇÃO COMPLETA (FULL DRY-RUN / SOMENTE LEITURA)" : "PRODUÇÃO"} | Fluxo solicitado: ${requestedMode || "padrão"}`
  );
  if (isTestRun) {
    console.log(
      `[anilist-sync] Limite global de teste: ${limitParam} registros | Teto HTTP: ${MAX_TEST_REQUESTS} requisições`
    );
  }
  console.log("=======================================================\n");

  if (!options.pool && !DATABASE_URL) {
    throw new Error("[anilist-sync] ERRO: DATABASE_URL não definida.");
  }

  const ownsPool = !options.pool;
  const pool =
    options.pool ?? new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
  const client = await pool.connect();

  let hasLock = false;
  let hasIncompleteSync = false;
  let pausedByTimeBudget = false;
  const hasScopedRedisOverride =
    options.redisPublic1 !== undefined ||
    options.redisPublic2 !== undefined ||
    options.redisPublic3 !== undefined;

  let redisPublic1 = isDryRun
    ? null
    : hasScopedRedisOverride
      ? (options.redisPublic1 ?? null)
      : (options.redis !== undefined ? options.redis : null);
  let redisPublic2 = isDryRun
    ? null
    : hasScopedRedisOverride
      ? (options.redisPublic2 ?? null)
      : (options.redis !== undefined ? options.redis : null);
  let redisPublic3 = isDryRun
    ? null
    : hasScopedRedisOverride
      ? (options.redisPublic3 ?? null)
      : (options.redis !== undefined ? options.redis : null);

  if (!hasScopedRedisOverride && options.redis === undefined && !isDryRun) {
    if (UPSTASH_REDIS_REST_URL && UPSTASH_REDIS_REST_TOKEN) {
      try {
        redisPublic1 = new Redis({
          url: UPSTASH_REDIS_REST_URL,
          token: UPSTASH_REDIS_REST_TOKEN,
        });
        console.log("[anilist-sync] Upstash Redis PUBLIC 1 conectado.");
      } catch (e) {
        console.warn(
          "[anilist-sync] Aviso: Falha ao iniciar Redis PUBLIC 1:",
          e?.message || e
        );
      }
    }

    if (UPSTASH_REDIS_REST_URL_PUBLIC_2 && UPSTASH_REDIS_REST_TOKEN_PUBLIC_2) {
      try {
        redisPublic2 = new Redis({
          url: UPSTASH_REDIS_REST_URL_PUBLIC_2,
          token: UPSTASH_REDIS_REST_TOKEN_PUBLIC_2,
        });
        console.log("[anilist-sync] Upstash Redis PUBLIC 2 conectado.");
      } catch (e) {
        console.warn(
          "[anilist-sync] Aviso: Falha ao iniciar Redis PUBLIC 2:",
          e?.message || e
        );
      }
    }

    if (UPSTASH_REDIS_REST_URL_PUBLIC_3 && UPSTASH_REDIS_REST_TOKEN_PUBLIC_3) {
      try {
        redisPublic3 = new Redis({
          url: UPSTASH_REDIS_REST_URL_PUBLIC_3,
          token: UPSTASH_REDIS_REST_TOKEN_PUBLIC_3,
        });
        console.log("[anilist-sync] Upstash Redis PUBLIC 3 conectado.");
      } catch (e) {
        console.warn(
          "[anilist-sync] Aviso: Falha ao iniciar Redis PUBLIC 3:",
          e?.message || e
        );
      }
    }
  } else if (isDryRun) {
    redisPublic1 = null;
    redisPublic2 = null;
    redisPublic3 = null;
    console.log(
      "[anilist-sync] [DRY-RUN] Redis configurado em modo simulação (nenhuma chave será modificada)."
    );
  }

  const touchedAnimeIds = new Set();
  let httpRequestsCount = 0;
  const apiDiagnostics = {
    rateLimitLimit: null,
    rateLimitRemaining: null,
    rateLimitReset: null,
    rateLimitHits: 0,
    retriesCount: 0,
    graphqlWarnings: [],
    limitWarnings: [],
    errors: [],
  };

  async function requestAniList(query, variables) {
    if (isTestRun && httpRequestsCount >= MAX_TEST_REQUESTS) {
      throw new Error(
        `[DRY-RUN] Teto rígido de ${MAX_TEST_REQUESTS} requisições atingido no modo --test.`
      );
    }
    return fetchAniListWithRetry(query, variables, {
      retries: retryCount,
      fetchImpl,
      rateLimitDelayMs,
      backoffBaseMs,
      retryAfterScaleMs,
      onRequest: ({ attempt }) => {
        if (attempt === 0) {
          httpRequestsCount++;
        }
      },
      onResponse: (info) => {
        if (info.limit !== null && info.limit !== undefined) {
          apiDiagnostics.rateLimitLimit = info.limit;
        }
        if (info.remaining !== null && info.remaining !== undefined) {
          apiDiagnostics.rateLimitRemaining = info.remaining;
        }
        if (info.reset !== null && info.reset !== undefined) {
          apiDiagnostics.rateLimitReset = info.reset;
        }
        if (info.status === 429) {
          apiDiagnostics.rateLimitHits++;
        }
        if (info.graphqlWarning && apiDiagnostics.graphqlWarnings.length < 50) {
          apiDiagnostics.graphqlWarnings.push(info.graphqlWarning);
        }
      },
      onRetry: (retryInfo) => {
        apiDiagnostics.retriesCount++;
        options.onRetry?.(retryInfo);
      },
    });
  }

  async function readAdminSetting(key) {
    try {
      const res = await client.query(
        `SELECT "value" FROM "admin_settings" WHERE "key" = $1 LIMIT 1;`,
        [key]
      );
      if (res.rows.length > 0) {
        return parseAdminSettingValue(res.rows[0].value);
      }
      return null;
    } catch {
      return null;
    }
  }

  async function upsertAdminSetting(key, value) {
    if (isDryRun) return;
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    await client.query(
      `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE
       SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP;`,
      [key, serialized]
    );
  }

  async function deleteAdminSetting(key) {
    if (isDryRun) return;
    await client.query(`DELETE FROM "admin_settings" WHERE "key" = $1;`, [key]);
  }

  try {
    // 0. Concorrência: Advisory Lock exclusivo na mesma conexão/PoolClient (dispensado no full dry-run)
    if (!isFullDryRun) {
      const lockRes = await client.query(
        "SELECT pg_try_advisory_lock($1) AS locked;",
        [ADVISORY_LOCK_ID]
      );
      hasLock = Boolean(lockRes.rows[0]?.locked);
      if (!hasLock) {
        console.log(
          `[anilist-sync] Outro processo de importação já está em execução (advisory lock ${ADVISORY_LOCK_ID} ativo). Finalizando com segurança.`
        );
        return { status: "skipped_locked" };
      }
      console.log(
        `[anilist-sync] Advisory Lock ${ADVISORY_LOCK_ID} adquirido com sucesso.`
      );
    }

    // 1. Verificar colunas e tabelas auxiliares disponíveis no Neon CORE
    let hasCatalogSchemaIntrospected = false;
    let hasTitleNormCol = true;
    let hasSearchBlobCol = true;
    let hasPopularityCol = true;
    let hasTrendingCol = true;
    let hasManualFieldsCol = true;
    let hasCountryOfOriginCol = true;
    let hasArchivedAtCol = false;
    let hasDuplicateOfIdCol = false;
    let hasFormatCol = false;
    let hasYearCol = false;
    let hasTagsCol = false;
    let hasAnimeAliasTable = false;
    let hasIdAliasTable = false;
    let hasCatalogStudioTable = false;
    let hasAnimeStudioTable = false;
    try {
      const colRes = await client.query(
        `SELECT "column_name"
         FROM "information_schema"."columns"
         WHERE "table_name" = 'catalog_anime'
           AND "column_name" IN (
             'title_norm', 'search_blob', 'popularity', 'trending',
             'manual_fields', 'country_of_origin', 'archived_at',
             'duplicate_of_id', 'format', 'year', 'tags'
           );`
      );
      if (colRes.rows.length > 0) {
        hasCatalogSchemaIntrospected = true;
        const present = new Set(colRes.rows.map((r) => r.column_name));
        hasTitleNormCol = present.has("title_norm");
        hasSearchBlobCol = present.has("search_blob");
        hasPopularityCol = present.has("popularity");
        hasTrendingCol = present.has("trending");
        hasManualFieldsCol = present.has("manual_fields");
        hasCountryOfOriginCol = present.has("country_of_origin");
        hasArchivedAtCol = present.has("archived_at");
        hasDuplicateOfIdCol = present.has("duplicate_of_id");
        hasFormatCol = present.has("format");
        hasYearCol = present.has("year");
        hasTagsCol = present.has("tags");
        if (!hasPopularityCol || !hasTrendingCol) {
          console.warn(
            "[anilist-sync] Aviso: Colunas 'popularity' e/ou 'trending' ausentes em catalog_anime (migration 0037 ainda não aplicada). Rankings serão ignorados até a migration."
          );
        }
      }
    } catch {
      // Fallback para ambientes de teste simplificados
    }

    if (hasCatalogSchemaIntrospected) {
      try {
        const tblRes = await client.query(
          `SELECT "table_name"
           FROM "information_schema"."tables"
           WHERE "table_schema" = 'public'
             AND "table_name" IN ('anime_alias', 'catalog_anime_id_alias', 'catalog_studio', 'anime_studio');`
        );
        const tables = new Set(tblRes.rows.map((r) => r.table_name));
        hasAnimeAliasTable = tables.has("anime_alias");
        hasIdAliasTable = tables.has("catalog_anime_id_alias");
        hasCatalogStudioTable = tables.has("catalog_studio");
        hasAnimeStudioTable = tables.has("anime_studio");
      } catch {
        // Fallback seguro
      }
    }

    // 2. Ler estado da importação e checkpoint retomável
    const rawInitialCompleted = await readAdminSetting("anilist_sync_initial_completed");
    const isInitialCompleted =
      rawInitialCompleted === true || String(rawInitialCompleted) === "true";

    const rawLastTs = await readAdminSetting("anilist_sync_last_timestamp");
    const lastSyncTimestamp =
      Number.isFinite(Number(rawLastTs)) && Number(rawLastTs) > 0
        ? Math.floor(Number(rawLastTs))
        : 0;

    const rawAnnouncementsTs = await readAdminSetting("anilist_sync_announcements_last_timestamp");
    const announcementsLastTimestamp =
      Number.isFinite(Number(rawAnnouncementsTs)) && Number(rawAnnouncementsTs) > 0
        ? Math.floor(Number(rawAnnouncementsTs))
        : 0;

    const rawCheckpoint = await readAdminSetting("anilist_sync_checkpoint");
    const savedCheckpoint =
      rawCheckpoint && typeof rawCheckpoint === "object" && !Array.isArray(rawCheckpoint)
        ? rawCheckpoint
        : null;

    const syncMode =
      requestedMode === "schedule"
        ? "schedule"
        : requestedMode === "announcements"
          ? "announcements"
          : requestedMode === "full"
            ? "full"
            : isInitialCompleted
              ? "incremental"
              : "initial";

    const scheduleDaysForward =
      Number.isFinite(Number(options.scheduleDaysForward)) &&
      Number(options.scheduleDaysForward) > 0
        ? Math.min(180, Math.floor(Number(options.scheduleDaysForward)))
        : DEFAULT_SCHEDULE_DAYS_FORWARD;

    const runStartTime = nowProvider().getTime();
    const effectiveLastTimestamp =
      syncMode === "announcements"
        ? announcementsLastTimestamp > 0
          ? announcementsLastTimestamp
          : lastSyncTimestamp
        : lastSyncTimestamp;
    const cutoffSec =
      effectiveLastTimestamp > 0
        ? Math.floor(effectiveLastTimestamp / 1000) - INCREMENTAL_OVERLAP_SECONDS
        : 0;

    console.log(
      `[anilist-sync] Estratégia: ${syncMode.toUpperCase()} | initialCompleted=${isInitialCompleted} | lastSyncTimestamp=${effectiveLastTimestamp}${savedCheckpoint ? ` | checkpoint=${JSON.stringify(savedCheckpoint)}` : ""}`
    );

    let totalProcessed = 0;
    let totalInserted = 0;
    let totalUpdated = 0;
    let importedSchedulesCount = 0;
    let simulatedReadsCount = 0;
    const ambiguousMatches = [];
    let skippedArchivedCount = 0;
    const relationsSummary = {
      mediaWithRelations: 0,
      totalRelationsEdges: 0,
      prequelLinksCount: 0,
      sequelLinksCount: 0,
      ambiguousContinuityCount: 0,
    };

    // Estruturas detalhadas para simulação dry-run (sem escrita)
    const simulatedToUpdateMap = new Map();
    const simulatedToInsertMap = new Map();
    const simulatedIgnoredList = [];
    const simulatedAmbiguousList = [];
    const simulatedSeasonsMap = new Map();
    const simulatedSchedulesMap = new Map();
    let currentStageName = syncMode;
    let latestDryRunCursor = null;
    let currentPageExistingIds = [];

    function resolveMediaDisplayName(media) {
      return (
        media?.title?.english?.trim() ||
        media?.title?.romaji?.trim() ||
        media?.title?.native?.trim() ||
        `Anime ${media?.id ?? "?"}`
      );
    }

    function recordAmbiguousMatch(anilistId, reason, candidateIds = [], mediaTitle = null) {
      if (ambiguousMatches.length < 50) {
        ambiguousMatches.push({
          anilistId,
          reason,
          candidateIds: candidateIds.slice(0, 10),
        });
      }
      if (isDryRun) {
        simulatedAmbiguousList.push({
          anilistId,
          title: mediaTitle || `Anime ${anilistId}`,
          reason,
          candidateIds: candidateIds.slice(0, 10),
          stage: currentStageName,
        });
      }
      console.warn(
        `[anilist-sync] Correspondência ambígua ignorada para anilist-${anilistId} (${reason}): candidatos=[${candidateIds.join(", ")}]`
      );
    }

    async function resolveActiveRowByAlias(anilistId, incomingMalId, candidateId, selectCols) {
      if (!hasIdAliasTable) return { row: null, ambiguous: false };
      try {
        const aliasRes = await client.query(
          `SELECT "old_id", "current_id", "anilist_id", "mal_id", "is_dubbed", "archived_at"
           FROM "catalog_anime_id_alias"
           WHERE "archived_at" IS NULL
             AND COALESCE("is_dubbed", false) = false
             AND (
               "old_id" = $1
               OR "old_id" = $2
               OR ($3::int IS NOT NULL AND "anilist_id" = $3)
               OR ($4::int IS NOT NULL AND "mal_id" = $4)
             );`,
          [candidateId, String(anilistId), anilistId, incomingMalId]
        );
        const rows = aliasRes.rows || [];
        if (rows.length === 0) return { row: null, ambiguous: false };

        let frontier = Array.from(
          new Set(
            rows
              .map((r) => (typeof r.current_id === "string" && r.current_id.trim() ? r.current_id.trim() : r.old_id))
              .filter(Boolean)
          )
        );
        const visited = new Set(frontier);
        for (let hop = 0; hop < 10 && frontier.length > 0; hop++) {
          const hopRes = await client.query(
            `SELECT "old_id", "current_id"
             FROM "catalog_anime_id_alias"
             WHERE "archived_at" IS NULL
               AND "old_id" = ANY($1::text[])
               AND "current_id" IS NOT NULL;`,
            [frontier]
          );
          const nextFrontier = [];
          const replacements = new Map();
          for (const hr of hopRes.rows || []) {
            const nextId = typeof hr.current_id === "string" ? hr.current_id.trim() : "";
            if (nextId && nextId !== hr.old_id) {
              replacements.set(hr.old_id, nextId);
              if (!visited.has(nextId)) {
                visited.add(nextId);
                nextFrontier.push(nextId);
              }
            }
          }
          if (replacements.size === 0) break;
          frontier = Array.from(
            new Set(frontier.map((id) => replacements.get(id) ?? id))
          );
          if (nextFrontier.length === 0) break;
        }

        const resolvedIds = Array.from(new Set(frontier));
        if (resolvedIds.length === 0) return { row: null, ambiguous: false };

        const targetRes = await client.query(
          `SELECT ${selectCols}
           FROM "catalog_anime"
           WHERE "id" = ANY($1::text[])${hasArchivedAtCol ? ` AND "archived_at" IS NULL` : ""};`,
          [resolvedIds]
        );
        const activeTargets = (targetRes.rows || []).filter((r) => !rowIsDubbed(r));
        if (activeTargets.length > 1) {
          return {
            row: null,
            ambiguous: true,
            reason: "ambiguous_id_alias",
            candidateIds: activeTargets.map((r) => r.id),
          };
        }
        return { row: activeTargets[0] || null, ambiguous: false };
      } catch {
        return { row: null, ambiguous: false };
      }
    }

    async function resolveActiveRowByTitleFallback(
      media,
      incomingYear,
      incomingFormat,
      incomingMalId,
      selectCols
    ) {
      if (!hasCatalogSchemaIntrospected) return { row: null, ambiguous: false };
      const incomingAliases = collectMediaAliases(media);
      const incomingNormTitles = Array.from(
        new Set(
          [
            media?.title?.romaji,
            media?.title?.english,
            media?.title?.native,
            ...incomingAliases.map((a) => a.alias),
          ]
            .map((t) => normalizeIdentityTitle(t))
            .filter(Boolean)
        )
      );
      if (incomingNormTitles.length === 0) return { row: null, ambiguous: false };

      try {
        const aliasMap = new Map();
        const candidateById = new Map();

        const rawTitlePatterns = Array.from(
          new Set(
            [
              ...incomingNormTitles,
              media?.title?.romaji?.trim().toLowerCase(),
              media?.title?.english?.trim().toLowerCase(),
              media?.title?.native?.trim().toLowerCase(),
              ...incomingAliases.map((a) => a.alias.trim().toLowerCase()),
            ].filter(Boolean)
          )
        );

        const archiveFilter = hasArchivedAtCol ? ` AND "archived_at" IS NULL` : "";
        const yearCond =
          hasYearCol && incomingYear !== null
            ? ` OR ("year" BETWEEN $2 - 1 AND $2 + 1)`
            : "";

        const sqlParams =
          hasYearCol && incomingYear !== null
            ? [rawTitlePatterns, incomingYear]
            : [rawTitlePatterns];

        const titleRes = await client.query(
          `SELECT ${selectCols}
           FROM "catalog_anime"
           WHERE "anilistId" IS NULL${archiveFilter}
             AND (
               ${hasTitleNormCol ? `"title_norm" = ANY($1::text[]) OR ` : ""}LOWER(TRIM("title")) = ANY($1::text[])
               OR LOWER(TRIM(COALESCE("titleRomaji", ''))) = ANY($1::text[])
               OR LOWER(TRIM(COALESCE("titleEnglish", ''))) = ANY($1::text[])
               OR LOWER(TRIM(COALESCE("titleNative", ''))) = ANY($1::text[])${yearCond}
             );`,
          sqlParams
        );

        for (const r of titleRes.rows || []) {
          candidateById.set(r.id, r);
        }

        if (hasAnimeAliasTable) {
          const aaRes = await client.query(
            `SELECT a."anime_id", a."alias_norm"
             FROM "anime_alias" a
             WHERE a."alias_norm" = ANY($1::text[]);`,
            [incomingNormTitles]
          );
          const aliasAnimeIds = [];
          for (const ar of aaRes.rows || []) {
            if (!ar.anime_id) continue;
            if (!aliasMap.has(ar.anime_id)) aliasMap.set(ar.anime_id, new Set());
            if (ar.alias_norm) aliasMap.get(ar.anime_id).add(ar.alias_norm);
            if (!candidateById.has(ar.anime_id)) {
              aliasAnimeIds.push(ar.anime_id);
            }
          }
          if (aliasAnimeIds.length > 0) {
            const extraRes = await client.query(
              `SELECT ${selectCols}
               FROM "catalog_anime"
               WHERE "id" = ANY($1::text[])
                 AND "anilistId" IS NULL${archiveFilter};`,
              [Array.from(new Set(aliasAnimeIds))]
            );
            for (const r of extraRes.rows || []) {
              candidateById.set(r.id, r);
            }
          }
        }

        const incomingSet = new Set(incomingNormTitles);
        const compatible = [];
        for (const r of candidateById.values()) {
          if (rowIsDubbed(r)) continue;
          const rowNorms = [
            normalizeIdentityTitle(r.title),
            normalizeIdentityTitle(r.titleRomaji),
            normalizeIdentityTitle(r.titleEnglish),
            normalizeIdentityTitle(r.titleNative),
            ...Array.from(aliasMap.get(r.id) || []),
          ].filter(Boolean);
          if (!rowNorms.some((n) => incomingSet.has(n))) continue;
          if (
            !isTitleFallbackCompatible(
              {
                titleNorms: incomingNormTitles,
                format: incomingFormat,
                year: incomingYear,
                anilistId: media.id,
                malId: incomingMalId,
              },
              {
                format: hasFormatCol ? r.format : null,
                year: hasYearCol ? r.year : null,
                anilistId: r.anilistId,
                malId: r.malId,
              }
            )
          ) {
            continue;
          }
          compatible.push(r);
        }

        if (compatible.length > 1) {
          return {
            row: null,
            ambiguous: true,
            reason: "ambiguous_title_fallback",
            candidateIds: compatible.map((r) => r.id),
          };
        }
        return { row: compatible[0] || null, ambiguous: false };
      } catch {
        return { row: null, ambiguous: false };
      }
    }

    /**
     * Upsert real (ou simulação dry-run em --test) preservando IDs internos, campos manuais,
     * imagens customizadas, registros arquivados/dublados e proteção contra ambiguidade.
     */
    async function upsertAnime(media) {
      const anilistId = media.id;
      const incomingMalId =
        typeof media.idMal === "number" && media.idMal > 0 ? media.idMal : null;
      const candidateId = `anilist-${anilistId}`;
      const incomingFormat = typeof media.format === "string" ? media.format : null;
      const incomingYear = resolveMediaYear(media);

      const relInfo = extractAniListRelations(media);
      if (relInfo.relations.length > 0) {
        relationsSummary.mediaWithRelations++;
        relationsSummary.totalRelationsEdges += relInfo.relations.length;
        relationsSummary.prequelLinksCount += relInfo.prequels.length;
        relationsSummary.sequelLinksCount += relInfo.sequels.length;
      }
      if (relInfo.hasAmbiguousContinuity) {
        relationsSummary.ambiguousContinuityCount++;
      }

      const selectCols = [
        `"id"`,
        `"cover"`,
        `"banner"`,
        `"title"`,
        `"titleRomaji"`,
        `"titleEnglish"`,
        `"titleNative"`,
        `"synopsis"`,
        `"anilistId"`,
        `"malId"`,
        ...(hasManualFieldsCol ? [`"manual_fields"`] : []),
        ...(hasCountryOfOriginCol ? [`"country_of_origin"`] : []),
        ...(hasFormatCol ? [`"format"`] : []),
        ...(hasYearCol ? [`"year"`] : []),
        ...(hasArchivedAtCol ? [`"archived_at"`] : []),
        ...(hasDuplicateOfIdCol ? [`"duplicate_of_id"`] : []),
      ].join(", ");

      const existingRes = await client.query(
        `SELECT ${selectCols}
         FROM "catalog_anime"
         WHERE "anilistId" = $1
            OR ($2::int IS NOT NULL AND "malId" = $2)
            OR "id" = $3;`,
        [anilistId, incomingMalId, candidateId]
      );

      const matchedRows = existingRes.rows || [];
      const activeNonDubbed = matchedRows.filter(
        (r) => !r.archived_at && !rowIsDubbed(r)
      );

      const exactAnilistRow =
        activeNonDubbed.find((r) => r.anilistId === anilistId) || null;
      const exactIdRow =
        activeNonDubbed.find(
          (r) =>
            r.id === candidateId &&
            (r.anilistId === null ||
              r.anilistId === undefined ||
              r.anilistId === anilistId)
        ) || null;

      let existingRow = exactAnilistRow || exactIdRow || null;

      if (!existingRow) {
        const aliasLookup = await resolveActiveRowByAlias(
          anilistId,
          incomingMalId,
          candidateId,
          selectCols
        );
        if (aliasLookup.ambiguous) {
          recordAmbiguousMatch(
            anilistId,
            aliasLookup.reason,
            aliasLookup.candidateIds,
            resolveMediaDisplayName(media)
          );
          return null;
        }
        existingRow = aliasLookup.row;
      }

      if (!existingRow && incomingMalId !== null) {
        const malMatches = activeNonDubbed.filter(
          (r) =>
            r.malId === incomingMalId &&
            (r.anilistId === null || r.anilistId === undefined) &&
            areFormatsCompatible(incomingFormat, hasFormatCol ? r.format : null) &&
            areYearsCompatible(incomingYear, hasYearCol ? r.year : null)
        );
        if (malMatches.length > 1) {
          recordAmbiguousMatch(
            anilistId,
            "ambiguous_mal_id",
            malMatches.map((r) => r.id),
            resolveMediaDisplayName(media)
          );
          return null;
        }
        existingRow = malMatches[0] || null;
      }

      if (!existingRow) {
        const titleLookup = await resolveActiveRowByTitleFallback(
          media,
          incomingYear,
          incomingFormat,
          incomingMalId,
          selectCols
        );
        if (titleLookup.ambiguous) {
          recordAmbiguousMatch(
            anilistId,
            titleLookup.reason,
            titleLookup.candidateIds,
            resolveMediaDisplayName(media)
          );
          return null;
        }
        existingRow = titleLookup.row;
      }

      if (!existingRow) {
        const archivedBlockingRow = matchedRows.find(
          (r) =>
            Boolean(r.archived_at) &&
            (r.anilistId === anilistId || r.id === candidateId)
        );
        if (archivedBlockingRow) {
          skippedArchivedCount++;
          if (isDryRun) {
            simulatedIgnoredList.push({
              anilistId,
              existingId: archivedBlockingRow.id,
              title: resolveMediaDisplayName(media),
              reason: "archived_row_preserved",
              stage: currentStageName,
            });
          }
          console.log(
            `[anilist-sync] Registro arquivado preservado (${archivedBlockingRow.id}); inserção para anilist-${anilistId} ignorada.`
          );
          return null;
        }
      }

      const resolved = resolveCatalogAnimeFields(media, existingRow);
      const targetId = existingRow ? existingRow.id : resolved.internalId;

      let safeAnilistId = anilistId;
      let safeMalId = incomingMalId;
      const archivedIdsToClearAnilist = [];
      const archivedIdsToClearMal = [];

      for (const r of matchedRows) {
        if (r.id === targetId) continue;
        if (r.archived_at && existingRow) {
          if (safeAnilistId !== null && r.anilistId === safeAnilistId) {
            archivedIdsToClearAnilist.push(r.id);
          }
          if (safeMalId !== null && r.malId === safeMalId) {
            archivedIdsToClearMal.push(r.id);
          }
          continue;
        }
        if (safeAnilistId !== null && r.anilistId === safeAnilistId) {
          safeAnilistId = null;
        }
        if (safeMalId !== null && r.malId === safeMalId) {
          safeMalId = null;
        }
      }

      if (isDryRun) {
        simulatedReadsCount++;
        if (!existingRow) {
          totalInserted++;
          if (!simulatedToInsertMap.has(targetId)) {
            simulatedToInsertMap.set(targetId, {
              id: targetId,
              anilistId,
              malId: safeMalId,
              title: resolved.title,
              format: resolved.format,
              year: resolved.year,
              season: resolved.season,
              status: resolved.status,
              stage: currentStageName,
            });
          }
        } else {
          totalUpdated++;
          currentPageExistingIds.push(targetId);
          if (!simulatedToUpdateMap.has(targetId)) {
            const manualFieldsPreserved = Array.isArray(existingRow.manual_fields)
              ? [...existingRow.manual_fields]
              : [];
            const customCoverPreserved = Boolean(
              existingRow.cover &&
                isValidImageUrl(existingRow.cover) &&
                !isRemoteDefaultCdn(existingRow.cover)
            );
            const customBannerPreserved = Boolean(
              existingRow.banner &&
                isValidImageUrl(existingRow.banner) &&
                !isRemoteDefaultCdn(existingRow.banner)
            );
            simulatedToUpdateMap.set(targetId, {
              id: targetId,
              anilistId,
              malId: safeMalId,
              title: resolved.title,
              format: resolved.format,
              year: resolved.year,
              stage: currentStageName,
              manualFieldsPreserved,
              customImagesPreserved: {
                cover: customCoverPreserved,
                banner: customBannerPreserved,
              },
              hasExistingSeason: null,
            });
          }
        }
        touchedAnimeIds.add(targetId);
        touchedAnimeIds.add(String(anilistId));
        return targetId;
      }

      if (hasArchivedAtCol && archivedIdsToClearAnilist.length > 0) {
        await client.query(
          `UPDATE "catalog_anime"
           SET "anilistId" = NULL
           WHERE "id" = ANY($1::text[])
             AND "archived_at" IS NOT NULL;`,
          [archivedIdsToClearAnilist]
        );
      }
      if (hasArchivedAtCol && archivedIdsToClearMal.length > 0) {
        await client.query(
          `UPDATE "catalog_anime"
           SET "malId" = NULL
           WHERE "id" = ANY($1::text[])
             AND "archived_at" IS NOT NULL;`,
          [archivedIdsToClearMal]
        );
      }

      if (!existingRow) {
        const extraCols = [
          ...(hasTitleNormCol ? [`"title_norm"`] : []),
          ...(hasSearchBlobCol ? [`"search_blob"`] : []),
          ...(hasPopularityCol ? [`"popularity"`] : []),
          ...(hasTrendingCol ? [`"trending"`] : []),
          ...(hasCountryOfOriginCol ? [`"country_of_origin"`] : []),
        ];
        const params = [
          targetId,
          resolved.title,
          safeAnilistId,
          safeMalId,
          resolved.titleRomaji,
          resolved.titleEnglish,
          resolved.titleNative,
          resolved.cover,
          resolved.banner,
          resolved.synopsis,
          resolved.format,
          resolved.status,
          resolved.episodesCount,
          resolved.year,
          resolved.season,
          resolved.genres,
          resolved.trailerId,
          resolved.score,
        ];
        const extraPlaceholders = [];
        for (const col of extraCols) {
          if (col === `"title_norm"`) params.push(resolved.titleNorm);
          else if (col === `"search_blob"`) params.push(resolved.searchBlob);
          else if (col === `"popularity"`) params.push(resolved.popularity);
          else if (col === `"trending"`) params.push(resolved.trending);
          else if (col === `"country_of_origin"`) params.push(resolved.countryOfOrigin);
          extraPlaceholders.push(`$${params.length}`);
        }

        const extraColSql = extraCols.length > 0 ? `, ${extraCols.join(", ")}` : "";
        const extraValSql =
          extraPlaceholders.length > 0 ? `, ${extraPlaceholders.join(", ")}` : "";

        await client.query(
          `INSERT INTO "catalog_anime" (
             "id", "title", "anilistId", "malId", "titleRomaji", "titleEnglish", "titleNative",
             "cover", "banner", "synopsis", "format", "status", "episodesCount", "year", "season",
             "genres", "trailerId", "score", "manual_fields"${extraColSql}, "createdAt", "updatedAt"
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
             $16, $17, $18, '{}'::text[]${extraValSql}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
           )
           ON CONFLICT ("id") DO NOTHING;`,
          params
        );
        totalInserted++;
      } else {
        const params = [
          targetId,
          resolved.title,
          resolved.titleRomaji,
          resolved.titleEnglish,
          resolved.titleNative,
          resolved.cover,
          resolved.banner,
          resolved.synopsis,
          resolved.format,
          resolved.status,
          resolved.episodesCount,
          resolved.year,
          resolved.season,
          resolved.genres,
          resolved.trailerId,
          resolved.score,
          safeAnilistId,
          safeMalId,
        ];
        const extraUpdates = [];
        if (hasTitleNormCol) {
          params.push(resolved.titleNorm);
          extraUpdates.push(`"title_norm" = $${params.length}`);
        }
        if (hasSearchBlobCol) {
          params.push(resolved.searchBlob);
          extraUpdates.push(`"search_blob" = $${params.length}`);
        }
        if (hasPopularityCol) {
          params.push(resolved.popularity);
          extraUpdates.push(`"popularity" = COALESCE($${params.length}, "popularity")`);
        }
        if (hasTrendingCol) {
          params.push(resolved.trending);
          extraUpdates.push(`"trending" = COALESCE($${params.length}, "trending")`);
        }
        if (hasCountryOfOriginCol) {
          params.push(resolved.countryOfOrigin);
          extraUpdates.push(
            `"country_of_origin" = COALESCE(NULLIF($${params.length}, ''), "country_of_origin")`,
          );
        }

        const extraUpdateSql =
          extraUpdates.length > 0 ? `,\n             ${extraUpdates.join(",\n             ")}` : "";

        await client.query(
          `UPDATE "catalog_anime" SET
             "title" = COALESCE($2, "title"),
             "titleRomaji" = COALESCE($3, "titleRomaji"),
             "titleEnglish" = COALESCE($4, "titleEnglish"),
             "titleNative" = COALESCE($5, "titleNative"),
             "cover" = COALESCE($6, "cover"),
             "banner" = COALESCE($7, "banner"),
             "synopsis" = COALESCE($8, "synopsis"),
             "format" = COALESCE($9, "format"),
             "status" = COALESCE($10, "status"),
             "episodesCount" = COALESCE($11, "episodesCount"),
             "year" = COALESCE($12, "year"),
             "season" = COALESCE($13, "season"),
             "genres" = CASE WHEN array_length($14::text[], 1) > 0 THEN $14::text[] ELSE "genres" END,
             "trailerId" = COALESCE($15, "trailerId"),
             "score" = COALESCE($16, "score"),
             "anilistId" = COALESCE("anilistId", $17),
             "malId" = COALESCE("malId", $18)${extraUpdateSql},
             "updatedAt" = CURRENT_TIMESTAMP
           WHERE "id" = $1${hasArchivedAtCol ? ` AND "archived_at" IS NULL` : ""};`,
          params
        );
        totalUpdated++;
      }

      // Cria temporada padrão APENAS se o anime ainda não possuir temporadas cadastradas (preserva temporadas personalizadas)
      await client.query(
        `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
         SELECT $1, 1, 'Temporada 1', 1
         WHERE NOT EXISTS (
           SELECT 1 FROM "catalog_season" WHERE "animeId" = $1
         )
         ON CONFLICT ("animeId", "number") DO NOTHING;`,
        [targetId]
      );

      if (hasAnimeAliasTable) {
        const aliasesToPersist = collectMediaAliases(media);
        if (aliasesToPersist.length > 0) {
          const aliasValues = [];
          const aliasParams = [targetId];
          for (const entry of aliasesToPersist) {
            aliasParams.push(entry.alias, entry.aliasNorm);
            const idxA = aliasParams.length - 1;
            const idxN = aliasParams.length;
            aliasValues.push(`($1, $${idxA}, $${idxN})`);
          }
          await client.query(
            `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
             VALUES ${aliasValues.join(", ")}
             ON CONFLICT ("anime_id", "alias_norm") DO NOTHING;`,
            aliasParams
          );
        }
      }

      if (hasTagsCol && Array.isArray(media.tags) && media.tags.length > 0) {
        const normalizedTags = Array.from(
          new Set(
            media.tags
              .filter((t) => t && t.isMediaSpoiler !== true && typeof t.name === "string" && t.name.trim())
              .map((t) => t.name.trim().slice(0, 128))
          )
        );
        if (normalizedTags.length > 0) {
          try {
            await client.query(
              `UPDATE "catalog_anime"
               SET "tags" = CASE WHEN array_length("tags", 1) IS NULL THEN $2::text[] ELSE "tags" END
               WHERE "id" = $1;`,
              [targetId, normalizedTags]
            );
          } catch {
            // Ignora em tabelas sem suporte a tags
          }
        }
      }

      if (hasCatalogStudioTable && hasAnimeStudioTable && Array.isArray(media.studios?.nodes)) {
        const studioNames = Array.from(
          new Set(
            media.studios.nodes
              .map((s) => (typeof s?.name === "string" ? s.name.trim() : ""))
              .filter(Boolean)
          )
        );
        for (const studioName of studioNames) {
          try {
            const existingSt = await client.query(
              `SELECT "id" FROM "catalog_studio" WHERE LOWER(TRIM("name")) = LOWER(TRIM($1)) LIMIT 1;`,
              [studioName]
            );
            let studioId = existingSt.rows?.[0]?.id;
            if (!studioId) {
              const slug = studioName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "studio";
              const insSt = await client.query(
                `INSERT INTO "catalog_studio" ("id", "name", "createdAt", "updatedAt")
                 VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                 ON CONFLICT ("name") DO UPDATE SET "updatedAt" = CURRENT_TIMESTAMP
                 RETURNING "id";`,
                [`studio-${slug}`, studioName]
              );
              studioId = insSt.rows?.[0]?.id ?? `studio-${slug}`;
            }
            await client.query(
              `INSERT INTO "anime_studio" ("animeId", "studioId", "isMain", "createdAt")
               VALUES ($1, $2, true, CURRENT_TIMESTAMP)
               ON CONFLICT ("animeId", "studioId") DO NOTHING;`,
              [targetId, studioId]
            );
          } catch {
            // Ignora falha pontual de estúdio em bancos simplificados
          }
        }
      }

      touchedAnimeIds.add(targetId);
      touchedAnimeIds.add(String(anilistId));
      return targetId;
    }

    async function upsertScheduleEntry(item, internalId) {
      if (!internalId) {
        if (isDryRun && item?.media?.id) {
          simulatedIgnoredList.push({
            anilistId: item.media.id,
            existingId: null,
            title: resolveMediaDisplayName(item.media),
            reason: "schedule_skipped_target_unresolved",
            stage: "schedule",
          });
        }
        return;
      }
      if (isDryRun) {
        importedSchedulesCount++;
        const epNumber = item.episode;
        const anilistId = item.media.id;
        const airingDate = new Date(item.airingAt * 1000).toISOString();
        const schedId = `sched-${anilistId}-${epNumber}`;
        if (!simulatedSchedulesMap.has(schedId)) {
          simulatedSchedulesMap.set(schedId, {
            id: schedId,
            anilistId,
            animeId: internalId,
            title: resolveMediaDisplayName(item.media),
            episode: epNumber,
            airingAt: airingDate,
          });
        }
        return;
      }
      const epNumber = item.episode;
      const anilistId = item.media.id;
      const airingDate = new Date(item.airingAt * 1000).toISOString();
      const schedId = `sched-${anilistId}-${epNumber}`;
      const timeUntilAiring = item.timeUntilAiring ?? null;

      await client.query(
        `INSERT INTO "catalog_airing_schedule" (
           "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring", "createdAt", "updatedAt"
         ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT ("anilistId", "episode") DO UPDATE
         SET
           "animeId" = EXCLUDED."animeId",
           "airingAt" = EXCLUDED."airingAt",
           "timeUntilAiring" = EXCLUDED."timeUntilAiring",
           "updatedAt" = CURRENT_TIMESTAMP;`,
        [schedId, anilistId, internalId, epNumber, airingDate, timeUntilAiring]
      );
      importedSchedulesCount++;
    }

    // =========================================================================
    // MODO --test: Execução segura DRY-RUN / SOMENTE LEITURA com limite global
    // =========================================================================
    if (isTestRun) {
      const globalLimit = limitParam ?? 5;
      const remaining = () => Math.max(0, globalLimit - totalProcessed);

      const mediaBudget =
        globalLimit >= 3 ? Math.max(1, globalLimit - 2) : globalLimit;
      const seasonBudget = globalLimit >= 2 ? 1 : 0;

      console.log(
        `[anilist-sync] [DRY-RUN] 1/3 Testando consulta de mídia (budget: ${mediaBudget}, global: ${globalLimit})...`
      );
      const mediaData = await requestAniList(MEDIA_LIST_QUERY, {
        page: 1,
        perPage: Math.min(mediaBudget, 10),
        sort:
          syncMode === "initial" || syncMode === "full"
            ? ["TRENDING_DESC", "POPULARITY_DESC"]
            : ["UPDATED_AT_DESC"],
      });
      const mPage = mediaData?.Page;
      if (!mPage || !Array.isArray(mPage.media)) {
        throw new Error("[DRY-RUN] Resposta inválida da AniList na consulta de mídia.");
      }
      for (const media of mPage.media) {
        if (totalProcessed >= globalLimit) break;
        if (totalProcessed >= mediaBudget && remaining() <= seasonBudget + 1) break;
        totalProcessed++;
        await upsertAnime(media);
      }

      if (remaining() > 0 && httpRequestsCount < MAX_TEST_REQUESTS) {
        if (syncMode === "announcements") {
          const announcedBudget =
            remaining() >= 2 ? Math.max(1, remaining() - 1) : remaining();
          console.log(
            `[anilist-sync] [DRY-RUN] 2/3 Testando consulta de anúncios NOT_YET_RELEASED (budget: ${announcedBudget})...`
          );
          const annData = await requestAniList(ANNOUNCED_MEDIA_QUERY, {
            page: 1,
            perPage: Math.min(announcedBudget, 10),
            sort: ["ID_DESC"],
          });
          const aMediaPage = annData?.Page;
          if (!aMediaPage || !Array.isArray(aMediaPage.media)) {
            throw new Error("[DRY-RUN] Resposta inválida da AniList na consulta de anúncios.");
          }
          let annTaken = 0;
          for (const media of aMediaPage.media) {
            if (totalProcessed >= globalLimit || annTaken >= announcedBudget) break;
            annTaken++;
            totalProcessed++;
            await upsertAnime(media);
          }
        } else {
          const nowYear = nowProvider().getUTCFullYear();
          const nowMonth = nowProvider().getUTCMonth();
          const currentSeason =
            nowMonth <= 2
              ? "WINTER"
              : nowMonth <= 5
                ? "SPRING"
                : nowMonth <= 8
                  ? "SUMMER"
                  : "FALL";
          const seasBudgetForCall =
            remaining() >= 2 ? Math.max(1, remaining() - 1) : remaining();

          console.log(
            `[anilist-sync] [DRY-RUN] 2/3 Testando temporada ${currentSeason} ${nowYear} (budget: ${seasBudgetForCall})...`
          );
          const seasData = await requestAniList(SEASON_QUERY, {
            season: currentSeason,
            year: nowYear,
            page: 1,
            perPage: Math.min(seasBudgetForCall, 10),
          });
          const sPage = seasData?.Page;
          if (!sPage || !Array.isArray(sPage.media)) {
            throw new Error("[DRY-RUN] Resposta inválida da AniList na consulta de temporada.");
          }
          let seasTaken = 0;
          for (const media of sPage.media) {
            if (totalProcessed >= globalLimit || seasTaken >= seasBudgetForCall) break;
            seasTaken++;
            totalProcessed++;
            await upsertAnime(media);
          }
        }
      }

      if (remaining() > 0 && httpRequestsCount < MAX_TEST_REQUESTS) {
        if (syncMode === "announcements") {
          const futureCombos = buildFutureSeasonCombinations(nowProvider());
          const targetCombo = futureCombos[Math.min(1, futureCombos.length - 1)] || futureCombos[0];
          const futureBudget = remaining();
          console.log(
            `[anilist-sync] [DRY-RUN] 3/3 Testando temporada futura ${targetCombo.season} ${targetCombo.year} (budget: ${futureBudget})...`
          );
          const futureData = await requestAniList(SEASON_QUERY, {
            season: targetCombo.season,
            year: targetCombo.year,
            page: 1,
            perPage: Math.min(futureBudget, 10),
          });
          const fPage = futureData?.Page;
          if (!fPage || !Array.isArray(fPage.media)) {
            throw new Error("[DRY-RUN] Resposta inválida da AniList na temporada futura.");
          }
          for (const media of fPage.media) {
            if (totalProcessed >= globalLimit) break;
            totalProcessed++;
            await upsertAnime(media);
          }
        } else {
          const nowSec = Math.floor(nowProvider().getTime() / 1000);
          const endSec = nowSec + 14 * 86400;
          const schedBudget = remaining();
          console.log(
            `[anilist-sync] [DRY-RUN] 3/3 Testando calendário (janela 14d UTC, budget: ${schedBudget})...`
          );
          const schedData = await requestAniList(AIRING_SCHEDULE_QUERY, {
            start: nowSec,
            end: endSec,
            page: 1,
            perPage: Math.min(schedBudget, 10),
          });
          const aPage = schedData?.Page;
          if (!aPage || !Array.isArray(aPage.airingSchedules)) {
            throw new Error("[DRY-RUN] Resposta inválida da AniList no calendário.");
          }
          for (const item of aPage.airingSchedules) {
            if (totalProcessed >= globalLimit) break;
            if (!item.media || !item.airingAt || !item.episode) continue;
            totalProcessed++;
            const internalId = await upsertAnime(item.media);
            await upsertScheduleEntry(item, internalId);
          }
        }
      }

      console.log("\n=======================================================");
      console.log("[anilist-sync] [DRY-RUN] RELATÓRIO DO MODO --test:");
      console.log(`  - Executado: Advisory Lock 849201, leitura de admin_settings/schema, ${httpRequestsCount} requisições AniList, ${simulatedReadsCount} verificações SELECT em catalog_anime.`);
      console.log(`  - Simulado (ZERO escritas): ${totalInserted} inserções, ${totalUpdated} atualizações, ${importedSchedulesCount} entradas de calendário, checkpoint/marcadores e invalidação Redis.`);
      console.log(`  - Registros processados (limite global ${globalLimit}): ${totalProcessed}`);
      console.log("=======================================================\n");

      return {
        status: "dry_run_success",
        mode: syncMode,
        dryRun: true,
        globalLimit,
        httpRequestsCount,
        totalProcessed,
        simulatedInserted: totalInserted,
        simulatedUpdated: totalUpdated,
        simulatedSchedulesCount: importedSchedulesCount,
        ambiguousMatchesCount: ambiguousMatches.length,
        ambiguousMatches,
        skippedArchivedCount,
        relationsSummary,
        touchedAnimeIds: Array.from(touchedAnimeIds),
        timestampUpdated: false,
      };
    }

    // =========================================================================
    // EXECUÇÃO REAL (ANNOUNCEMENTS / FULL / INITIAL / INCREMENTAL COM CHECKPOINT)
    // =========================================================================
    const currentYear = nowProvider().getUTCFullYear();
    const seasonCombos =
      syncMode === "announcements"
        ? buildFutureSeasonCombinations(nowProvider())
        : buildSeasonCombinations(currentYear);

    const stageList =
      syncMode === "schedule"
        ? SCHEDULE_STAGES
        : syncMode === "announcements"
          ? ANNOUNCEMENTS_STAGES
          : syncMode === "full"
            ? FULL_STAGES
            : syncMode === "initial"
              ? INITIAL_STAGES
              : INCREMENTAL_STAGES;

    const externalDryRunCursor =
      isFullDryRun &&
      options.dryRunCursor &&
      typeof options.dryRunCursor === "object" &&
      !Array.isArray(options.dryRunCursor)
        ? options.dryRunCursor
        : null;
    const effectiveCheckpoint = isFullDryRun ? externalDryRunCursor : savedCheckpoint;

    const activeCheckpointValid =
      effectiveCheckpoint &&
      (!effectiveCheckpoint.mode || effectiveCheckpoint.mode === syncMode) &&
      stageList.includes(effectiveCheckpoint.stage);

    const resumeStage = activeCheckpointValid ? effectiveCheckpoint.stage : stageList[0];
    const resumeStageIdx = Math.max(0, stageList.indexOf(resumeStage));
    const resumePage = activeCheckpointValid
      ? Math.max(1, Number(effectiveCheckpoint.page) || 1)
      : 1;
    const resumeSeasonIndex = activeCheckpointValid
      ? Math.max(0, Number(effectiveCheckpoint.seasonIndex) || 0)
      : 0;
    const floorTimestamp =
      activeCheckpointValid &&
      Number.isFinite(Number(effectiveCheckpoint.startedAt)) &&
      Number(effectiveCheckpoint.startedAt) > 0
        ? Math.floor(Number(effectiveCheckpoint.startedAt))
        : runStartTime;

    if (activeCheckpointValid) {
      console.log(
        `[anilist-sync] Retomando ${isFullDryRun ? "simulação" : "execução anterior"} a partir da etapa '${resumeStage}' (página ${resumePage}, temporadaIdx ${resumeSeasonIndex}).`
      );
    }

    async function saveCheckpointOrCursor(cp) {
      if (isFullDryRun) {
        latestDryRunCursor = cp;
        return;
      }
      await upsertAdminSetting("anilist_sync_checkpoint", cp);
    }

    async function syncExistingSeasonsForPage() {
      if (!isDryRun || currentPageExistingIds.length === 0) {
        currentPageExistingIds = [];
        return;
      }
      const uniqueIds = Array.from(new Set(currentPageExistingIds));
      currentPageExistingIds = [];
      try {
        const seasExistRes = await client.query(
          `SELECT DISTINCT "animeId" FROM "catalog_season" WHERE "animeId" = ANY($1::text[]);`,
          [uniqueIds]
        );
        const existingSet = new Set((seasExistRes.rows || []).map((r) => r.animeId));
        for (const id of uniqueIds) {
          const entry = simulatedToUpdateMap.get(id);
          if (entry) {
            entry.hasExistingSeason = existingSet.has(id);
          }
        }
      } catch {
        // Ignore if catalog_season table is unavailable in simplified test DB
      }
    }

    function recordApiError(stage, info = {}) {
      const msg = String(info.message || "Erro desconhecido na API AniList")
        .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[REDACTED_DB_URL]")
        .replace(/rediss?:\/\/[^\s]+/gi, "[REDACTED_REDIS_URL]")
        .slice(0, 300);
      if (apiDiagnostics.errors.length < 100) {
        apiDiagnostics.errors.push({
          stage,
          ...(info.page !== undefined ? { page: info.page } : {}),
          ...(info.season !== undefined ? { season: info.season } : {}),
          status: info.status ?? null,
          message: msg,
          at: new Date().toISOString(),
        });
      }
    }

    async function reportProgress(stage, page, seasonIndex = 0) {
      if (!onProgress) return;
      try {
        await onProgress({
          mode: syncMode,
          stage,
          page,
          seasonIndex,
          totalProcessed,
          totalInserted,
          totalUpdated,
          importedSchedulesCount,
        });
      } catch {
        // Ignora falhas de notificação de progresso para não interromper a sincronização
      }
    }

    /**
     * Executa uma etapa paginada de listagem AniList (MEDIA_LIST_QUERY ou ANNOUNCED_MEDIA_QUERY).
     */
    async function runMediaStage({
      stageName,
      query = MEDIA_LIST_QUERY,
      sort,
      maxPages,
      perPage = 50,
      startPage = 1,
      useCutoff = false,
      strictPagination = false,
    }) {
      currentStageName = stageName;
      const hadIncompleteBeforeStage = hasIncompleteSync;
      console.log(
        `[anilist-sync] Etapa '${stageName}' (sort: ${sort.join(",")}, startPage: ${startPage}, maxPages: ${maxPages}${useCutoff ? `, cutoffSec: ${cutoffSec}` : ""})...`
      );
      let page = startPage;
      let pagesProcessed = 0;
      let hasNextPage = true;
      let reachedCutoff = false;
      const absMaxPage = isFullDryRun && !strictPagination ? maxPages : Infinity;

      while (hasNextPage && pagesProcessed < maxPages && page <= absMaxPage) {
        let data;
        try {
          data = await requestAniList(query, {
            page,
            perPage,
            sort,
          });
        } catch (reqErr) {
          if (!isFullDryRun) throw reqErr;
          const statusMatch = String(reqErr?.message || "").match(/HTTP error (\d{3})/);
          recordApiError(stageName, {
            page,
            status: statusMatch ? Number(statusMatch[1]) : null,
            message: reqErr?.message || String(reqErr),
          });
          hasIncompleteSync = true;
          hasNextPage = false;
          break;
        }
        const pageData = data?.Page;
        if (!pageData || !Array.isArray(pageData.media)) {
          const invalidErr = new Error(
            `Resposta inválida da AniList na etapa '${stageName}' (página ${page}).`
          );
          if (!isFullDryRun) throw invalidErr;
          recordApiError(stageName, { page, message: invalidErr.message });
          hasIncompleteSync = true;
          hasNextPage = false;
          break;
        }

        if (pageData.media.length === 0) {
          hasNextPage = false;
          break;
        }

        const hitLimitParam = () => limitParam !== null && totalProcessed >= limitParam;

        if (!isDryRun) {
          await client.query("BEGIN");
        }
        try {
          for (const media of pageData.media) {
            if (
              useCutoff &&
              cutoffSec > 0 &&
              typeof media.updatedAt === "number" &&
              media.updatedAt < cutoffSec
            ) {
              reachedCutoff = true;
              break;
            }
            if (hitLimitParam()) break;
            totalProcessed++;
            await upsertAnime(media);
          }

          await syncExistingSeasonsForPage();

          hasNextPage = reachedCutoff
            ? false
            : Boolean(pageData.pageInfo?.hasNextPage);

          const reachedLimitNow = hitLimitParam();
          const hasRemainingPagesInStage =
            strictPagination || (pagesProcessed + 1 < maxPages && page < absMaxPage);
          const shouldSaveNextPageCheckpoint =
            (isFullDryRun || (!hadIncompleteBeforeStage && !hasIncompleteSync)) &&
            hasNextPage &&
            !reachedLimitNow &&
            hasRemainingPagesInStage;

          if (shouldSaveNextPageCheckpoint) {
            await saveCheckpointOrCursor({
              mode: syncMode,
              stage: stageName,
              page: page + 1,
              seasonIndex: 0,
              startedAt: floorTimestamp,
              updatedAt: Date.now(),
            });
          }

          if (!isDryRun) {
            await client.query("COMMIT");
          }
        } catch (txErr) {
          if (!isDryRun) {
            await client.query("ROLLBACK").catch(() => {});
          }
          throw txErr;
        }

        pagesProcessed++;
        await reportProgress(stageName, page, 0);

        if (reachedCutoff || hitLimitParam()) {
          break;
        }
        if (hasNextPage && pagesProcessed < maxPages && page < absMaxPage && isTimeBudgetExceeded()) {
          pausedByTimeBudget = true;
          break;
        }
        page++;
      }

      if (
        !pausedByTimeBudget &&
        hasNextPage &&
        !(limitParam && totalProcessed >= limitParam) &&
        (strictPagination || (isFullDryRun && page > absMaxPage))
      ) {
        const msg = `Limite de ${maxPages} páginas atingido na etapa '${stageName}' com hasNextPage ainda verdadeiro.`;
        if (strictPagination) {
          console.error(`[anilist-sync] ERRO: ${msg}`);
          hasIncompleteSync = true;
        }
        if (isFullDryRun && apiDiagnostics.limitWarnings.length < 50) {
          apiDiagnostics.limitWarnings.push(msg);
        }
      }

      // Avança checkpoint/cursor para a próxima etapa somente se nenhuma etapa marcou execução incompleta (ou sempre no full dry-run)
      if (!pausedByTimeBudget && (isFullDryRun || (!hadIncompleteBeforeStage && !hasIncompleteSync))) {
        const nextStageIdx = stageList.indexOf(stageName) + 1;
        if (nextStageIdx < stageList.length) {
          await saveCheckpointOrCursor({
            mode: syncMode,
            stage: stageList[nextStageIdx],
            page: 1,
            seasonIndex: 0,
            startedAt: floorTimestamp,
            updatedAt: Date.now(),
          });
          if (isTimeBudgetExceeded()) {
            pausedByTimeBudget = true;
          }
        } else if (isFullDryRun) {
          latestDryRunCursor = null;
        }
      }
    }

    /**
     * Executa cobertura de temporadas por estação/ano com checkpoint por temporada/página.
     */
    async function runSeasonsStage({
      stageName = "seasons",
      startSeasonIndex = 0,
      startPage = 1,
      perPage = 50,
      maxSeasonPages = 25,
    }) {
      currentStageName = stageName;
      const hadIncompleteBeforeStage = hasIncompleteSync;
      console.log(
        `[anilist-sync] Etapa '${stageName}' (iniciando em índice ${startSeasonIndex}/${seasonCombos.length}, página ${startPage})...`
      );
      let firstFailureCheckpoint = null;

      for (let idx = startSeasonIndex; idx < seasonCombos.length; idx++) {
        const { season: seas, year: yr } = seasonCombos[idx];
        const seasonKey = `${seas}-${yr}`;
        if (isDryRun && !simulatedSeasonsMap.has(seasonKey)) {
          simulatedSeasonsMap.set(seasonKey, {
            season: seas,
            year: yr,
            pagesFetched: 0,
            mediaCount: 0,
            hasNextPage: false,
          });
        }
        let seasonPage = idx === startSeasonIndex ? startPage : 1;
        let seasonPagesProcessed = 0;
        let seasonHasNext = true;
        const absMaxSeasonPage = isFullDryRun ? maxSeasonPages : Infinity;

        try {
          while (seasonHasNext && seasonPagesProcessed < maxSeasonPages && seasonPage <= absMaxSeasonPage) {
            const seasData = await requestAniList(SEASON_QUERY, {
              season: seas,
              year: yr,
              page: seasonPage,
              perPage,
            });
            const sPage = seasData?.Page;
            if (!sPage || !Array.isArray(sPage.media)) {
              throw new Error(
                `Resposta inválida da AniList na temporada ${seas} ${yr} (página ${seasonPage}).`
              );
            }

            if (sPage.media.length === 0) {
              seasonHasNext = false;
              break;
            }

            if (isDryRun) {
              const sEntry = simulatedSeasonsMap.get(seasonKey);
              if (sEntry) {
                sEntry.pagesFetched += 1;
                sEntry.mediaCount += sPage.media.length;
                sEntry.hasNextPage = Boolean(sPage.pageInfo?.hasNextPage);
              }
            }

            if (!isDryRun) {
              await client.query("BEGIN");
            }
            try {
              for (const media of sPage.media) {
                if (isFullDryRun) totalProcessed++;
                await upsertAnime(media);
              }
              await syncExistingSeasonsForPage();
              seasonHasNext = Boolean(sPage.pageInfo?.hasNextPage);
              if (
                (isFullDryRun ||
                  (!hadIncompleteBeforeStage &&
                    !hasIncompleteSync &&
                    !firstFailureCheckpoint)) &&
                seasonHasNext &&
                (!isFullDryRun ||
                  (seasonPagesProcessed + 1 < maxSeasonPages &&
                    seasonPage < absMaxSeasonPage))
              ) {
                await saveCheckpointOrCursor({
                  mode: syncMode,
                  stage: stageName,
                  page: seasonPage + 1,
                  seasonIndex: idx,
                  startedAt: floorTimestamp,
                  updatedAt: Date.now(),
                });
              }
              if (!isDryRun) {
                await client.query("COMMIT");
              }
            } catch (seasTxErr) {
              if (!isDryRun) {
                await client.query("ROLLBACK").catch(() => {});
              }
              throw seasTxErr;
            }

            seasonPagesProcessed++;
            seasonPage++;
            await reportProgress(stageName, seasonPage - 1, idx);

            if (
              (isFullDryRun || (!hasIncompleteSync && !firstFailureCheckpoint)) &&
              seasonHasNext &&
              seasonPagesProcessed < maxSeasonPages &&
              seasonPage <= absMaxSeasonPage &&
              isTimeBudgetExceeded()
            ) {
              pausedByTimeBudget = true;
              break;
            }
          }

          if (pausedByTimeBudget) {
            break;
          }

          if (seasonHasNext) {
            const msg = `Limite de ${maxSeasonPages} páginas atingido na temporada ${seas} ${yr} com hasNextPage ainda verdadeiro.`;
            console.error(`[anilist-sync] ERRO: ${msg}`);
            if (isFullDryRun && apiDiagnostics.limitWarnings.length < 50) {
              apiDiagnostics.limitWarnings.push(msg);
            }
            hasIncompleteSync = true;
            if (!firstFailureCheckpoint) {
              firstFailureCheckpoint = {
                stage: stageName,
                seasonIndex: idx,
                page: seasonPage,
              };
            }
            if (isFullDryRun && idx + 1 < seasonCombos.length) {
              await saveCheckpointOrCursor({
                mode: syncMode,
                stage: stageName,
                page: 1,
                seasonIndex: idx + 1,
                startedAt: floorTimestamp,
                updatedAt: Date.now(),
              });
              if (isTimeBudgetExceeded()) {
                pausedByTimeBudget = true;
                break;
              }
            }
          } else if (
            (isFullDryRun ||
              (!hadIncompleteBeforeStage &&
                !hasIncompleteSync &&
                !firstFailureCheckpoint)) &&
            idx + 1 < seasonCombos.length
          ) {
            await saveCheckpointOrCursor({
              mode: syncMode,
              stage: stageName,
              page: 1,
              seasonIndex: idx + 1,
              startedAt: floorTimestamp,
              updatedAt: Date.now(),
            });
            if (isTimeBudgetExceeded()) {
              pausedByTimeBudget = true;
              break;
            }
          }
        } catch (seasErr) {
          console.error(
            `[anilist-sync] ERRO na importação da temporada ${seas} ${yr}:`,
            seasErr?.message || seasErr
          );
          if (isFullDryRun) {
            const statusMatch = String(seasErr?.message || "").match(/HTTP error (\d{3})/);
            recordApiError(stageName, {
              season: seasonKey,
              page: seasonPage,
              status: statusMatch ? Number(statusMatch[1]) : null,
              message: seasErr?.message || String(seasErr),
            });
          }
          hasIncompleteSync = true;
          if (!firstFailureCheckpoint) {
            firstFailureCheckpoint = {
              stage: stageName,
              seasonIndex: idx,
              page: seasonPage,
            };
          }
        }
      }

      if ((isFullDryRun || !hadIncompleteBeforeStage) && !pausedByTimeBudget) {
        if (firstFailureCheckpoint && !isFullDryRun) {
          await saveCheckpointOrCursor({
            mode: syncMode,
            stage: stageName,
            page: firstFailureCheckpoint.page,
            seasonIndex: firstFailureCheckpoint.seasonIndex,
            startedAt: floorTimestamp,
            updatedAt: Date.now(),
          });
        } else if (!hasIncompleteSync || isFullDryRun) {
          const nextStageIdx = stageList.indexOf(stageName) + 1;
          if (nextStageIdx < stageList.length) {
            await saveCheckpointOrCursor({
              mode: syncMode,
              stage: stageList[nextStageIdx],
              page: 1,
              seasonIndex: 0,
              startedAt: floorTimestamp,
              updatedAt: Date.now(),
            });
            if (isTimeBudgetExceeded()) {
              pausedByTimeBudget = true;
            }
          } else if (isFullDryRun) {
            latestDryRunCursor = null;
          }
        }
      }
    }

    /**
     * Executa importação completa de Airing Schedules (horizonte configurável, padrão 90 dias) para catalog_airing_schedule.
     */
    async function runScheduleStage({ startPage = 1, maxSchedulePages = 30 }) {
      currentStageName = "schedule";
      const hadIncompleteBeforeStage = hasIncompleteSync;
      console.log(
        `[anilist-sync] Etapa 'schedule' (janela de -1 a +${scheduleDaysForward} dias UTC, iniciando página ${startPage})...`
      );
      const nowSec = Math.floor(nowProvider().getTime() / 1000);
      const startSec = Math.max(0, nowSec - 86400);
      const endSec = nowSec + scheduleDaysForward * 86400;
      let schedulePage = startPage;
      let schedulePagesProcessed = 0;
      let scheduleHasNext = true;
      const absMaxSchedulePage = isFullDryRun ? maxSchedulePages : Infinity;

      try {
        while (scheduleHasNext && schedulePagesProcessed < maxSchedulePages && schedulePage <= absMaxSchedulePage) {
          const schedData = await requestAniList(AIRING_SCHEDULE_QUERY, {
            start: startSec,
            end: endSec,
            page: schedulePage,
            perPage: 50,
          });
          const sPage = schedData?.Page;
          if (!sPage || !Array.isArray(sPage.airingSchedules)) {
            throw new Error(
              `Resposta inválida da AniList no calendário (página ${schedulePage}).`
            );
          }

          if (sPage.airingSchedules.length === 0) {
            scheduleHasNext = false;
            break;
          }

          if (!isDryRun) {
            await client.query("BEGIN");
          }
          try {
            for (const item of sPage.airingSchedules) {
              if (!item.media || !item.airingAt || !item.episode) continue;
              if (isFullDryRun) totalProcessed++;
              const internalId = await upsertAnime(item.media);
              await upsertScheduleEntry(item, internalId);
            }
            await syncExistingSeasonsForPage();
            scheduleHasNext = Boolean(sPage.pageInfo?.hasNextPage);
            if (
              (isFullDryRun || (!hadIncompleteBeforeStage && !hasIncompleteSync)) &&
              scheduleHasNext &&
              (!isFullDryRun ||
                (schedulePagesProcessed + 1 < maxSchedulePages &&
                  schedulePage < absMaxSchedulePage))
            ) {
              await saveCheckpointOrCursor({
                mode: syncMode,
                stage: "schedule",
                page: schedulePage + 1,
                seasonIndex: 0,
                startedAt: floorTimestamp,
                updatedAt: Date.now(),
              });
            }
            if (!isDryRun) {
              await client.query("COMMIT");
            }
          } catch (schedTxErr) {
            if (!isDryRun) {
              await client.query("ROLLBACK").catch(() => {});
            }
            throw schedTxErr;
          }

          schedulePagesProcessed++;
          schedulePage++;
          await reportProgress("schedule", schedulePage - 1, 0);

          if (
            scheduleHasNext &&
            schedulePagesProcessed < maxSchedulePages &&
            schedulePage <= absMaxSchedulePage &&
            isTimeBudgetExceeded()
          ) {
            pausedByTimeBudget = true;
            break;
          }
        }

        if (!pausedByTimeBudget && scheduleHasNext) {
          const msg = `Limite de ${maxSchedulePages} páginas atingido no calendário com hasNextPage ainda verdadeiro.`;
          console.error(`[anilist-sync] ERRO: ${msg}`);
          if (isFullDryRun && apiDiagnostics.limitWarnings.length < 50) {
            apiDiagnostics.limitWarnings.push(msg);
          }
          hasIncompleteSync = true;
        } else if (!pausedByTimeBudget && isFullDryRun) {
          latestDryRunCursor = null;
        }
      } catch (schedErr) {
        console.error(
          "[anilist-sync] ERRO ao importar Airing Schedules:",
          schedErr?.message || schedErr
        );
        if (isFullDryRun) {
          const statusMatch = String(schedErr?.message || "").match(/HTTP error (\d{3})/);
          recordApiError("schedule", {
            page: schedulePage,
            status: statusMatch ? Number(statusMatch[1]) : null,
            message: schedErr?.message || String(schedErr),
          });
        }
        hasIncompleteSync = true;
      }
    }

    // Execução sequencial das etapas conforme o modo (schedule / announcements / full / initial / incremental)
    const initialLimits = options.fullLimits ?? options.initialLimits ?? {};
    const incrementalLimits = options.incrementalLimits ?? {};
    const announcementsLimits = options.announcementsLimits ?? {};
    const scheduleLimits = options.scheduleLimits ?? {};

    if (syncMode === "schedule") {
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= SCHEDULE_STAGES.indexOf("schedule")) {
        await runScheduleStage({
          startPage: resumeStage === "schedule" ? resumePage : 1,
          maxSchedulePages: scheduleLimits.maxSchedulePages ?? 60,
        });
      }
    } else if (syncMode === "announcements") {
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= ANNOUNCEMENTS_STAGES.indexOf("incremental")) {
        const hasAnnCutoff = cutoffSec > 0;
        await runMediaStage({
          stageName: "incremental",
          query: MEDIA_LIST_QUERY,
          sort: ["UPDATED_AT_DESC"],
          maxPages: announcementsLimits.incrementalPages ?? (hasAnnCutoff ? 50 : 10),
          perPage: 50,
          startPage: resumeStage === "incremental" ? resumePage : 1,
          useCutoff: hasAnnCutoff,
          strictPagination: hasAnnCutoff,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= ANNOUNCEMENTS_STAGES.indexOf("announced_new")) {
        await runMediaStage({
          stageName: "announced_new",
          query: ANNOUNCED_MEDIA_QUERY,
          sort: ["ID_DESC"],
          maxPages: announcementsLimits.announcedPages ?? 5,
          perPage: 50,
          startPage: resumeStage === "announced_new" ? resumePage : 1,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= ANNOUNCEMENTS_STAGES.indexOf("future_seasons")) {
        await runSeasonsStage({
          stageName: "future_seasons",
          startSeasonIndex: resumeStage === "future_seasons" ? resumeSeasonIndex : 0,
          startPage: resumeStage === "future_seasons" ? resumePage : 1,
          perPage: 50,
          maxSeasonPages: announcementsLimits.seasonPages ?? 15,
        });
      }
    } else if (syncMode === "initial" || syncMode === "full") {
      const stagesRef = syncMode === "full" ? FULL_STAGES : INITIAL_STAGES;
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= stagesRef.indexOf("trending")) {
        await runMediaStage({
          stageName: "trending",
          sort: ["TRENDING_DESC", "POPULARITY_DESC"],
          maxPages: initialLimits.trendingPages ?? 10,
          perPage: 50,
          startPage: resumeStage === "trending" ? resumePage : 1,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= stagesRef.indexOf("popular")) {
        await runMediaStage({
          stageName: "popular",
          sort: ["POPULARITY_DESC"],
          maxPages: initialLimits.popularPages ?? 20,
          perPage: 50,
          startPage: resumeStage === "popular" ? resumePage : 1,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= stagesRef.indexOf("top")) {
        await runMediaStage({
          stageName: "top",
          sort: ["SCORE_DESC"],
          maxPages: initialLimits.topPages ?? 10,
          perPage: 50,
          startPage: resumeStage === "top" ? resumePage : 1,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= stagesRef.indexOf("recent")) {
        await runMediaStage({
          stageName: "recent",
          sort: ["UPDATED_AT_DESC"],
          maxPages: initialLimits.recentPages ?? 5,
          perPage: 50,
          startPage: resumeStage === "recent" ? resumePage : 1,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= stagesRef.indexOf("seasons")) {
        await runSeasonsStage({
          stageName: "seasons",
          startSeasonIndex: resumeStage === "seasons" ? resumeSeasonIndex : 0,
          startPage: resumeStage === "seasons" ? resumePage : 1,
          perPage: 50,
          maxSeasonPages: initialLimits.seasonPages ?? 15,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= stagesRef.indexOf("schedule")) {
        await runScheduleStage({
          startPage: resumeStage === "schedule" ? resumePage : 1,
          maxSchedulePages: initialLimits.schedulePages ?? 30,
        });
      }
    } else {
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= INCREMENTAL_STAGES.indexOf("incremental")) {
        await runMediaStage({
          stageName: "incremental",
          sort: ["UPDATED_AT_DESC"],
          maxPages: incrementalLimits.incrementalPages ?? 50,
          perPage: 50,
          startPage: resumeStage === "incremental" ? resumePage : 1,
          useCutoff: true,
          strictPagination: true,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= INCREMENTAL_STAGES.indexOf("trending_refresh")) {
        await runMediaStage({
          stageName: "trending_refresh",
          sort: ["TRENDING_DESC", "POPULARITY_DESC"],
          maxPages: incrementalLimits.trendingPages ?? 2,
          perPage: 50,
          startPage: resumeStage === "trending_refresh" ? resumePage : 1,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= INCREMENTAL_STAGES.indexOf("popular_refresh")) {
        await runMediaStage({
          stageName: "popular_refresh",
          sort: ["POPULARITY_DESC"],
          maxPages: incrementalLimits.popularPages ?? 2,
          perPage: 50,
          startPage: resumeStage === "popular_refresh" ? resumePage : 1,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= INCREMENTAL_STAGES.indexOf("seasons")) {
        await runSeasonsStage({
          stageName: "seasons",
          startSeasonIndex: resumeStage === "seasons" ? resumeSeasonIndex : 0,
          startPage: resumeStage === "seasons" ? resumePage : 1,
          perPage: 50,
          maxSeasonPages: incrementalLimits.seasonPages ?? 25,
        });
      }
      if ((isFullDryRun || !hasIncompleteSync) && !pausedByTimeBudget && resumeStageIdx <= INCREMENTAL_STAGES.indexOf("schedule")) {
        await runScheduleStage({
          startPage: resumeStage === "schedule" ? resumePage : 1,
          maxSchedulePages: incrementalLimits.schedulePages ?? 30,
        });
      }
    }

    console.log(
      `[anilist-sync] Entradas de calendário em catalog_airing_schedule: ${importedSchedulesCount}`
    );

    // 4. Atualizar marcadores de conclusão SOMENTE se todas as etapas tiveram sucesso integral e NÃO for dry-run
    if (!isDryRun && !hasIncompleteSync && !pausedByTimeBudget) {
      await client.query("BEGIN");
      try {
        if (syncMode === "schedule") {
          await upsertAdminSetting(
            "anilist_sync_schedule_last_timestamp",
            String(floorTimestamp)
          );
        } else if (syncMode === "initial" || syncMode === "full") {
          await upsertAdminSetting("anilist_sync_initial_completed", "true");
          await upsertAdminSetting("anilist_sync_last_timestamp", String(floorTimestamp));
          await upsertAdminSetting(
            "anilist_sync_announcements_last_timestamp",
            String(floorTimestamp)
          );
          await upsertAdminSetting(
            "anilist_sync_schedule_last_timestamp",
            String(floorTimestamp)
          );
        } else if (syncMode === "announcements") {
          await upsertAdminSetting(
            "anilist_sync_announcements_last_timestamp",
            String(floorTimestamp)
          );
        } else {
          await upsertAdminSetting("anilist_sync_last_timestamp", String(floorTimestamp));
          await upsertAdminSetting(
            "anilist_sync_schedule_last_timestamp",
            String(floorTimestamp)
          );
        }
        await upsertAdminSetting("anilist_sync_last_summary", {
          mode: syncMode,
          completedAt: Date.now(),
          totalProcessed,
          totalInserted,
          totalUpdated,
          importedSchedulesCount,
          scheduleDaysForward,
          ambiguousMatchesCount: ambiguousMatches.length,
          skippedArchivedCount,
          relationsSummary,
        });
        await deleteAdminSetting("anilist_sync_checkpoint");
        await client.query("COMMIT");
      } catch (markerErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw markerErr;
      }

      console.log("\n=======================================================");
      console.log(
        `[anilist-sync] SUCESSO (${syncMode}): Sincronização concluída na íntegra!`
      );
      console.log(
        `[anilist-sync] Títulos processados: ${totalProcessed} | Inseridos: ${totalInserted} | Atualizados: ${totalUpdated}`
      );
      console.log("=======================================================\n");
    } else if (!isDryRun && pausedByTimeBudget && !hasIncompleteSync) {
      console.log("\n=======================================================");
      console.log(
        `[anilist-sync] PAUSA CONTROLADA (${syncMode}): Orçamento de tempo da etapa atingido; checkpoint preservado para continuação imediata.`
      );
      console.log("=======================================================\n");
    } else if (!isDryRun) {
      console.error("\n=======================================================");
      console.error(
        "[anilist-sync] ERRO: Sincronização INCOMPLETA. Marcadores finais NÃO foram avançados; checkpoint preservado para retomada."
      );
      console.error(
        `[anilist-sync] Parcial -> Processados: ${totalProcessed} | Inseridos: ${totalInserted} | Atualizados: ${totalUpdated}`
      );
      console.error("=======================================================\n");
    }

    // 5. Invalidação seletiva no Upstash Redis por base (PUBLIC 1 / PUBLIC 2 / PUBLIC 3, sem tocar INTERNAL e sem fallback)
    if (!isDryRun && (redisPublic1 || redisPublic2 || redisPublic3) && !pausedByTimeBudget) {
      console.log(
        "[anilist-sync] Invalidando caches seletivos no Upstash Redis via SCAN e contadores atômicos..."
      );
      const CHUNK_DEL = 100;

      // PUBLIC 3: calendário público, agenda e programação de episódios
      if (redisPublic3) {
        try {
          await redisPublic3.incr("hikari:calendar:gen:v1");
          await redisPublic3.incr("hikari:calendar:news:gen:v1");
          const calendarPatterns = [
            "hikari:calendar:today:v1:*",
            "hikari:calendar:week:v1:*",
            "hikari:calendar:news:v1:*",
            "calendar:*",
            "calendar:proxy:*",
            "calendar:week:*",
          ];
          for (const pattern of calendarPatterns) {
            await scanAndDeleteByPattern(redisPublic3, pattern);
          }
        } catch (redisErr) {
          console.warn(
            "[anilist-sync] Aviso: Falha ao invalidar Redis PUBLIC 3 (calendário, fail-open preservado):",
            redisErr?.message || redisErr
          );
        }
      }

      // PUBLIC 2: detalhes de animes, episódios públicos paginados, opções de catálogo e visibilidade pública
      if (redisPublic2) {
        try {
          const detailDirectKeys = [
            "hikari:public:visibility:v1",
            "hikari:public:visibility:v1:src:turso",
            "hikari:catalog:anime-options:v1",
            "hikari:catalog:anime-options:v1:src:turso",
          ];
          const detailGenKeys = [
            "hikari:catalog:detail:gen:global:v1",
            "hikari:catalog:detail:gen:global:v1:src:turso",
            "hikari:public:visibility:gen:v1",
            "hikari:public:visibility:gen:v1:src:turso",
            "hikari:episodes:public:paginated:gen:v1",
            "hikari:episodes:public:paginated:gen:v1:src:turso",
            "hikari:catalog:anime-options:gen:v1",
            "hikari:catalog:anime-options:gen:v1:src:turso",
          ];
          for (const genKey of detailGenKeys) {
            await redisPublic2.incr(genKey);
          }
          if (touchedAnimeIds.size > 0 && touchedAnimeIds.size <= 500) {
            for (const id of touchedAnimeIds) {
              await redisPublic2.incr(`hikari:catalog:detail:gen:id:v1:${id}`);
              await redisPublic2.incr(`hikari:catalog:detail:gen:id:v1:${id}:src:turso`);
              detailDirectKeys.push(
                `hikari:catalog:detail:v1:${id}`,
                `hikari:catalog:detail:v1:${id}:src:turso`
              );
            }
          }
          for (let i = 0; i < detailDirectKeys.length; i += CHUNK_DEL) {
            await redisPublic2.del(...detailDirectKeys.slice(i, i + CHUNK_DEL));
          }
          await scanAndDeleteByPattern(redisPublic2, "hikari:catalog:detail:v1:*");
        } catch (redisErr) {
          console.warn(
            "[anilist-sync] Aviso: Falha ao invalidar Redis PUBLIC 2 (detalhes, fail-open preservado):",
            redisErr?.message || redisErr
          );
        }
      }

      // PUBLIC 1: catálogo, busca, Home, Trending, Hero e sitemap
      if (redisPublic1) {
        try {
          const public1GenKeys = [
            "hikari:catalog:index:gen:v1",
            "hikari:catalog:index:gen:v1:src:turso",
            "hikari:catalog:search:gen:v1",
            "hikari:catalog:search:gen:v1:src:turso",
            "hikari:search:public:gen:v1",
            "hikari:search:public:gen:v1:src:turso",
            "hikari:browse:gen:v1",
            "hikari:browse:gen:v1:src:turso",
            "hikari:sitemap:gen:v1",
            "hikari:sitemap:gen:v1:src:turso",
            "hikari:home:recently-added:gen:v1",
            "hikari:home:recently-added:gen:v1:src:turso",
            "hikari:catalog:episodes:public:gen:v1",
            "hikari:catalog:episodes:public:gen:v3",
            "hikari:catalog:episodes:public:gen:v3:src:turso",
            "hikari:home:episodes:gen:v1",
            "hikari:home:episodes:gen:v3",
            "hikari:home:episodes:gen:v3:src:turso",
          ];
          for (const envName of ["production", "preview", "development"]) {
            public1GenKeys.push(
              `hikari:${envName}:home:hero-banner:gen:v4`,
              `hikari:${envName}:home:hero-banner:gen:v4:src:turso`,
              `hikari:${envName}:home:hero-candidates:gen:v1`,
              `hikari:${envName}:home:hero-candidates:gen:v1:src:turso`,
              `hikari:${envName}:home:trending:gen:v3`,
              `hikari:${envName}:home:trending:gen:v3:src:turso`,
              `hikari:${envName}:home:trending-candidates:gen:v1`,
              `hikari:${envName}:home:trending-candidates:gen:v1:src:turso`,
              `hikari:${envName}:home:calendar-signals:gen:v1`
            );
          }
          for (const genKey of public1GenKeys) {
            await redisPublic1.incr(genKey);
          }

          const public1DirectKeys = [
            "hikari:catalog:index:v1",
            "hikari:catalog:index:v2",
            "hikari:catalog:index:v2:src:turso",
            "hikari:catalog:badges:v1",
            "hikari:home:episodes:v1",
            "hikari:home:episodes:v3",
            "hikari:home:episodes:v3:src:turso",
            "hikari:catalog:episodes:public:v1",
            "hikari:catalog:episodes:public:v3",
            "hikari:catalog:episodes:public:v3:src:turso",
            "hikari:home:recently-added:v1",
            "hikari:home:recently-added:v1:src:turso",
            "hikari:sitemap:animes:v1",
            "hikari:sitemap:animes:v1:src:turso",
          ];
          for (let i = 0; i < public1DirectKeys.length; i += CHUNK_DEL) {
            await redisPublic1.del(...public1DirectKeys.slice(i, i + CHUNK_DEL));
          }

          const public1Patterns = [
            "hikari:home:today-raw:v1:*",
            "hikari:catalog:search:v1:*",
            "hikari:home:catalog:v1:*",
            "hikari:home:season:v1:*",
          ];
          for (const pattern of public1Patterns) {
            await scanAndDeleteByPattern(redisPublic1, pattern);
          }
        } catch (redisErr) {
          console.warn(
            "[anilist-sync] Aviso: Falha ao invalidar Redis PUBLIC 1 (catálogo/home, fail-open preservado):",
            redisErr?.message || redisErr
          );
        }
      }

      console.log(
        "[anilist-sync] Invalidação seletiva no Upstash Redis concluída via SCAN."
      );
    }

    const touchedIdsList = Array.from(touchedAnimeIds);

    if (isFullDryRun) {
      const toUpdate = Array.from(simulatedToUpdateMap.values());
      const toInsert = Array.from(simulatedToInsertMap.values());
      const seasonsList = Array.from(simulatedSeasonsMap.values());
      const schedulesList = Array.from(simulatedSchedulesMap.values());
      let wouldCreateDefaultSeasonCount = toInsert.length;
      let existingSeasonsPreservedCount = 0;
      for (const upd of toUpdate) {
        if (upd.hasExistingSeason === true) existingSeasonsPreservedCount++;
        else if (upd.hasExistingSeason === false) wouldCreateDefaultSeasonCount++;
      }

      const nextCursor = pausedByTimeBudget ? latestDryRunCursor : null;
      const dryRunReport = {
        readOnlyVerified: true,
        summary: {
          totalProcessed,
          uniqueAnimeCount: toUpdate.length + toInsert.length,
          wouldUpdateCount: toUpdate.length,
          wouldInsertCount: toInsert.length,
          ignoredCount: simulatedIgnoredList.length,
          ambiguousCount: simulatedAmbiguousList.length,
          identifiedSeasonsCount: seasonsList.length,
          wouldCreateDefaultSeasonCount,
          existingSeasonsPreservedCount,
          identifiedSchedulesCount: schedulesList.length,
        },
        items: {
          toUpdate,
          toInsert,
          ignored: simulatedIgnoredList,
          ambiguous: simulatedAmbiguousList,
          seasons: seasonsList,
          schedules: schedulesList,
        },
        apiDiagnostics: {
          httpRequestsCount,
          ...apiDiagnostics,
        },
        stageProgress: {
          currentStage: currentStageName,
          stageList,
          seasonCombosTotal: seasonCombos.length,
        },
      };

      console.log("\n=======================================================");
      console.log(
        `[anilist-sync] [FULL DRY-RUN] Lote concluído (${pausedByTimeBudget ? "pausado por orçamento de tempo" : "finalizado"}) — ZERO gravações!`
      );
      console.log(
        `[anilist-sync] Simulado -> Atualizar: ${toUpdate.length} | Novos: ${toInsert.length} | Ignorados: ${simulatedIgnoredList.length} | Ambíguos: ${simulatedAmbiguousList.length} | Temporadas: ${seasonsList.length} | Calendário: ${schedulesList.length}`
      );
      console.log("=======================================================\n");

      return {
        status: pausedByTimeBudget
          ? "dry_run_paused"
          : hasIncompleteSync
            ? "dry_run_partial"
            : "dry_run_success",
        mode: syncMode,
        dryRun: true,
        readOnlyVerified: true,
        paused: pausedByTimeBudget,
        completed: !pausedByTimeBudget,
        incomplete: hasIncompleteSync,
        nextCursor,
        httpRequestsCount,
        totalProcessed,
        totalInserted: toInsert.length,
        totalUpdated: toUpdate.length,
        importedSchedulesCount: schedulesList.length,
        ambiguousMatchesCount: simulatedAmbiguousList.length,
        ambiguousMatches,
        skippedArchivedCount,
        relationsSummary,
        touchedAnimeIds: touchedIdsList,
        timestampUpdated: false,
        dryRunReport,
      };
    }

    if (pausedByTimeBudget && !hasIncompleteSync) {
      return {
        status: "paused_checkpoint",
        mode: syncMode,
        dryRun: false,
        paused: true,
        httpRequestsCount,
        totalProcessed,
        totalInserted,
        totalUpdated,
        importedSchedulesCount,
        ambiguousMatchesCount: ambiguousMatches.length,
        ambiguousMatches,
        skippedArchivedCount,
        relationsSummary,
        touchedAnimeIds: touchedIdsList,
        timestampUpdated: false,
      };
    }

    if (hasIncompleteSync) {
      throw new Error(
        "Sincronização da AniList incompleta devido a falha de etapa ou limite de paginação. Checkpoint preservado e anilist_sync_last_timestamp não avançado."
      );
    }

    return {
      status: "success",
      mode: syncMode,
      dryRun: false,
      httpRequestsCount,
      totalProcessed,
      totalInserted,
      totalUpdated,
      importedSchedulesCount,
      ambiguousMatchesCount: ambiguousMatches.length,
      ambiguousMatches,
      skippedArchivedCount,
      relationsSummary,
      touchedAnimeIds: touchedIdsList,
      timestampUpdated: true,
      initialCompleted: true,
    };
  } catch (err) {
    console.error(
      "[anilist-sync] ERRO CRÍTICO na sincronização (marcador preservado):",
      err?.message || err
    );
    throw err;
  } finally {
    if (hasLock) {
      try {
        await client.query("SELECT pg_advisory_unlock($1);", [ADVISORY_LOCK_ID]);
        console.log(
          `[anilist-sync] Advisory Lock ${ADVISORY_LOCK_ID} liberado.`
        );
      } catch {
        // ignore unlock error on disconnect
      }
    }
    client.release();
    if (ownsPool) {
      await pool.end();
    }
  }
}

const isDirectRun =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  runSync()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error("[anilist-sync] Falha fatal:", err?.message || err);
      process.exit(1);
    });
}

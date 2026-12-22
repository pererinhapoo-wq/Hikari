import { createHash } from "node:crypto";
import type { Client } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import {
  TursoError,
  executeTursoCatalogQuery,
  type TursoCatalogEnvInput,
} from "@/lib/turso-catalog";
import type { TursoSyncEntity } from "@/lib/turso-sync.server";

export type TursoIntegrityEntity = TursoSyncEntity;

export const TURSO_INTEGRITY_ENTITIES: readonly TursoIntegrityEntity[] = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "episode_sources",
  "catalog_anime_id_alias",
  "anime_alias",
] as const;

export interface TursoIntegrityCompareOptions {
  /**
   * Proteção explícita contra execução acidental contra o Neon antes da restauração.
   * Deve ser `true` para consultar HIKARI ADMIN real. Em testes offline com `neonSql` mockado,
   * não é obrigatório.
   */
  allowNeonRead?: boolean;
  neonSql?: Sql;
  clientOverride?: Client | null;
  envOverride?: TursoCatalogEnvInput;
  timeoutMs?: number;
  batchSize?: number;
  sampleLimit?: number;
}

export interface IntegrityBatchHashEntry {
  batchIndex: number;
  rowCount: number;
  firstKey: string;
  lastKey: string;
  neonHash: string;
  tursoHash: string;
  match: boolean;
}

export interface EntityIntegrityReport {
  entity: TursoIntegrityEntity;
  ok: boolean;
  neonTotalCount: number;
  neonSyncEligibleCount: number;
  tursoCount: number;
  countMatch: boolean;
  missingIds: string[];
  missingCount: number;
  extraIds: string[];
  extraCount: number;
  neonDuplicateKeys: string[];
  tursoDuplicateKeys: string[];
  hashMatch: boolean;
  neonTableHash: string;
  tursoTableHash: string;
  batchesCompared: number;
  mismatchedBatches: IntegrityBatchHashEntry[];
  mismatchedRowKeysSample: string[];
  mismatchedRowCount: number;
  warnings: string[];
  errors: string[];
}

export interface IntegrityOrphanReport {
  neon: {
    seasonsWithoutAnime: string[];
    episodesWithoutAnime: string[];
    sourcesWithoutEpisode: string[];
    aliasesWithoutAnime: string[];
    idAliasesMissingCurrentAnime: string[];
  };
  turso: {
    seasonsWithoutAnime: string[];
    episodesWithoutAnime: string[];
    sourcesWithoutEpisode: string[];
    aliasesWithoutAnime: string[];
    idAliasesMissingCurrentAnime: string[];
  };
  totalNeonOrphans: number;
  totalTursoOrphans: number;
}

export interface IntegrityVisibilityBreakdown {
  neon: {
    animeTotal: number;
    animeHidden: number;
    animeArchived: number;
    animeCountryCn: number;
    animeActiveNonHidden: number;
    episodesTotal: number;
    episodesPublished: number;
    episodesUnpublished: number;
  };
  turso: {
    animeTotal: number;
    animeHidden: number;
    animeArchived: number;
    animeCountryCn: number;
    animeActiveNonHidden: number;
    episodesTotal: number;
    episodesPublished: number;
    episodesUnpublished: number;
  };
  unpublishedEpisodesPresentAsPublishedInTurso: string[];
  sourcesForUnpublishedEpisodesInTurso: number;
}

export interface IntegrityExternalIdParity {
  neonCounts: {
    withAnilistId: number;
    withMalId: number;
    withKitsuId: number;
  };
  tursoCounts: {
    withAnilistId: number;
    withMalId: number;
    withKitsuId: number;
  };
  neonDuplicates: {
    anilistId: number[];
    malId: number[];
    kitsuId: number[];
  };
  tursoDuplicates: {
    anilistId: number[];
    malId: number[];
    kitsuId: number[];
  };
  mismatchedAnimeIds: string[];
  match: boolean;
}

export interface NeonTursoIntegrityReport {
  ok: boolean;
  checkedAt: string;
  batchSize: number;
  entities: Record<TursoIntegrityEntity, EntityIntegrityReport>;
  orphans: IntegrityOrphanReport;
  visibility: IntegrityVisibilityBreakdown;
  externalIds: IntegrityExternalIdParity;
  criticalIssues: string[];
  warnings: string[];
}

function assertServerOnly(): void {
  if (typeof window !== "undefined") {
    throw new TursoError(
      "Comparação de integridade Neon↔Turso é exclusiva do servidor.",
      "SERVER_ONLY",
    );
  }
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const str = String(value).trim();
  if (!str) return null;
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return str;
}

function normalizeNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function normalizeNullableInteger(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

function normalizeRequiredInteger(value: unknown, fallback = 0): number {
  const num = normalizeNullableInteger(value);
  return num !== null ? num : fallback;
}

function normalizeBit(value: unknown, defaultBit: 0 | 1 = 0): 0 | 1 {
  if (value === null || value === undefined) return defaultBit;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value !== 0 ? 1 : 0;
  const s = String(value).trim().toLowerCase();
  if (s === "1" || s === "true" || s === "t") return 1;
  if (s === "0" || s === "false" || s === "f") return 0;
  return defaultBit;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const val = obj[key];
      if (val !== undefined) {
        sorted[key] = canonicalizeJsonValue(val);
      }
    }
    return sorted;
  }
  return value;
}

function normalizeCanonicalJsonString(
  value: unknown,
  fallbackJson: string,
): string {
  if (value === null || value === undefined) return fallbackJson;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallbackJson;
    try {
      return JSON.stringify(canonicalizeJsonValue(JSON.parse(trimmed)));
    } catch {
      return fallbackJson;
    }
  }
  try {
    return JSON.stringify(canonicalizeJsonValue(value));
  } catch {
    return fallbackJson;
  }
}

function normalizeStringArrayJson(value: unknown): string {
  if (Array.isArray(value)) {
    return JSON.stringify(value.map((item) => String(item)));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "[]";
    if (trimmed.startsWith("[")) {
      return normalizeCanonicalJsonString(trimmed, "[]");
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return "[]";
      const items = inner
        .split(",")
        .map((part) => part.trim().replace(/^"(.*)"$/, "$1"))
        .filter(Boolean);
      return JSON.stringify(items);
    }
  }
  return "[]";
}

function normalizeAnimeCanonical(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id: String(raw.id),
    title: String(raw.title ?? ""),
    anilistId: normalizeNullableInteger(raw.anilistId),
    malId: normalizeNullableInteger(raw.malId),
    kitsuId: normalizeNullableInteger(raw.kitsuId),
    titleRomaji: normalizeNullableString(raw.titleRomaji),
    titleEnglish: normalizeNullableString(raw.titleEnglish),
    titleNative: normalizeNullableString(raw.titleNative),
    cover: normalizeNullableString(raw.cover),
    banner: normalizeNullableString(raw.banner),
    synopsis: normalizeNullableString(raw.synopsis),
    format: normalizeNullableString(raw.format),
    status: normalizeNullableString(raw.status),
    episodesCount: normalizeNullableInteger(raw.episodesCount),
    year: normalizeNullableInteger(raw.year),
    season: normalizeNullableString(raw.season),
    genres: normalizeStringArrayJson(raw.genres),
    trailerId: normalizeNullableString(raw.trailerId),
    title_norm: normalizeNullableString(raw.title_norm),
    search_blob: normalizeNullableString(raw.search_blob),
    hidden: normalizeBit(raw.hidden, 0),
    score: normalizeNullableInteger(raw.score),
    popularity: normalizeNullableInteger(raw.popularity),
    trending: normalizeNullableInteger(raw.trending),
    archived_at: normalizeIsoTimestamp(raw.archived_at),
    episode_history: normalizeCanonicalJsonString(raw.episode_history, "[]"),
    country_of_origin: normalizeNullableString(raw.country_of_origin),
    duplicate_of_id: normalizeNullableString(raw.duplicate_of_id),
    createdAt: normalizeIsoTimestamp(raw.createdAt),
    updatedAt: normalizeIsoTimestamp(raw.updatedAt),
  };
}

function normalizeSeasonCanonical(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  return {
    animeId: String(raw.animeId),
    number: normalizeRequiredInteger(raw.number, 1),
    title: normalizeNullableString(raw.title),
    position: normalizeRequiredInteger(raw.position, 0),
    createdAt: normalizeIsoTimestamp(raw.createdAt),
  };
}

function normalizeEpisodeCanonical(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const rawAudio = normalizeNullableString(raw.audio);
  const validAudio = rawAudio === "sub" || rawAudio === "dub" ? rawAudio : null;
  return {
    id: String(raw.id),
    animeId: String(raw.animeId),
    seasonNumber: normalizeRequiredInteger(raw.seasonNumber, 1),
    number: normalizeRequiredInteger(raw.number, 0),
    title: normalizeNullableString(raw.title),
    thumbnail: normalizeNullableString(raw.thumbnail),
    duration: normalizeNullableString(raw.duration),
    synopsis: normalizeNullableString(raw.synopsis),
    videoUrl: normalizeNullableString(raw.videoUrl),
    videoUrl2: normalizeNullableString(raw.videoUrl2),
    videoUrl3: normalizeNullableString(raw.videoUrl3),
    videoUrl4: normalizeNullableString(raw.videoUrl4),
    videoUrl5: normalizeNullableString(raw.videoUrl5),
    hikari_player_episode_id: normalizeNullableString(
      raw.hikari_player_episode_id,
    ),
    audio: validAudio,
    opening_start_seconds: normalizeNullableInteger(raw.opening_start_seconds),
    opening_end_seconds: normalizeNullableInteger(raw.opening_end_seconds),
    badge_lancamento: normalizeBit(raw.badge_lancamento, 0),
    badge_novo: normalizeBit(raw.badge_novo, 0),
    badge_final: normalizeBit(raw.badge_final, 0),
    published: normalizeBit(raw.published, 1),
    publishedAt: normalizeIsoTimestamp(raw.publishedAt),
    createdAt: normalizeIsoTimestamp(raw.createdAt),
    updatedAt: normalizeIsoTimestamp(raw.updatedAt),
  };
}

function normalizeEpisodeSourceCanonical(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id: String(raw.id),
    episode_id: String(raw.episode_id),
    provider: String(raw.provider ?? ""),
    external_id: String(raw.external_id ?? ""),
    lang: String(raw.lang ?? "sub"),
    quality: normalizeNullableString(raw.quality),
    priority: normalizeRequiredInteger(raw.priority, 0),
    status: String(raw.status ?? "active"),
    fail_count: normalizeRequiredInteger(raw.fail_count, 0),
    last_checked_at: normalizeIsoTimestamp(raw.last_checked_at),
    name_path: normalizeNullableString(raw.name_path),
    url_path: normalizeNullableString(raw.url_path),
    img_url: normalizeNullableString(raw.img_url),
    page_url: normalizeNullableString(raw.page_url),
    direct_url: normalizeNullableString(raw.direct_url),
    resolved_at: normalizeIsoTimestamp(raw.resolved_at),
    created_at: normalizeIsoTimestamp(raw.created_at),
  };
}

function normalizeIdAliasCanonical(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  return {
    old_id: String(raw.old_id),
    current_id: normalizeNullableString(raw.current_id),
    anilist_id: normalizeNullableInteger(raw.anilist_id),
    mal_id: normalizeNullableInteger(raw.mal_id),
    kitsu_id: normalizeNullableInteger(raw.kitsu_id),
    title_norm: normalizeNullableString(raw.title_norm),
    format: normalizeNullableString(raw.format),
    year: normalizeNullableInteger(raw.year),
    is_dubbed: normalizeBit(raw.is_dubbed, 0),
    episode_history: normalizeCanonicalJsonString(raw.episode_history, "[]"),
    archived_at: normalizeIsoTimestamp(raw.archived_at),
    created_at: normalizeIsoTimestamp(raw.created_at),
    updated_at: normalizeIsoTimestamp(raw.updated_at),
  };
}

function normalizeAnimeAliasCanonical(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  return {
    anime_id: String(raw.anime_id),
    alias: String(raw.alias ?? ""),
    alias_norm: String(raw.alias_norm ?? ""),
  };
}

function stableRowHash(row: Record<string, unknown>): string {
  const canonical = canonicalizeJsonValue(row);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function hashGroup(entries: Array<{ key: string; rowHash: string }>): string {
  const h = createHash("sha256");
  for (const item of entries) {
    h.update(`${item.key}=${item.rowHash}\n`);
  }
  return h.digest("hex");
}

function indexNormalizedRows(
  rows: Record<string, unknown>[],
  keyExtractor: (row: Record<string, unknown>) => string,
  normalizer: (raw: Record<string, unknown>) => Record<string, unknown>,
): {
  map: Map<string, { key: string; row: Record<string, unknown>; rowHash: string }>;
  duplicates: string[];
  sortedKeys: string[];
} {
  const map = new Map<
    string,
    { key: string; row: Record<string, unknown>; rowHash: string }
  >();
  const duplicates: string[] = [];

  for (const raw of rows) {
    const norm = normalizer(raw);
    const key = keyExtractor(norm);
    if (map.has(key)) {
      duplicates.push(key);
      continue;
    }
    map.set(key, {
      key,
      row: norm,
      rowHash: stableRowHash(norm),
    });
  }

  const sortedKeys = Array.from(map.keys()).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return { map, duplicates, sortedKeys };
}

function compareEntitySets(params: {
  entity: TursoIntegrityEntity;
  neonRawRows: Record<string, unknown>[];
  neonSyncEligibleRows: Record<string, unknown>[];
  tursoRows: Record<string, unknown>[];
  keyExtractor: (row: Record<string, unknown>) => string;
  normalizer: (raw: Record<string, unknown>) => Record<string, unknown>;
  batchSize: number;
  sampleLimit: number;
  extraWarnings?: string[];
  extraErrors?: string[];
}): EntityIntegrityReport {
  const neonRawIndexed = indexNormalizedRows(
    params.neonRawRows,
    params.keyExtractor,
    params.normalizer,
  );
  const neonEligibleIndexed = indexNormalizedRows(
    params.neonSyncEligibleRows,
    params.keyExtractor,
    params.normalizer,
  );
  const tursoIndexed = indexNormalizedRows(
    params.tursoRows,
    params.keyExtractor,
    params.normalizer,
  );

  const missingIds: string[] = [];
  for (const key of neonEligibleIndexed.sortedKeys) {
    if (!tursoIndexed.map.has(key)) {
      missingIds.push(key);
    }
  }

  const extraIds: string[] = [];
  for (const key of tursoIndexed.sortedKeys) {
    if (!neonEligibleIndexed.map.has(key)) {
      extraIds.push(key);
    }
  }

  const unionKeys = Array.from(
    new Set([...neonEligibleIndexed.sortedKeys, ...tursoIndexed.sortedKeys]),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const neonBatchEntries: Array<{ key: string; rowHash: string }> = [];
  const tursoBatchEntries: Array<{ key: string; rowHash: string }> = [];
  const mismatchedRowKeys: string[] = [];

  for (const key of unionKeys) {
    const nItem = neonEligibleIndexed.map.get(key);
    const tItem = tursoIndexed.map.get(key);
    if (nItem) {
      neonBatchEntries.push({ key, rowHash: nItem.rowHash });
    }
    if (tItem) {
      tursoBatchEntries.push({ key, rowHash: tItem.rowHash });
    }
    if (!nItem || !tItem || nItem.rowHash !== tItem.rowHash) {
      mismatchedRowKeys.push(key);
    }
  }

  const neonTableHash = hashGroup(neonBatchEntries);
  const tursoTableHash = hashGroup(tursoBatchEntries);
  const hashMatch = neonTableHash === tursoTableHash;

  const mismatchedBatches: IntegrityBatchHashEntry[] = [];
  let batchesCompared = 0;

  for (let i = 0; i < unionKeys.length; i += params.batchSize) {
    const batchKeys = unionKeys.slice(i, i + params.batchSize);
    const nSlice: Array<{ key: string; rowHash: string }> = [];
    const tSlice: Array<{ key: string; rowHash: string }> = [];
    for (const key of batchKeys) {
      const nItem = neonEligibleIndexed.map.get(key);
      const tItem = tursoIndexed.map.get(key);
      if (nItem) nSlice.push({ key, rowHash: nItem.rowHash });
      if (tItem) tSlice.push({ key, rowHash: tItem.rowHash });
    }
    const nHash = hashGroup(nSlice);
    const tHash = hashGroup(tSlice);
    const match = nHash === tHash;
    const batchIndex = batchesCompared;
    batchesCompared += 1;
    if (!match) {
      mismatchedBatches.push({
        batchIndex,
        rowCount: batchKeys.length,
        firstKey: batchKeys[0] ?? "",
        lastKey: batchKeys[batchKeys.length - 1] ?? "",
        neonHash: nHash,
        tursoHash: tHash,
        match: false,
      });
    }
  }

  const countMatch = neonEligibleIndexed.sortedKeys.length === tursoIndexed.sortedKeys.length;
  const warnings = [...(params.extraWarnings ?? [])];
  const errors = [...(params.extraErrors ?? [])];

  if (missingIds.length > 0) {
    errors.push(
      `[${params.entity}] ${missingIds.length} registro(s) elegível(is) presente(s) no Neon e ausente(s) no Turso.`,
    );
  }
  if (extraIds.length > 0) {
    errors.push(
      `[${params.entity}] ${extraIds.length} registro(s) excedente(s) no Turso sem correspondência no Neon.`,
    );
  }
  if (neonRawIndexed.duplicates.length > 0) {
    errors.push(
      `[${params.entity}] ${neonRawIndexed.duplicates.length} chave(s) primária(s) duplicada(s) detectada(s) no Neon.`,
    );
  }
  if (tursoIndexed.duplicates.length > 0) {
    errors.push(
      `[${params.entity}] ${tursoIndexed.duplicates.length} chave(s) primária(s) duplicada(s) detectada(s) no Turso.`,
    );
  }
  if (!hashMatch && missingIds.length === 0 && extraIds.length === 0) {
    errors.push(
      `[${params.entity}] Divergência de conteúdo detectada entre lotes (${mismatchedRowKeys.length} chave(s) divergente(s)).`,
    );
  }

  const ok =
    countMatch &&
    hashMatch &&
    missingIds.length === 0 &&
    extraIds.length === 0 &&
    neonRawIndexed.duplicates.length === 0 &&
    tursoIndexed.duplicates.length === 0 &&
    errors.length === 0;

  return {
    entity: params.entity,
    ok,
    neonTotalCount: params.neonRawRows.length,
    neonSyncEligibleCount: neonEligibleIndexed.sortedKeys.length,
    tursoCount: tursoIndexed.sortedKeys.length,
    countMatch,
    missingIds: missingIds.slice(0, params.sampleLimit),
    missingCount: missingIds.length,
    extraIds: extraIds.slice(0, params.sampleLimit),
    extraCount: extraIds.length,
    neonDuplicateKeys: neonRawIndexed.duplicates.slice(0, params.sampleLimit),
    tursoDuplicateKeys: tursoIndexed.duplicates.slice(0, params.sampleLimit),
    hashMatch,
    neonTableHash,
    tursoTableHash,
    batchesCompared,
    mismatchedBatches: mismatchedBatches.slice(0, params.sampleLimit),
    mismatchedRowKeysSample: mismatchedRowKeys.slice(0, params.sampleLimit),
    mismatchedRowCount: mismatchedRowKeys.length,
    warnings,
    errors,
  };
}

function findDuplicateNumbers(values: Array<number | null>): number[] {
  const seen = new Set<number>();
  const dupes = new Set<number>();
  for (const v of values) {
    if (v === null) continue;
    if (seen.has(v)) {
      dupes.add(v);
    } else {
      seen.add(v);
    }
  }
  return Array.from(dupes).sort((a, b) => a - b);
}

/**
 * Ferramenta dedicada de auditoria de integridade Neon ↔ Turso.
 * Só executa leitura real contra HIKARI ADMIN quando `allowNeonRead: true` é passado explicitamente
 * (ou quando um `neonSql` simulado é injetado em testes). Nunca grava ou altera dados em nenhum banco.
 */
export async function compareNeonAndTursoCatalogIntegrity(
  options?: TursoIntegrityCompareOptions,
): Promise<NeonTursoIntegrityReport> {
  assertServerOnly();

  if (!options?.neonSql && options?.allowNeonRead !== true) {
    throw new TursoError(
      "Comparação HIKARI ADMIN↔Turso bloqueada por segurança: passe allowNeonRead: true somente após configurar HIKARI ADMIN.",
      "CONFIG_ERROR",
    );
  }

  const batchSize = Math.max(10, Math.min(options?.batchSize ?? 100, 1000));
  const sampleLimit = Math.max(5, Math.min(options?.sampleLimit ?? 50, 500));

  const neonSql =
    options?.neonSql ??
    (await (await import("@/lib/hikari-admin-db.server")).getHikariAdminSql());
  const tursoOpts = {
    clientOverride: options?.clientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
  };

  const [
    neonAnimeRows,
    neonSeasonRows,
    neonEpisodeRows,
    neonSourceRows,
    neonIdAliasRows,
    neonAliasRows,
    tursoAnimeRes,
    tursoSeasonRes,
    tursoEpisodeRes,
    tursoSourceRes,
    tursoIdAliasRes,
    tursoAliasRes,
  ] = await Promise.all([
    neonSql.query<Record<string, unknown>>(
      `SELECT "id", "title", "anilistId", "malId", "kitsuId", "titleRomaji", "titleEnglish", "titleNative",
              "cover", "banner", "synopsis", "format", "status", "episodesCount", "year", "season",
              "genres", "trailerId", "title_norm", "search_blob", "hidden", "score", "popularity", "trending",
              "archived_at", "episode_history", "country_of_origin", "duplicate_of_id", "createdAt", "updatedAt"
       FROM "catalog_anime"
       ORDER BY "id" ASC`,
    ),
    neonSql.query<Record<string, unknown>>(
      `SELECT "animeId", "number", "title", "position", "createdAt"
       FROM "catalog_season"
       ORDER BY "animeId" ASC, "number" ASC`,
    ),
    neonSql.query<Record<string, unknown>>(
      `SELECT "id", "animeId", "seasonNumber", "number", "title", "thumbnail", "duration", "synopsis",
              "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
              "hikari_player_episode_id", "audio", "opening_start_seconds", "opening_end_seconds",
              "badge_lancamento", "badge_novo", "badge_final",
              "published", "publishedAt", "createdAt", "updatedAt"
       FROM "catalog_episode"
       ORDER BY "id" ASC`,
    ),
    neonSql.query<Record<string, unknown>>(
      `SELECT "id", "episode_id", "provider", "external_id", "lang", "quality",
              "priority", "status", "fail_count", "last_checked_at", "name_path",
              "url_path", "img_url", "page_url", "direct_url", "resolved_at", "created_at"
       FROM "episode_sources"
       ORDER BY "id" ASC`,
    ),
    neonSql.query<Record<string, unknown>>(
      `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm",
              "format", "year", "is_dubbed", "episode_history", "archived_at", "created_at", "updated_at"
       FROM "catalog_anime_id_alias"
       ORDER BY "old_id" ASC`,
    ),
    neonSql.query<Record<string, unknown>>(
      `SELECT "anime_id", "alias", "alias_norm"
       FROM "anime_alias"
       ORDER BY "anime_id" ASC, "alias_norm" ASC`,
    ),
    executeTursoCatalogQuery(
      `SELECT "id", "title", "anilistId", "malId", "kitsuId", "titleRomaji", "titleEnglish", "titleNative",
              "cover", "banner", "synopsis", "format", "status", "episodesCount", "year", "season",
              "genres", "trailerId", "title_norm", "search_blob", "hidden", "score", "popularity", "trending",
              "archived_at", "episode_history", "country_of_origin", "duplicate_of_id", "createdAt", "updatedAt"
       FROM "catalog_anime"
       ORDER BY "id" ASC`,
      [],
      tursoOpts,
    ),
    executeTursoCatalogQuery(
      `SELECT "animeId", "number", "title", "position", "createdAt"
       FROM "catalog_season"
       ORDER BY "animeId" ASC, "number" ASC`,
      [],
      tursoOpts,
    ),
    executeTursoCatalogQuery(
      `SELECT "id", "animeId", "seasonNumber", "number", "title", "thumbnail", "duration", "synopsis",
              "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
              "hikari_player_episode_id", "audio", "opening_start_seconds", "opening_end_seconds",
              "badge_lancamento", "badge_novo", "badge_final",
              "published", "publishedAt", "createdAt", "updatedAt"
       FROM "catalog_episode"
       ORDER BY "id" ASC`,
      [],
      tursoOpts,
    ),
    executeTursoCatalogQuery(
      `SELECT "id", "episode_id", "provider", "external_id", "lang", "quality",
              "priority", "status", "fail_count", "last_checked_at", "name_path",
              "url_path", "img_url", "page_url", "direct_url", "resolved_at", "created_at"
       FROM "episode_sources"
       ORDER BY "id" ASC`,
      [],
      tursoOpts,
    ),
    executeTursoCatalogQuery(
      `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id", "title_norm",
              "format", "year", "is_dubbed", "episode_history", "archived_at", "created_at", "updated_at"
       FROM "catalog_anime_id_alias"
       ORDER BY "old_id" ASC`,
      [],
      tursoOpts,
    ),
    executeTursoCatalogQuery(
      `SELECT "anime_id", "alias", "alias_norm"
       FROM "anime_alias"
       ORDER BY "anime_id" ASC, "alias_norm" ASC`,
      [],
      tursoOpts,
    ),
  ]);

  const tursoAnimeRows = tursoAnimeRes.rows as unknown as Record<string, unknown>[];
  const tursoSeasonRows = tursoSeasonRes.rows as unknown as Record<string, unknown>[];
  const tursoEpisodeRows = tursoEpisodeRes.rows as unknown as Record<string, unknown>[];
  const tursoSourceRows = tursoSourceRes.rows as unknown as Record<string, unknown>[];
  const tursoIdAliasRows = tursoIdAliasRes.rows as unknown as Record<string, unknown>[];
  const tursoAliasRows = tursoAliasRes.rows as unknown as Record<string, unknown>[];

  // Regras T1 de elegibilidade para catalog_episode:
  // Episódios publicados vão para o Turso; episódios despublicados no Neon que já existiam
  // no Turso permanecem com published = 0; episódios nunca publicados no Neon não são inseridos.
  const tursoEpisodeIdSet = new Set(
    tursoEpisodeRows.map((row) => String(row.id)),
  );
  const neonPublishedEpisodeIdSet = new Set<string>();
  const neonUnpublishedEpisodeIdSet = new Set<string>();
  const neonSyncEligibleEpisodes: Record<string, unknown>[] = [];
  for (const row of neonEpisodeRows) {
    const id = String(row.id);
    const isPub = normalizeBit(row.published, 1) === 1;
    if (isPub) {
      neonPublishedEpisodeIdSet.add(id);
      neonSyncEligibleEpisodes.push(row);
    } else {
      neonUnpublishedEpisodeIdSet.add(id);
      if (tursoEpisodeIdSet.has(id)) {
        neonSyncEligibleEpisodes.push(row);
      }
    }
  }

  const unpublishedEpisodesPresentAsPublishedInTurso: string[] = [];
  for (const row of tursoEpisodeRows) {
    const id = String(row.id);
    const isPub = normalizeBit(row.published, 1) === 1;
    if (isPub && neonUnpublishedEpisodeIdSet.has(id)) {
      unpublishedEpisodesPresentAsPublishedInTurso.push(id);
    }
  }

  // Regras T1 de elegibilidade para episode_sources:
  // Sincroniza sources ligadas a episódios publicados no Neon.
  // Se um episódio foi despublicado posteriormente, a source antiga ainda pode residir
  // no Turso (o read adapter T2 exige JOIN com published = 1).
  const tursoSourceIdSet = new Set(tursoSourceRows.map((row) => String(row.id)));
  const neonSyncEligibleSources = neonSourceRows.filter((row) => {
    const epId = String(row.episode_id);
    if (neonPublishedEpisodeIdSet.has(epId)) return true;
    return tursoSourceIdSet.has(String(row.id)) && tursoEpisodeIdSet.has(epId);
  });

  const episodeExtraErrors: string[] = [];
  if (unpublishedEpisodesPresentAsPublishedInTurso.length > 0) {
    episodeExtraErrors.push(
      `[catalog_episode] ${unpublishedEpisodesPresentAsPublishedInTurso.length} episódio(s) despublicado(s) no Neon ainda está(ão) publicado(s) no Turso.`,
    );
  }
  const episodeWarnings: string[] = [];
  const skippedUnpublished =
    neonEpisodeRows.length - neonSyncEligibleEpisodes.length;
  if (skippedUnpublished > 0) {
    episodeWarnings.push(
      `${skippedUnpublished} episódio(s) não publicado(s) no Neon permanecem corretamente omitidos do Turso.`,
    );
  }

  const tursoUnpublishedEpSet = new Set(
    tursoEpisodeRows
      .filter((r) => normalizeBit(r.published, 1) === 0)
      .map((r) => String(r.id)),
  );
  const sourcesForUnpublishedEpisodesInTurso = tursoSourceRows.filter((r) =>
    tursoUnpublishedEpSet.has(String(r.episode_id)),
  ).length;
  const sourceWarnings: string[] = [];
  if (sourcesForUnpublishedEpisodesInTurso > 0) {
    sourceWarnings.push(
      `${sourcesForUnpublishedEpisodesInTurso} registro(s) em episode_sources pertencem a episódios despublicados no Turso (bloqueados na leitura pública T2).`,
    );
  }

  const entities: Record<TursoIntegrityEntity, EntityIntegrityReport> = {
    catalog_anime: compareEntitySets({
      entity: "catalog_anime",
      neonRawRows: neonAnimeRows,
      neonSyncEligibleRows: neonAnimeRows,
      tursoRows: tursoAnimeRows,
      keyExtractor: (r) => String(r.id),
      normalizer: normalizeAnimeCanonical,
      batchSize,
      sampleLimit,
    }),
    catalog_season: compareEntitySets({
      entity: "catalog_season",
      neonRawRows: neonSeasonRows,
      neonSyncEligibleRows: neonSeasonRows,
      tursoRows: tursoSeasonRows,
      keyExtractor: (r) => `${r.animeId}:${String(r.number).padStart(6, "0")}`,
      normalizer: normalizeSeasonCanonical,
      batchSize,
      sampleLimit,
    }),
    catalog_episode: compareEntitySets({
      entity: "catalog_episode",
      neonRawRows: neonEpisodeRows,
      neonSyncEligibleRows: neonSyncEligibleEpisodes,
      tursoRows: tursoEpisodeRows,
      keyExtractor: (r) => String(r.id),
      normalizer: normalizeEpisodeCanonical,
      batchSize,
      sampleLimit,
      extraErrors: episodeExtraErrors,
      extraWarnings: episodeWarnings,
    }),
    episode_sources: compareEntitySets({
      entity: "episode_sources",
      neonRawRows: neonSourceRows,
      neonSyncEligibleRows: neonSyncEligibleSources,
      tursoRows: tursoSourceRows,
      keyExtractor: (r) => String(r.id),
      normalizer: normalizeEpisodeSourceCanonical,
      batchSize,
      sampleLimit,
      extraWarnings: sourceWarnings,
    }),
    catalog_anime_id_alias: compareEntitySets({
      entity: "catalog_anime_id_alias",
      neonRawRows: neonIdAliasRows,
      neonSyncEligibleRows: neonIdAliasRows,
      tursoRows: tursoIdAliasRows,
      keyExtractor: (r) => String(r.old_id),
      normalizer: normalizeIdAliasCanonical,
      batchSize,
      sampleLimit,
    }),
    anime_alias: compareEntitySets({
      entity: "anime_alias",
      neonRawRows: neonAliasRows,
      neonSyncEligibleRows: neonAliasRows,
      tursoRows: tursoAliasRows,
      keyExtractor: (r) => `${r.anime_id}\u0000${r.alias_norm}`,
      normalizer: normalizeAnimeAliasCanonical,
      batchSize,
      sampleLimit,
    }),
  };

  // Orphans detection
  const neonAnimeIds = new Set(neonAnimeRows.map((r) => String(r.id)));
  const neonEpisodeIds = new Set(neonEpisodeRows.map((r) => String(r.id)));
  const tursoAnimeIds = new Set(tursoAnimeRows.map((r) => String(r.id)));
  const tursoEpisodeIds = new Set(tursoEpisodeRows.map((r) => String(r.id)));

  const neonOrphans = {
    seasonsWithoutAnime: neonSeasonRows
      .filter((r) => !neonAnimeIds.has(String(r.animeId)))
      .map((r) => `${r.animeId}:${r.number}`)
      .slice(0, sampleLimit),
    episodesWithoutAnime: neonEpisodeRows
      .filter((r) => !neonAnimeIds.has(String(r.animeId)))
      .map((r) => String(r.id))
      .slice(0, sampleLimit),
    sourcesWithoutEpisode: neonSourceRows
      .filter((r) => !neonEpisodeIds.has(String(r.episode_id)))
      .map((r) => String(r.id))
      .slice(0, sampleLimit),
    aliasesWithoutAnime: neonAliasRows
      .filter((r) => !neonAnimeIds.has(String(r.anime_id)))
      .map((r) => `${r.anime_id}:${r.alias_norm}`)
      .slice(0, sampleLimit),
    idAliasesMissingCurrentAnime: neonIdAliasRows
      .filter((r) => r.current_id && !neonAnimeIds.has(String(r.current_id)))
      .map((r) => `${r.old_id}->${r.current_id}`)
      .slice(0, sampleLimit),
  };

  const tursoOrphans = {
    seasonsWithoutAnime: tursoSeasonRows
      .filter((r) => !tursoAnimeIds.has(String(r.animeId)))
      .map((r) => `${r.animeId}:${r.number}`)
      .slice(0, sampleLimit),
    episodesWithoutAnime: tursoEpisodeRows
      .filter((r) => !tursoAnimeIds.has(String(r.animeId)))
      .map((r) => String(r.id))
      .slice(0, sampleLimit),
    sourcesWithoutEpisode: tursoSourceRows
      .filter((r) => !tursoEpisodeIds.has(String(r.episode_id)))
      .map((r) => String(r.id))
      .slice(0, sampleLimit),
    aliasesWithoutAnime: tursoAliasRows
      .filter((r) => !tursoAnimeIds.has(String(r.anime_id)))
      .map((r) => `${r.anime_id}:${r.alias_norm}`)
      .slice(0, sampleLimit),
    idAliasesMissingCurrentAnime: tursoIdAliasRows
      .filter((r) => r.current_id && !tursoAnimeIds.has(String(r.current_id)))
      .map((r) => `${r.old_id}->${r.current_id}`)
      .slice(0, sampleLimit),
  };

  const totalNeonOrphans =
    neonOrphans.seasonsWithoutAnime.length +
    neonOrphans.episodesWithoutAnime.length +
    neonOrphans.sourcesWithoutEpisode.length +
    neonOrphans.aliasesWithoutAnime.length +
    neonOrphans.idAliasesMissingCurrentAnime.length;

  const totalTursoOrphans =
    tursoOrphans.seasonsWithoutAnime.length +
    tursoOrphans.episodesWithoutAnime.length +
    tursoOrphans.sourcesWithoutEpisode.length +
    tursoOrphans.aliasesWithoutAnime.length +
    tursoOrphans.idAliasesMissingCurrentAnime.length;

  const orphans: IntegrityOrphanReport = {
    neon: neonOrphans,
    turso: tursoOrphans,
    totalNeonOrphans,
    totalTursoOrphans,
  };

  // Visibility breakdown
  const summarizeAnimeVisibility = (rows: Record<string, unknown>[]) => {
    let hidden = 0;
    let archived = 0;
    let countryCn = 0;
    let activeNonHidden = 0;
    for (const row of rows) {
      const isHidden = normalizeBit(row.hidden, 0) === 1;
      const isArchived = normalizeIsoTimestamp(row.archived_at) !== null;
      const isCn =
        String(row.country_of_origin ?? "")
          .trim()
          .toUpperCase() === "CN";
      if (isHidden) hidden += 1;
      if (isArchived) archived += 1;
      if (isCn) countryCn += 1;
      if (!isHidden && !isArchived && !isCn) activeNonHidden += 1;
    }
    return {
      animeTotal: rows.length,
      animeHidden: hidden,
      animeArchived: archived,
      animeCountryCn: countryCn,
      animeActiveNonHidden: activeNonHidden,
    };
  };

  const neonAnimeVis = summarizeAnimeVisibility(neonAnimeRows);
  const tursoAnimeVis = summarizeAnimeVisibility(tursoAnimeRows);
  const neonPublishedCount = neonEpisodeRows.filter(
    (r) => normalizeBit(r.published, 1) === 1,
  ).length;
  const tursoPublishedCount = tursoEpisodeRows.filter(
    (r) => normalizeBit(r.published, 1) === 1,
  ).length;

  const visibility: IntegrityVisibilityBreakdown = {
    neon: {
      ...neonAnimeVis,
      episodesTotal: neonEpisodeRows.length,
      episodesPublished: neonPublishedCount,
      episodesUnpublished: neonEpisodeRows.length - neonPublishedCount,
    },
    turso: {
      ...tursoAnimeVis,
      episodesTotal: tursoEpisodeRows.length,
      episodesPublished: tursoPublishedCount,
      episodesUnpublished: tursoEpisodeRows.length - tursoPublishedCount,
    },
    unpublishedEpisodesPresentAsPublishedInTurso:
      unpublishedEpisodesPresentAsPublishedInTurso.slice(0, sampleLimit),
    sourcesForUnpublishedEpisodesInTurso,
  };

  // External IDs parity
  const neonNormAnimes = neonAnimeRows.map(normalizeAnimeCanonical);
  const tursoNormAnimes = tursoAnimeRows.map(normalizeAnimeCanonical);
  const tursoAnimeById = new Map(
    tursoNormAnimes.map((r) => [String(r.id), r]),
  );
  const mismatchedAnimeIds: string[] = [];
  for (const n of neonNormAnimes) {
    const t = tursoAnimeById.get(String(n.id));
    if (!t) continue;
    if (
      n.anilistId !== t.anilistId ||
      n.malId !== t.malId ||
      n.kitsuId !== t.kitsuId
    ) {
      mismatchedAnimeIds.push(String(n.id));
    }
  }

  const neonAnilistVals = neonNormAnimes.map(
    (r) => r.anilistId as number | null,
  );
  const neonMalVals = neonNormAnimes.map((r) => r.malId as number | null);
  const neonKitsuVals = neonNormAnimes.map((r) => r.kitsuId as number | null);
  const tursoAnilistVals = tursoNormAnimes.map(
    (r) => r.anilistId as number | null,
  );
  const tursoMalVals = tursoNormAnimes.map((r) => r.malId as number | null);
  const tursoKitsuVals = tursoNormAnimes.map((r) => r.kitsuId as number | null);

  const neonDuplicates = {
    anilistId: findDuplicateNumbers(neonAnilistVals).slice(0, sampleLimit),
    malId: findDuplicateNumbers(neonMalVals).slice(0, sampleLimit),
    kitsuId: findDuplicateNumbers(neonKitsuVals).slice(0, sampleLimit),
  };
  const tursoDuplicates = {
    anilistId: findDuplicateNumbers(tursoAnilistVals).slice(0, sampleLimit),
    malId: findDuplicateNumbers(tursoMalVals).slice(0, sampleLimit),
    kitsuId: findDuplicateNumbers(tursoKitsuVals).slice(0, sampleLimit),
  };

  const neonExtCounts = {
    withAnilistId: neonAnilistVals.filter((v) => v !== null).length,
    withMalId: neonMalVals.filter((v) => v !== null).length,
    withKitsuId: neonKitsuVals.filter((v) => v !== null).length,
  };
  const tursoExtCounts = {
    withAnilistId: tursoAnilistVals.filter((v) => v !== null).length,
    withMalId: tursoMalVals.filter((v) => v !== null).length,
    withKitsuId: tursoKitsuVals.filter((v) => v !== null).length,
  };

  const externalIdsMatch =
    mismatchedAnimeIds.length === 0 &&
    neonExtCounts.withAnilistId === tursoExtCounts.withAnilistId &&
    neonExtCounts.withMalId === tursoExtCounts.withMalId &&
    neonExtCounts.withKitsuId === tursoExtCounts.withKitsuId &&
    tursoDuplicates.anilistId.length === 0 &&
    tursoDuplicates.malId.length === 0 &&
    tursoDuplicates.kitsuId.length === 0;

  const externalIds: IntegrityExternalIdParity = {
    neonCounts: neonExtCounts,
    tursoCounts: tursoExtCounts,
    neonDuplicates,
    tursoDuplicates,
    mismatchedAnimeIds: mismatchedAnimeIds.slice(0, sampleLimit),
    match: externalIdsMatch,
  };

  const criticalIssues: string[] = [];
  const warnings: string[] = [];

  for (const entity of TURSO_INTEGRITY_ENTITIES) {
    criticalIssues.push(...entities[entity].errors);
    warnings.push(...entities[entity].warnings);
  }
  if (totalTursoOrphans > 0) {
    criticalIssues.push(
      `Detectados ${totalTursoOrphans} registro(s) órfão(s) no Turso.`,
    );
  }
  if (totalNeonOrphans > 0) {
    warnings.push(
      `Detectados ${totalNeonOrphans} registro(s) órfão(s) na origem Neon (verificar FK antes da sincronização).`,
    );
  }
  if (!externalIdsMatch) {
    criticalIssues.push(
      `Divergência na paridade de IDs externos (AniList/MAL/Kitsu): ${mismatchedAnimeIds.length} anime(s) divergente(s).`,
    );
  }

  const allEntitiesOk = TURSO_INTEGRITY_ENTITIES.every(
    (entity) => entities[entity].ok,
  );

  return {
    ok:
      allEntitiesOk &&
      totalTursoOrphans === 0 &&
      externalIdsMatch &&
      criticalIssues.length === 0,
    checkedAt: new Date().toISOString(),
    batchSize,
    entities,
    orphans,
    visibility,
    externalIds,
    criticalIssues,
    warnings,
  };
}

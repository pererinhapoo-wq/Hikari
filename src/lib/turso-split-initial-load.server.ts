import type { Client, InStatement, InValue } from "@libsql/client/web";
import type { Sql } from "@/lib/db";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import {
  executeTursoCatalogPrimaryBatch,
  executeTursoCatalogPrimaryQuery,
  executeTursoEpisodesBatch,
  executeTursoEpisodesQuery,
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  readTursoPublicReadConfig,
  sanitizeTursoCatalogErrorMessage,
  type TursoCatalogEnvInput,
} from "@/lib/turso-catalog";
import {
  TURSO_CATALOG_PRIMARY_TABLES,
  TURSO_EPISODES_TABLES,
  verifyTursoCatalogPrimaryReadiness,
  verifyTursoEpisodesReadiness,
  verifyTursoPublicReadReadiness,
  type CatalogFeatureFlagEnv,
} from "@/lib/turso-catalog-config";
import {
  reconcilePublicReadProjections,
  verifyPublicReadProjectionConsistency,
  type PublicReadConsistencyReport,
  type PublicReadSyncResult,
} from "@/lib/turso-public-read.server";

export type TursoSplitInitialLoadMode = "dry_run" | "execute";

export type SplitOwnerEntity =
  | "catalog_anime"
  | "catalog_anime_id_alias"
  | "anime_alias"
  | "catalog_season"
  | "catalog_episode"
  | "episode_sources";

export const SPLIT_INITIAL_LOAD_ENTITY_ORDER: readonly SplitOwnerEntity[] = [
  "catalog_anime",
  "catalog_anime_id_alias",
  "anime_alias",
  "catalog_season",
  "catalog_episode",
  "episode_sources",
];

/**
 * Campos explicitamente excluídos da carga inicial split:
 * - show_in_recent: não pertence a hikari-catalog nem a hikari-public-read.
 * - thumbnail e hikari_player_episode_id: preservados exclusivamente no Neon Episode Storage.
 */
export const SPLIT_EXCLUDED_PROPRIETARY_FIELDS = [
  "show_in_recent",
  "thumbnail",
  "hikari_player_episode_id",
] as const;

const CATALOG_ANIME_PRIMARY_COLUMNS = [
  "id",
  "title",
  "anilistId",
  "malId",
  "kitsuId",
  "titleRomaji",
  "titleEnglish",
  "titleNative",
  "cover",
  "banner",
  "synopsis",
  "format",
  "status",
  "episodesCount",
  "year",
  "season",
  "genres",
  "trailerId",
  "title_norm",
  "search_blob",
  "hidden",
  "score",
  "popularity",
  "trending",
  "archived_at",
  "episode_history",
  "country_of_origin",
  "duplicate_of_id",
  "createdAt",
  "updatedAt",
] as const;

const CATALOG_ANIME_ID_ALIAS_COLUMNS = [
  "old_id",
  "current_id",
  "anilist_id",
  "mal_id",
  "kitsu_id",
  "title_norm",
  "format",
  "year",
  "is_dubbed",
  "episode_history",
  "archived_at",
  "created_at",
  "updated_at",
] as const;

const ANIME_ALIAS_COLUMNS = ["anime_id", "alias", "alias_norm"] as const;

const CATALOG_SEASON_COLUMNS = [
  "animeId",
  "number",
  "title",
  "position",
  "createdAt",
] as const;

const CATALOG_EPISODE_SPLIT_COLUMNS = [
  "id",
  "animeId",
  "seasonNumber",
  "number",
  "title",
  "duration",
  "synopsis",
  "videoUrl",
  "videoUrl2",
  "videoUrl3",
  "videoUrl4",
  "videoUrl5",
  "audio",
  "opening_start_seconds",
  "opening_end_seconds",
  "badge_lancamento",
  "badge_novo",
  "badge_final",
  "published",
  "publishedAt",
  "createdAt",
  "updatedAt",
] as const;

const EPISODE_SOURCES_COLUMNS = [
  "id",
  "episode_id",
  "provider",
  "external_id",
  "lang",
  "quality",
  "priority",
  "status",
  "fail_count",
  "last_checked_at",
  "name_path",
  "url_path",
  "img_url",
  "page_url",
  "direct_url",
  "resolved_at",
  "created_at",
] as const;

const REDACTED_VALUE_FIELDS = new Set<string>([
  "videoUrl",
  "videoUrl2",
  "videoUrl3",
  "videoUrl4",
  "videoUrl5",
  "direct_url",
  "page_url",
  "url_path",
  "img_url",
  "cover",
  "banner",
]);

export interface SplitEntityDivergenceSample {
  key: string;
  differingFields: string[];
}

export interface SplitEntityLoadReport {
  targetDb: "hikari-catalog" | "hikari-episodes";
  sourceTotalCount: number;
  sourceEligibleCount: number;
  omittedCount: number;
  countBefore: number;
  countAfter: number;
  toInsertCount: number;
  insertedCount: number;
  updatedCount: number;
  unchangedCount: number;
  divergentCount: number;
  extraInTargetCount: number;
  divergenceSamples: SplitEntityDivergenceSample[];
}

export interface SplitValidationSummary {
  ok: boolean;
  blockers: string[];
  warnings: string[];
  duplicateKeys: Record<SplitOwnerEntity, number>;
  duplicateExternalIds: {
    anilistId: number;
    malId: number;
    kitsuId: number;
  };
  duplicateEpisodeKeys: number;
  duplicateSourceNaturalKeys: number;
  orphans: {
    animeAliasWithoutAnime: number;
    aliasUnresolvedCurrentId: number;
    aliasSelfReferences: number;
    seasonWithoutAnime: number;
    episodeWithoutAnime: number;
    sourceWithoutEpisode: number;
  };
}

export interface TursoSplitInitialLoadOptions {
  mode?: TursoSplitInitialLoadMode;
  includeUnpublishedEpisodes?: boolean;
  includePublicRead?: boolean;
  reconcilePublicRead?: boolean;
  updateDivergent?: boolean;
  batchSize?: number;
  maxDivergenceSamples?: number;
  neonSql?: Sql;
  catalogClientOverride?: Client | null;
  episodesClientOverride?: Client | null;
  publicReadClientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  bypassReadinessCache?: boolean;
}

export interface TursoSplitInitialLoadReport {
  ok: boolean;
  mode: TursoSplitInitialLoadMode;
  sourceOrigin: "HIKARI_ADMIN_DATABASE_URL";
  legacyTursoUsedAsSource: false;
  neonEpisodeStorageTouched: false;
  excludedFields: readonly string[];
  schemas: {
    catalogPrimaryReady: boolean;
    catalogPrimaryVersion: number;
    episodesReady: boolean;
    episodesVersion: number;
    publicReadReady: boolean;
    publicReadVersion: number;
  };
  validation: SplitValidationSummary;
  entities: Record<SplitOwnerEntity, SplitEntityLoadReport>;
  publicRead: {
    attempted: boolean;
    synced: boolean;
    syncResult?: PublicReadSyncResult;
    consistencyBefore?: PublicReadConsistencyReport;
    consistencyAfter?: PublicReadConsistencyReport;
    isSourceOfTruth: false;
  };
  errors: string[];
  startedAt: string;
  finishedAt: string;
}

function makePlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function toNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

function toRawNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function toNullableInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function toBit(value: unknown, fallback: 0 | 1 = 0): 0 | 1 {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value !== 0 ? 1 : 0;
  const norm = String(value).trim().toLowerCase();
  if (norm === "1" || norm === "true") return 1;
  if (norm === "0" || norm === "false") return 0;
  return fallback;
}

function toIsoNullable(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

function toJsonString(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "[]";
    try {
      return JSON.stringify(JSON.parse(trimmed));
    } catch {
      return "[]";
    }
  }
  if (Array.isArray(value) || (value !== null && typeof value === "object")) {
    return JSON.stringify(value);
  }
  return "[]";
}

function chunkList<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const safeSize = Math.max(1, Math.min(200, Math.floor(size)));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    out.push(items.slice(i, i + safeSize));
  }
  return out;
}

function sanitizeLoadError(
  err: unknown,
  env?: CatalogFeatureFlagEnv,
): string {
  const step1 = sanitizeTursoCatalogErrorMessage(err, {
    url: env?.TURSO_CATALOG_PRIMARY_DATABASE_URL,
    authToken: env?.TURSO_CATALOG_PRIMARY_AUTH_TOKEN,
  }).errorMessage;
  const step2 = sanitizeTursoCatalogErrorMessage(step1, {
    url: env?.TURSO_EPISODES_DATABASE_URL,
    authToken: env?.TURSO_EPISODES_AUTH_TOKEN,
  }).errorMessage;
  const step3 = sanitizeTursoCatalogErrorMessage(step2, {
    url: env?.TURSO_PUBLIC_READ_DATABASE_URL,
    authToken: env?.TURSO_PUBLIC_READ_AUTH_TOKEN,
  }).errorMessage;
  const adminUrl =
    typeof process !== "undefined"
      ? process.env.HIKARI_ADMIN_DATABASE_URL?.trim()
      : "";
  const core2Url =
    typeof process !== "undefined" ? process.env.DATABASE_URL_CORE_2?.trim() : "";
  const epDbUrl =
    typeof process !== "undefined"
      ? process.env.HIKARI_EPISODE_DATABASE_URL?.trim()
      : "";

  let cleaned = step3;
  for (const secret of [adminUrl, core2Url, epDbUrl]) {
    if (secret) cleaned = cleaned.split(secret).join("[REDACTED]");
  }
  return cleaned
    .replace(
      /(?:postgres(?:ql)?|redis|rediss|libsql|https?):\/\/[^\s"'`]+/gi,
      "[REDACTED_URL]",
    )
    .slice(0, 240);
}

function normalizeAnimePrimary(
  raw: Record<string, unknown>,
): Record<string, InValue> {
  return {
    id: String(raw.id ?? "").trim(),
    title: String(raw.title ?? ""),
    anilistId: toNullableInt(raw.anilistId),
    malId: toNullableInt(raw.malId),
    kitsuId: toNullableInt(raw.kitsuId),
    titleRomaji: toRawNullableString(raw.titleRomaji),
    titleEnglish: toRawNullableString(raw.titleEnglish),
    titleNative: toRawNullableString(raw.titleNative),
    cover: toRawNullableString(raw.cover),
    banner: toRawNullableString(raw.banner),
    synopsis: toRawNullableString(raw.synopsis),
    format: toRawNullableString(raw.format),
    status: toRawNullableString(raw.status),
    episodesCount: toNullableInt(raw.episodesCount),
    year: toNullableInt(raw.year),
    season: toRawNullableString(raw.season),
    genres: toJsonString(raw.genres),
    trailerId: toRawNullableString(raw.trailerId),
    title_norm: toRawNullableString(raw.title_norm),
    search_blob: toRawNullableString(raw.search_blob),
    hidden: toBit(raw.hidden, 0),
    score: toNullableInt(raw.score),
    popularity: toNullableInt(raw.popularity),
    trending: toNullableInt(raw.trending),
    archived_at: toIsoNullable(raw.archived_at),
    episode_history: toJsonString(raw.episode_history),
    country_of_origin: toRawNullableString(raw.country_of_origin),
    duplicate_of_id: toRawNullableString(raw.duplicate_of_id),
    createdAt: toIsoNullable(raw.createdAt),
    updatedAt: toIsoNullable(raw.updatedAt),
  };
}

function normalizeAliasId(
  raw: Record<string, unknown>,
): Record<string, InValue> {
  return {
    old_id: String(raw.old_id ?? "").trim(),
    current_id: toNullableString(raw.current_id),
    anilist_id: toNullableInt(raw.anilist_id),
    mal_id: toNullableInt(raw.mal_id),
    kitsu_id: toNullableInt(raw.kitsu_id),
    title_norm: toRawNullableString(raw.title_norm),
    format: toRawNullableString(raw.format),
    year: toNullableInt(raw.year),
    is_dubbed: toBit(raw.is_dubbed, 0),
    episode_history: toJsonString(raw.episode_history),
    archived_at: toIsoNullable(raw.archived_at),
    created_at: toIsoNullable(raw.created_at),
    updated_at: toIsoNullable(raw.updated_at),
  };
}

function normalizeSearchAlias(
  raw: Record<string, unknown>,
): Record<string, InValue> {
  return {
    anime_id: String(raw.anime_id ?? "").trim(),
    alias: String(raw.alias ?? ""),
    alias_norm: String(raw.alias_norm ?? "").trim(),
  };
}

function normalizeSeason(
  raw: Record<string, unknown>,
): Record<string, InValue> {
  return {
    animeId: String(raw.animeId ?? "").trim(),
    number: toNullableInt(raw.number) ?? 1,
    title: toRawNullableString(raw.title),
    position: toNullableInt(raw.position) ?? 0,
    createdAt: toIsoNullable(raw.createdAt),
  };
}

function normalizeEpisodeSplit(
  raw: Record<string, unknown>,
): Record<string, InValue> {
  const audioRaw = toNullableString(raw.audio)?.toLowerCase();
  return {
    id: String(raw.id ?? "").trim(),
    animeId: String(raw.animeId ?? "").trim(),
    seasonNumber: toNullableInt(raw.seasonNumber) ?? 1,
    number: toNullableInt(raw.number) ?? 0,
    title: toRawNullableString(raw.title),
    duration: toRawNullableString(raw.duration),
    synopsis: toRawNullableString(raw.synopsis),
    videoUrl: toRawNullableString(raw.videoUrl),
    videoUrl2: toRawNullableString(raw.videoUrl2),
    videoUrl3: toRawNullableString(raw.videoUrl3),
    videoUrl4: toRawNullableString(raw.videoUrl4),
    videoUrl5: toRawNullableString(raw.videoUrl5),
    audio: audioRaw === "sub" || audioRaw === "dub" ? audioRaw : null,
    opening_start_seconds: toNullableInt(raw.opening_start_seconds),
    opening_end_seconds: toNullableInt(raw.opening_end_seconds),
    badge_lancamento: toBit(raw.badge_lancamento, 0),
    badge_novo: toBit(raw.badge_novo, 0),
    badge_final: toBit(raw.badge_final, 0),
    published: toBit(raw.published, 1),
    publishedAt: toIsoNullable(raw.publishedAt),
    createdAt: toIsoNullable(raw.createdAt),
    updatedAt: toIsoNullable(raw.updatedAt),
  };
}

function normalizeEpisodeSource(
  raw: Record<string, unknown>,
): Record<string, InValue> {
  return {
    id: String(raw.id ?? "").trim(),
    episode_id: String(raw.episode_id ?? "").trim(),
    provider: String(raw.provider ?? ""),
    external_id: String(raw.external_id ?? ""),
    lang: String(raw.lang ?? "sub"),
    quality: toRawNullableString(raw.quality),
    priority: toNullableInt(raw.priority) ?? 0,
    status: String(raw.status ?? "active"),
    fail_count: toNullableInt(raw.fail_count) ?? 0,
    last_checked_at: toIsoNullable(raw.last_checked_at),
    name_path: toRawNullableString(raw.name_path),
    url_path: toRawNullableString(raw.url_path),
    img_url: toRawNullableString(raw.img_url),
    page_url: toRawNullableString(raw.page_url),
    direct_url: toRawNullableString(raw.direct_url),
    resolved_at: toIsoNullable(raw.resolved_at),
    created_at: toIsoNullable(raw.created_at),
  };
}

function findDifferingFields(
  source: Record<string, InValue>,
  target: Record<string, InValue>,
  columns: readonly string[],
): string[] {
  const diffs: string[] = [];
  for (const col of columns) {
    const a = source[col] ?? null;
    const b = target[col] ?? null;
    if (a !== b) {
      diffs.push(REDACTED_VALUE_FIELDS.has(col) ? col : col);
    }
  }
  return diffs;
}

function countDuplicates(values: readonly string[]): number {
  const seen = new Set<string>();
  let dupes = 0;
  for (const v of values) {
    if (!v) continue;
    if (seen.has(v)) dupes += 1;
    else seen.add(v);
  }
  return dupes;
}

function buildInsertOrIgnoreStatement(
  table: string,
  columns: readonly string[],
  record: Record<string, InValue>,
): InStatement {
  const colsSql = columns.map((c) => `"${c}"`).join(", ");
  return {
    sql: `INSERT OR IGNORE INTO "${table}" (${colsSql}) VALUES (${makePlaceholders(columns.length)})`,
    args: columns.map((c) => record[c] ?? null),
  };
}

function buildUpsertStatement(
  table: string,
  pkColumns: readonly string[],
  columns: readonly string[],
  record: Record<string, InValue>,
): InStatement {
  const colsSql = columns.map((c) => `"${c}"`).join(", ");
  const pkSet = new Set(pkColumns);
  const conflictSql = pkColumns.map((c) => `"${c}"`).join(", ");
  const updateSql = columns
    .filter((c) => !pkSet.has(c))
    .map((c) => `"${c}" = excluded."${c}"`)
    .join(", ");
  return {
    sql: `INSERT INTO "${table}" (${colsSql})
          VALUES (${makePlaceholders(columns.length)})
          ON CONFLICT (${conflictSql}) DO UPDATE SET ${updateSql}`,
    args: columns.map((c) => record[c] ?? null),
  };
}

function createEmptyEntityReport(
  targetDb: "hikari-catalog" | "hikari-episodes",
): SplitEntityLoadReport {
  return {
    targetDb,
    sourceTotalCount: 0,
    sourceEligibleCount: 0,
    omittedCount: 0,
    countBefore: 0,
    countAfter: 0,
    toInsertCount: 0,
    insertedCount: 0,
    updatedCount: 0,
    unchangedCount: 0,
    divergentCount: 0,
    extraInTargetCount: 0,
    divergenceSamples: [],
  };
}

function createEmptyEntitiesMap(): Record<SplitOwnerEntity, SplitEntityLoadReport> {
  return {
    catalog_anime: createEmptyEntityReport("hikari-catalog"),
    catalog_anime_id_alias: createEmptyEntityReport("hikari-catalog"),
    anime_alias: createEmptyEntityReport("hikari-catalog"),
    catalog_season: createEmptyEntityReport("hikari-episodes"),
    catalog_episode: createEmptyEntityReport("hikari-episodes"),
    episode_sources: createEmptyEntityReport("hikari-episodes"),
  };
}

function reconcileOwnerEntityInMemory(params: {
  table: SplitOwnerEntity;
  columns: readonly string[];
  pkColumns: readonly string[];
  sourceRecords: Record<string, InValue>[];
  targetRecords: Record<string, InValue>[];
  keyOf: (record: Record<string, InValue>) => string;
  updateDivergent: boolean;
  maxSamples: number;
}) {
  const targetByKey = new Map<string, Record<string, InValue>>();
  for (const row of params.targetRecords) {
    targetByKey.set(params.keyOf(row), row);
  }
  const sourceKeys = new Set<string>();
  const insertStatements: InStatement[] = [];
  const updateStatements: InStatement[] = [];
  const divergenceSamples: SplitEntityDivergenceSample[] = [];
  let unchangedCount = 0;
  let divergentCount = 0;

  for (const src of params.sourceRecords) {
    const key = params.keyOf(src);
    if (sourceKeys.has(key)) continue;
    sourceKeys.add(key);

    const existing = targetByKey.get(key);
    if (!existing) {
      insertStatements.push(
        buildInsertOrIgnoreStatement(params.table, params.columns, src),
      );
      continue;
    }

    const differingFields = findDifferingFields(src, existing, params.columns);
    if (differingFields.length === 0) {
      unchangedCount += 1;
      continue;
    }

    divergentCount += 1;
    if (divergenceSamples.length < params.maxSamples) {
      divergenceSamples.push({ key, differingFields });
    }
    if (params.updateDivergent) {
      updateStatements.push(
        buildUpsertStatement(
          params.table,
          params.pkColumns,
          params.columns,
          src,
        ),
      );
    }
  }

  let extraInTargetCount = 0;
  for (const key of targetByKey.keys()) {
    if (!sourceKeys.has(key)) extraInTargetCount += 1;
  }

  return {
    insertStatements,
    updateStatements,
    unchangedCount,
    divergentCount,
    extraInTargetCount,
    divergenceSamples,
  };
}

/**
 * Processo idempotente e não destrutivo de carga inicial do split Turso:
 * - Origem oficial exclusiva: Neon Hikari Admin (`HIKARI_ADMIN_DATABASE_URL`).
 * - NÃO usa o Turso legado como fonte de verdade.
 * - NÃO toca no Neon Episode Storage (`HIKARI_EPISODE_DATABASE_URL`) nem em seus 37 registros.
 * - NÃO transfere `show_in_recent`, `thumbnail` ou `hikari_player_episode_id`.
 * - NÃO apaga dados em `hikari-catalog` ou `hikari-episodes`.
 * - Compara antes de gravar: por padrão nunca sobrescreve divergências (apenas registra campos divergentes sem imprimir URLs/segredos).
 * - Só popula/reconcilia `hikari-public-read` após os dois bancos proprietários estarem íntegros e validados.
 */
export async function runTursoSplitInitialLoad(
  options?: TursoSplitInitialLoadOptions,
): Promise<TursoSplitInitialLoadReport> {
  const startedAt = new Date().toISOString();
  const mode: TursoSplitInitialLoadMode =
    options?.mode === "execute" ? "execute" : "dry_run";
  const includeUnpublishedEpisodes =
    options?.includeUnpublishedEpisodes === true;
  const includePublicRead = options?.includePublicRead !== false;
  const reconcilePublicRead = options?.reconcilePublicRead === true;
  const updateDivergent = options?.updateDivergent === true;
  const batchSize = Math.max(1, Math.min(200, Math.floor(options?.batchSize ?? 100)));
  const maxSamples = Math.max(
    1,
    Math.min(100, Math.floor(options?.maxDivergenceSamples ?? 20)),
  );

  const entities = createEmptyEntitiesMap();
  const errors: string[] = [];
  const validation: SplitValidationSummary = {
    ok: true,
    blockers: [],
    warnings: [],
    duplicateKeys: {
      catalog_anime: 0,
      catalog_anime_id_alias: 0,
      anime_alias: 0,
      catalog_season: 0,
      catalog_episode: 0,
      episode_sources: 0,
    },
    duplicateExternalIds: {
      anilistId: 0,
      malId: 0,
      kitsuId: 0,
    },
    duplicateEpisodeKeys: 0,
    duplicateSourceNaturalKeys: 0,
    orphans: {
      animeAliasWithoutAnime: 0,
      aliasUnresolvedCurrentId: 0,
      aliasSelfReferences: 0,
      seasonWithoutAnime: 0,
      episodeWithoutAnime: 0,
      sourceWithoutEpisode: 0,
    },
  };
  const schemas = {
    catalogPrimaryReady: false,
    catalogPrimaryVersion: 0,
    episodesReady: false,
    episodesVersion: 0,
    publicReadReady: false,
    publicReadVersion: 0,
  };
  const publicReadReport: TursoSplitInitialLoadReport["publicRead"] = {
    attempted: false,
    synced: false,
    isSourceOfTruth: false,
  };

  const finish = (): TursoSplitInitialLoadReport => {
    const requiredSchemasReady =
      schemas.catalogPrimaryReady &&
      schemas.episodesReady &&
      (!includePublicRead || schemas.publicReadReady);

    const ownerDivergencesOk = Object.values(entities).every((e) => {
      if (e.divergentCount === 0) return true;
      if (mode !== "execute" || !updateDivergent) return false;
      return e.updatedCount === e.divergentCount;
    });

    const ownerExtrasOk = Object.values(entities).every(
      (e) => e.extraInTargetCount === 0,
    );

    const publicReadOk =
      !includePublicRead ||
      (schemas.publicReadReady &&
        publicReadReport.consistencyAfter?.ok === true &&
        (!publicReadReport.syncResult || publicReadReport.syncResult.ok === true));

    validation.ok =
      errors.length === 0 &&
      requiredSchemasReady &&
      validation.blockers.length === 0 &&
      ownerDivergencesOk &&
      ownerExtrasOk &&
      publicReadOk;

    return {
      ok: validation.ok && errors.length === 0,
      mode,
      sourceOrigin: "HIKARI_ADMIN_DATABASE_URL",
      legacyTursoUsedAsSource: false,
      neonEpisodeStorageTouched: false,
      excludedFields: SPLIT_EXCLUDED_PROPRIETARY_FIELDS,
      schemas,
      validation,
      entities,
      publicRead: publicReadReport,
      errors,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  };

  try {
    // 1) Verifica configuração explícita sem fallback para legado
    if (options?.catalogClientOverride === undefined) {
      const cfg = readTursoCatalogPrimaryConfig(options?.envOverride);
      if (!cfg.configured) {
        validation.blockers.push(
          `Credenciais de hikari-catalog ausentes (${cfg.reason}).`,
        );
      }
    } else if (options.catalogClientOverride === null) {
      validation.blockers.push("Cliente de hikari-catalog explicitamente nulo.");
    }

    if (options?.episodesClientOverride === undefined) {
      const cfg = readTursoEpisodesConfig(options?.envOverride);
      if (!cfg.configured) {
        validation.blockers.push(
          `Credenciais de hikari-episodes ausentes (${cfg.reason}).`,
        );
      }
    } else if (options.episodesClientOverride === null) {
      validation.blockers.push("Cliente de hikari-episodes explicitamente nulo.");
    }

    if (includePublicRead) {
      if (options?.publicReadClientOverride === undefined) {
        const cfg = readTursoPublicReadConfig(options?.envOverride);
        if (!cfg.configured) {
          validation.blockers.push(
            `Credenciais de hikari-public-read ausentes (${cfg.reason}).`,
          );
        }
      } else if (options.publicReadClientOverride === null) {
        validation.blockers.push(
          "Cliente de hikari-public-read explicitamente nulo.",
        );
      }
    }

    if (validation.blockers.length > 0) {
      return finish();
    }

    // 2) Verifica readiness dos schemas já provisionados
    const [catReady, epReady, pubReady] = await Promise.all([
      verifyTursoCatalogPrimaryReadiness({
        clientOverride: options?.catalogClientOverride,
        envOverride: options?.envOverride,
        bypassCache: options?.bypassReadinessCache ?? true,
        searchModeOverride: "legacy",
      }),
      verifyTursoEpisodesReadiness({
        clientOverride: options?.episodesClientOverride,
        envOverride: options?.envOverride,
        bypassCache: options?.bypassReadinessCache ?? true,
      }),
      includePublicRead
        ? verifyTursoPublicReadReadiness({
            clientOverride: options?.publicReadClientOverride,
            envOverride: options?.envOverride,
            bypassCache: options?.bypassReadinessCache ?? true,
          })
        : Promise.resolve(null),
    ]);

    schemas.catalogPrimaryReady = catReady.ready;
    schemas.catalogPrimaryVersion = catReady.schemaVersion;
    schemas.episodesReady = epReady.ready;
    schemas.episodesVersion = epReady.schemaVersion;
    schemas.publicReadReady = Boolean(pubReady?.ready);
    schemas.publicReadVersion = pubReady?.schemaVersion ?? 0;

    if (!catReady.ready) {
      validation.blockers.push(
        `Schema hikari-catalog não pronto (missingTables=${catReady.missingTables.length}, missingIndexes=${catReady.missingIndexes.length}).`,
      );
    }
    if (!epReady.ready) {
      validation.blockers.push(
        `Schema hikari-episodes não pronto (missingTables=${epReady.missingTables.length}, missingIndexes=${epReady.missingIndexes.length}).`,
      );
    }
    if (includePublicRead && !pubReady?.ready) {
      validation.blockers.push(
        `Schema hikari-public-read não pronto (missingTables=${pubReady?.missingTables.length ?? 0}, missingIndexes=${pubReady?.missingIndexes.length ?? 0}).`,
      );
    }
    if (validation.blockers.length > 0) {
      return finish();
    }

    // 3) Lê exclusivamente da fonte oficial: Neon Hikari Admin (sem show_in_recent, thumbnail, hikari_player_episode_id)
    const neonSql = options?.neonSql ?? (await getHikariAdminSql());
    const [
      rawAnimes,
      rawAliases,
      rawSearchAliases,
      rawSeasons,
      rawEpisodes,
      rawSources,
    ] = await Promise.all([
      neonSql.query<Record<string, unknown>>(
        `SELECT ${CATALOG_ANIME_PRIMARY_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM public."catalog_anime" ORDER BY "id" ASC`,
      ),
      neonSql.query<Record<string, unknown>>(
        `SELECT ${CATALOG_ANIME_ID_ALIAS_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM public."catalog_anime_id_alias" ORDER BY "old_id" ASC`,
      ),
      neonSql.query<Record<string, unknown>>(
        `SELECT ${ANIME_ALIAS_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM public."anime_alias" ORDER BY "anime_id" ASC, "alias_norm" ASC`,
      ),
      neonSql.query<Record<string, unknown>>(
        `SELECT ${CATALOG_SEASON_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM public."catalog_season" ORDER BY "animeId" ASC, "number" ASC`,
      ),
      neonSql.query<Record<string, unknown>>(
        `SELECT ${CATALOG_EPISODE_SPLIT_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM public."catalog_episode" ORDER BY "id" ASC`,
      ),
      neonSql.query<Record<string, unknown>>(
        `SELECT ${EPISODE_SOURCES_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM public."episode_sources" ORDER BY "id" ASC`,
      ),
    ]);

    const sourceAnimes = rawAnimes.map(normalizeAnimePrimary);
    const sourceAliases = rawAliases.map(normalizeAliasId);
    const sourceSearchAliases = rawSearchAliases.map(normalizeSearchAlias);
    const sourceSeasons = rawSeasons.map(normalizeSeason);
    const allSourceEpisodes = rawEpisodes.map(normalizeEpisodeSplit);
    const eligibleEpisodes = includeUnpublishedEpisodes
      ? allSourceEpisodes
      : allSourceEpisodes.filter((ep) => ep.published === 1);
    const eligibleEpisodeIds = new Set(
      eligibleEpisodes.map((ep) => String(ep.id)),
    );
    const allSourceSources = rawSources.map(normalizeEpisodeSource);
    const eligibleSources = allSourceSources.filter((src) =>
      eligibleEpisodeIds.has(String(src.episode_id)),
    );

    entities.catalog_anime.sourceTotalCount = sourceAnimes.length;
    entities.catalog_anime.sourceEligibleCount = sourceAnimes.length;
    entities.catalog_anime_id_alias.sourceTotalCount = sourceAliases.length;
    entities.catalog_anime_id_alias.sourceEligibleCount = sourceAliases.length;
    entities.anime_alias.sourceTotalCount = sourceSearchAliases.length;
    entities.anime_alias.sourceEligibleCount = sourceSearchAliases.length;
    entities.catalog_season.sourceTotalCount = sourceSeasons.length;
    entities.catalog_season.sourceEligibleCount = sourceSeasons.length;
    entities.catalog_episode.sourceTotalCount = allSourceEpisodes.length;
    entities.catalog_episode.sourceEligibleCount = eligibleEpisodes.length;
    entities.catalog_episode.omittedCount =
      allSourceEpisodes.length - eligibleEpisodes.length;
    entities.episode_sources.sourceTotalCount = allSourceSources.length;
    entities.episode_sources.sourceEligibleCount = eligibleSources.length;
    entities.episode_sources.omittedCount =
      allSourceSources.length - eligibleSources.length;

    // 4) Validação de IDs, chaves únicas e relações entre registros
    const animeIdSet = new Set(sourceAnimes.map((a) => String(a.id)).filter(Boolean));
    const aliasOldIdSet = new Set(
      sourceAliases.map((a) => String(a.old_id)).filter(Boolean),
    );

    validation.duplicateKeys.catalog_anime = countDuplicates(
      sourceAnimes.map((a) => String(a.id)),
    );
    validation.duplicateKeys.catalog_anime_id_alias = countDuplicates(
      sourceAliases.map((a) => String(a.old_id)),
    );
    validation.duplicateKeys.anime_alias = countDuplicates(
      sourceSearchAliases.map((a) => `${a.anime_id}::${a.alias_norm}`),
    );
    validation.duplicateKeys.catalog_season = countDuplicates(
      sourceSeasons.map((s) => `${s.animeId}::${s.number}`),
    );
    validation.duplicateKeys.catalog_episode = countDuplicates(
      eligibleEpisodes.map((e) => String(e.id)),
    );
    validation.duplicateKeys.episode_sources = countDuplicates(
      eligibleSources.map((s) => String(s.id)),
    );

    validation.duplicateExternalIds.anilistId = countDuplicates(
      sourceAnimes
        .map((a) => (a.anilistId === null ? "" : String(a.anilistId)))
        .filter(Boolean),
    );
    validation.duplicateExternalIds.malId = countDuplicates(
      sourceAnimes
        .map((a) => (a.malId === null ? "" : String(a.malId)))
        .filter(Boolean),
    );
    validation.duplicateExternalIds.kitsuId = countDuplicates(
      sourceAnimes
        .map((a) => (a.kitsuId === null ? "" : String(a.kitsuId)))
        .filter(Boolean),
    );
    validation.duplicateEpisodeKeys = countDuplicates(
      eligibleEpisodes.map((e) => `${e.animeId}::${e.seasonNumber}::${e.number}`),
    );
    validation.duplicateSourceNaturalKeys = countDuplicates(
      eligibleSources
        .map((s) => {
          const urlPath = toNullableString(s.url_path);
          return urlPath ? `${s.episode_id}::${s.provider}::${s.lang}::${urlPath}` : "";
        })
        .filter(Boolean),
    );

    for (const sa of sourceSearchAliases) {
      if (!animeIdSet.has(String(sa.anime_id))) {
        validation.orphans.animeAliasWithoutAnime += 1;
      }
    }
    for (const alias of sourceAliases) {
      const oldId = String(alias.old_id);
      const currentId = toNullableString(alias.current_id);
      if (currentId && currentId === oldId) {
        validation.orphans.aliasSelfReferences += 1;
      } else if (
        currentId &&
        !animeIdSet.has(currentId) &&
        !aliasOldIdSet.has(currentId)
      ) {
        validation.orphans.aliasUnresolvedCurrentId += 1;
      }
    }
    for (const season of sourceSeasons) {
      if (!animeIdSet.has(String(season.animeId))) {
        validation.orphans.seasonWithoutAnime += 1;
      }
    }
    for (const ep of eligibleEpisodes) {
      if (!animeIdSet.has(String(ep.animeId))) {
        validation.orphans.episodeWithoutAnime += 1;
      }
    }
    const allSourceEpisodeIds = new Set(
      allSourceEpisodes.map((ep) => String(ep.id)),
    );
    for (const src of allSourceSources) {
      if (!allSourceEpisodeIds.has(String(src.episode_id))) {
        validation.orphans.sourceWithoutEpisode += 1;
      }
    }

    for (const entity of SPLIT_INITIAL_LOAD_ENTITY_ORDER) {
      if (validation.duplicateKeys[entity] > 0) {
        validation.blockers.push(
          `[${entity}] ${validation.duplicateKeys[entity]} chave(s) primária(s) duplicada(s) na origem.`,
        );
      }
    }
    if (validation.duplicateExternalIds.anilistId > 0) {
      validation.blockers.push(
        `anilistId duplicado na origem (${validation.duplicateExternalIds.anilistId}).`,
      );
    }
    if (validation.duplicateExternalIds.malId > 0) {
      validation.blockers.push(
        `malId duplicado na origem (${validation.duplicateExternalIds.malId}).`,
      );
    }
    if (validation.duplicateExternalIds.kitsuId > 0) {
      validation.blockers.push(
        `kitsuId duplicado na origem (${validation.duplicateExternalIds.kitsuId}).`,
      );
    }
    if (validation.duplicateEpisodeKeys > 0) {
      validation.blockers.push(
        `Chave natural (animeId, seasonNumber, number) duplicada em catalog_episode (${validation.duplicateEpisodeKeys}).`,
      );
    }
    if (validation.duplicateSourceNaturalKeys > 0) {
      validation.blockers.push(
        `Chave natural (episode_id, provider, lang, url_path) duplicada em episode_sources (${validation.duplicateSourceNaturalKeys}).`,
      );
    }
    if (validation.orphans.animeAliasWithoutAnime > 0) {
      validation.blockers.push(
        `anime_alias órfão sem catalog_anime pai (${validation.orphans.animeAliasWithoutAnime}).`,
      );
    }
    if (validation.orphans.aliasSelfReferences > 0) {
      validation.blockers.push(
        `catalog_anime_id_alias autorreferenciado (${validation.orphans.aliasSelfReferences}).`,
      );
    }
    if (validation.orphans.aliasUnresolvedCurrentId > 0) {
      validation.warnings.push(
        `catalog_anime_id_alias com current_id não resolvido (${validation.orphans.aliasUnresolvedCurrentId}).`,
      );
    }
    if (validation.orphans.seasonWithoutAnime > 0) {
      validation.warnings.push(
        `catalog_season sem catalog_anime correspondente (${validation.orphans.seasonWithoutAnime}).`,
      );
    }
    if (validation.orphans.episodeWithoutAnime > 0) {
      validation.blockers.push(
        `catalog_episode sem catalog_anime pai (${validation.orphans.episodeWithoutAnime}).`,
      );
    }
    if (validation.orphans.sourceWithoutEpisode > 0) {
      validation.warnings.push(
        `episode_sources sem catalog_episode pai na origem (${validation.orphans.sourceWithoutEpisode}).`,
      );
    }

    // 5) Lê estado atual de hikari-catalog e hikari-episodes para comparação antes de qualquer escrita
    const catQueryOpts = {
      clientOverride: options?.catalogClientOverride,
      envOverride: options?.envOverride as TursoCatalogEnvInput | undefined,
    };
    const epQueryOpts = {
      clientOverride: options?.episodesClientOverride,
      envOverride: options?.envOverride as TursoCatalogEnvInput | undefined,
    };

    const [
      targetAnimesRes,
      targetAliasesRes,
      targetSearchAliasesRes,
      targetSeasonsRes,
      targetEpisodesRes,
      targetSourcesRes,
    ] = await Promise.all([
      executeTursoCatalogPrimaryQuery(
        `SELECT ${CATALOG_ANIME_PRIMARY_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM "catalog_anime"`,
        [],
        catQueryOpts,
      ),
      executeTursoCatalogPrimaryQuery(
        `SELECT ${CATALOG_ANIME_ID_ALIAS_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM "catalog_anime_id_alias"`,
        [],
        catQueryOpts,
      ),
      executeTursoCatalogPrimaryQuery(
        `SELECT ${ANIME_ALIAS_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM "anime_alias"`,
        [],
        catQueryOpts,
      ),
      executeTursoEpisodesQuery(
        `SELECT ${CATALOG_SEASON_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM "catalog_season"`,
        [],
        epQueryOpts,
      ),
      executeTursoEpisodesQuery(
        `SELECT ${CATALOG_EPISODE_SPLIT_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM "catalog_episode"`,
        [],
        epQueryOpts,
      ),
      executeTursoEpisodesQuery(
        `SELECT ${EPISODE_SOURCES_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM "episode_sources"`,
        [],
        epQueryOpts,
      ),
    ]);

    const plans = [
      {
        entity: "catalog_anime" as const,
        targetDb: "hikari-catalog" as const,
        columns: CATALOG_ANIME_PRIMARY_COLUMNS,
        pkColumns: ["id"] as const,
        sourceRecords: sourceAnimes,
        targetRecords: (targetAnimesRes.rows as unknown as Record<string, unknown>[]).map(
          normalizeAnimePrimary,
        ),
        keyOf: (r: Record<string, InValue>) => String(r.id),
      },
      {
        entity: "catalog_anime_id_alias" as const,
        targetDb: "hikari-catalog" as const,
        columns: CATALOG_ANIME_ID_ALIAS_COLUMNS,
        pkColumns: ["old_id"] as const,
        sourceRecords: sourceAliases,
        targetRecords: (targetAliasesRes.rows as unknown as Record<string, unknown>[]).map(
          normalizeAliasId,
        ),
        keyOf: (r: Record<string, InValue>) => String(r.old_id),
      },
      {
        entity: "anime_alias" as const,
        targetDb: "hikari-catalog" as const,
        columns: ANIME_ALIAS_COLUMNS,
        pkColumns: ["anime_id", "alias_norm"] as const,
        sourceRecords: sourceSearchAliases,
        targetRecords: (
          targetSearchAliasesRes.rows as unknown as Record<string, unknown>[]
        ).map(normalizeSearchAlias),
        keyOf: (r: Record<string, InValue>) => `${r.anime_id}::${r.alias_norm}`,
      },
      {
        entity: "catalog_season" as const,
        targetDb: "hikari-episodes" as const,
        columns: CATALOG_SEASON_COLUMNS,
        pkColumns: ["animeId", "number"] as const,
        sourceRecords: sourceSeasons,
        targetRecords: (targetSeasonsRes.rows as unknown as Record<string, unknown>[]).map(
          normalizeSeason,
        ),
        keyOf: (r: Record<string, InValue>) => `${r.animeId}::${r.number}`,
      },
      {
        entity: "catalog_episode" as const,
        targetDb: "hikari-episodes" as const,
        columns: CATALOG_EPISODE_SPLIT_COLUMNS,
        pkColumns: ["id"] as const,
        sourceRecords: eligibleEpisodes,
        targetRecords: (
          targetEpisodesRes.rows as unknown as Record<string, unknown>[]
        ).map(normalizeEpisodeSplit),
        keyOf: (r: Record<string, InValue>) => String(r.id),
      },
      {
        entity: "episode_sources" as const,
        targetDb: "hikari-episodes" as const,
        columns: EPISODE_SOURCES_COLUMNS,
        pkColumns: ["id"] as const,
        sourceRecords: eligibleSources,
        targetRecords: (targetSourcesRes.rows as unknown as Record<string, unknown>[]).map(
          normalizeEpisodeSource,
        ),
        keyOf: (r: Record<string, InValue>) => String(r.id),
      },
    ];

    const computedPlans = plans.map((plan) => {
      const diff = reconcileOwnerEntityInMemory({
        table: plan.entity,
        columns: plan.columns,
        pkColumns: plan.pkColumns,
        sourceRecords: plan.sourceRecords,
        targetRecords: plan.targetRecords,
        keyOf: plan.keyOf,
        updateDivergent,
        maxSamples,
      });
      const rep = entities[plan.entity];
      rep.countBefore = plan.targetRecords.length;
      rep.countAfter = plan.targetRecords.length;
      rep.toInsertCount = diff.insertStatements.length;
      rep.unchangedCount = diff.unchangedCount;
      rep.divergentCount = diff.divergentCount;
      rep.extraInTargetCount = diff.extraInTargetCount;
      rep.divergenceSamples = diff.divergenceSamples;

      if (diff.divergentCount > 0 && !updateDivergent) {
        validation.blockers.push(
          `[${plan.targetDb} / ${plan.entity}] ${diff.divergentCount} registro(s) divergente(s) encontrado(s) no destino sem updateDivergent habilitado.`,
        );
      }
      if (diff.extraInTargetCount > 0) {
        validation.blockers.push(
          `[${plan.targetDb} / ${plan.entity}] ${diff.extraInTargetCount} registro(s) extra(s) encontrado(s) no destino; registros extras não são removidos automaticamente e bloqueiam a validação.`,
        );
      }
      return { plan, diff };
    });

    // 6) Se dry_run ou há bloqueios, não grava nada
    if (mode === "execute" && validation.blockers.length === 0) {
      for (const { plan, diff } of computedPlans) {
        const rep = entities[plan.entity];
        const execBatch =
          plan.targetDb === "hikari-catalog"
            ? (stmts: ReadonlyArray<InStatement>) =>
                executeTursoCatalogPrimaryBatch(stmts, catQueryOpts)
            : (stmts: ReadonlyArray<InStatement>) =>
                executeTursoEpisodesBatch(stmts, epQueryOpts);

        for (const chunk of chunkList(diff.insertStatements, batchSize)) {
          await execBatch(chunk);
          rep.insertedCount += chunk.length;
        }
        if (updateDivergent) {
          for (const chunk of chunkList(diff.updateStatements, batchSize)) {
            await execBatch(chunk);
            rep.updatedCount += chunk.length;
          }
        }
      }
    }

    // Reconta tabelas proprietárias após execução (ou mantém before em dry_run)
    if (mode === "execute" && validation.blockers.length === 0) {
      const countTable = async (
        targetDb: "hikari-catalog" | "hikari-episodes",
        table: string,
      ): Promise<number> => {
        const res =
          targetDb === "hikari-catalog"
            ? await executeTursoCatalogPrimaryQuery(
                `SELECT COUNT(*) AS total FROM "${table}"`,
                [],
                catQueryOpts,
              )
            : await executeTursoEpisodesQuery(
                `SELECT COUNT(*) AS total FROM "${table}"`,
                [],
                epQueryOpts,
              );
        return Number((res.rows[0] as Record<string, unknown> | undefined)?.total ?? 0) || 0;
      };
      for (const table of TURSO_CATALOG_PRIMARY_TABLES) {
        entities[table].countAfter = await countTable("hikari-catalog", table);
      }
      for (const table of TURSO_EPISODES_TABLES) {
        entities[table].countAfter = await countTable("hikari-episodes", table);
      }
    }

    // 7) Projeções públicas (somente após validar os dois bancos proprietários)
    if (includePublicRead && schemas.publicReadReady && validation.blockers.length === 0) {
      const totalOwnerDivergences = SPLIT_INITIAL_LOAD_ENTITY_ORDER.reduce(
        (sum, key) => sum + entities[key].divergentCount,
        0,
      );
      const projOpts = {
        catalogClientOverride: options?.catalogClientOverride,
        episodesClientOverride: options?.episodesClientOverride,
        publicReadClientOverride: options?.publicReadClientOverride,
        envOverride: options?.envOverride,
        bypassReadinessCache: true,
        batchSize,
      };
      publicReadReport.attempted = true;
      publicReadReport.consistencyBefore =
        await verifyPublicReadProjectionConsistency(projOpts);

      if (mode === "execute" && errors.length === 0) {
        if (!publicReadReport.consistencyBefore.ok) {
          if (totalOwnerDivergences > 0 && !updateDivergent) {
            validation.warnings.push(
              `Projeções em hikari-public-read não atualizadas automaticamente porque há ${totalOwnerDivergences} divergência(s) entre origem e bancos proprietários.`,
            );
          } else if (!reconcilePublicRead) {
            const before = publicReadReport.consistencyBefore;
            const reasons: string[] = [];
            if (
              before.missingAnimeIds.length > 0 ||
              before.missingEpisodeIds.length > 0 ||
              before.missingAliasOldIds.length > 0
            ) {
              reasons.push("ausentes");
            }
            if (
              before.staleAnimeIds.length > 0 ||
              before.staleEpisodeIds.length > 0 ||
              before.staleAliasOldIds.length > 0
            ) {
              reasons.push("divergentes");
            }
            if (
              before.orphanAnimeIds.length > 0 ||
              before.orphanEpisodeIds.length > 0 ||
              before.orphanAliasOldIds.length > 0
            ) {
              reasons.push("órfãos");
            }
            validation.warnings.push(
              `Inconsistências detectadas em hikari-public-read (${reasons.join(", ")}); reconciliação não executada porque reconcilePublicRead=false. Registros preservados intactos.`,
            );
          } else {
            // Reconcilia exclusivamente a partir de hikari-catalog + hikari-episodes
            publicReadReport.syncResult =
              await reconcilePublicReadProjections(projOpts);
            publicReadReport.synced = publicReadReport.syncResult.ok;
            if (!publicReadReport.syncResult.ok) {
              validation.blockers.push(
                "Reconciliação de projeções em hikari-public-read falhou (syncResult.ok=false).",
              );
            }
          }
        }
      }

      publicReadReport.consistencyAfter =
        await verifyPublicReadProjectionConsistency(projOpts);

      if (!publicReadReport.consistencyAfter.ok) {
        const after = publicReadReport.consistencyAfter;
        validation.blockers.push(
          `Projeções em hikari-public-read inconsistentes após execução (missingAnime=${after.missingAnimeIds.length}, staleAnime=${after.staleAnimeIds.length}, orphanAnime=${after.orphanAnimeIds.length}, missingEpisode=${after.missingEpisodeIds.length}, staleEpisode=${after.staleEpisodeIds.length}, orphanEpisode=${after.orphanEpisodeIds.length}, missingAlias=${after.missingAliasOldIds.length}, staleAlias=${after.staleAliasOldIds.length}, orphanAlias=${after.orphanAliasOldIds.length}).`,
        );
      }
    }

    return finish();
  } catch (err) {
    errors.push(sanitizeLoadError(err, options?.envOverride));
    return finish();
  }
}

import type { Client, InStatement, InValue } from "@libsql/client/web";
import { isHikariPlayableUrl } from "@/lib/published-episodes";
import {
  TursoError,
  executeTursoCatalogPrimaryQuery,
  executeTursoEpisodesQuery,
  executeTursoPublicReadBatch,
  executeTursoPublicReadQuery,
  readTursoCatalogPrimaryConfig,
  readTursoEpisodesConfig,
  readTursoPublicReadConfig,
  type TursoCatalogEnvInput,
} from "@/lib/turso-catalog";
import {
  TURSO_PUBLIC_READ_TABLES,
  verifyTursoCatalogPrimaryReadiness,
  verifyTursoEpisodesReadiness,
  verifyTursoPublicReadReadiness,
  type CatalogFeatureFlagEnv,
  type TursoCatalogReadinessResult,
} from "@/lib/turso-catalog-config";

export const PUBLIC_READ_FORBIDDEN_COLUMNS = [
  "videoUrl",
  "videoUrl2",
  "videoUrl3",
  "videoUrl4",
  "videoUrl5",
  "direct_url",
  "page_url",
  "url_path",
  "thumbnail",
  "hikari_player_episode_id",
  "show_in_recent",
] as const;

export const PUBLIC_READ_ALLOWED_TABLES = new Set<string>(
  TURSO_PUBLIC_READ_TABLES,
);

const PUBLIC_ANIME_PROJECTION_COLUMNS = [
  "anime_id",
  "title",
  "title_romaji",
  "title_english",
  "title_native",
  "cover",
  "banner",
  "synopsis",
  "format",
  "status",
  "episodes_count",
  "year",
  "season",
  "genres",
  "score",
  "popularity",
  "trending",
  "hidden",
  "archived_at",
  "country_of_origin",
  "duplicate_of_id",
  "published_episode_count",
  "first_episode_published_at",
  "latest_episode_published_at",
  "updated_at",
] as const;

const PUBLIC_EPISODE_PROJECTION_COLUMNS = [
  "episode_id",
  "anime_id",
  "season_number",
  "episode_number",
  "title",
  "audio",
  "published",
  "published_at",
  "badge_lancamento",
  "badge_novo",
  "badge_final",
  "source_count",
  "has_playable_source",
  "updated_at",
] as const;

const PUBLIC_ANIME_ALIAS_PROJECTION_COLUMNS = [
  "old_id",
  "current_id",
  "anilist_id",
  "mal_id",
  "kitsu_id",
  "title_norm",
  "format",
  "year",
  "is_dubbed",
] as const;

export interface TursoPublicReadOptions {
  publicReadClientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  timeoutMs?: number;
  bypassReadinessCache?: boolean;
}

export interface TursoPublicReadSyncOptions extends TursoPublicReadOptions {
  catalogClientOverride?: Client | null;
  episodesClientOverride?: Client | null;
  batchSize?: number;
}

export interface PublicAnimeProjectionRow {
  animeId: string;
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
  season: string | null;
  genres: string[];
  score: number | null;
  popularity: number | null;
  trending: number | null;
  hidden: boolean;
  archivedAt: string | null;
  countryOfOrigin: string | null;
  duplicateOfId: string | null;
  publishedEpisodeCount: number;
  firstEpisodePublishedAt: string | null;
  latestEpisodePublishedAt: string | null;
  updatedAt: string | null;
}

export interface PublicEpisodeProjectionRow {
  episodeId: string;
  animeId: string;
  seasonNumber: number;
  episodeNumber: number;
  title: string | null;
  audio: "sub" | "dub" | null;
  published: boolean;
  publishedAt: string | null;
  badgeLancamento: boolean;
  badgeNovo: boolean;
  badgeFinal: boolean;
  sourceCount: number;
  hasPlayableSource: boolean;
  updatedAt: string | null;
}

export interface PublicAnimeAliasProjectionRow {
  oldId: string;
  currentId: string | null;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  titleNorm: string | null;
  format: string | null;
  year: number | null;
  isDubbed: boolean;
}

export interface PublicReadSchemaInspectionResult {
  readiness: TursoCatalogReadinessResult;
  counts: {
    public_anime_projection: number;
    public_episode_projection: number;
    public_anime_alias_projection: number;
  };
}

export interface ListPublicAnimeProjectionsInput {
  format?: string | null;
  status?: string | null;
  season?: string | null;
  year?: number | null;
  onlyWithEpisodes?: boolean;
  includeHidden?: boolean;
  includeArchived?: boolean;
  sort?: "popularity" | "trending" | "updated_at" | "latest_episode_published_at";
  page?: number;
  pageSize?: number;
}

export interface ListPublicAnimeProjectionsResult {
  items: PublicAnimeProjectionRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface RecentPublicEpisodeProjectionItem
  extends PublicEpisodeProjectionRow {
  anime: PublicAnimeProjectionRow | null;
}

export interface ComposedPublicEpisodeItem extends RecentPublicEpisodeProjectionItem {
  videoUrl: string | null;
  videoUrl2: string | null;
  videoUrl3: string | null;
  videoUrl4: string | null;
  videoUrl5: string | null;
}

export interface PublicReadSyncResult {
  ok: boolean;
  animeInserted: number;
  animeUpdated: number;
  animeDeleted: number;
  episodeInserted: number;
  episodeUpdated: number;
  episodeDeleted: number;
  aliasInserted: number;
  aliasUpdated: number;
  aliasDeleted: number;
  skippedUnchanged: number;
}

export interface PublicReadConsistencyReport {
  ok: boolean;
  ownerCounts: {
    catalogAnime: number;
    catalogEpisode: number;
    catalogAnimeIdAlias: number;
  };
  projectionCounts: {
    publicAnimeProjection: number;
    publicEpisodeProjection: number;
    publicAnimeAliasProjection: number;
  };
  missingAnimeIds: string[];
  orphanAnimeIds: string[];
  staleAnimeIds: string[];
  missingEpisodeIds: string[];
  orphanEpisodeIds: string[];
  staleEpisodeIds: string[];
  missingAliasOldIds: string[];
  orphanAliasOldIds: string[];
  staleAliasOldIds: string[];
}

function makePlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function toNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

function toNullableInteger(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toBit(value: unknown, fallback: 0 | 1 = 0): 0 | 1 {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value !== 0 ? 1 : 0;
  const text = String(value).trim().toLowerCase();
  if (text === "1" || text === "true") return 1;
  if (text === "0" || text === "false") return 0;
  return fallback;
}

function normalizeGenresJson(raw: unknown): string {
  if (Array.isArray(raw)) {
    return JSON.stringify(
      raw.map((item) => String(item).trim()).filter(Boolean),
    );
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "[]";
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return JSON.stringify(
          parsed.map((item) => String(item).trim()).filter(Boolean),
        );
      }
    } catch {
      return "[]";
    }
  }
  return "[]";
}

function parseGenres(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((item) => String(item).trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function normalizeAudio(value: unknown): "sub" | "dub" | null {
  const text = toNullableString(value)?.toLowerCase();
  return text === "sub" || text === "dub" ? text : null;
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

function recordsEqual(
  left: Record<string, InValue>,
  right: Record<string, InValue>,
  fields: readonly string[],
): boolean {
  for (const field of fields) {
    const a = left[field] ?? null;
    const b = right[field] ?? null;
    if (a !== b) return false;
  }
  return true;
}

function toPublicReadQueryOpts(options?: TursoPublicReadOptions) {
  return {
    clientOverride: options?.publicReadClientOverride,
    envOverride: options?.envOverride as TursoCatalogEnvInput | undefined,
    timeoutMs: options?.timeoutMs,
  };
}

function toCatalogOwnerQueryOpts(options?: TursoPublicReadSyncOptions) {
  return {
    clientOverride: options?.catalogClientOverride,
    envOverride: options?.envOverride as TursoCatalogEnvInput | undefined,
    timeoutMs: options?.timeoutMs,
  };
}

function toEpisodesOwnerQueryOpts(options?: TursoPublicReadSyncOptions) {
  return {
    clientOverride: options?.episodesClientOverride,
    envOverride: options?.envOverride as TursoCatalogEnvInput | undefined,
    timeoutMs: options?.timeoutMs,
  };
}

/**
 * Garante que apenas operações no read model "hikari-public-read" sejam executadas,
 * sem fallback silencioso para "hikari-catalog", "hikari-episodes", Turso legado ou Neon.
 */
async function assertPublicReadReady(
  options?: TursoPublicReadOptions,
): Promise<TursoCatalogReadinessResult> {
  if (options?.publicReadClientOverride === null) {
    throw new TursoError("Turso hikari-public-read client is explicitly disabled", {
      code: "CONFIG_ERROR",
      reason: "missing_both",
      statusCode: 503,
    });
  }

  if (options?.publicReadClientOverride === undefined) {
    const cfg = readTursoPublicReadConfig(options?.envOverride);
    if (!cfg.configured) {
      throw new TursoError(
        `Turso hikari-public-read is not configured (${cfg.reason})`,
        {
          code: "CONFIG_ERROR",
          reason: cfg.reason,
          statusCode: 503,
        },
      );
    }
  }

  const readiness = await verifyTursoPublicReadReadiness({
    clientOverride: options?.publicReadClientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
    bypassCache: options?.bypassReadinessCache,
  });

  if (!readiness.ready) {
    throw new TursoError(
      readiness.errorMessage || "Turso hikari-public-read schema is not ready",
      {
        code: readiness.configured ? "SCHEMA_NOT_READY" : "CONFIG_ERROR",
        detailCode: readiness.errorCode || "SCHEMA_NOT_READY",
        statusCode: 503,
      },
    );
  }

  return readiness;
}

async function assertOwnerReadReady(
  options?: TursoPublicReadSyncOptions,
): Promise<void> {
  if (options?.catalogClientOverride === undefined) {
    const catCfg = readTursoCatalogPrimaryConfig(options?.envOverride);
    if (!catCfg.configured) {
      throw new TursoError(
        `Turso hikari-catalog primary is not configured (${catCfg.reason})`,
        {
          code: "CONFIG_ERROR",
          reason: catCfg.reason,
          statusCode: 503,
        },
      );
    }
  }
  if (options?.episodesClientOverride === undefined) {
    const epCfg = readTursoEpisodesConfig(options?.envOverride);
    if (!epCfg.configured) {
      throw new TursoError(
        `Turso hikari-episodes is not configured (${epCfg.reason})`,
        {
          code: "CONFIG_ERROR",
          reason: epCfg.reason,
          statusCode: 503,
        },
      );
    }
  }

  const [catReady, epReady] = await Promise.all([
    verifyTursoCatalogPrimaryReadiness({
      clientOverride: options?.catalogClientOverride,
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
      bypassCache: options?.bypassReadinessCache,
      searchModeOverride: "legacy",
    }),
    verifyTursoEpisodesReadiness({
      clientOverride: options?.episodesClientOverride,
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
      bypassCache: options?.bypassReadinessCache,
    }),
  ]);

  if (!catReady.ready) {
    throw new TursoError(
      `Schema do hikari-catalog não está pronto para atualizar projeções: ${catReady.errorMessage ?? catReady.missingTables.join(",")}`,
      { code: "SCHEMA_NOT_READY", statusCode: 503 },
    );
  }
  if (!epReady.ready) {
    throw new TursoError(
      `Schema do hikari-episodes não está pronto para atualizar projeções: ${epReady.errorMessage ?? epReady.missingTables.join(",")}`,
      { code: "SCHEMA_NOT_READY", statusCode: 503 },
    );
  }
}

function assertOnlyProjectionTableStatements(
  statements: ReadonlyArray<InStatement>,
): void {
  for (const stmt of statements) {
    const sql = typeof stmt === "string" ? stmt : stmt.sql;
    const match = sql.match(
      /^\s*(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+["']([^"']+)["']/i,
    );
    const tableName = match?.[1];
    if (!tableName || !PUBLIC_READ_ALLOWED_TABLES.has(tableName)) {
      throw new Error(
        `Bloqueado: tentativa de gravação fora das tabelas de projeção em hikari-public-read (${tableName ?? "unknown"}).`,
      );
    }
  }
}

function mapAnimeProjectionRow(
  raw: Record<string, unknown>,
): PublicAnimeProjectionRow {
  return {
    animeId: String(raw.anime_id ?? ""),
    title: String(raw.title ?? ""),
    titleRomaji: toNullableString(raw.title_romaji),
    titleEnglish: toNullableString(raw.title_english),
    titleNative: toNullableString(raw.title_native),
    cover: toNullableString(raw.cover),
    banner: toNullableString(raw.banner),
    synopsis: toNullableString(raw.synopsis),
    format: toNullableString(raw.format),
    status: toNullableString(raw.status),
    episodesCount: toNullableInteger(raw.episodes_count),
    year: toNullableInteger(raw.year),
    season: toNullableString(raw.season),
    genres: parseGenres(raw.genres),
    score: toNullableNumber(raw.score),
    popularity: toNullableInteger(raw.popularity),
    trending: toNullableInteger(raw.trending),
    hidden: toBit(raw.hidden, 0) === 1,
    archivedAt: toNullableString(raw.archived_at),
    countryOfOrigin: toNullableString(raw.country_of_origin),
    duplicateOfId: toNullableString(raw.duplicate_of_id),
    publishedEpisodeCount: toNullableInteger(raw.published_episode_count) ?? 0,
    firstEpisodePublishedAt: toNullableString(raw.first_episode_published_at),
    latestEpisodePublishedAt: toNullableString(raw.latest_episode_published_at),
    updatedAt: toNullableString(raw.updated_at),
  };
}

function mapEpisodeProjectionRow(
  raw: Record<string, unknown>,
): PublicEpisodeProjectionRow {
  return {
    episodeId: String(raw.episode_id ?? ""),
    animeId: String(raw.anime_id ?? ""),
    seasonNumber: toNullableInteger(raw.season_number) ?? 1,
    episodeNumber: toNullableInteger(raw.episode_number) ?? 0,
    title: toNullableString(raw.title),
    audio: normalizeAudio(raw.audio),
    published: toBit(raw.published, 1) === 1,
    publishedAt: toNullableString(raw.published_at),
    badgeLancamento: toBit(raw.badge_lancamento, 0) === 1,
    badgeNovo: toBit(raw.badge_novo, 0) === 1,
    badgeFinal: toBit(raw.badge_final, 0) === 1,
    sourceCount: toNullableInteger(raw.source_count) ?? 0,
    hasPlayableSource: toBit(raw.has_playable_source, 0) === 1,
    updatedAt: toNullableString(raw.updated_at),
  };
}

function mapAliasProjectionRow(
  raw: Record<string, unknown>,
): PublicAnimeAliasProjectionRow {
  return {
    oldId: String(raw.old_id ?? ""),
    currentId: toNullableString(raw.current_id),
    anilistId: toNullableInteger(raw.anilist_id),
    malId: toNullableInteger(raw.mal_id),
    kitsuId: toNullableInteger(raw.kitsu_id),
    titleNorm: toNullableString(raw.title_norm),
    format: toNullableString(raw.format),
    year: toNullableInteger(raw.year),
    isDubbed: toBit(raw.is_dubbed, 0) === 1,
  };
}

function normalizeAnimeProjectionRecord(
  raw: Record<string, unknown>,
): Record<string, InValue> {
  return {
    anime_id: String(raw.anime_id ?? ""),
    title: String(raw.title ?? ""),
    title_romaji: toNullableString(raw.title_romaji),
    title_english: toNullableString(raw.title_english),
    title_native: toNullableString(raw.title_native),
    cover: toNullableString(raw.cover),
    banner: toNullableString(raw.banner),
    synopsis: toNullableString(raw.synopsis),
    format: toNullableString(raw.format),
    status: toNullableString(raw.status),
    episodes_count: toNullableInteger(raw.episodes_count),
    year: toNullableInteger(raw.year),
    season: toNullableString(raw.season),
    genres: normalizeGenresJson(raw.genres),
    score: toNullableNumber(raw.score),
    popularity: toNullableInteger(raw.popularity),
    trending: toNullableInteger(raw.trending),
    hidden: toBit(raw.hidden, 0),
    archived_at: toNullableString(raw.archived_at),
    country_of_origin: toNullableString(raw.country_of_origin),
    duplicate_of_id: toNullableString(raw.duplicate_of_id),
    published_episode_count: toNullableInteger(raw.published_episode_count) ?? 0,
    first_episode_published_at: toNullableString(raw.first_episode_published_at),
    latest_episode_published_at: toNullableString(raw.latest_episode_published_at),
    updated_at: toNullableString(raw.updated_at),
  };
}

function normalizeEpisodeProjectionRecord(
  raw: Record<string, unknown>,
): Record<string, InValue> {
  return {
    episode_id: String(raw.episode_id ?? ""),
    anime_id: String(raw.anime_id ?? ""),
    season_number: toNullableInteger(raw.season_number) ?? 1,
    episode_number: toNullableInteger(raw.episode_number) ?? 0,
    title: toNullableString(raw.title),
    audio: normalizeAudio(raw.audio),
    published: toBit(raw.published, 1),
    published_at: toNullableString(raw.published_at),
    badge_lancamento: toBit(raw.badge_lancamento, 0),
    badge_novo: toBit(raw.badge_novo, 0),
    badge_final: toBit(raw.badge_final, 0),
    source_count: toNullableInteger(raw.source_count) ?? 0,
    has_playable_source: toBit(raw.has_playable_source, 0),
    updated_at: toNullableString(raw.updated_at),
  };
}

function normalizeAliasProjectionRecord(
  raw: Record<string, unknown>,
): Record<string, InValue> {
  return {
    old_id: String(raw.old_id ?? ""),
    current_id: toNullableString(raw.current_id),
    anilist_id: toNullableInteger(raw.anilist_id),
    mal_id: toNullableInteger(raw.mal_id),
    kitsu_id: toNullableInteger(raw.kitsu_id),
    title_norm: toNullableString(raw.title_norm),
    format: toNullableString(raw.format),
    year: toNullableInteger(raw.year),
    is_dubbed: toBit(raw.is_dubbed, 0),
  };
}

function buildUpsertStatement(
  table: (typeof TURSO_PUBLIC_READ_TABLES)[number],
  pkColumn: string,
  columns: readonly string[],
  record: Record<string, InValue>,
): InStatement {
  const colList = columns.map((c) => `"${c}"`).join(", ");
  const updateList = columns
    .filter((c) => c !== pkColumn)
    .map((c) => `"${c}" = excluded."${c}"`)
    .join(", ");
  return {
    sql: `INSERT INTO "${table}" (${colList})
          VALUES (${makePlaceholders(columns.length)})
          ON CONFLICT ("${pkColumn}") DO UPDATE SET ${updateList}`,
    args: columns.map((c) => record[c] ?? null),
  };
}

function hasPlayableEpisodeVideoUrl(row: Record<string, unknown>): boolean {
  return (
    isHikariPlayableUrl(toNullableString(row.videoUrl)) ||
    isHikariPlayableUrl(toNullableString(row.videoUrl2)) ||
    isHikariPlayableUrl(toNullableString(row.videoUrl3)) ||
    isHikariPlayableUrl(toNullableString(row.videoUrl4)) ||
    isHikariPlayableUrl(toNullableString(row.videoUrl5))
  );
}

interface SourceAggregate {
  sourceCount: number;
  hasActiveSource: boolean;
}

function buildSourceAggregateMap(
  rows: ReadonlyArray<Record<string, unknown>>,
): Map<string, SourceAggregate> {
  const map = new Map<string, SourceAggregate>();
  for (const row of rows) {
    const episodeId = toNullableString(row.episode_id);
    if (!episodeId) continue;
    const total = toNullableInteger(row.total_count) ?? 0;
    const active = (toNullableInteger(row.active_count) ?? 0) > 0;
    const prev = map.get(episodeId);
    map.set(episodeId, {
      sourceCount: (prev?.sourceCount ?? 0) + total,
      hasActiveSource: Boolean(prev?.hasActiveSource || active),
    });
  }
  return map;
}

interface AnimeEpisodeStats {
  publishedEpisodeCount: number;
  firstEpisodePublishedAt: string | null;
  latestEpisodePublishedAt: string | null;
}

function buildAnimeEpisodeStats(
  episodeProjectionRecords: ReadonlyArray<Record<string, InValue>>,
): Map<string, AnimeEpisodeStats> {
  const map = new Map<string, AnimeEpisodeStats>();
  for (const ep of episodeProjectionRecords) {
    if (ep.published !== 1) continue;
    const animeId = String(ep.anime_id ?? "");
    if (!animeId) continue;
    const ts = toNullableString(ep.published_at) ?? toNullableString(ep.updated_at);
    const prev = map.get(animeId);
    if (!prev) {
      map.set(animeId, {
        publishedEpisodeCount: 1,
        firstEpisodePublishedAt: ts,
        latestEpisodePublishedAt: ts,
      });
      continue;
    }
    prev.publishedEpisodeCount += 1;
    if (ts) {
      if (!prev.firstEpisodePublishedAt || ts < prev.firstEpisodePublishedAt) {
        prev.firstEpisodePublishedAt = ts;
      }
      if (!prev.latestEpisodePublishedAt || ts > prev.latestEpisodePublishedAt) {
        prev.latestEpisodePublishedAt = ts;
      }
    }
  }
  return map;
}

function buildExpectedEpisodeRecordFromOwner(
  ownerEp: Record<string, unknown>,
  sourceAgg: SourceAggregate | undefined,
): Record<string, InValue> {
  const publishedBit = toBit(ownerEp.published, 1);
  const effectivePublishedAt =
    toNullableString(ownerEp.publishedAt) ?? toNullableString(ownerEp.createdAt);
  const hasPlayable =
    hasPlayableEpisodeVideoUrl(ownerEp) || Boolean(sourceAgg?.hasActiveSource);

  return normalizeEpisodeProjectionRecord({
    episode_id: ownerEp.id,
    anime_id: ownerEp.animeId,
    season_number: ownerEp.seasonNumber,
    episode_number: ownerEp.number,
    title: ownerEp.title,
    audio: ownerEp.audio,
    published: publishedBit,
    published_at: effectivePublishedAt,
    badge_lancamento: ownerEp.badge_lancamento,
    badge_novo: ownerEp.badge_novo,
    badge_final: ownerEp.badge_final,
    source_count: sourceAgg?.sourceCount ?? 0,
    has_playable_source: hasPlayable ? 1 : 0,
    updated_at: ownerEp.updatedAt,
  });
}

function buildExpectedAnimeRecordFromOwner(
  ownerAnime: Record<string, unknown>,
  stats: AnimeEpisodeStats | undefined,
): Record<string, InValue> {
  return normalizeAnimeProjectionRecord({
    anime_id: ownerAnime.id,
    title: ownerAnime.title,
    title_romaji: ownerAnime.titleRomaji,
    title_english: ownerAnime.titleEnglish,
    title_native: ownerAnime.titleNative,
    cover: ownerAnime.cover,
    banner: ownerAnime.banner,
    synopsis: ownerAnime.synopsis,
    format: ownerAnime.format,
    status: ownerAnime.status,
    episodes_count: ownerAnime.episodesCount,
    year: ownerAnime.year,
    season: ownerAnime.season,
    genres: ownerAnime.genres,
    score: ownerAnime.score,
    popularity: ownerAnime.popularity,
    trending: ownerAnime.trending,
    hidden: ownerAnime.hidden,
    archived_at: ownerAnime.archived_at,
    country_of_origin: ownerAnime.country_of_origin,
    duplicate_of_id: ownerAnime.duplicate_of_id,
    published_episode_count: stats?.publishedEpisodeCount ?? 0,
    first_episode_published_at: stats?.firstEpisodePublishedAt ?? null,
    latest_episode_published_at: stats?.latestEpisodePublishedAt ?? null,
    updated_at: ownerAnime.updatedAt,
  });
}

function buildExpectedAliasRecordFromOwner(
  ownerAlias: Record<string, unknown>,
): Record<string, InValue> {
  return normalizeAliasProjectionRecord({
    old_id: ownerAlias.old_id,
    current_id: ownerAlias.current_id,
    anilist_id: ownerAlias.anilist_id,
    mal_id: ownerAlias.mal_id,
    kitsu_id: ownerAlias.kitsu_id,
    title_norm: ownerAlias.title_norm,
    format: ownerAlias.format,
    year: ownerAlias.year,
    is_dubbed: ownerAlias.is_dubbed,
  });
}

const OWNER_ANIME_SELECT_SQL = `
  "id", "title", "titleRomaji", "titleEnglish", "titleNative",
  "cover", "banner", "synopsis", "format", "status", "episodesCount",
  "year", "season", "genres", "score", "popularity", "trending",
  "hidden", "archived_at", "country_of_origin", "duplicate_of_id", "updatedAt"
`;

const OWNER_EPISODE_SELECT_SQL = `
  "id", "animeId", "seasonNumber", "number", "title", "audio",
  "published", "publishedAt", "createdAt", "updatedAt",
  "badge_lancamento", "badge_novo", "badge_final",
  "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5"
`;

const OWNER_ALIAS_SELECT_SQL = `
  "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
  "title_norm", "format", "year", "is_dubbed"
`;

async function commitProjectionStatementsInBatches(
  statements: ReadonlyArray<InStatement>,
  options?: TursoPublicReadOptions,
  batchSize = 100,
): Promise<void> {
  if (statements.length === 0) return;
  assertOnlyProjectionTableStatements(statements);
  const queryOpts = toPublicReadQueryOpts(options);
  for (const chunk of chunkList(statements, batchSize)) {
    await executeTursoPublicReadBatch(chunk, queryOpts);
  }
}

/**
 * Inspeciona schema e contagens de "hikari-public-read" (somente leitura).
 */
export async function inspectTursoPublicReadSchema(
  options?: TursoPublicReadOptions,
): Promise<PublicReadSchemaInspectionResult> {
  const readiness = await verifyTursoPublicReadReadiness({
    clientOverride: options?.publicReadClientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
    bypassCache: true,
  });
  const counts = {
    public_anime_projection: 0,
    public_episode_projection: 0,
    public_anime_alias_projection: 0,
  };
  if (readiness.reachable) {
    const queryOpts = toPublicReadQueryOpts(options);
    for (const table of TURSO_PUBLIC_READ_TABLES) {
      if (readiness.missingTables.includes(table)) continue;
      const res = await executeTursoPublicReadQuery(
        `SELECT COUNT(*) AS total FROM "${table}"`,
        [],
        queryOpts,
      );
      counts[table] =
        Number((res.rows[0] as Record<string, unknown> | undefined)?.total ?? 0) ||
        0;
    }
  }
  return { readiness, counts };
}

// =============================================================================
// LEITURA DAS PROJEÇÕES PÚBLICAS (SEM FALLBACK PARA OUTROS BANCOS)
// =============================================================================

export async function getPublicAnimeProjectionById(
  animeId: string,
  options?: TursoPublicReadOptions,
): Promise<PublicAnimeProjectionRow | null> {
  const cleanId = animeId.trim();
  if (!cleanId) return null;
  await assertPublicReadReady(options);
  const res = await executeTursoPublicReadQuery(
    `SELECT ${PUBLIC_ANIME_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
     FROM "public_anime_projection"
     WHERE "anime_id" = ?
     LIMIT 1`,
    [cleanId],
    toPublicReadQueryOpts(options),
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? mapAnimeProjectionRow(row) : null;
}

export async function getPublicAnimeProjectionsByIds(
  animeIds: readonly string[],
  options?: TursoPublicReadOptions,
): Promise<Map<string, PublicAnimeProjectionRow>> {
  const uniqueIds = Array.from(
    new Set(animeIds.map((id) => id.trim()).filter(Boolean)),
  );
  const result = new Map<string, PublicAnimeProjectionRow>();
  if (uniqueIds.length === 0) return result;
  await assertPublicReadReady(options);
  const queryOpts = toPublicReadQueryOpts(options);
  for (const chunk of chunkList(uniqueIds, 100)) {
    const res = await executeTursoPublicReadQuery(
      `SELECT ${PUBLIC_ANIME_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
       FROM "public_anime_projection"
       WHERE "anime_id" IN (${makePlaceholders(chunk.length)})`,
      chunk,
      queryOpts,
    );
    for (const raw of res.rows) {
      const mapped = mapAnimeProjectionRow(raw as Record<string, unknown>);
      if (mapped.animeId) result.set(mapped.animeId, mapped);
    }
  }
  return result;
}

export async function listPublicAnimeProjections(
  input?: ListPublicAnimeProjectionsInput,
  options?: TursoPublicReadOptions,
): Promise<ListPublicAnimeProjectionsResult> {
  await assertPublicReadReady(options);
  const page = Math.max(1, Math.trunc(input?.page ?? 1));
  const pageSize = Math.max(1, Math.min(100, Math.trunc(input?.pageSize ?? 24)));
  const offset = (page - 1) * pageSize;

  const conds: string[] = [];
  const args: InValue[] = [];

  if (!input?.includeHidden) {
    conds.push(`"hidden" = 0`);
  }
  if (!input?.includeArchived) {
    conds.push(`"archived_at" IS NULL`);
  }
  if (input?.format?.trim()) {
    conds.push(`UPPER(TRIM(COALESCE("format", ''))) = ?`);
    args.push(input.format.trim().toUpperCase());
  }
  if (input?.status?.trim()) {
    conds.push(`UPPER(TRIM(COALESCE("status", ''))) = ?`);
    args.push(input.status.trim().toUpperCase());
  }
  if (input?.season?.trim()) {
    conds.push(`UPPER(TRIM(COALESCE("season", ''))) = ?`);
    args.push(input.season.trim().toUpperCase());
  }
  if (typeof input?.year === "number" && Number.isFinite(input.year)) {
    conds.push(`"year" = ?`);
    args.push(Math.trunc(input.year));
  }
  if (input?.onlyWithEpisodes) {
    conds.push(`"published_episode_count" > 0`);
  }

  const whereSql = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
  const orderSql =
    input?.sort === "trending"
      ? `ORDER BY COALESCE("trending", 0) DESC, COALESCE("popularity", 0) DESC, "anime_id" ASC`
      : input?.sort === "updated_at"
        ? `ORDER BY COALESCE("updated_at", '') DESC, "anime_id" ASC`
        : input?.sort === "latest_episode_published_at"
          ? `ORDER BY CASE WHEN "latest_episode_published_at" IS NULL THEN 1 ELSE 0 END ASC, "latest_episode_published_at" DESC, "anime_id" ASC`
          : `ORDER BY COALESCE("popularity", 0) DESC, "anime_id" ASC`;

  const queryOpts = toPublicReadQueryOpts(options);
  const [countRes, rowsRes] = await Promise.all([
    executeTursoPublicReadQuery(
      `SELECT COUNT(*) AS total FROM "public_anime_projection" ${whereSql}`,
      args,
      queryOpts,
    ),
    executeTursoPublicReadQuery(
      `SELECT ${PUBLIC_ANIME_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
       FROM "public_anime_projection"
       ${whereSql}
       ${orderSql}
       LIMIT ? OFFSET ?`,
      [...args, pageSize, offset],
      queryOpts,
    ),
  ]);

  const total =
    Number((countRes.rows[0] as Record<string, unknown> | undefined)?.total ?? 0) ||
    0;
  return {
    items: rowsRes.rows.map((r) =>
      mapAnimeProjectionRow(r as Record<string, unknown>),
    ),
    total,
    page,
    pageSize,
    totalPages: total > 0 ? Math.ceil(total / pageSize) : 0,
  };
}

export async function getPublicEpisodeProjectionById(
  episodeId: string,
  options?: TursoPublicReadOptions,
): Promise<PublicEpisodeProjectionRow | null> {
  const cleanId = episodeId.trim();
  if (!cleanId) return null;
  await assertPublicReadReady(options);
  const res = await executeTursoPublicReadQuery(
    `SELECT ${PUBLIC_EPISODE_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
     FROM "public_episode_projection"
     WHERE "episode_id" = ?
     LIMIT 1`,
    [cleanId],
    toPublicReadQueryOpts(options),
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? mapEpisodeProjectionRow(row) : null;
}

export async function getPublicEpisodeProjectionsByAnime(
  animeId: string,
  options?: TursoPublicReadOptions & {
    onlyPlayable?: boolean;
    includeUnpublished?: boolean;
  },
): Promise<PublicEpisodeProjectionRow[]> {
  const cleanId = animeId.trim();
  if (!cleanId) return [];
  await assertPublicReadReady(options);

  const conds = [`"anime_id" = ?`];
  if (!options?.includeUnpublished) {
    conds.push(`"published" = 1`);
  }
  if (options?.onlyPlayable) {
    conds.push(`"has_playable_source" = 1`);
  }

  const res = await executeTursoPublicReadQuery(
    `SELECT ${PUBLIC_EPISODE_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
     FROM "public_episode_projection"
     WHERE ${conds.join(" AND ")}
     ORDER BY "season_number" ASC, "episode_number" ASC, "episode_id" ASC`,
    [cleanId],
    toPublicReadQueryOpts(options),
  );
  return res.rows.map((r) =>
    mapEpisodeProjectionRow(r as Record<string, unknown>),
  );
}

export async function listRecentPublicEpisodeProjections(
  input?: {
    limit?: number;
    offset?: number;
    onlyPlayable?: boolean;
    includeAnimeSummary?: boolean;
  },
  options?: TursoPublicReadOptions,
): Promise<RecentPublicEpisodeProjectionItem[]> {
  await assertPublicReadReady(options);
  const limit = Math.max(1, Math.min(100, Math.trunc(input?.limit ?? 20)));
  const offset = Math.max(0, Math.trunc(input?.offset ?? 0));
  const conds = [`"published" = 1`];
  if (input?.onlyPlayable) {
    conds.push(`"has_playable_source" = 1`);
  }

  const res = await executeTursoPublicReadQuery(
    `SELECT ${PUBLIC_EPISODE_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
     FROM "public_episode_projection"
     WHERE ${conds.join(" AND ")}
     ORDER BY CASE WHEN "published_at" IS NULL THEN 1 ELSE 0 END ASC,
              "published_at" DESC,
              "episode_id" ASC
     LIMIT ? OFFSET ?`,
    [limit, offset],
    toPublicReadQueryOpts(options),
  );
  const episodes = res.rows.map((r) =>
    mapEpisodeProjectionRow(r as Record<string, unknown>),
  );

  if (!input?.includeAnimeSummary || episodes.length === 0) {
    return episodes.map((ep) => ({ ...ep, anime: null }));
  }

  const animeMap = await getPublicAnimeProjectionsByIds(
    episodes.map((ep) => ep.animeId),
    options,
  );
  return episodes.map((ep) => ({
    ...ep,
    anime: animeMap.get(ep.animeId) ?? null,
  }));
}

export async function resolvePublicAnimeAliasProjection(
  oldId: string,
  options?: TursoPublicReadOptions,
): Promise<PublicAnimeAliasProjectionRow | null> {
  const cleanId = oldId.trim();
  if (!cleanId) return null;
  await assertPublicReadReady(options);
  const res = await executeTursoPublicReadQuery(
    `SELECT ${PUBLIC_ANIME_ALIAS_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
     FROM "public_anime_alias_projection"
     WHERE "old_id" = ?
     LIMIT 1`,
    [cleanId],
    toPublicReadQueryOpts(options),
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? mapAliasProjectionRow(row) : null;
}

export async function findPublicAnimeAliasesByExternalId(
  lookup: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    isDubbed?: boolean;
  },
  options?: TursoPublicReadOptions,
): Promise<PublicAnimeAliasProjectionRow[]> {
  await assertPublicReadReady(options);
  const conds: string[] = [];
  const args: InValue[] = [];

  if (typeof lookup.anilistId === "number" && Number.isFinite(lookup.anilistId)) {
    conds.push(`"anilist_id" = ?`);
    args.push(Math.trunc(lookup.anilistId));
  } else if (typeof lookup.malId === "number" && Number.isFinite(lookup.malId)) {
    conds.push(`"mal_id" = ?`);
    args.push(Math.trunc(lookup.malId));
  } else if (
    typeof lookup.kitsuId === "number" &&
    Number.isFinite(lookup.kitsuId)
  ) {
    conds.push(`"kitsu_id" = ?`);
    args.push(Math.trunc(lookup.kitsuId));
  } else {
    return [];
  }

  if (typeof lookup.isDubbed === "boolean") {
    conds.push(`"is_dubbed" = ?`);
    args.push(lookup.isDubbed ? 1 : 0);
  }

  const res = await executeTursoPublicReadQuery(
    `SELECT ${PUBLIC_ANIME_ALIAS_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
     FROM "public_anime_alias_projection"
     WHERE ${conds.join(" AND ")}
     ORDER BY "old_id" ASC`,
    args,
    toPublicReadQueryOpts(options),
  );
  return res.rows.map((r) => mapAliasProjectionRow(r as Record<string, unknown>));
}

// =============================================================================
// COMPOSIÇÃO NA APLICAÇÃO (PROJEÇÃO + URLs DE VÍDEO DE hikari-episodes)
// ZERO JOIN ENTRE BANCOS DIFERENTES
// =============================================================================

async function loadPlayableUrlsFromEpisodesOwner(
  episodeIds: readonly string[],
  options?: TursoPublicReadSyncOptions,
): Promise<
  Map<
    string,
    {
      videoUrl: string | null;
      videoUrl2: string | null;
      videoUrl3: string | null;
      videoUrl4: string | null;
      videoUrl5: string | null;
    }
  >
> {
  const uniqueIds = Array.from(
    new Set(episodeIds.map((id) => id.trim()).filter(Boolean)),
  );
  const map = new Map<
    string,
    {
      videoUrl: string | null;
      videoUrl2: string | null;
      videoUrl3: string | null;
      videoUrl4: string | null;
      videoUrl5: string | null;
    }
  >();
  if (uniqueIds.length === 0) return map;

  const epQueryOpts = toEpisodesOwnerQueryOpts(options);
  for (const chunk of chunkList(uniqueIds, 100)) {
    const res = await executeTursoEpisodesQuery(
      `SELECT "id", "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5"
       FROM "catalog_episode"
       WHERE "id" IN (${makePlaceholders(chunk.length)})`,
      chunk,
      epQueryOpts,
    );
    for (const raw of res.rows) {
      const r = raw as Record<string, unknown>;
      const id = toNullableString(r.id);
      if (!id) continue;
      map.set(id, {
        videoUrl: toNullableString(r.videoUrl),
        videoUrl2: toNullableString(r.videoUrl2),
        videoUrl3: toNullableString(r.videoUrl3),
        videoUrl4: toNullableString(r.videoUrl4),
        videoUrl5: toNullableString(r.videoUrl5),
      });
    }
  }
  return map;
}

export async function getPublicRecentEpisodesComposed(
  input?: {
    limit?: number;
    offset?: number;
    onlyPlayable?: boolean;
    includePlayableUrls?: boolean;
  },
  options?: TursoPublicReadSyncOptions,
): Promise<ComposedPublicEpisodeItem[]> {
  const items = await listRecentPublicEpisodeProjections(
    {
      limit: input?.limit,
      offset: input?.offset,
      onlyPlayable: input?.onlyPlayable,
      includeAnimeSummary: true,
    },
    options,
  );
  if (!input?.includePlayableUrls || items.length === 0) {
    return items.map((item) => ({
      ...item,
      videoUrl: null,
      videoUrl2: null,
      videoUrl3: null,
      videoUrl4: null,
      videoUrl5: null,
    }));
  }

  const urlsByEpisodeId = await loadPlayableUrlsFromEpisodesOwner(
    items.map((item) => item.episodeId),
    options,
  );
  return items.map((item) => {
    const urls = urlsByEpisodeId.get(item.episodeId);
    return {
      ...item,
      videoUrl: urls?.videoUrl ?? null,
      videoUrl2: urls?.videoUrl2 ?? null,
      videoUrl3: urls?.videoUrl3 ?? null,
      videoUrl4: urls?.videoUrl4 ?? null,
      videoUrl5: urls?.videoUrl5 ?? null,
    };
  });
}

// =============================================================================
// ATUALIZAÇÃO, EXCLUSÃO, CONSISTÊNCIA E RECUPERAÇÃO DAS PROJEÇÕES
// ORIGEM EXCLUSIVA: hikari-catalog + hikari-episodes (SOMENTE LEITURA)
// =============================================================================

async function loadOwnerSourceAggregates(
  episodeIds: readonly string[],
  options?: TursoPublicReadSyncOptions,
): Promise<Map<string, SourceAggregate>> {
  const uniqueIds = Array.from(
    new Set(episodeIds.map((id) => id.trim()).filter(Boolean)),
  );
  const aggregated = new Map<string, SourceAggregate>();
  if (uniqueIds.length === 0) return aggregated;
  const epQueryOpts = toEpisodesOwnerQueryOpts(options);
  for (const chunk of chunkList(uniqueIds, 100)) {
    const res = await executeTursoEpisodesQuery(
      `SELECT "episode_id",
              COUNT(*) AS total_count,
              SUM(CASE WHEN LOWER(COALESCE("status", '')) = 'active'
                            AND (COALESCE(TRIM("direct_url"), '') <> '' OR COALESCE(TRIM("url_path"), '') <> '' OR COALESCE(TRIM("page_url"), '') <> '')
                       THEN 1 ELSE 0 END) AS active_count
       FROM "episode_sources"
       WHERE "episode_id" IN (${makePlaceholders(chunk.length)})
       GROUP BY "episode_id"`,
      chunk,
      epQueryOpts,
    );
    const partial = buildSourceAggregateMap(
      res.rows as unknown as Record<string, unknown>[],
    );
    for (const [epId, agg] of partial) {
      aggregated.set(epId, agg);
    }
  }
  return aggregated;
}

/**
 * Atualização incremental e idempotente das projeções em "hikari-public-read"
 * para conjuntos específicos de IDs alterados/removidos nos bancos proprietários.
 *
 * - Lê somente de "hikari-catalog" e "hikari-episodes".
 * - Nunca grava dados proprietários em "hikari-public-read".
 * - Remove registros órfãos/excluídos e recalcula agregados de episódio por anime.
 */
export async function refreshPublicReadProjectionsForIds(
  params: {
    animeIds?: readonly string[];
    episodeIds?: readonly string[];
    oldAliasIds?: readonly string[];
  },
  options?: TursoPublicReadSyncOptions,
): Promise<PublicReadSyncResult> {
  await assertPublicReadReady(options);
  await assertOwnerReadReady(options);

  const affectedAnimeIds = new Set(
    (params.animeIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const requestedEpisodeIds = Array.from(
    new Set((params.episodeIds ?? []).map((id) => id.trim()).filter(Boolean)),
  );
  const requestedAliasIds = new Set(
    (params.oldAliasIds ?? []).map((id) => id.trim()).filter(Boolean),
  );

  const catQueryOpts = toCatalogOwnerQueryOpts(options);
  const epQueryOpts = toEpisodesOwnerQueryOpts(options);
  const pubQueryOpts = toPublicReadQueryOpts(options);

  // Descobre anime_id de episódios alterados ou removidos (tanto na origem quanto na projeção)
  for (const chunk of chunkList(requestedEpisodeIds, 100)) {
    const [ownerEpRes, projEpRes] = await Promise.all([
      executeTursoEpisodesQuery(
        `SELECT "id", "animeId" FROM "catalog_episode" WHERE "id" IN (${makePlaceholders(chunk.length)})`,
        chunk,
        epQueryOpts,
      ),
      executeTursoPublicReadQuery(
        `SELECT "episode_id", "anime_id" FROM "public_episode_projection" WHERE "episode_id" IN (${makePlaceholders(chunk.length)})`,
        chunk,
        pubQueryOpts,
      ),
    ]);
    for (const r of ownerEpRes.rows) {
      const aid = toNullableString((r as Record<string, unknown>).animeId);
      if (aid) affectedAnimeIds.add(aid);
    }
    for (const r of projEpRes.rows) {
      const aid = toNullableString((r as Record<string, unknown>).anime_id);
      if (aid) affectedAnimeIds.add(aid);
    }
  }

  // Descobre old_id de aliases associados aos animes afetados
  const animeIdList = Array.from(affectedAnimeIds);
  for (const chunk of chunkList(animeIdList, 100)) {
    const [ownerAliasRes, projAliasRes] = await Promise.all([
      executeTursoCatalogPrimaryQuery(
        `SELECT "old_id" FROM "catalog_anime_id_alias" WHERE "current_id" IN (${makePlaceholders(chunk.length)})`,
        chunk,
        catQueryOpts,
      ),
      executeTursoPublicReadQuery(
        `SELECT "old_id" FROM "public_anime_alias_projection" WHERE "current_id" IN (${makePlaceholders(chunk.length)})`,
        chunk,
        pubQueryOpts,
      ),
    ]);
    for (const r of ownerAliasRes.rows) {
      const oid = toNullableString((r as Record<string, unknown>).old_id);
      if (oid) requestedAliasIds.add(oid);
    }
    for (const r of projAliasRes.rows) {
      const oid = toNullableString((r as Record<string, unknown>).old_id);
      if (oid) requestedAliasIds.add(oid);
    }
  }

  // 1) Carrega donos e projeções atuais dos animes afetados
  const ownerAnimeMap = new Map<string, Record<string, unknown>>();
  const existingAnimeProjMap = new Map<string, Record<string, InValue>>();
  const ownerEpisodesByAnime = new Map<string, Record<string, unknown>>();
  const existingEpProjMap = new Map<string, Record<string, InValue>>();

  for (const chunk of chunkList(animeIdList, 100)) {
    const [ownerAnimes, projAnimes, ownerEps, projEps] = await Promise.all([
      executeTursoCatalogPrimaryQuery(
        `SELECT ${OWNER_ANIME_SELECT_SQL} FROM "catalog_anime" WHERE "id" IN (${makePlaceholders(chunk.length)})`,
        chunk,
        catQueryOpts,
      ),
      executeTursoPublicReadQuery(
        `SELECT ${PUBLIC_ANIME_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
         FROM "public_anime_projection"
         WHERE "anime_id" IN (${makePlaceholders(chunk.length)})`,
        chunk,
        pubQueryOpts,
      ),
      executeTursoEpisodesQuery(
        `SELECT ${OWNER_EPISODE_SELECT_SQL} FROM "catalog_episode" WHERE "animeId" IN (${makePlaceholders(chunk.length)})`,
        chunk,
        epQueryOpts,
      ),
      executeTursoPublicReadQuery(
        `SELECT ${PUBLIC_EPISODE_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
         FROM "public_episode_projection"
         WHERE "anime_id" IN (${makePlaceholders(chunk.length)})`,
        chunk,
        pubQueryOpts,
      ),
    ]);

    for (const r of ownerAnimes.rows) {
      const rec = r as Record<string, unknown>;
      ownerAnimeMap.set(String(rec.id), rec);
    }
    for (const r of projAnimes.rows) {
      const norm = normalizeAnimeProjectionRecord(r as Record<string, unknown>);
      existingAnimeProjMap.set(String(norm.anime_id), norm);
    }
    for (const r of ownerEps.rows) {
      const rec = r as Record<string, unknown>;
      const aid = String(rec.animeId);
      if (ownerAnimeMap.has(aid) || animeIdList.includes(aid)) {
        ownerEpisodesByAnime.set(String(rec.id), rec);
      }
    }
    for (const r of projEps.rows) {
      const norm = normalizeEpisodeProjectionRecord(r as Record<string, unknown>);
      existingEpProjMap.set(String(norm.episode_id), norm);
    }
  }

  // Episódios cujo anime pai foi removido de hikari-catalog não permanecem na projeção
  const eligibleOwnerEpisodes = Array.from(ownerEpisodesByAnime.values()).filter(
    (ep) => ownerAnimeMap.has(String(ep.animeId)),
  );
  const sourceAggMap = await loadOwnerSourceAggregates(
    eligibleOwnerEpisodes.map((ep) => String(ep.id)),
    options,
  );
  const expectedEpRecords = eligibleOwnerEpisodes.map((ep) =>
    buildExpectedEpisodeRecordFromOwner(ep, sourceAggMap.get(String(ep.id))),
  );
  const epStatsByAnime = buildAnimeEpisodeStats(expectedEpRecords);

  // 2) Carrega donos e projeções de aliases afetados
  const aliasIdList = Array.from(requestedAliasIds);
  const ownerAliasMap = new Map<string, Record<string, unknown>>();
  const existingAliasProjMap = new Map<string, Record<string, InValue>>();
  for (const chunk of chunkList(aliasIdList, 100)) {
    const [ownerAliases, projAliases] = await Promise.all([
      executeTursoCatalogPrimaryQuery(
        `SELECT ${OWNER_ALIAS_SELECT_SQL} FROM "catalog_anime_id_alias" WHERE "old_id" IN (${makePlaceholders(chunk.length)})`,
        chunk,
        catQueryOpts,
      ),
      executeTursoPublicReadQuery(
        `SELECT ${PUBLIC_ANIME_ALIAS_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")}
         FROM "public_anime_alias_projection"
         WHERE "old_id" IN (${makePlaceholders(chunk.length)})`,
        chunk,
        pubQueryOpts,
      ),
    ]);
    for (const r of ownerAliases.rows) {
      const rec = r as Record<string, unknown>;
      ownerAliasMap.set(String(rec.old_id), rec);
    }
    for (const r of projAliases.rows) {
      const norm = normalizeAliasProjectionRecord(r as Record<string, unknown>);
      existingAliasProjMap.set(String(norm.old_id), norm);
    }
  }

  return applyProjectionDiffs(
    {
      expectedAnimeRecords: Array.from(ownerAnimeMap.values()).map((anime) =>
        buildExpectedAnimeRecordFromOwner(
          anime,
          epStatsByAnime.get(String(anime.id)),
        ),
      ),
      existingAnimeProjMap,
      expectedEpRecords,
      existingEpProjMap,
      expectedAliasRecords: Array.from(ownerAliasMap.values()).map((alias) =>
        buildExpectedAliasRecordFromOwner(alias),
      ),
      existingAliasProjMap,
      deletedAnimeIds: animeIdList.filter(
        (id) => !ownerAnimeMap.has(id) && existingAnimeProjMap.has(id),
      ),
      deletedEpisodeIds: Array.from(existingEpProjMap.keys()).filter(
        (epId) => !eligibleOwnerEpisodes.some((ep) => String(ep.id) === epId),
      ),
      deletedAliasOldIds: aliasIdList.filter(
        (oldId) => !ownerAliasMap.has(oldId) && existingAliasProjMap.has(oldId),
      ),
    },
    options,
  );
}

async function applyProjectionDiffs(
  diffInput: {
    expectedAnimeRecords: Record<string, InValue>[];
    existingAnimeProjMap: Map<string, Record<string, InValue>>;
    expectedEpRecords: Record<string, InValue>[];
    existingEpProjMap: Map<string, Record<string, InValue>>;
    expectedAliasRecords: Record<string, InValue>[];
    existingAliasProjMap: Map<string, Record<string, InValue>>;
    deletedAnimeIds: string[];
    deletedEpisodeIds: string[];
    deletedAliasOldIds: string[];
  },
  options?: TursoPublicReadSyncOptions,
): Promise<PublicReadSyncResult> {
  const result: PublicReadSyncResult = {
    ok: true,
    animeInserted: 0,
    animeUpdated: 0,
    animeDeleted: 0,
    episodeInserted: 0,
    episodeUpdated: 0,
    episodeDeleted: 0,
    aliasInserted: 0,
    aliasUpdated: 0,
    aliasDeleted: 0,
    skippedUnchanged: 0,
  };
  const statements: InStatement[] = [];

  for (const record of diffInput.expectedAnimeRecords) {
    const prev = diffInput.existingAnimeProjMap.get(String(record.anime_id));
    if (prev && recordsEqual(record, prev, PUBLIC_ANIME_PROJECTION_COLUMNS)) {
      result.skippedUnchanged += 1;
      continue;
    }
    if (prev) result.animeUpdated += 1;
    else result.animeInserted += 1;
    statements.push(
      buildUpsertStatement(
        "public_anime_projection",
        "anime_id",
        PUBLIC_ANIME_PROJECTION_COLUMNS,
        record,
      ),
    );
  }

  for (const record of diffInput.expectedEpRecords) {
    const prev = diffInput.existingEpProjMap.get(String(record.episode_id));
    if (prev && recordsEqual(record, prev, PUBLIC_EPISODE_PROJECTION_COLUMNS)) {
      result.skippedUnchanged += 1;
      continue;
    }
    if (prev) result.episodeUpdated += 1;
    else result.episodeInserted += 1;
    statements.push(
      buildUpsertStatement(
        "public_episode_projection",
        "episode_id",
        PUBLIC_EPISODE_PROJECTION_COLUMNS,
        record,
      ),
    );
  }

  for (const record of diffInput.expectedAliasRecords) {
    const prev = diffInput.existingAliasProjMap.get(String(record.old_id));
    if (
      prev &&
      recordsEqual(record, prev, PUBLIC_ANIME_ALIAS_PROJECTION_COLUMNS)
    ) {
      result.skippedUnchanged += 1;
      continue;
    }
    if (prev) result.aliasUpdated += 1;
    else result.aliasInserted += 1;
    statements.push(
      buildUpsertStatement(
        "public_anime_alias_projection",
        "old_id",
        PUBLIC_ANIME_ALIAS_PROJECTION_COLUMNS,
        record,
      ),
    );
  }

  for (const chunk of chunkList(diffInput.deletedEpisodeIds, 100)) {
    result.episodeDeleted += chunk.length;
    statements.push({
      sql: `DELETE FROM "public_episode_projection" WHERE "episode_id" IN (${makePlaceholders(chunk.length)})`,
      args: chunk,
    });
  }
  for (const chunk of chunkList(diffInput.deletedAliasOldIds, 100)) {
    result.aliasDeleted += chunk.length;
    statements.push({
      sql: `DELETE FROM "public_anime_alias_projection" WHERE "old_id" IN (${makePlaceholders(chunk.length)})`,
      args: chunk,
    });
  }
  for (const chunk of chunkList(diffInput.deletedAnimeIds, 100)) {
    result.animeDeleted += chunk.length;
    statements.push({
      sql: `DELETE FROM "public_anime_projection" WHERE "anime_id" IN (${makePlaceholders(chunk.length)})`,
      args: chunk,
    });
  }

  await commitProjectionStatementsInBatches(
    statements,
    options,
    options?.batchSize ?? 100,
  );
  return result;
}

async function loadFullOwnerAndProjectionSnapshot(
  options?: TursoPublicReadSyncOptions,
) {
  const catQueryOpts = toCatalogOwnerQueryOpts(options);
  const epQueryOpts = toEpisodesOwnerQueryOpts(options);
  const pubQueryOpts = toPublicReadQueryOpts(options);

  const [
    ownerAnimesRes,
    ownerEpisodesRes,
    ownerSourcesRes,
    ownerAliasesRes,
    projAnimesRes,
    projEpisodesRes,
    projAliasesRes,
  ] = await Promise.all([
    executeTursoCatalogPrimaryQuery(
      `SELECT ${OWNER_ANIME_SELECT_SQL} FROM "catalog_anime"`,
      [],
      catQueryOpts,
    ),
    executeTursoEpisodesQuery(
      `SELECT ${OWNER_EPISODE_SELECT_SQL} FROM "catalog_episode"`,
      [],
      epQueryOpts,
    ),
    executeTursoEpisodesQuery(
      `SELECT "episode_id",
              COUNT(*) AS total_count,
              SUM(CASE WHEN LOWER(COALESCE("status", '')) = 'active'
                            AND (COALESCE(TRIM("direct_url"), '') <> '' OR COALESCE(TRIM("url_path"), '') <> '' OR COALESCE(TRIM("page_url"), '') <> '')
                       THEN 1 ELSE 0 END) AS active_count
       FROM "episode_sources"
       GROUP BY "episode_id"`,
      [],
      epQueryOpts,
    ),
    executeTursoCatalogPrimaryQuery(
      `SELECT ${OWNER_ALIAS_SELECT_SQL} FROM "catalog_anime_id_alias"`,
      [],
      catQueryOpts,
    ),
    executeTursoPublicReadQuery(
      `SELECT ${PUBLIC_ANIME_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM "public_anime_projection"`,
      [],
      pubQueryOpts,
    ),
    executeTursoPublicReadQuery(
      `SELECT ${PUBLIC_EPISODE_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM "public_episode_projection"`,
      [],
      pubQueryOpts,
    ),
    executeTursoPublicReadQuery(
      `SELECT ${PUBLIC_ANIME_ALIAS_PROJECTION_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM "public_anime_alias_projection"`,
      [],
      pubQueryOpts,
    ),
  ]);

  const ownerAnimeRows = ownerAnimesRes.rows as unknown as Record<string, unknown>[];
  const ownerAnimeIds = new Set(ownerAnimeRows.map((r) => String(r.id)));
  const ownerEpisodeRows = (
    ownerEpisodesRes.rows as unknown as Record<string, unknown>[]
  ).filter((r) => ownerAnimeIds.has(String(r.animeId)));
  const sourceAggMap = buildSourceAggregateMap(
    ownerSourcesRes.rows as unknown as Record<string, unknown>[],
  );
  const expectedEpRecords = ownerEpisodeRows.map((ep) =>
    buildExpectedEpisodeRecordFromOwner(ep, sourceAggMap.get(String(ep.id))),
  );
  const epStatsByAnime = buildAnimeEpisodeStats(expectedEpRecords);
  const expectedAnimeRecords = ownerAnimeRows.map((anime) =>
    buildExpectedAnimeRecordFromOwner(
      anime,
      epStatsByAnime.get(String(anime.id)),
    ),
  );
  const expectedAliasRecords = (
    ownerAliasesRes.rows as unknown as Record<string, unknown>[]
  ).map((alias) => buildExpectedAliasRecordFromOwner(alias));

  const existingAnimeProjMap = new Map<string, Record<string, InValue>>();
  for (const r of projAnimesRes.rows) {
    const norm = normalizeAnimeProjectionRecord(r as Record<string, unknown>);
    existingAnimeProjMap.set(String(norm.anime_id), norm);
  }
  const existingEpProjMap = new Map<string, Record<string, InValue>>();
  for (const r of projEpisodesRes.rows) {
    const norm = normalizeEpisodeProjectionRecord(r as Record<string, unknown>);
    existingEpProjMap.set(String(norm.episode_id), norm);
  }
  const existingAliasProjMap = new Map<string, Record<string, InValue>>();
  for (const r of projAliasesRes.rows) {
    const norm = normalizeAliasProjectionRecord(r as Record<string, unknown>);
    existingAliasProjMap.set(String(norm.old_id), norm);
  }

  return {
    ownerAnimeCount: ownerAnimeRows.length,
    ownerEpisodeCount: ownerEpisodeRows.length,
    ownerAliasCount: expectedAliasRecords.length,
    expectedAnimeRecords,
    existingAnimeProjMap,
    expectedEpRecords,
    existingEpProjMap,
    expectedAliasRecords,
    existingAliasProjMap,
  };
}

/**
 * Reconciliação completa e idempotente de recuperação para "hikari-public-read":
 * compara todos os registros dos bancos proprietários ("hikari-catalog" + "hikari-episodes")
 * com as 3 projeções, corrige drift/pendências e remove órfãos sem duplicação.
 */
export async function reconcilePublicReadProjections(
  options?: TursoPublicReadSyncOptions,
): Promise<PublicReadSyncResult> {
  await assertPublicReadReady(options);
  await assertOwnerReadReady(options);

  const snapshot = await loadFullOwnerAndProjectionSnapshot(options);
  const expectedAnimeIds = new Set(
    snapshot.expectedAnimeRecords.map((r) => String(r.anime_id)),
  );
  const expectedEpIds = new Set(
    snapshot.expectedEpRecords.map((r) => String(r.episode_id)),
  );
  const expectedAliasIds = new Set(
    snapshot.expectedAliasRecords.map((r) => String(r.old_id)),
  );

  return applyProjectionDiffs(
    {
      expectedAnimeRecords: snapshot.expectedAnimeRecords,
      existingAnimeProjMap: snapshot.existingAnimeProjMap,
      expectedEpRecords: snapshot.expectedEpRecords,
      existingEpProjMap: snapshot.existingEpProjMap,
      expectedAliasRecords: snapshot.expectedAliasRecords,
      existingAliasProjMap: snapshot.existingAliasProjMap,
      deletedAnimeIds: Array.from(snapshot.existingAnimeProjMap.keys()).filter(
        (id) => !expectedAnimeIds.has(id),
      ),
      deletedEpisodeIds: Array.from(snapshot.existingEpProjMap.keys()).filter(
        (id) => !expectedEpIds.has(id),
      ),
      deletedAliasOldIds: Array.from(snapshot.existingAliasProjMap.keys()).filter(
        (id) => !expectedAliasIds.has(id),
      ),
    },
    options,
  );
}

/**
 * Auditoria somente leitura de consistência entre os bancos proprietários
 * ("hikari-catalog" + "hikari-episodes") e as projeções em "hikari-public-read".
 */
export async function verifyPublicReadProjectionConsistency(
  options?: TursoPublicReadSyncOptions,
): Promise<PublicReadConsistencyReport> {
  await assertPublicReadReady(options);
  await assertOwnerReadReady(options);

  const snapshot = await loadFullOwnerAndProjectionSnapshot(options);

  const missingAnimeIds: string[] = [];
  const staleAnimeIds: string[] = [];
  const expectedAnimeIds = new Set<string>();
  for (const expected of snapshot.expectedAnimeRecords) {
    const id = String(expected.anime_id);
    expectedAnimeIds.add(id);
    const actual = snapshot.existingAnimeProjMap.get(id);
    if (!actual) missingAnimeIds.push(id);
    else if (!recordsEqual(expected, actual, PUBLIC_ANIME_PROJECTION_COLUMNS)) {
      staleAnimeIds.push(id);
    }
  }
  const orphanAnimeIds = Array.from(snapshot.existingAnimeProjMap.keys()).filter(
    (id) => !expectedAnimeIds.has(id),
  );

  const missingEpisodeIds: string[] = [];
  const staleEpisodeIds: string[] = [];
  const expectedEpIds = new Set<string>();
  for (const expected of snapshot.expectedEpRecords) {
    const id = String(expected.episode_id);
    expectedEpIds.add(id);
    const actual = snapshot.existingEpProjMap.get(id);
    if (!actual) missingEpisodeIds.push(id);
    else if (!recordsEqual(expected, actual, PUBLIC_EPISODE_PROJECTION_COLUMNS)) {
      staleEpisodeIds.push(id);
    }
  }
  const orphanEpisodeIds = Array.from(snapshot.existingEpProjMap.keys()).filter(
    (id) => !expectedEpIds.has(id),
  );

  const missingAliasOldIds: string[] = [];
  const staleAliasOldIds: string[] = [];
  const expectedAliasIds = new Set<string>();
  for (const expected of snapshot.expectedAliasRecords) {
    const id = String(expected.old_id);
    expectedAliasIds.add(id);
    const actual = snapshot.existingAliasProjMap.get(id);
    if (!actual) missingAliasOldIds.push(id);
    else if (
      !recordsEqual(expected, actual, PUBLIC_ANIME_ALIAS_PROJECTION_COLUMNS)
    ) {
      staleAliasOldIds.push(id);
    }
  }
  const orphanAliasOldIds = Array.from(
    snapshot.existingAliasProjMap.keys(),
  ).filter((id) => !expectedAliasIds.has(id));

  const ok =
    missingAnimeIds.length === 0 &&
    orphanAnimeIds.length === 0 &&
    staleAnimeIds.length === 0 &&
    missingEpisodeIds.length === 0 &&
    orphanEpisodeIds.length === 0 &&
    staleEpisodeIds.length === 0 &&
    missingAliasOldIds.length === 0 &&
    orphanAliasOldIds.length === 0 &&
    staleAliasOldIds.length === 0;

  return {
    ok,
    ownerCounts: {
      catalogAnime: snapshot.ownerAnimeCount,
      catalogEpisode: snapshot.ownerEpisodeCount,
      catalogAnimeIdAlias: snapshot.ownerAliasCount,
    },
    projectionCounts: {
      publicAnimeProjection: snapshot.existingAnimeProjMap.size,
      publicEpisodeProjection: snapshot.existingEpProjMap.size,
      publicAnimeAliasProjection: snapshot.existingAliasProjMap.size,
    },
    missingAnimeIds,
    orphanAnimeIds,
    staleAnimeIds,
    missingEpisodeIds,
    orphanEpisodeIds,
    staleEpisodeIds,
    missingAliasOldIds,
    orphanAliasOldIds,
    staleAliasOldIds,
  };
}

/**
 * Prévia estritamente somente leitura da reconciliação de "hikari-public-read"
 * a partir de "hikari-catalog" + "hikari-episodes" (zero Neon, zero HIKARI ADMIN, zero escrita).
 */
export async function planPublicReadReconcile(
  options?: TursoPublicReadSyncOptions,
): Promise<{
  mode: "DRY_RUN";
  animeInserts: number;
  animeUpdates: number;
  animeDeletes: number;
  episodeInserts: number;
  episodeUpdates: number;
  episodeDeletes: number;
  aliasInserts: number;
  aliasUpdates: number;
  aliasDeletes: number;
  consistency: PublicReadConsistencyReport;
}> {
  const consistency = await verifyPublicReadProjectionConsistency(options);
  return {
    mode: "DRY_RUN",
    animeInserts: consistency.missingAnimeIds.length,
    animeUpdates: consistency.staleAnimeIds.length,
    animeDeletes: consistency.orphanAnimeIds.length,
    episodeInserts: consistency.missingEpisodeIds.length,
    episodeUpdates: consistency.staleEpisodeIds.length,
    episodeDeletes: consistency.orphanEpisodeIds.length,
    aliasInserts: consistency.missingAliasOldIds.length,
    aliasUpdates: consistency.staleAliasOldIds.length,
    aliasDeletes: consistency.orphanAliasOldIds.length,
    consistency,
  };
}


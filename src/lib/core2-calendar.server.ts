import type { Sql } from "@/lib/db";
import { executeTursoCatalogQuery } from "@/lib/turso-catalog";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";

export interface Core2ScheduleRow {
  id: string;
  anilistId: number;
  animeId: string;
  episode: number;
  airingAtEpoch: number;
  timeUntilAiring: number | null;
}

export interface Core2RecurrenceRow {
  id: string;
  animeId: string;
  dayOfWeek: number;
  timezone: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TursoAnimeCalendarMetadata {
  id: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  title: string;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  banner: string | null;
  synopsis: string | null;
  score: number | null;
  genres: string[];
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  season: string | null;
  year: number | null;
  trailerId: string | null;
  updatedAt: string | null;
  countryOfOrigin: string | null;
  duplicateOfId: string | null;
  hidden: boolean;
  archivedAt: string | null;
}

export type LoadTursoAnimeMetadataFn = (keys: {
  animeIds: string[];
  anilistIds: number[];
}) => Promise<{
  byAnimeId: Map<string, TursoAnimeCalendarMetadata>;
  byAnilistId: Map<number, TursoAnimeCalendarMetadata>;
}>;

function parseGenresJson(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((g) => String(g)).filter(Boolean);
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((g) => String(g)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function asNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function asNullableString(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return s ? s : null;
}

function mapTursoAnimeRow(row: Record<string, unknown>): TursoAnimeCalendarMetadata | null {
  const id = asNullableString(row.id);
  const title = asNullableString(row.title);
  if (!id || !title) return null;
  return {
    id,
    anilistId: asNullableNumber(row.anilistId),
    malId: asNullableNumber(row.malId),
    kitsuId: asNullableNumber(row.kitsuId),
    title,
    titleRomaji: asNullableString(row.titleRomaji),
    titleEnglish: asNullableString(row.titleEnglish),
    titleNative: asNullableString(row.titleNative),
    cover: asNullableString(row.cover),
    banner: asNullableString(row.banner),
    synopsis: asNullableString(row.synopsis),
    score: asNullableNumber(row.score),
    genres: parseGenresJson(row.genres),
    format: asNullableString(row.format),
    status: asNullableString(row.status),
    episodesCount: asNullableNumber(row.episodesCount),
    season: asNullableString(row.season),
    year: asNullableNumber(row.year),
    trailerId: asNullableString(row.trailerId),
    updatedAt: asNullableString(row.updatedAt),
    countryOfOrigin: asNullableString(row.country_of_origin),
    duplicateOfId: asNullableString(row.duplicate_of_id),
    hidden: Number(row.hidden) === 1 || row.hidden === true,
    archivedAt: asNullableString(row.archived_at),
  };
}

/**
 * Loads anime metadata for calendar entries directly from Turso without
 * requiring `catalog_anime` inside HIKARI CORE 2.
 */
/**
 * Loads calendar metadata from the dedicated HIKARI ADMIN catalog.
 * CORE 2 owns schedule rows; ADMIN owns anime metadata and visibility fields.
 */
export async function loadCalendarAnimeMetadataFromHikariAdmin(keys: {
  animeIds: string[];
  anilistIds: number[];
}): Promise<{
  byAnimeId: Map<string, TursoAnimeCalendarMetadata>;
  byAnilistId: Map<number, TursoAnimeCalendarMetadata>;
}> {
  const byAnimeId = new Map<string, TursoAnimeCalendarMetadata>();
  const byAnilistId = new Map<number, TursoAnimeCalendarMetadata>();
  const cleanIds = Array.from(new Set(keys.animeIds.map((id) => id.trim()).filter(Boolean)));
  const cleanAnilistIds = Array.from(
    new Set(keys.anilistIds.filter((id) => Number.isInteger(id) && id > 0)),
  );
  if (cleanIds.length === 0 && cleanAnilistIds.length === 0) {
    return { byAnimeId, byAnilistId };
  }

  const sql = await getHikariAdminSql();
  const conditions: string[] = [];
  const args: unknown[] = [];
  if (cleanIds.length > 0) {
    args.push(cleanIds);
    conditions.push(`"id" = ANY($${args.length}::text[])`);
  }
  if (cleanAnilistIds.length > 0) {
    args.push(cleanAnilistIds);
    conditions.push(`"anilistId" = ANY($${args.length}::int[])`);
  }

  const rows = await sql.query<Record<string, unknown>>(
    `SELECT
       "id", "anilistId", "malId", "kitsuId", "title", "titleRomaji",
       "titleEnglish", "titleNative", "cover", "banner", "synopsis", "score",
       "genres", "format", "status", "episodesCount", "season", "year",
       "trailerId", "updatedAt", "country_of_origin", "duplicate_of_id",
       "hidden", "archived_at"
     FROM "catalog_anime"
     WHERE ${conditions.join(" OR ")};`,
    args,
  );

  for (const row of rows) {
    const mapped = mapTursoAnimeRow(row);
    if (!mapped) continue;
    byAnimeId.set(mapped.id, mapped);
    if (mapped.anilistId !== null) byAnilistId.set(mapped.anilistId, mapped);
  }
  return { byAnimeId, byAnilistId };
}

export async function loadCalendarAnimeMetadataFromTurso(keys: {
  animeIds: string[];
  anilistIds: number[];
}): Promise<{
  byAnimeId: Map<string, TursoAnimeCalendarMetadata>;
  byAnilistId: Map<number, TursoAnimeCalendarMetadata>;
}> {
  const byAnimeId = new Map<string, TursoAnimeCalendarMetadata>();
  const byAnilistId = new Map<number, TursoAnimeCalendarMetadata>();

  const cleanIds = Array.from(new Set(keys.animeIds.map((id) => id.trim()).filter(Boolean)));
  const cleanAnilistIds = Array.from(
    new Set(keys.anilistIds.filter((n) => Number.isInteger(n) && n > 0)),
  );

  if (cleanIds.length === 0 && cleanAnilistIds.length === 0) {
    return { byAnimeId, byAnilistId };
  }

  const conditions: string[] = [];
  const args: Array<string | number> = [];

  if (cleanIds.length > 0) {
    conditions.push(`"id" IN (${cleanIds.map(() => "?").join(", ")})`);
    args.push(...cleanIds);
  }
  if (cleanAnilistIds.length > 0) {
    conditions.push(`"anilistId" IN (${cleanAnilistIds.map(() => "?").join(", ")})`);
    args.push(...cleanAnilistIds);
  }

  const res = await executeTursoCatalogQuery(
    `SELECT
       "id", "anilistId", "malId", "kitsuId", "title", "titleRomaji",
       "titleEnglish", "titleNative", "cover", "banner", "synopsis", "score",
       "genres", "format", "status", "episodesCount", "season", "year",
       "trailerId", "updatedAt", "country_of_origin", "duplicate_of_id",
       "hidden", "archived_at"
     FROM "catalog_anime"
     WHERE ${conditions.join(" OR ")};`,
    args,
  );

  for (const rawRow of res.rows) {
    const mapped = mapTursoAnimeRow(rawRow as unknown as Record<string, unknown>);
    if (!mapped) continue;
    byAnimeId.set(mapped.id, mapped);
    if (mapped.anilistId !== null) {
      byAnilistId.set(mapped.anilistId, mapped);
    }
  }

  return { byAnimeId, byAnilistId };
}

function isPublicCalendarAnime(meta: TursoAnimeCalendarMetadata | undefined): meta is TursoAnimeCalendarMetadata {
  if (!meta) return false;
  if (meta.hidden) return false;
  if (meta.archivedAt) return false;
  if (meta.genres.some((g) => g.toLowerCase() === "hentai")) return false;
  return true;
}

export function resolveMetadataForEntry(
  metaMaps: {
    byAnimeId: Map<string, TursoAnimeCalendarMetadata>;
    byAnilistId: Map<number, TursoAnimeCalendarMetadata>;
  },
  animeId: string,
  anilistId?: number | null,
): TursoAnimeCalendarMetadata | undefined {
  return (
    metaMaps.byAnimeId.get(animeId) ??
    (anilistId ? metaMaps.byAnilistId.get(anilistId) : undefined)
  );
}

/**
 * Queries CORE 2 `catalog_airing_schedule` and `catalog_weekly_recurrence`
 * WITHOUT joining `catalog_anime` in Postgres, then enriches metadata via HIKARI ADMIN.
 */
export async function queryDecoupledCalendarEntriesFromCore2(params: {
  sql: Sql;
  startTimestamp: number;
  endTimestamp: number;
  timezone: string;
  weekdayFilter?: number;
  loadMetadata?: LoadTursoAnimeMetadataFn;
}): Promise<
  Array<{
    entryType: "specific" | "recurring";
    scheduleId: string | null;
    recurrenceId: string | null;
    dayOfWeek: number | null;
    timezone: string | null;
    active: boolean;
    anilistId: number | null;
    animeId: string;
    episode: number;
    airingAtEpoch: number;
    timeUntilAiring: number | null;
    metadata: TursoAnimeCalendarMetadata;
  }>
> {
  const { sql, startTimestamp, endTimestamp, timezone, weekdayFilter } = params;
  const loadMetadata = params.loadMetadata ?? loadCalendarAnimeMetadataFromTurso;

  const [scheduleRows, recurrenceRows] = await Promise.all([
    sql.query<Core2ScheduleRow>(
      `SELECT
         "id",
         "anilistId",
         "animeId",
         "episode",
         EXTRACT(EPOCH FROM "airingAt")::double precision AS "airingAtEpoch",
         "timeUntilAiring"
       FROM "catalog_airing_schedule"
       WHERE "airingAt" >= to_timestamp($1)
         AND "airingAt" <= to_timestamp($2)
       ORDER BY "airingAt" ASC, "episode" ASC;`,
      [startTimestamp, endTimestamp],
    ),
    weekdayFilter !== undefined
      ? sql.query<Core2RecurrenceRow>(
          `SELECT "id", "animeId", "dayOfWeek", "timezone", "active",
                  "createdAt"::text AS "createdAt", "updatedAt"::text AS "updatedAt"
           FROM "catalog_weekly_recurrence"
           WHERE "active" = true
             AND "dayOfWeek" = $1
             AND "timezone" = $2
           ORDER BY "dayOfWeek" ASC, "id" ASC;`,
          [weekdayFilter, timezone],
        )
      : sql.query<Core2RecurrenceRow>(
          `SELECT "id", "animeId", "dayOfWeek", "timezone", "active",
                  "createdAt"::text AS "createdAt", "updatedAt"::text AS "updatedAt"
           FROM "catalog_weekly_recurrence"
           WHERE "active" = true
             AND "timezone" = $1
           ORDER BY "dayOfWeek" ASC, "id" ASC;`,
          [timezone],
        ),
  ]);

  const animeIds = [
    ...scheduleRows.map((r) => r.animeId),
    ...recurrenceRows.map((r) => r.animeId),
  ];
  const anilistIds = scheduleRows.map((r) => Number(r.anilistId)).filter((n) => n > 0);
  const metaMaps = await loadMetadata({ animeIds, anilistIds });

  const combined: Array<{
    entryType: "specific" | "recurring";
    scheduleId: string | null;
    recurrenceId: string | null;
    dayOfWeek: number | null;
    timezone: string | null;
    active: boolean;
    anilistId: number | null;
    animeId: string;
    episode: number;
    airingAtEpoch: number;
    timeUntilAiring: number | null;
    metadata: TursoAnimeCalendarMetadata;
  }> = [];

  for (const s of scheduleRows) {
    const meta = resolveMetadataForEntry(metaMaps, s.animeId, Number(s.anilistId));
    if (!isPublicCalendarAnime(meta)) continue;
    combined.push({
      entryType: "specific",
      scheduleId: s.id,
      recurrenceId: null,
      dayOfWeek: null,
      timezone: null,
      active: true,
      anilistId: Number(s.anilistId),
      animeId: meta.id,
      episode: Number(s.episode),
      airingAtEpoch: Number(s.airingAtEpoch),
      timeUntilAiring: s.timeUntilAiring !== null ? Number(s.timeUntilAiring) : null,
      metadata: meta,
    });
  }

  for (const r of recurrenceRows) {
    const meta = resolveMetadataForEntry(metaMaps, r.animeId);
    if (!isPublicCalendarAnime(meta)) continue;
    combined.push({
      entryType: "recurring",
      scheduleId: null,
      recurrenceId: r.id,
      dayOfWeek: Number(r.dayOfWeek),
      timezone: r.timezone || timezone,
      active: Boolean(r.active),
      anilistId: meta.anilistId,
      animeId: meta.id,
      episode: 0,
      airingAtEpoch: 0,
      timeUntilAiring: null,
      metadata: meta,
    });
  }

  combined.sort((a, b) => {
    if (a.entryType !== b.entryType) {
      return a.entryType === "specific" ? -1 : 1;
    }
    if (a.airingAtEpoch !== b.airingAtEpoch) return a.airingAtEpoch - b.airingAtEpoch;
    if (a.episode !== b.episode) return a.episode - b.episode;
    if ((a.dayOfWeek ?? 0) !== (b.dayOfWeek ?? 0)) {
      return (a.dayOfWeek ?? 0) - (b.dayOfWeek ?? 0);
    }
    return a.metadata.title.localeCompare(b.metadata.title);
  });

  return combined;
}

export interface TursoAnimeRecurrenceOption {
  id: string;
  anilistId: number | null;
  title: string;
  titleRomaji: string | null;
  titleEnglish: string | null;
  cover: string | null;
  format: string | null;
  status: string | null;
  year: number | null;
}

/**
 * Searches public animes in Turso for the admin weekly recurrence selector
 * when `CORE2_CALENDAR_ENABLED=true` (no `catalog_anime` table in CORE 2).
 */
export async function searchCalendarAnimeOptionsFromTurso(
  query: string,
  options?: {
    runQuery?: (sql: string, args: Array<string | number>) => Promise<Array<Record<string, unknown>>>;
  },
): Promise<TursoAnimeRecurrenceOption[]> {
  const clean = query.trim();
  const run =
    options?.runQuery ??
    (async (sqlText: string, args: Array<string | number>) => {
      const res = await executeTursoCatalogQuery(sqlText, args);
      return res.rows as unknown as Array<Record<string, unknown>>;
    });

  let rows: Array<Record<string, unknown>>;
  if (!clean) {
    rows = await run(
      `SELECT "id", "anilistId", "title", "titleRomaji", "titleEnglish", "cover", "format", "status", "year"
       FROM "catalog_anime"
       WHERE COALESCE("hidden", 0) = 0
         AND "archived_at" IS NULL
       ORDER BY "updatedAt" DESC, "title" ASC
       LIMIT 25;`,
      [],
    );
  } else {
    const likePattern = `%${clean.toLowerCase()}%`;
    const numericId = /^\d+$/.test(clean) ? Number(clean) : -1;
    rows = await run(
      `SELECT "id", "anilistId", "title", "titleRomaji", "titleEnglish", "cover", "format", "status", "year"
       FROM "catalog_anime"
       WHERE COALESCE("hidden", 0) = 0
         AND "archived_at" IS NULL
         AND (
           LOWER("title") LIKE ?
           OR LOWER(COALESCE("titleRomaji", '')) LIKE ?
           OR LOWER(COALESCE("titleEnglish", '')) LIKE ?
           OR LOWER(COALESCE("titleNative", '')) LIKE ?
           OR LOWER("id") LIKE ?
           OR (? > 0 AND "anilistId" = ?)
         )
       ORDER BY
         CASE
           WHEN LOWER("title") = LOWER(?) THEN 0
           WHEN LOWER(COALESCE("titleEnglish", '')) = LOWER(?) THEN 1
           WHEN LOWER(COALESCE("titleRomaji", '')) = LOWER(?) THEN 2
           ELSE 3
         END ASC,
         "updatedAt" DESC,
         "title" ASC
       LIMIT 25;`,
      [
        likePattern,
        likePattern,
        likePattern,
        likePattern,
        likePattern,
        numericId,
        numericId,
        clean,
        clean,
        clean,
      ],
    );
  }

  return rows
    .map((r) => {
      const id = asNullableString(r.id);
      const title = asNullableString(r.title);
      if (!id || !title) return null;
      return {
        id,
        anilistId: asNullableNumber(r.anilistId),
        title,
        titleRomaji: asNullableString(r.titleRomaji),
        titleEnglish: asNullableString(r.titleEnglish),
        cover: asNullableString(r.cover),
        format: asNullableString(r.format),
        status: asNullableString(r.status),
        year: asNullableNumber(r.year),
      };
    })
    .filter((item): item is TursoAnimeRecurrenceOption => item !== null);
}

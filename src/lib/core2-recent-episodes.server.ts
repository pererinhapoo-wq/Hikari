import type { Sql } from "@/lib/db";
import { validateHikariPlayerEpisodeId } from "@/lib/hikari-player";
import { normalizeEpisodeAudio, type EpisodeAudio } from "@/lib/types";

export interface Core2MinimalRecentEpisodeInput {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  audio?: EpisodeAudio | null;
  hikariPlayerEpisodeId?: string | null;
  thumbnail?: string | null;
  published?: boolean;
  publishedAt?: string | Date | null;
  syncSource?: string | null;
  allowClearPlayerId?: boolean;
}

export interface Core2MinimalRecentEpisodeRow {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  audio: EpisodeAudio | null;
  hikariPlayerEpisodeId: string | null;
  thumbnail: string | null;
  published: boolean;
  publishedAt: string | null;
  syncSource: string | null;
  syncedAt: string | null;
  updatedAt: string | null;
}

function toIsoOrNull(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const trimmed = String(value).trim();
  return trimmed ? trimmed : null;
}

function mapRow(raw: {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  audio: string | null;
  hikari_player_episode_id: string | null;
  thumbnail: string | null;
  published: boolean;
  publishedAt: string | Date | null;
  sync_source: string | null;
  synced_at: string | Date | null;
  updatedAt: string | Date | null;
}): Core2MinimalRecentEpisodeRow {
  return {
    id: raw.id,
    animeId: raw.animeId,
    seasonNumber: Number(raw.seasonNumber),
    number: Number(raw.number),
    audio: normalizeEpisodeAudio(raw.audio),
    hikariPlayerEpisodeId: raw.hikari_player_episode_id?.trim() || null,
    thumbnail: raw.thumbnail?.trim() || null,
    published: Boolean(raw.published),
    publishedAt: toIsoOrNull(raw.publishedAt),
    syncSource: raw.sync_source?.trim() || null,
    syncedAt: toIsoOrNull(raw.synced_at),
    updatedAt: toIsoOrNull(raw.updatedAt),
  };
}

/**
 * Persists ONLY the minimal recent episode identity in CORE 2 (`catalog_episode`):
 * `id`, `animeId`, `seasonNumber`, `number`, `audio`, `hikari_player_episode_id`,
 * `thumbnail`, `published`, `publishedAt`, `sync_source`, `synced_at`, `updatedAt`.
 *
 * Safety guarantees:
 * - Preserves existing `id` when matching `(animeId, seasonNumber, number, audio)`.
 * - Never clears an existing `hikari_player_episode_id` unless `allowClearPlayerId: true`.
 * - Never touches video URLs, subtitles, or `catalog_anime`.
 */
export async function upsertMinimalRecentEpisodeInCore2(
  sql: Sql,
  input: Core2MinimalRecentEpisodeInput,
): Promise<Core2MinimalRecentEpisodeRow> {
  const cleanId = input.id.trim();
  const cleanAnimeId = input.animeId.trim();
  const seasonNumber = Math.trunc(input.seasonNumber);
  const episodeNumber = Math.trunc(input.number);

  if (!cleanId) {
    throw new Error("ID do episódio é obrigatório.");
  }
  if (!cleanAnimeId) {
    throw new Error("animeId é obrigatório.");
  }
  if (!Number.isFinite(seasonNumber) || seasonNumber < 1) {
    throw new Error("seasonNumber deve ser >= 1.");
  }
  if (!Number.isFinite(episodeNumber) || episodeNumber < 0) {
    throw new Error("number do episódio deve ser >= 0.");
  }

  let audio: EpisodeAudio | null = null;
  if (input.audio !== undefined && input.audio !== null) {
    const parsed = normalizeEpisodeAudio(input.audio);
    if (!parsed) {
      throw new Error(`Áudio inválido "${String(input.audio)}". Use "sub", "dub" ou null.`);
    }
    audio = parsed;
  }

  let playerId: string | null = null;
  if (input.hikariPlayerEpisodeId !== undefined && input.hikariPlayerEpisodeId !== null) {
    const cleanPlayerId = input.hikariPlayerEpisodeId.trim();
    if (cleanPlayerId) {
      const validation = validateHikariPlayerEpisodeId(cleanPlayerId);
      if (!validation.valid) {
        throw new Error(validation.error || "ID do Hikari Player inválido.");
      }
      playerId = cleanPlayerId;
    }
  }

  const thumbnail = input.thumbnail?.trim() || null;
  const published = input.published ?? true;
  const publishedAtIso = toIsoOrNull(input.publishedAt);
  const syncSource = input.syncSource?.trim() || null;
  const allowClearPlayerId = Boolean(input.allowClearPlayerId);

  const existingById = await sql.query<{
    id: string;
    hikari_player_episode_id: string | null;
  }>(
    `SELECT "id", "hikari_player_episode_id" FROM "catalog_episode" WHERE "id" = $1 LIMIT 1;`,
    [cleanId],
  );

  const existingBySlot =
    existingById.length === 0
      ? await sql.query<{
          id: string;
          hikari_player_episode_id: string | null;
        }>(
          `SELECT "id", "hikari_player_episode_id"
           FROM "catalog_episode"
           WHERE "animeId" = $1
             AND "seasonNumber" = $2
             AND "number" = $3
             AND COALESCE("audio", '') = COALESCE($4, '')
           LIMIT 1;`,
          [cleanAnimeId, seasonNumber, episodeNumber, audio],
        )
      : [];

  const targetId = existingById[0]?.id ?? existingBySlot[0]?.id ?? cleanId;
  const existingPlayerId =
    existingById[0]?.hikari_player_episode_id?.trim() ||
    existingBySlot[0]?.hikari_player_episode_id?.trim() ||
    null;

  const finalPlayerId =
    playerId !== null ? playerId : allowClearPlayerId ? null : existingPlayerId;

  const rows = await sql.query<Parameters<typeof mapRow>[0]>(
    `INSERT INTO "catalog_episode" (
       "id", "animeId", "seasonNumber", "number", "audio",
       "hikari_player_episode_id", "thumbnail",
       "published", "publishedAt", "sync_source", "synced_at",
       "createdAt", "updatedAt"
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7,
       $8, COALESCE($9::timestamptz, CURRENT_TIMESTAMP), $10, CURRENT_TIMESTAMP,
       CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
     )
     ON CONFLICT ("id") DO UPDATE SET
       "animeId" = EXCLUDED."animeId",
       "seasonNumber" = EXCLUDED."seasonNumber",
       "number" = EXCLUDED."number",
       "audio" = COALESCE(EXCLUDED."audio", "catalog_episode"."audio"),
       "hikari_player_episode_id" = CASE
         WHEN $11::boolean THEN EXCLUDED."hikari_player_episode_id"
         ELSE COALESCE(EXCLUDED."hikari_player_episode_id", "catalog_episode"."hikari_player_episode_id")
       END,
       "thumbnail" = COALESCE(EXCLUDED."thumbnail", "catalog_episode"."thumbnail"),
       "published" = EXCLUDED."published",
       "publishedAt" = COALESCE($9::timestamptz, "catalog_episode"."publishedAt"),
       "sync_source" = COALESCE(EXCLUDED."sync_source", "catalog_episode"."sync_source"),
       "synced_at" = CURRENT_TIMESTAMP,
       "updatedAt" = CURRENT_TIMESTAMP
     RETURNING
       "id", "animeId", "seasonNumber", "number", "audio",
       "hikari_player_episode_id", "thumbnail", "published",
       "publishedAt", "sync_source", "synced_at", "updatedAt";`,
    [
      targetId,
      cleanAnimeId,
      seasonNumber,
      episodeNumber,
      audio,
      finalPlayerId,
      thumbnail,
      published,
      publishedAtIso,
      syncSource,
      allowClearPlayerId,
    ],
  );

  return mapRow(rows[0]);
}

/**
 * Loads `hikari_player_episode_id` and `thumbnail` from CORE 2 for a batch of
 * episode IDs (used to enrich Turso-first recent episode listings).
 */
export async function loadRecentEpisodePlayerIdsFromCore2(
  sql: Sql,
  episodeIds: readonly string[],
): Promise<Map<string, { hikariPlayerEpisodeId: string | null; thumbnail: string | null }>> {
  const cleanIds = Array.from(
    new Set(episodeIds.map((id) => id.trim()).filter(Boolean)),
  );
  const result = new Map<string, { hikariPlayerEpisodeId: string | null; thumbnail: string | null }>();
  if (cleanIds.length === 0) return result;

  const rows = await sql.query<{
    id: string;
    hikari_player_episode_id: string | null;
    thumbnail: string | null;
  }>(
    `SELECT "id", "hikari_player_episode_id", "thumbnail"
     FROM "catalog_episode"
     WHERE "id" = ANY($1::text[]);`,
    [cleanIds],
  );

  for (const row of rows) {
    result.set(row.id, {
      hikariPlayerEpisodeId: row.hikari_player_episode_id?.trim() || null,
      thumbnail: row.thumbnail?.trim() || null,
    });
  }
  return result;
}

export function collectRecentEpisodeIdsNeedingHydration(
  episodes: ReadonlyArray<{
    id: string;
    hikariPlayerEpisodeId?: string | null;
    thumbnail?: string | null;
  }>,
  options?: { includeMissingThumbnail?: boolean },
): string[] {
  const includeMissingThumbnail = Boolean(options?.includeMissingThumbnail);
  return Array.from(
    new Set(
      episodes
        .filter(
          (ep) =>
            !ep.hikariPlayerEpisodeId ||
            ep.hikariPlayerEpisodeId.trim() === "" ||
            (includeMissingThumbnail &&
              (!ep.thumbnail || ep.thumbnail.trim() === "")),
        )
        .map((ep) => ep.id),
    ),
  );
}

export function applyCore2RecentEpisodeHydration<
  T extends {
    id: string;
    hikariPlayerEpisodeId?: string | null;
    thumbnail?: string | null;
  },
>(
  episodes: readonly T[],
  core2Map: ReadonlyMap<
    string,
    { hikariPlayerEpisodeId: string | null; thumbnail: string | null }
  >,
): T[] {
  if (core2Map.size === 0) return [...episodes];
  return episodes.map((ep) => {
    const found = core2Map.get(ep.id);
    if (!found) return ep;
    const nextPlayerId =
      !ep.hikariPlayerEpisodeId || ep.hikariPlayerEpisodeId.trim() === ""
        ? found.hikariPlayerEpisodeId
        : ep.hikariPlayerEpisodeId;
    const nextThumb =
      !ep.thumbnail || ep.thumbnail.trim() === ""
        ? found.thumbnail ?? ep.thumbnail
        : ep.thumbnail;
    return {
      ...ep,
      hikariPlayerEpisodeId: nextPlayerId,
      thumbnail: nextThumb,
    };
  });
}

export async function listMinimalRecentEpisodesFromCore2(
  sql: Sql,
  options?: { limit?: number; offset?: number },
): Promise<Core2MinimalRecentEpisodeRow[]> {
  const limit = Math.min(Math.max(Math.trunc(options?.limit ?? 30), 1), 200);
  const offset = Math.max(Math.trunc(options?.offset ?? 0), 0);

  const rows = await sql.query<Parameters<typeof mapRow>[0]>(
    `SELECT
       "id", "animeId", "seasonNumber", "number", "audio",
       "hikari_player_episode_id", "thumbnail", "published",
       "publishedAt", "sync_source", "synced_at", "updatedAt"
     FROM "catalog_episode"
     WHERE "published" = true
     ORDER BY "publishedAt" DESC NULLS LAST, "updatedAt" DESC NULLS LAST, "id" ASC
     LIMIT $1 OFFSET $2;`,
    [limit, offset],
  );
  return rows.map(mapRow);
}

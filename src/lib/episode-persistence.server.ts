import type { Sql } from "@/lib/db";
import { validateHikariPlayerEpisodeId } from "@/lib/hikari-player";
import { sanitizeEpisodeThumbnailUrl } from "@/lib/published-episodes";
import { normalizeEpisodeAudio, type EpisodeAudio } from "@/lib/types";

export class EpisodeMetadataConflictError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(
    message: string,
    code = "EPISODE_METADATA_CONFLICT",
    details?: Record<string, unknown>,
    status = 409,
  ) {
    super(message);
    this.name = "EpisodeMetadataConflictError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function toAudioSlotKey(audio: EpisodeAudio | null | undefined): string {
  return audio === "dub" ? "dub" : audio === "sub" ? "sub" : "";
}

export interface EpisodeDbMetadataRow {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  audio: EpisodeAudio | null;
  hikariPlayerEpisodeId: string | null;
  thumbnail: string | null;
  updatedAt: string | null;
}

export interface UpsertEpisodeDbMetadataInput {
  id: string;
  animeId: string;
  animeTitle?: string | null;
  seasonNumber: number;
  number: number;
  audio?: EpisodeAudio | null;
  hikariPlayerEpisodeId?: string | null;
  thumbnail?: string | null;
  explicitClearHikariPlayerEpisodeId?: boolean;
  explicitClearThumbnail?: boolean;
  explicitClearAudio?: boolean;
}

export interface UpsertEpisodeDbMetadataResult {
  row: EpisodeDbMetadataRow;
  created: boolean;
  warnings: string[];
}

export interface DeleteEpisodeDbMetadataInput {
  id: string;
  animeId?: string | null;
  seasonNumber?: number | null;
  number?: number | null;
  audio?: EpisodeAudio | null;
}

function toIsoOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) {
    return Number.isFinite(val.getTime()) ? val.toISOString() : null;
  }
  if (typeof val === "string" && val.trim()) {
    return val.trim();
  }
  return null;
}

function parseOptionalBoolean(val: unknown): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (val === 1 || val === "1") return true;
  if (val === 0 || val === "0") return false;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    if (norm === "true" || norm === "t") return true;
    if (norm === "false" || norm === "f") return false;
  }
  return undefined;
}

function mapRawMetadataRow(raw: {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  audio?: string | null;
  hikariPlayerEpisodeId?: string | null;
  thumbnail?: string | null;
  updatedAt?: string | Date | null;
}): EpisodeDbMetadataRow {
  return {
    id: raw.id,
    animeId: raw.animeId,
    seasonNumber: Number(raw.seasonNumber ?? 1),
    number: Number(raw.number),
    audio: normalizeEpisodeAudio(raw.audio),
    hikariPlayerEpisodeId:
      typeof raw.hikariPlayerEpisodeId === "string" && raw.hikariPlayerEpisodeId.trim()
        ? raw.hikariPlayerEpisodeId.trim()
        : null,
    thumbnail:
      typeof raw.thumbnail === "string" && raw.thumbnail.trim()
        ? raw.thumbnail.trim()
        : null,
    updatedAt: toIsoOrNull(raw.updatedAt),
  };
}

/**
 * Garante a existência mínima da linha do anime em `catalog_anime` no novo Neon
 * sem alterar `show_in_recent` nem armazenar metadados completos do catálogo.
 */
async function ensureMinimalAnimeStubInEpisodeDb(
  tx: Sql,
  animeId: string,
  animeTitle?: string | null,
): Promise<void> {
  const cleanId = animeId.trim();
  const minimalTitle = (typeof animeTitle === "string" && animeTitle.trim()) || cleanId;
  await tx.query(
    `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt")
     VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("id") DO NOTHING;`,
    [cleanId, minimalTitle],
  );
}

/**
 * Persiste SOMENTE os campos do escopo do novo Neon (`catalog_episode`):
 * `id`, `animeId`, `seasonNumber`, `number`, `audio`, `hikari_player_episode_id`, `thumbnail`, `updatedAt`.
 *
 * Não grava URLs de vídeo, legendas SRT, metadados completos de anime ou arquivos de imagem.
 * Não altera `catalog_anime.show_in_recent`.
 */
export async function upsertEpisodeMetadataInEpisodeDb(
  tx: Sql,
  input: UpsertEpisodeDbMetadataInput,
): Promise<UpsertEpisodeDbMetadataResult> {
  const cleanId = input.id.trim();
  const cleanAnimeId = input.animeId.trim();
  const seasonNumber = Math.trunc(input.seasonNumber);
  const episodeNumber = Math.trunc(input.number);
  const warnings: string[] = [];

  if (!cleanId) {
    throw new EpisodeMetadataConflictError(
      "Identificador 'id' do episódio é obrigatório.",
      "INVALID_EPISODE_ID",
    );
  }
  if (!cleanAnimeId) {
    throw new EpisodeMetadataConflictError(
      "Identificador 'animeId' é obrigatório.",
      "INVALID_ANIME_ID",
    );
  }
  if (!Number.isFinite(seasonNumber) || seasonNumber < 1) {
    throw new EpisodeMetadataConflictError(
      "Temporada inválida para persistência de episódio.",
      "INVALID_SEASON_NUMBER",
    );
  }
  if (!Number.isFinite(episodeNumber) || episodeNumber < 0) {
    throw new EpisodeMetadataConflictError(
      "Número do episódio inválido para persistência.",
      "INVALID_EPISODE_NUMBER",
    );
  }

  let normalizedIncomingAudio: EpisodeAudio | null | undefined;
  if (input.audio === undefined) {
    normalizedIncomingAudio = undefined;
  } else if (input.audio === null) {
    normalizedIncomingAudio = null;
  } else {
    const parsedAudio = normalizeEpisodeAudio(input.audio);
    if (parsedAudio === null) {
      throw new EpisodeMetadataConflictError(
        `Áudio inválido "${String(input.audio)}". Valores permitidos: "sub", "dub" ou null.`,
        "INVALID_AUDIO",
        undefined,
        400,
      );
    }
    normalizedIncomingAudio = parsedAudio;
  }

  if (input.hikariPlayerEpisodeId !== undefined && input.hikariPlayerEpisodeId !== null) {
    const validation = validateHikariPlayerEpisodeId(input.hikariPlayerEpisodeId);
    if (!validation.valid) {
      throw new EpisodeMetadataConflictError(
        validation.error || "ID do Hikari Player inválido.",
        "INVALID_HIKARI_PLAYER_ID",
      );
    }
  }

  const existingByIdRows = await tx.query<{
    id: string;
    animeId: string;
    seasonNumber: number;
    number: number;
    audio: string | null;
    hikariPlayerEpisodeId: string | null;
    thumbnail: string | null;
    updatedAt: string | Date | null;
  }>(
    `SELECT "id", "animeId", "seasonNumber", "number", "audio",
            "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
            "thumbnail", "updatedAt"
     FROM "catalog_episode"
     WHERE "id" = $1
     LIMIT 1;`,
    [cleanId],
  );
  const existingById = existingByIdRows[0]
    ? mapRawMetadataRow(existingByIdRows[0])
    : null;

  if (
    existingById &&
    (existingById.animeId !== cleanAnimeId ||
      existingById.seasonNumber !== seasonNumber ||
      existingById.number !== episodeNumber)
  ) {
    throw new EpisodeMetadataConflictError(
      `Conflito de integridade: o episódio "${cleanId}" já está vinculado a ${existingById.animeId} (T${existingById.seasonNumber} E${existingById.number}).`,
      "ID_BOUND_TO_OTHER_SLOT",
      {
        existingAnimeId: existingById.animeId,
        existingSeasonNumber: existingById.seasonNumber,
        existingNumber: existingById.number,
      },
    );
  }

  const existingByIdAudioKey = existingById
    ? toAudioSlotKey(existingById.audio)
    : undefined;

  // Determinar a chave lógica de áudio do slot alvo ("sub" | "dub" | "")
  const effectiveAudioKey: string =
    input.explicitClearAudio === true
      ? ""
      : normalizedIncomingAudio !== undefined
        ? toAudioSlotKey(normalizedIncomingAudio)
        : existingByIdAudioKey ?? "";

  // Impedir que um ID já vinculado a outro áudio seja silenciosamente convertido
  if (
    existingById &&
    (normalizedIncomingAudio !== undefined || input.explicitClearAudio === true) &&
    existingByIdAudioKey !== effectiveAudioKey
  ) {
    throw new EpisodeMetadataConflictError(
      `Conflito de áudio: o episódio "${cleanId}" já está vinculado ao áudio "${existingById.audio ?? "sem áudio"}" e não pode ser convertido para "${effectiveAudioKey || "sem áudio"}". Utilize um ID próprio para cada versão.`,
      "AUDIO_SLOT_CONFLICT",
      {
        existingId: existingById.id,
        existingAudio: existingById.audio,
        incomingAudio: effectiveAudioKey || null,
      },
    );
  }

  const existingBySlotRows = await tx.query<{
    id: string;
    animeId: string;
    seasonNumber: number;
    number: number;
    audio: string | null;
    hikariPlayerEpisodeId: string | null;
    thumbnail: string | null;
    updatedAt: string | Date | null;
  }>(
    `SELECT "id", "animeId", "seasonNumber", "number", "audio",
            "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
            "thumbnail", "updatedAt"
     FROM "catalog_episode"
     WHERE "animeId" = $1
       AND "seasonNumber" = $2
       AND "number" = $3
       AND COALESCE("audio", '') = $4
     LIMIT 1;`,
    [cleanAnimeId, seasonNumber, episodeNumber, effectiveAudioKey],
  );
  const existingBySlot = existingBySlotRows[0]
    ? mapRawMetadataRow(existingBySlotRows[0])
    : null;

  if (
    existingById &&
    existingBySlot &&
    existingBySlot.id !== existingById.id
  ) {
    throw new EpisodeMetadataConflictError(
      `Conflito de slot: já existe outro episódio ("${existingBySlot.id}") para ${cleanAnimeId} T${seasonNumber} E${episodeNumber} (${effectiveAudioKey || "sem áudio"}).`,
      "AUDIO_SLOT_CONFLICT",
      {
        existingId: existingBySlot.id,
        incomingId: cleanId,
        audio: effectiveAudioKey || null,
      },
    );
  }

  const existing = existingById ?? existingBySlot;

  // Resolução segura de `hikari_player_episode_id`
  let shouldWriteHikariId = false;
  let nextHikariId: string | null = existing?.hikariPlayerEpisodeId ?? null;
  if (input.explicitClearHikariPlayerEpisodeId === true) {
    shouldWriteHikariId = true;
    nextHikariId = null;
  } else if (typeof input.hikariPlayerEpisodeId === "string") {
    const trimmed = input.hikariPlayerEpisodeId.trim();
    if (trimmed) {
      shouldWriteHikariId = true;
      nextHikariId = trimmed;
    } else if (existing?.hikariPlayerEpisodeId) {
      warnings.push(
        `String vazia recebida para hikariPlayerEpisodeId no episódio "${cleanId}" sem limpeza explícita; valor existente preservado.`,
      );
    }
  } else if (input.hikariPlayerEpisodeId === null && existing?.hikariPlayerEpisodeId) {
    warnings.push(
      `null recebido para hikariPlayerEpisodeId no episódio "${cleanId}" sem limpeza explícita; valor existente preservado.`,
    );
  }

  // Resolução segura de `thumbnail`
  let shouldWriteThumbnail = false;
  let nextThumbnail: string | null = existing?.thumbnail ?? null;
  if (input.explicitClearThumbnail === true && (input.thumbnail === null || input.thumbnail === "")) {
    shouldWriteThumbnail = true;
    nextThumbnail = null;
  } else if (typeof input.thumbnail === "string") {
    const trimmed = input.thumbnail.trim();
    if (trimmed) {
      const sanitized = sanitizeEpisodeThumbnailUrl(trimmed);
      if (sanitized) {
        shouldWriteThumbnail = true;
        nextThumbnail = sanitized;
      } else {
        warnings.push(
          `Thumbnail inválida recebida para o episódio "${cleanId}"; valor existente preservado.`,
        );
      }
    } else if (existing?.thumbnail) {
      warnings.push(
        `String vazia recebida para thumbnail no episódio "${cleanId}" sem limpeza explícita; valor existente preservado.`,
      );
    }
  } else if (input.thumbnail === null && existing?.thumbnail) {
    warnings.push(
      `null recebido para thumbnail no episódio "${cleanId}" sem limpeza explícita; valor existente preservado.`,
    );
  }

  // Resolução segura de `audio`
  let shouldWriteAudio = false;
  let nextAudio: EpisodeAudio | null = existing?.audio ?? null;
  if (input.explicitClearAudio === true) {
    shouldWriteAudio = true;
    nextAudio = null;
  } else if (normalizedIncomingAudio === "sub" || normalizedIncomingAudio === "dub") {
    shouldWriteAudio = true;
    nextAudio = normalizedIncomingAudio;
  }

  if (warnings.length > 0) {
    console.warn("[episode-persistence] Proteção de dados acionada:", warnings.join(" | "));
  }

  await ensureMinimalAnimeStubInEpisodeDb(tx, cleanAnimeId, input.animeTitle);

  const canonicalId = existingBySlot?.id ?? existingById?.id ?? cleanId;
  const targetInsertAudio: EpisodeAudio | null =
    shouldWriteAudio
      ? nextAudio
      : existing?.audio ?? (normalizedIncomingAudio ?? null);

  const rows = await tx.query<{
    id: string;
    animeId: string;
    seasonNumber: number;
    number: number;
    audio: string | null;
    hikariPlayerEpisodeId: string | null;
    thumbnail: string | null;
    updatedAt: string | Date | null;
  }>(
    `INSERT INTO "catalog_episode" (
       "id", "animeId", "seasonNumber", "number",
       "audio", "hikari_player_episode_id", "thumbnail",
       "published", "createdAt", "updatedAt"
     )
     VALUES (
       $1, $2, $3, $4,
       $5, $6, $7,
       false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
     )
     ON CONFLICT ("animeId", "seasonNumber", "number", (COALESCE("audio", ''))) DO UPDATE
     SET
       "audio" = CASE
         WHEN $8::boolean THEN EXCLUDED."audio"
         ELSE "catalog_episode"."audio"
       END,
       "hikari_player_episode_id" = CASE
         WHEN $9::boolean THEN EXCLUDED."hikari_player_episode_id"
         ELSE "catalog_episode"."hikari_player_episode_id"
       END,
       "thumbnail" = CASE
         WHEN $10::boolean THEN EXCLUDED."thumbnail"
         ELSE "catalog_episode"."thumbnail"
       END,
       "updatedAt" = CURRENT_TIMESTAMP
     RETURNING "id", "animeId", "seasonNumber", "number", "audio",
               "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
               "thumbnail", "updatedAt";`,
    [
      canonicalId,
      cleanAnimeId,
      seasonNumber,
      episodeNumber,
      targetInsertAudio,
      shouldWriteHikariId ? nextHikariId : existing?.hikariPlayerEpisodeId ?? null,
      shouldWriteThumbnail ? nextThumbnail : existing?.thumbnail ?? null,
      shouldWriteAudio,
      shouldWriteHikariId,
      shouldWriteThumbnail,
    ],
  );

  const saved = rows[0] ? mapRawMetadataRow(rows[0]) : {
    id: canonicalId,
    animeId: cleanAnimeId,
    seasonNumber,
    number: episodeNumber,
    audio: nextAudio,
    hikariPlayerEpisodeId: nextHikariId,
    thumbnail: nextThumbnail,
    updatedAt: new Date().toISOString(),
  };

  return {
    row: saved,
    created: !existing,
    warnings,
  };
}

/**
 * Exclui um episódio no novo Neon respeitando estritamente `id` e, quando informados,
 * `animeId`, `seasonNumber`, `number` e `audio` (nunca atingindo Sub e Dub simultaneamente).
 */
export async function deleteEpisodeMetadataFromEpisodeDb(
  tx: Sql,
  target: DeleteEpisodeDbMetadataInput,
): Promise<EpisodeDbMetadataRow | null> {
  const cleanId = target.id.trim();
  if (!cleanId) return null;

  const params: unknown[] = [cleanId];
  const conditions: string[] = [`"id" = $1`];

  if (typeof target.animeId === "string" && target.animeId.trim()) {
    params.push(target.animeId.trim());
    conditions.push(`"animeId" = $${params.length}`);
  }
  if (typeof target.seasonNumber === "number" && Number.isFinite(target.seasonNumber) && target.seasonNumber >= 1) {
    params.push(Math.trunc(target.seasonNumber));
    conditions.push(`"seasonNumber" = $${params.length}`);
  }
  if (typeof target.number === "number" && Number.isFinite(target.number) && target.number >= 0) {
    params.push(Math.trunc(target.number));
    conditions.push(`"number" = $${params.length}`);
  }
  if (target.audio !== undefined) {
    if (target.audio === null) {
      conditions.push(`"audio" IS NULL`);
    } else {
      const normalizedAudio = normalizeEpisodeAudio(target.audio);
      if (normalizedAudio === null) {
        throw new EpisodeMetadataConflictError(
          `Áudio inválido "${String(target.audio)}" na exclusão. Valores permitidos: "sub", "dub" ou null.`,
          "INVALID_AUDIO",
          undefined,
          400,
        );
      }
      if (normalizedAudio === "dub") {
        conditions.push(`"audio" = 'dub'`);
      } else {
        conditions.push(`"audio" = 'sub'`);
      }
    }
  }

  const deletedRows = await tx.query<{
    id: string;
    animeId: string;
    seasonNumber: number;
    number: number;
    audio: string | null;
    hikariPlayerEpisodeId: string | null;
    thumbnail: string | null;
    updatedAt: string | Date | null;
  }>(
    `DELETE FROM "catalog_episode"
     WHERE ${conditions.join(" AND ")}
     RETURNING "id", "animeId", "seasonNumber", "number", "audio",
               "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
               "thumbnail", "updatedAt";`,
    params,
  );

  return deletedRows[0] ? mapRawMetadataRow(deletedRows[0]) : null;
}

/**
 * Exclui apenas os registros do escopo pertencentes a uma temporada específica de um anime.
 */
export async function deleteSeasonMetadataFromEpisodeDb(
  tx: Sql,
  animeId: string,
  seasonNumber: number,
): Promise<EpisodeDbMetadataRow[]> {
  const cleanAnimeId = animeId.trim();
  const cleanSeason = Math.trunc(seasonNumber);
  if (!cleanAnimeId || !Number.isFinite(cleanSeason) || cleanSeason < 1) {
    return [];
  }
  const rows = await tx.query<{
    id: string;
    animeId: string;
    seasonNumber: number;
    number: number;
    audio: string | null;
    hikariPlayerEpisodeId: string | null;
    thumbnail: string | null;
    updatedAt: string | Date | null;
  }>(
    `DELETE FROM "catalog_episode"
     WHERE "animeId" = $1 AND "seasonNumber" = $2
     RETURNING "id", "animeId", "seasonNumber", "number", "audio",
               "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
               "thumbnail", "updatedAt";`,
    [cleanAnimeId, cleanSeason],
  );
  return rows.map(mapRawMetadataRow);
}

/**
 * Lê os metadados autoritativos dos episódios no novo Neon para os `animeIds` informados.
 */
export async function getEpisodesMetadataForAnimeFromEpisodeDb(
  sql: Sql,
  candidateAnimeIds: ReadonlyArray<string>,
): Promise<EpisodeDbMetadataRow[]> {
  const ids = Array.from(
    new Set(
      candidateAnimeIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    ),
  );
  if (ids.length === 0) return [];

  const rows = await sql.query<{
    id: string;
    animeId: string;
    seasonNumber: number;
    number: number;
    audio: string | null;
    hikariPlayerEpisodeId: string | null;
    thumbnail: string | null;
    updatedAt: string | Date | null;
  }>(
    `SELECT "id", "animeId", "seasonNumber", "number", "audio",
            "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
            "thumbnail", "updatedAt"
     FROM "catalog_episode"
     WHERE "animeId" = ANY($1::text[])
     ORDER BY "seasonNumber" ASC, "number" ASC;`,
    [ids],
  );
  return rows.map(mapRawMetadataRow);
}

export const EPISODE_DB_LOOKUP_CHUNK_SIZE = 1000;

/**
 * Lê os metadados autoritativos dos episódios no novo Neon a partir de uma lista de IDs,
 * fatiando em lotes determinísticos para evitar limites de parâmetros/memória SQL.
 */
export async function getEpisodesMetadataByIdsFromEpisodeDb(
  sql: Sql,
  episodeIds: ReadonlyArray<string>,
  options?: { chunkSize?: number },
): Promise<EpisodeDbMetadataRow[]> {
  const ids = Array.from(
    new Set(
      episodeIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    ),
  );
  if (ids.length === 0) return [];

  const rawChunkSize = options?.chunkSize;
  const chunkSize =
    typeof rawChunkSize === "number" &&
    Number.isFinite(rawChunkSize) &&
    rawChunkSize > 0
      ? Math.min(Math.trunc(rawChunkSize), 5000)
      : EPISODE_DB_LOOKUP_CHUNK_SIZE;

  const results: EpisodeDbMetadataRow[] = [];
  for (let start = 0; start < ids.length; start += chunkSize) {
    const chunk = ids.slice(start, start + chunkSize);
    const rows = await sql.query<{
      id: string;
      animeId: string;
      seasonNumber: number;
      number: number;
      audio: string | null;
      hikariPlayerEpisodeId: string | null;
      thumbnail: string | null;
      updatedAt: string | Date | null;
    }>(
      `SELECT "id", "animeId", "seasonNumber", "number", "audio",
              "hikari_player_episode_id" AS "hikariPlayerEpisodeId",
              "thumbnail", "updatedAt"
       FROM "catalog_episode"
       WHERE "id" = ANY($1::text[]);`,
      [chunk],
    );
    for (const row of rows) {
      results.push(mapRawMetadataRow(row));
    }
  }
  return results;
}

/**
 * Retorna os IDs de episódios no HIKARI EPISODE STORAGE que possuem `hikari_player_episode_id`
 * válido (opcionalmente filtrando por `animeIds`).
 */
export async function getEpisodeIdsWithHikariPlayerFromEpisodeDb(
  sql: Sql,
  animeIds?: ReadonlyArray<string>,
): Promise<string[]> {
  let rows: Array<{ id: string; hikariPlayerEpisodeId: string | null }>;
  if (Array.isArray(animeIds)) {
    const cleanAnimeIds = Array.from(
      new Set(
        animeIds
          .map((id) => (typeof id === "string" ? id.trim() : ""))
          .filter(Boolean),
      ),
    );
    if (cleanAnimeIds.length === 0) return [];
    rows = await sql.query<{ id: string; hikariPlayerEpisodeId: string | null }>(
      `SELECT "id", "hikari_player_episode_id" AS "hikariPlayerEpisodeId"
       FROM "catalog_episode"
       WHERE "animeId" = ANY($1::text[])
         AND "hikari_player_episode_id" IS NOT NULL
         AND BTRIM("hikari_player_episode_id") <> '';`,
      [cleanAnimeIds],
    );
  } else {
    rows = await sql.query<{ id: string; hikariPlayerEpisodeId: string | null }>(
      `SELECT "id", "hikari_player_episode_id" AS "hikariPlayerEpisodeId"
       FROM "catalog_episode"
       WHERE "hikari_player_episode_id" IS NOT NULL
         AND BTRIM("hikari_player_episode_id") <> '';`,
    );
  }

  return rows
    .filter((row) => {
      const validation = validateHikariPlayerEpisodeId(row.hikariPlayerEpisodeId);
      return validation.valid && Boolean(validation.value);
    })
    .map((row) => row.id)
    .filter(Boolean);
}

/**
 * Persiste `show_in_recent` no novo Neon (propriedade do anime, nunca duplicada nos episódios).
 * Somente executa escrita quando `showInRecent` é estritamente boolean.
 */
export async function upsertAnimeShowInRecentInEpisodeDb(
  tx: Sql,
  animeId: string,
  showInRecent: boolean,
  animeTitle?: string | null,
): Promise<{ animeId: string; showInRecent: boolean }> {
  const cleanId = animeId.trim();
  if (!cleanId) {
    throw new EpisodeMetadataConflictError(
      "Identificador 'animeId' é obrigatório para persistir showInRecent.",
      "INVALID_ANIME_ID",
    );
  }
  if (typeof showInRecent !== "boolean") {
    throw new EpisodeMetadataConflictError(
      "showInRecent deve ser estritamente boolean (true ou false).",
      "INVALID_SHOW_IN_RECENT",
    );
  }
  const minimalTitle = (typeof animeTitle === "string" && animeTitle.trim()) || cleanId;

  const rows = await tx.query<{ id: string; showInRecent: unknown }>(
    `INSERT INTO "catalog_anime" ("id", "title", "show_in_recent", "createdAt", "updatedAt")
     VALUES ($1, $2, $3::boolean, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT ("id") DO UPDATE
     SET "show_in_recent" = EXCLUDED."show_in_recent",
         "updatedAt" = CURRENT_TIMESTAMP
     RETURNING "id", "show_in_recent" AS "showInRecent";`,
    [cleanId, minimalTitle, showInRecent],
  );

  const parsed = parseOptionalBoolean(rows[0]?.showInRecent);
  return {
    animeId: rows[0]?.id ?? cleanId,
    showInRecent: typeof parsed === "boolean" ? parsed : showInRecent,
  };
}

/**
 * Lê `show_in_recent` autoritativo de um anime no novo Neon.
 * Retorna `undefined` quando não há registro no novo Neon (sem assumir `true`).
 */
export async function getAnimeShowInRecentFromEpisodeDb(
  sql: Sql,
  animeId: string,
): Promise<boolean | undefined> {
  const cleanId = animeId.trim();
  if (!cleanId) return undefined;

  const rows = await sql.query<{ showInRecent: unknown }>(
    `SELECT "show_in_recent" AS "showInRecent"
     FROM "catalog_anime"
     WHERE "id" = $1
     LIMIT 1;`,
    [cleanId],
  );
  return parseOptionalBoolean(rows[0]?.showInRecent);
}

/**
 * Lê um mapa `animeId -> show_in_recent` autoritativo no novo Neon.
 */
export async function getAnimesShowInRecentMapFromEpisodeDb(
  sql: Sql,
  animeIds: ReadonlyArray<string>,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  const ids = Array.from(
    new Set(
      animeIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    ),
  );
  if (ids.length === 0) return result;

  const rows = await sql.query<{ id: string; showInRecent: unknown }>(
    `SELECT "id", "show_in_recent" AS "showInRecent"
     FROM "catalog_anime"
     WHERE "id" = ANY($1::text[]);`,
    [ids],
  );

  for (const row of rows) {
    const parsed = parseOptionalBoolean(row.showInRecent);
    if (typeof parsed === "boolean") {
      result.set(row.id, parsed);
    }
  }
  return result;
}

export interface ShowInRecentAuthoritativeState {
  enabledIds: string[];
  enabledSet: Set<string>;
  disabledSet: Set<string>;
  enabledIdsKey: string;
}

/**
 * Lê o estado autoritativo completo de `show_in_recent` no novo Neon.
 * Não usa fallback nem assume `true` para registros ausentes ou `null`.
 */
export async function getShowInRecentStateFromEpisodeDb(
  sql: Sql,
): Promise<ShowInRecentAuthoritativeState> {
  const rows = await sql.query<{ id: string; showInRecent: unknown }>(
    `SELECT "id", "show_in_recent" AS "showInRecent"
     FROM "catalog_anime"
     WHERE "show_in_recent" IS NOT NULL;`,
  );

  const enabledSet = new Set<string>();
  const disabledSet = new Set<string>();
  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (!id) continue;
    const parsed = parseOptionalBoolean(row.showInRecent);
    if (parsed === true) {
      enabledSet.add(id);
    } else if (parsed === false) {
      disabledSet.add(id);
    }
  }

  const enabledIds = Array.from(enabledSet).sort();
  return {
    enabledIds,
    enabledSet,
    disabledSet,
    enabledIdsKey: enabledIds.join("\n"),
  };
}

/**
 * Aplica overlay autoritativo do HIKARI EPISODE STORAGE sobre episódios vindos de Turso/HIKARI ADMIN.
 * `hikariPlayerEpisodeId` nunca é preservado do registro antigo quando o EPISODE STORAGE não confirma
 * um ID válido (validado via `validateHikariPlayerEpisodeId`).
 * Thumbnail e áudio autoritativos têm prioridade sobre os valores recebidos.
 */
export function applyAuthoritativeEpisodeOverlay<
  T extends {
    id: string;
    animeId?: string;
    seasonNumber?: number;
    number: number;
    audio?: string | null;
    hikariPlayerEpisodeId?: string | null;
    thumbnail?: string | null;
  },
>(
  episodes: ReadonlyArray<T>,
  authoritativeRows: ReadonlyArray<EpisodeDbMetadataRow>,
): T[] {
  const byId = new Map<string, EpisodeDbMetadataRow>();
  const bySlot = new Map<string, EpisodeDbMetadataRow>();
  for (const row of authoritativeRows) {
    byId.set(row.id, row);
    const audioKey = toAudioSlotKey(normalizeEpisodeAudio(row.audio));
    bySlot.set(`${row.animeId}::${row.seasonNumber}::${row.number}::${audioKey}`, row);
  }

  return episodes.map((ep) => {
    const epAudioKey = toAudioSlotKey(normalizeEpisodeAudio(ep.audio));
    const slotKey = ep.animeId
      ? `${ep.animeId}::${ep.seasonNumber ?? 1}::${ep.number}::${epAudioKey}`
      : "";
    const auth = byId.get(ep.id) ?? (slotKey ? bySlot.get(slotKey) : undefined);

    const incomingHikari =
      typeof ep.hikariPlayerEpisodeId === "string" && ep.hikariPlayerEpisodeId.trim()
        ? ep.hikariPlayerEpisodeId.trim()
        : null;
    const incomingThumb =
      typeof ep.thumbnail === "string" && ep.thumbnail.trim()
        ? ep.thumbnail.trim()
        : null;

    if (!auth) {
      return {
        ...ep,
        hikariPlayerEpisodeId: null,
      };
    }

    const validation = validateHikariPlayerEpisodeId(auth.hikariPlayerEpisodeId);
    let nextHikari: string | null = null;
    if (!validation.valid) {
      console.warn(
        `[episode-persistence] hikariPlayerEpisodeId inválido no HIKARI EPISODE STORAGE para episódio "${ep.id}": descartando associação.`,
      );
      nextHikari = null;
    } else {
      nextHikari = validation.value;
    }

    if (nextHikari && incomingHikari && nextHikari !== incomingHikari) {
      console.warn(
        `[episode-persistence] Conflito em hikariPlayerEpisodeId para episódio "${ep.id}": preservando valor autoritativo do HIKARI EPISODE STORAGE.`,
      );
    }
    if (auth.thumbnail && incomingThumb && auth.thumbnail !== incomingThumb) {
      console.warn(
        `[episode-persistence] Conflito em thumbnail para episódio "${ep.id}": preservando valor autoritativo do HIKARI EPISODE STORAGE.`,
      );
    }

    const nextThumb =
      auth.thumbnail !== null
        ? auth.thumbnail
        : incomingThumb ?? null;
    const nextAudio = auth.audio ?? ep.audio ?? null;

    return {
      ...ep,
      hikariPlayerEpisodeId: nextHikari,
      thumbnail: nextThumb,
      audio: nextAudio,
    };
  });
}

/**
 * Resolve `showInRecent` dando prioridade absoluta ao novo Neon quando houver registro.
 */
export function applyAuthoritativeShowInRecent(
  animeId: string,
  fallbackValue: boolean | undefined,
  authoritativeMap: ReadonlyMap<string, boolean>,
): boolean | undefined {
  if (authoritativeMap.has(animeId)) {
    return authoritativeMap.get(animeId);
  }
  return fallbackValue;
}

#!/usr/bin/env node

/**
 * Hikari Principal — Importação em lote de Episódios Recentes (Mínimo)
 *
 * Origem (somente leitura): HIKARI_EPISODE_DATABASE_URL (HIKARI EPISODE STORAGE)
 * Destino (upsert seguro):  DATABASE_URL_CORE_2 (HIKARI CORE 2)
 *
 * USO:
 *   # Diagnóstico somente leitura (padrão, zero escritas):
 *   node scripts/import-recent-episodes-to-core2.mjs --check
 *   node scripts/import-recent-episodes-to-core2.mjs --dry-run
 *
 *   # Importação real (somente colunas mínimas; nunca apaga origem nem limpa IDs):
 *   node scripts/import-recent-episodes-to-core2.mjs --apply --confirm-target=DATABASE_URL_CORE_2
 *
 * GARANTIAS:
 * - Lê APENAS: id, animeId, seasonNumber, number, audio, hikari_player_episode_id,
 *   thumbnail, published, publishedAt, updatedAt.
 * - NÃO importa URLs de vídeo nem legendas.
 * - NÃO apaga nem modifica registros da origem.
 * - NÃO limpa hikari_player_episode_id ou thumbnail já preenchidos no CORE 2.
 * - Preserva o `id` existente no CORE 2 ao casar por (animeId, seasonNumber, number, audio).
 * - Bloqueia colisão entre DATABASE_URL_CORE_2 e outros bancos do ecossistema.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  normalizePostgresConnection,
  sanitizeMessage,
} from "./bootstrap-core2.mjs";

export class ImportRecentEpisodesError extends Error {
  constructor(message) {
    super(message);
    this.name = "ImportRecentEpisodesError";
  }
}

export const DEFAULT_SYNC_SOURCE = "episode_storage_import";

export const ALLOWED_SOURCE_COLUMNS = Object.freeze([
  "id",
  "animeId",
  "seasonNumber",
  "number",
  "audio",
  "hikari_player_episode_id",
  "thumbnail",
  "published",
  "publishedAt",
  "updatedAt",
]);

const REQUIRED_SOURCE_COLUMNS = ["id", "animeId", "seasonNumber", "number"];

const ISOLATED_OTHER_ENV_VARS = [
  "DATABASE_URL",
  "DATABASE_URL_PROFILE",
  "DATABASE_URL_SOCIAL",
  "DATABASE_URL_COMMENTS",
];

const HIKARI_PLAYER_EPISODE_ID_MAX_LENGTH = 128;
const VALID_PLAYER_ID_CHARS_REGEX = /^[A-Za-z0-9._-]+$/;
const URL_SCHEME_OR_PREFIX_REGEX = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const LIKELY_DOMAIN_REGEX =
  /(?:hikari-player|hikariplayer|\.(?:vercel\.app|cc\.cd|com|net|org|io|dev|app|tv|br|me|co|xyz)(?:$|[:/?#]))/i;

export function parseImportRecentEpisodesArgs(argv = []) {
  let mode = "check";
  let confirmTarget = null;
  let limit = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check" || arg === "--dry-run" || arg === "--status") {
      mode = "check";
    } else if (arg === "--apply") {
      mode = "apply";
    } else if (arg.startsWith("--confirm-target=")) {
      confirmTarget = arg.slice("--confirm-target=".length).trim();
    } else if (arg.startsWith("--limit=")) {
      const parsed = Number.parseInt(arg.slice("--limit=".length).trim(), 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new ImportRecentEpisodesError(
          "Valor inválido para --limit. Use um inteiro >= 1.",
        );
      }
      limit = parsed;
    } else {
      throw new ImportRecentEpisodesError(`Argumento desconhecido: ${arg}`);
    }
  }

  if (mode === "apply" && confirmTarget !== "DATABASE_URL_CORE_2") {
    throw new ImportRecentEpisodesError(
      "BLOQUEIO: --apply exige confirmação explícita --confirm-target=DATABASE_URL_CORE_2.",
    );
  }

  return { mode, confirmTarget, limit };
}

export function validateSourceAndTargetEnv(env = process.env) {
  const source = normalizePostgresConnection(
    env.HIKARI_EPISODE_DATABASE_URL,
    "HIKARI_EPISODE_DATABASE_URL",
  );
  const target = normalizePostgresConnection(
    env.DATABASE_URL_CORE_2,
    "DATABASE_URL_CORE_2",
  );

  if (source.signature === target.signature) {
    throw new ImportRecentEpisodesError(
      "BLOQUEIO: HIKARI_EPISODE_DATABASE_URL e DATABASE_URL_CORE_2 apontam para o mesmo banco.",
    );
  }

  for (const envName of ISOLATED_OTHER_ENV_VARS) {
    const raw = env[envName];
    if (!raw || !String(raw).trim()) continue;
    let parsed;
    try {
      parsed = normalizePostgresConnection(raw, envName);
    } catch {
      continue;
    }
    if (parsed.signature === target.signature) {
      throw new ImportRecentEpisodesError(
        `BLOQUEIO DE COLISÃO: DATABASE_URL_CORE_2 aponta para o mesmo endpoint/banco de ${envName}.`,
      );
    }
  }

  return { source, target };
}

function normalizeAudioValue(raw) {
  if (raw === undefined || raw === null) return { valid: true, value: null };
  const clean = String(raw).trim().toLowerCase();
  if (!clean) return { valid: true, value: null };
  if (clean === "sub" || clean === "legendado") return { valid: true, value: "sub" };
  if (clean === "dub" || clean === "dublado") return { valid: true, value: "dub" };
  return { valid: false, value: null };
}

function normalizePlayerEpisodeId(raw) {
  if (raw === undefined || raw === null) return { valid: true, value: null };
  if (typeof raw !== "string") return { valid: false, value: null };
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true, value: null };
  if (trimmed.length > HIKARI_PLAYER_EPISODE_ID_MAX_LENGTH) {
    return { valid: false, value: null };
  }
  if (
    URL_SCHEME_OR_PREFIX_REGEX.test(trimmed) ||
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes(":") ||
    trimmed.includes("@") ||
    LIKELY_DOMAIN_REGEX.test(trimmed) ||
    /\s/.test(trimmed) ||
    trimmed.includes("..") ||
    !VALID_PLAYER_ID_CHARS_REGEX.test(trimmed)
  ) {
    return { valid: false, value: null };
  }
  return { valid: true, value: trimmed };
}

function toIsoOrNull(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw.toISOString();
  }
  const parsed = new Date(String(raw));
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function normalizeOptionalString(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  return trimmed ? trimmed : null;
}

function slotKey(animeId, seasonNumber, number, audio) {
  return `${animeId}::s${seasonNumber}::n${number}::a${audio ?? ""}`;
}

async function listTableColumns(client, tableName) {
  const res = await client.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1;`,
    [tableName],
  );
  return new Set((res.rows ?? []).map((r) => r.column_name));
}

function buildMinimalSourceSelect(sourceColumns, limit) {
  const missingRequired = REQUIRED_SOURCE_COLUMNS.filter(
    (col) => !sourceColumns.has(col),
  );
  if (missingRequired.length > 0) {
    throw new ImportRecentEpisodesError(
      `Colunas obrigatórias ausentes em public.catalog_episode na origem: ${missingRequired.join(", ")}.`,
    );
  }

  const selectExprs = ALLOWED_SOURCE_COLUMNS.map((col) => {
    if (sourceColumns.has(col)) {
      return `"${col}"`;
    }
    if (col === "published") {
      return `true AS "published"`;
    }
    return `NULL AS "${col}"`;
  });

  const orderBy = sourceColumns.has("publishedAt")
    ? `ORDER BY "publishedAt" ASC NULLS LAST, "id" ASC`
    : `ORDER BY "id" ASC`;

  const limitClause =
    limit !== null && Number.isInteger(limit) && limit > 0
      ? ` LIMIT ${limit}`
      : "";

  return `SELECT ${selectExprs.join(", ")} FROM "catalog_episode" ${orderBy}${limitClause};`;
}

function normalizeSourceRow(raw) {
  const id = normalizeOptionalString(raw.id);
  const animeId = normalizeOptionalString(raw.animeId);
  const seasonNumber = Number(raw.seasonNumber);
  const number = Number(raw.number);

  if (!id || !animeId) {
    return { valid: false, reason: "missing_id_or_anime" };
  }
  if (!Number.isInteger(seasonNumber) || seasonNumber < 1) {
    return { valid: false, reason: "invalid_season" };
  }
  if (!Number.isInteger(number) || number < 0) {
    return { valid: false, reason: "invalid_number" };
  }

  const audioCheck = normalizeAudioValue(raw.audio);
  if (!audioCheck.valid) {
    return { valid: false, reason: "invalid_audio" };
  }

  const playerIdCheck = normalizePlayerEpisodeId(raw.hikari_player_episode_id);
  const thumbnail = normalizeOptionalString(raw.thumbnail);
  const published =
    typeof raw.published === "boolean" ? raw.published : raw.published !== 0;
  const publishedAt = toIsoOrNull(raw.publishedAt);

  return {
    valid: true,
    invalidPlayerId: !playerIdCheck.valid,
    row: {
      id,
      animeId,
      seasonNumber,
      number,
      audio: audioCheck.value,
      hikariPlayerEpisodeId: playerIdCheck.value,
      thumbnail,
      published,
      publishedAt,
    },
  };
}

function computeMergedValues(existing, incoming) {
  const mergedAudio = incoming.audio ?? existing.audio ?? null;
  const mergedPlayerId =
    existing.hikari_player_episode_id?.trim() ||
    incoming.hikariPlayerEpisodeId ||
    null;
  const mergedThumbnail =
    incoming.thumbnail ?? existing.thumbnail?.trim() ?? null;
  const mergedPublished = Boolean(incoming.published);

  const changed =
    existing.animeId !== incoming.animeId ||
    Number(existing.seasonNumber) !== incoming.seasonNumber ||
    Number(existing.number) !== incoming.number ||
    (existing.audio ?? null) !== mergedAudio ||
    (existing.hikari_player_episode_id?.trim() || null) !== mergedPlayerId ||
    (existing.thumbnail?.trim() || null) !== mergedThumbnail ||
    Boolean(existing.published) !== mergedPublished;

  return {
    mergedAudio,
    mergedPlayerId,
    mergedThumbnail,
    mergedPublished,
    changed,
  };
}

export async function runImportRecentEpisodesToCore2(options = {}) {
  const env = options.env ?? process.env;
  const mode = options.mode ?? "check";
  const confirmTarget = options.confirmTarget ?? null;
  const limit = options.limit ?? null;
  const syncSource = options.syncSource ?? DEFAULT_SYNC_SOURCE;

  if (mode === "apply" && confirmTarget !== "DATABASE_URL_CORE_2") {
    throw new ImportRecentEpisodesError(
      "BLOQUEIO: modo apply exige confirmTarget='DATABASE_URL_CORE_2'.",
    );
  }

  let sourceClient = options.sourceClientOverride ?? null;
  let targetClient = options.targetClientOverride ?? null;
  let ownsSource = false;
  let ownsTarget = false;
  const secrets = [
    env.HIKARI_EPISODE_DATABASE_URL,
    env.DATABASE_URL_CORE_2,
    env.DATABASE_URL,
    env.DATABASE_URL_PROFILE,
    env.DATABASE_URL_SOCIAL,
    env.DATABASE_URL_COMMENTS,
  ].filter(Boolean);

  try {
    if (!sourceClient || !targetClient) {
      const { source, target } = validateSourceAndTargetEnv(env);
      const { Client } = pg;
      if (!sourceClient) {
        sourceClient = new Client({
          connectionString: source.trimmed,
          ssl: { rejectUnauthorized: false },
          statement_timeout: 30000,
        });
        await sourceClient.connect();
        ownsSource = true;
      }
      if (!targetClient) {
        targetClient = new Client({
          connectionString: target.trimmed,
          ssl: { rejectUnauthorized: false },
          statement_timeout: 30000,
        });
        await targetClient.connect();
        ownsTarget = true;
      }
    }

    if (ownsSource) {
      await sourceClient.query("BEGIN READ ONLY;");
    }

    const sourceCols = await listTableColumns(sourceClient, "catalog_episode");
    if (sourceCols.size === 0) {
      throw new ImportRecentEpisodesError(
        'Tabela "public.catalog_episode" não encontrada na origem HIKARI_EPISODE_DATABASE_URL.',
      );
    }

    const targetCols = await listTableColumns(targetClient, "catalog_episode");
    const requiredTargetCols = [
      "id",
      "animeId",
      "seasonNumber",
      "number",
      "audio",
      "hikari_player_episode_id",
      "thumbnail",
      "published",
      "publishedAt",
      "sync_source",
      "synced_at",
      "updatedAt",
    ];
    const missingTargetCols = requiredTargetCols.filter(
      (col) => !targetCols.has(col),
    );
    if (missingTargetCols.length > 0) {
      throw new ImportRecentEpisodesError(
        `Schema mínimo ausente em DATABASE_URL_CORE_2 (aplique migrations/core2/0003_recent_episodes_minimal.sql primeiro). Colunas ausentes: ${missingTargetCols.join(", ")}.`,
      );
    }

    const selectSql = buildMinimalSourceSelect(sourceCols, limit);
    const sourceRes = await sourceClient.query(selectSql);
    const sourceRows = sourceRes.rows ?? [];

    if (ownsSource) {
      await sourceClient.query("COMMIT;");
    }

    const targetRes = await targetClient.query(
      `SELECT
         "id", "animeId", "seasonNumber", "number", "audio",
         "hikari_player_episode_id", "thumbnail", "published", "publishedAt"
       FROM "catalog_episode";`,
    );

    const existingById = new Map();
    const existingBySlot = new Map();
    for (const row of targetRes.rows ?? []) {
      existingById.set(row.id, row);
      existingBySlot.set(
        slotKey(row.animeId, Number(row.seasonNumber), Number(row.number), row.audio ?? null),
        row,
      );
    }

    const report = {
      mode,
      target: "DATABASE_URL_CORE_2",
      read: sourceRows.length,
      imported: 0,
      updated: 0,
      ignored: 0,
      unchanged: 0,
      wouldImport: 0,
      wouldUpdate: 0,
      invalidPlayerIdsSkipped: 0,
      preservedExistingPlayerIds: 0,
      sourceColumnsSelected: [...ALLOWED_SOURCE_COLUMNS],
    };

    for (const rawRow of sourceRows) {
      const normalized = normalizeSourceRow(rawRow);
      if (!normalized.valid) {
        report.ignored += 1;
        continue;
      }
      if (normalized.invalidPlayerId) {
        report.invalidPlayerIdsSkipped += 1;
      }

      const incoming = normalized.row;
      const existing =
        existingById.get(incoming.id) ??
        existingBySlot.get(
          slotKey(incoming.animeId, incoming.seasonNumber, incoming.number, incoming.audio),
        ) ??
        null;

      if (!existing) {
        if (mode === "check") {
          report.wouldImport += 1;
          existingById.set(incoming.id, {
            id: incoming.id,
            animeId: incoming.animeId,
            seasonNumber: incoming.seasonNumber,
            number: incoming.number,
            audio: incoming.audio,
            hikari_player_episode_id: incoming.hikariPlayerEpisodeId,
            thumbnail: incoming.thumbnail,
            published: incoming.published,
            publishedAt: incoming.publishedAt,
          });
          existingBySlot.set(
            slotKey(incoming.animeId, incoming.seasonNumber, incoming.number, incoming.audio),
            existingById.get(incoming.id),
          );
          continue;
        }

        await targetClient.query(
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
             "audio" = COALESCE(EXCLUDED."audio", "catalog_episode"."audio"),
             "hikari_player_episode_id" = COALESCE(
               NULLIF(BTRIM("catalog_episode"."hikari_player_episode_id"), ''),
               EXCLUDED."hikari_player_episode_id"
             ),
             "thumbnail" = COALESCE(EXCLUDED."thumbnail", "catalog_episode"."thumbnail"),
             "published" = EXCLUDED."published",
             "publishedAt" = COALESCE($9::timestamptz, "catalog_episode"."publishedAt"),
             "sync_source" = EXCLUDED."sync_source",
             "synced_at" = CURRENT_TIMESTAMP,
             "updatedAt" = CURRENT_TIMESTAMP;`,
          [
            incoming.id,
            incoming.animeId,
            incoming.seasonNumber,
            incoming.number,
            incoming.audio,
            incoming.hikariPlayerEpisodeId,
            incoming.thumbnail,
            incoming.published,
            incoming.publishedAt,
            syncSource,
          ],
        );

        const insertedRecord = {
          id: incoming.id,
          animeId: incoming.animeId,
          seasonNumber: incoming.seasonNumber,
          number: incoming.number,
          audio: incoming.audio,
          hikari_player_episode_id: incoming.hikariPlayerEpisodeId,
          thumbnail: incoming.thumbnail,
          published: incoming.published,
          publishedAt: incoming.publishedAt,
        };
        existingById.set(incoming.id, insertedRecord);
        existingBySlot.set(
          slotKey(incoming.animeId, incoming.seasonNumber, incoming.number, incoming.audio),
          insertedRecord,
        );
        report.imported += 1;
        continue;
      }

      if (
        existing.hikari_player_episode_id?.trim() &&
        (!incoming.hikariPlayerEpisodeId ||
          incoming.hikariPlayerEpisodeId !== existing.hikari_player_episode_id.trim())
      ) {
        report.preservedExistingPlayerIds += 1;
      }

      const merged = computeMergedValues(existing, incoming);
      if (!merged.changed) {
        report.unchanged += 1;
        report.ignored += 1;
        continue;
      }

      if (mode === "check") {
        report.wouldUpdate += 1;
        continue;
      }

      await targetClient.query(
        `UPDATE "catalog_episode"
         SET
           "animeId" = $2,
           "seasonNumber" = $3,
           "number" = $4,
           "audio" = COALESCE($5, "audio"),
           "hikari_player_episode_id" = COALESCE(
             NULLIF(BTRIM("hikari_player_episode_id"), ''),
             $6
           ),
           "thumbnail" = COALESCE($7, "thumbnail"),
           "published" = $8,
           "publishedAt" = COALESCE($9::timestamptz, "publishedAt"),
           "sync_source" = $10,
           "synced_at" = CURRENT_TIMESTAMP,
           "updatedAt" = CURRENT_TIMESTAMP
         WHERE "id" = $1;`,
        [
          existing.id,
          incoming.animeId,
          incoming.seasonNumber,
          incoming.number,
          merged.mergedAudio,
          merged.mergedPlayerId,
          merged.mergedThumbnail,
          merged.mergedPublished,
          incoming.publishedAt,
          syncSource,
        ],
      );

      existing.audio = merged.mergedAudio;
      existing.hikari_player_episode_id = merged.mergedPlayerId;
      existing.thumbnail = merged.mergedThumbnail;
      existing.published = merged.mergedPublished;
      report.updated += 1;
    }

    return report;
  } catch (err) {
    if (err instanceof ImportRecentEpisodesError) throw err;
    throw new ImportRecentEpisodesError(sanitizeMessage(err, secrets));
  } finally {
    if (ownsSource && sourceClient) {
      await sourceClient.end().catch(() => {});
    }
    if (ownsTarget && targetClient) {
      await targetClient.end().catch(() => {});
    }
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  (async () => {
    const args = parseImportRecentEpisodesArgs(process.argv.slice(2));
    const report = await runImportRecentEpisodesToCore2({
      mode: args.mode,
      confirmTarget: args.confirmTarget,
      limit: args.limit,
    });
    console.log(JSON.stringify(report, null, 2));
  })().catch((err) => {
    const message = sanitizeMessage(err, [
      process.env.HIKARI_EPISODE_DATABASE_URL,
      process.env.DATABASE_URL_CORE_2,
      process.env.DATABASE_URL,
      process.env.DATABASE_URL_PROFILE,
      process.env.DATABASE_URL_SOCIAL,
      process.env.DATABASE_URL_COMMENTS,
    ]);
    console.error(`[import-recent-episodes-to-core2] ${message}`);
    process.exit(1);
  });
}

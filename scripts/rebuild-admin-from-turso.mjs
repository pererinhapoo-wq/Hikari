#!/usr/bin/env node

/**
 * Hikari Principal — Reconstrução Segura e Isolada do HIKARI ADMIN a partir do Turso
 *
 * Origem (SOMENTE LEITURA): TURSO_CATALOG_DATABASE_URL + TURSO_CATALOG_AUTH_TOKEN
 * Destino (ESCRITA apenas em --apply): HIKARI_ADMIN_DATABASE_URL
 * Comparação opcional (SOMENTE LEITURA): HIKARI_EPISODE_DATABASE_URL
 *
 * Regras absolutas:
 * - Nunca faz fallback para DATABASE_URL.
 * - Nunca escreve no Turso nem no HIKARI EPISODE STORAGE.
 * - Nunca executa DELETE, TRUNCATE, UPDATE, migrations ou sincronização reversa.
 * - Modo padrão: --dry-run (nenhuma escrita).
 * - --apply exige --confirm-target=HIKARI_ADMIN_DATABASE_URL explicitamente.
 *
 * USO:
 *   node scripts/rebuild-admin-from-turso.mjs
 *   node scripts/rebuild-admin-from-turso.mjs --dry-run
 *   node scripts/rebuild-admin-from-turso.mjs --apply --confirm-target=HIKARI_ADMIN_DATABASE_URL
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClient as createLibsqlClient } from "@libsql/client/web";
import pg from "pg";
import { assertReadOnlyQuery } from "./audit-admin-migration.mjs";
import {
  ISOLATED_ADMIN_GUARD_VARS,
  normalizePostgresConnection,
  sanitizeMessage,
} from "./bootstrap-admin-db.mjs";

export class RebuildAdminError extends Error {
  constructor(message, details = null) {
    super(message);
    this.name = "RebuildAdminError";
    if (details) this.details = details;
  }
}

export const REBUILD_ENTITY_ORDER = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "episode_sources",
  "catalog_anime_id_alias",
  "anime_alias",
];

export const REBUILD_ADMIN_LOCK_ID = "884192038481";
export const DEFAULT_BATCH_SIZE = 100;
export const MAX_BATCH_SIZE = 500;
export const CONFIRM_TARGET_VALUE = "HIKARI_ADMIN_DATABASE_URL";

export const IGNORED_TURSO_INTERNAL_PATTERNS = [
  /^catalog_anime_fts(?:_|$)/i,
  /^_turso_migrations$/i,
  /^turso_sync_state$/i,
];

export const UNRECOVERABLE_FROM_TURSO = [
  "catalog_anime.manual_fields (definido como '{}' na reconstrução)",
  "catalog_episode.authorId (definido como NULL na reconstrução)",
  "catalog_anime_recent_badges (tabela inexistente no Turso)",
  "admin_settings (tabela inexistente no Turso)",
  "episódios despublicados (published = false) nunca sincronizados ao Turso",
  "episode_sources de episódios despublicados",
];

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const WRITE_OR_DDL_SQL_REGEX =
  /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|REPLACE|UPSERT|MERGE|CREATE|ALTER|DROP|GRANT|REVOKE|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|CALL|COPY|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

const TURSO_REQUIRED_COLUMNS = {
  catalog_anime: [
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
  ],
  catalog_season: ["animeId", "number", "title", "position", "createdAt"],
  catalog_episode: [
    "id",
    "animeId",
    "seasonNumber",
    "number",
    "title",
    "thumbnail",
    "duration",
    "synopsis",
    "videoUrl",
    "videoUrl2",
    "videoUrl3",
    "videoUrl4",
    "videoUrl5",
    "hikari_player_episode_id",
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
  ],
  episode_sources: [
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
  ],
  catalog_anime_id_alias: [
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
  ],
  anime_alias: ["anime_id", "alias", "alias_norm"],
};

const TURSO_OPTIONAL_COLUMNS = {
  catalog_anime: ["show_in_recent"],
};

const ADMIN_REQUIRED_COLUMNS = {
  catalog_anime: [...TURSO_REQUIRED_COLUMNS.catalog_anime, "manual_fields", "show_in_recent"],
  catalog_season: [...TURSO_REQUIRED_COLUMNS.catalog_season],
  catalog_episode: [...TURSO_REQUIRED_COLUMNS.catalog_episode, "authorId"],
  episode_sources: [...TURSO_REQUIRED_COLUMNS.episode_sources],
  catalog_anime_id_alias: [...TURSO_REQUIRED_COLUMNS.catalog_anime_id_alias],
  anime_alias: [...TURSO_REQUIRED_COLUMNS.anime_alias],
};

const CATALOG_ANIME_INSERT_COLUMNS = [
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
  "manual_fields",
  "archived_at",
  "episode_history",
  "country_of_origin",
  "duplicate_of_id",
  "show_in_recent",
  "createdAt",
  "updatedAt",
];

const CATALOG_ANIME_COMPARE_COLUMNS = CATALOG_ANIME_INSERT_COLUMNS.filter(
  (c) => c !== "manual_fields" && c !== "createdAt" && c !== "updatedAt",
);

const CATALOG_SEASON_INSERT_COLUMNS = [
  "animeId",
  "number",
  "title",
  "position",
  "createdAt",
];

const CATALOG_SEASON_COMPARE_COLUMNS = ["animeId", "number", "title", "position"];

const CATALOG_EPISODE_INSERT_COLUMNS = [
  "id",
  "animeId",
  "seasonNumber",
  "number",
  "title",
  "thumbnail",
  "duration",
  "synopsis",
  "videoUrl",
  "videoUrl2",
  "videoUrl3",
  "videoUrl4",
  "videoUrl5",
  "hikari_player_episode_id",
  "audio",
  "opening_start_seconds",
  "opening_end_seconds",
  "badge_lancamento",
  "badge_novo",
  "badge_final",
  "authorId",
  "published",
  "publishedAt",
  "createdAt",
  "updatedAt",
];

const CATALOG_EPISODE_COMPARE_COLUMNS = CATALOG_EPISODE_INSERT_COLUMNS.filter(
  (c) => c !== "authorId" && c !== "createdAt" && c !== "updatedAt",
);

const EPISODE_SOURCES_INSERT_COLUMNS = [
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
];

const EPISODE_SOURCES_COMPARE_COLUMNS = EPISODE_SOURCES_INSERT_COLUMNS.filter(
  (c) => c !== "created_at",
);

const ALIAS_ID_INSERT_COLUMNS = [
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
];

const ALIAS_ID_COMPARE_COLUMNS = ALIAS_ID_INSERT_COLUMNS.filter(
  (c) => c !== "created_at" && c !== "updated_at",
);

const ANIME_ALIAS_INSERT_COLUMNS = ["anime_id", "alias", "alias_norm"];
const ANIME_ALIAS_COMPARE_COLUMNS = ["anime_id", "alias", "alias_norm"];

const INSERT_COLUMN_CASTS = {
  catalog_anime: {
    genres: "::text[]",
    manual_fields: "::text[]",
    episode_history: "::jsonb",
    archived_at: "::timestamptz",
    createdAt: "::timestamptz",
    updatedAt: "::timestamptz",
  },
  catalog_season: {
    createdAt: "::timestamptz",
  },
  catalog_episode: {
    publishedAt: "::timestamptz",
    createdAt: "::timestamptz",
    updatedAt: "::timestamptz",
  },
  episode_sources: {
    id: "::uuid",
    last_checked_at: "::timestamptz",
    resolved_at: "::timestamptz",
    created_at: "::timestamptz",
  },
  catalog_anime_id_alias: {
    episode_history: "::jsonb",
    archived_at: "::timestamptz",
    created_at: "::timestamptz",
    updated_at: "::timestamptz",
  },
  anime_alias: {},
};

const CONFLICT_TARGETS = {
  catalog_anime: `("id")`,
  catalog_season: `("animeId", "number")`,
  catalog_episode: `("id")`,
  episode_sources: `("id")`,
  catalog_anime_id_alias: `("old_id")`,
  anime_alias: `("anime_id", "alias_norm")`,
};

function quoteIdent(ident) {
  if (typeof ident !== "string" || !/^[a-zA-Z0-9_]+$/.test(ident)) {
    throw new RebuildAdminError(`Identificador SQL inválido: ${String(ident)}`);
  }
  return `"${ident}"`;
}

export function assertTursoReadOnlyQuery(sql) {
  if (typeof sql !== "string" || !sql.trim()) {
    throw new RebuildAdminError("BLOQUEIO: Consulta Turso vazia.");
  }
  const trimmed = sql.trim();
  const isSelect = /^SELECT\b/i.test(trimmed);
  const isPragmaTableInfo = /^PRAGMA\s+table_info\s*\(\s*"[a-zA-Z0-9_]+"?\s*\)\s*;?$/i.test(
    trimmed,
  );
  if (
    (!isSelect && !isPragmaTableInfo) ||
    /;\s*\S/.test(trimmed) ||
    (isSelect && WRITE_OR_DDL_SQL_REGEX.test(trimmed))
  ) {
    throw new RebuildAdminError(
      "BLOQUEIO: Consulta não permitida no Turso (somente SELECT ou PRAGMA table_info).",
    );
  }
  return trimmed;
}

export function createReadOnlyTursoClient(rawClient) {
  if (!rawClient || typeof rawClient.execute !== "function") {
    throw new RebuildAdminError("Cliente Turso inválido.");
  }
  return Object.freeze({
    async execute(stmt) {
      const sqlText = typeof stmt === "string" ? stmt : stmt?.sql;
      const args = typeof stmt === "string" ? [] : stmt?.args ?? [];
      assertTursoReadOnlyQuery(sqlText);
      return rawClient.execute({ sql: sqlText, args });
    },
    async batch() {
      throw new RebuildAdminError("BLOQUEIO: batch() é proibido no cliente Turso somente leitura.");
    },
    async transaction() {
      throw new RebuildAdminError(
        "BLOQUEIO: transaction() é proibido no cliente Turso somente leitura.",
      );
    },
    async executeMultiple() {
      throw new RebuildAdminError(
        "BLOQUEIO: executeMultiple() é proibido no cliente Turso somente leitura.",
      );
    },
    close() {
      if (typeof rawClient.close === "function") return rawClient.close();
    },
  });
}

export function createReadOnlyEpisodeClient(rawClient) {
  if (!rawClient || typeof rawClient.query !== "function") {
    throw new RebuildAdminError("Cliente HIKARI EPISODE STORAGE inválido.");
  }
  return Object.freeze({
    async query(sqlText, params = []) {
      assertReadOnlyQuery(sqlText);
      return rawClient.query(sqlText, params);
    },
    release() {
      if (typeof rawClient.release === "function") return rawClient.release();
    },
  });
}

export function parseRebuildAdminArgs(argv = []) {
  let mode = "dry-run";
  let confirmTarget = null;
  let batchSize = DEFAULT_BATCH_SIZE;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      mode = "dry-run";
    } else if (arg === "--apply") {
      mode = "apply";
    } else if (arg.startsWith("--confirm-target=")) {
      confirmTarget = arg.slice("--confirm-target=".length).trim();
    } else if (arg.startsWith("--batch-size=")) {
      const rawSize = arg.slice("--batch-size=".length).trim();
      const parsed = Number(rawSize);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_BATCH_SIZE) {
        throw new RebuildAdminError(
          `BLOQUEIO: --batch-size deve ser um inteiro entre 1 e ${MAX_BATCH_SIZE}.`,
        );
      }
      batchSize = parsed;
    } else {
      throw new RebuildAdminError(`Argumento desconhecido: ${arg}`);
    }
  }

  if (mode === "apply" && confirmTarget !== CONFIRM_TARGET_VALUE) {
    throw new RebuildAdminError(
      `BLOQUEIO: --apply exige --confirm-target=${CONFIRM_TARGET_VALUE} explicitamente.`,
    );
  }

  return { mode, confirmTarget, batchSize };
}

export function normalizeTursoUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new RebuildAdminError("BLOQUEIO: TURSO_CATALOG_DATABASE_URL não está definida.");
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RebuildAdminError("BLOQUEIO: TURSO_CATALOG_DATABASE_URL não é uma URL válida.");
  }
  if (!["libsql:", "https:", "http:", "file:"].includes(parsed.protocol)) {
    throw new RebuildAdminError(
      "BLOQUEIO: TURSO_CATALOG_DATABASE_URL deve usar libsql://, https://, http:// ou file:.",
    );
  }
  return trimmed;
}

export function validateRebuildEnv(envObj = process.env, options = {}) {
  const requireTurso = options.requireTurso !== false;
  const requireAdmin = options.requireAdmin !== false;

  let tursoUrl = null;
  let tursoToken = null;
  if (requireTurso) {
    tursoUrl = normalizeTursoUrl(envObj.TURSO_CATALOG_DATABASE_URL);
    tursoToken = envObj.TURSO_CATALOG_AUTH_TOKEN?.trim() || "";
    if (!tursoToken && !tursoUrl.startsWith("file:")) {
      throw new RebuildAdminError("BLOQUEIO: TURSO_CATALOG_AUTH_TOKEN não está definida.");
    }
  }

  let adminTarget = null;
  const comparedGuards = [];
  if (requireAdmin) {
    adminTarget = normalizePostgresConnection(
      envObj.HIKARI_ADMIN_DATABASE_URL,
      "HIKARI_ADMIN_DATABASE_URL",
    );
    for (const guardVar of ISOLATED_ADMIN_GUARD_VARS) {
      const rawGuard = envObj[guardVar];
      if (!rawGuard || !rawGuard.trim()) continue;
      const other = normalizePostgresConnection(rawGuard, guardVar);
      comparedGuards.push(guardVar);
      if (adminTarget.trimmed === other.trimmed || adminTarget.signature === other.signature) {
        throw new RebuildAdminError(
          `BLOQUEIO DE ISOLAMENTO: HIKARI_ADMIN_DATABASE_URL não pode apontar para o mesmo endpoint/banco de ${guardVar}.`,
        );
      }
    }
  }

  let episodeTarget = null;
  if (envObj.HIKARI_EPISODE_DATABASE_URL?.trim()) {
    episodeTarget = normalizePostgresConnection(
      envObj.HIKARI_EPISODE_DATABASE_URL,
      "HIKARI_EPISODE_DATABASE_URL",
    );
  }

  return {
    tursoUrl,
    tursoToken,
    adminTarget,
    episodeTarget,
    comparedGuards,
  };
}

export function isValidUuid(value) {
  return typeof value === "string" && UUID_REGEX.test(value.trim());
}

export function parseGenresToTextArray(value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.map((item) => String(item));
  }
  if (typeof value !== "string") {
    throw new RebuildAdminError(`Valor inválido para genres: esperado array ou JSON text.`);
  }
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new RebuildAdminError(`JSON inválido em genres: "${trimmed.slice(0, 80)}"`);
    }
    if (!Array.isArray(parsed)) {
      throw new RebuildAdminError(`Campo genres não é um array JSON.`);
    }
    return parsed.map((item) => String(item));
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(",")
      .map((part) => part.trim().replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"'))
      .filter(Boolean);
  }
  throw new RebuildAdminError(`Formato não suportado em genres: "${trimmed.slice(0, 80)}"`);
}

export function toPgBoolean(value, defaultValue = null, fieldName = "boolean") {
  if (value === null || value === undefined) {
    if (defaultValue !== null) return defaultValue;
    throw new RebuildAdminError(`Campo booleano obrigatório ausente: ${fieldName}`);
  }
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "1" || normalized === "true" || normalized === "t") return true;
    if (normalized === "0" || normalized === "false" || normalized === "f") return false;
  }
  throw new RebuildAdminError(`Valor booleano inválido em ${fieldName}: ${String(value)}`);
}

export function toPgJsonbString(value, fallbackJson = "[]", fieldName = "jsonb") {
  if (value === null || value === undefined) return fallbackJson;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallbackJson;
    try {
      return JSON.stringify(JSON.parse(trimmed));
    } catch {
      throw new RebuildAdminError(`JSON inválido em ${fieldName}: "${trimmed.slice(0, 80)}"`);
    }
  }
  try {
    return JSON.stringify(value);
  } catch {
    throw new RebuildAdminError(`Objeto não serializável em ${fieldName}`);
  }
}

export function toPgTimestamp(value, { required = false, fallback = null, fieldName = "timestamp" } = {}) {
  if (value === null || value === undefined || value === "") {
    if (required) {
      if (fallback !== null) return fallback;
      throw new RebuildAdminError(`Timestamp obrigatório ausente em ${fieldName}`);
    }
    return null;
  }
  const date = value instanceof Date ? value : new Date(String(value).trim());
  if (Number.isNaN(date.getTime())) {
    throw new RebuildAdminError(`Timestamp inválido em ${fieldName}: "${String(value)}"`);
  }
  return date.toISOString();
}

export function toNullableInt(value, fieldName = "integer") {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    throw new RebuildAdminError(`Inteiro inválido em ${fieldName}: ${String(value)}`);
  }
  return num;
}

export function toRequiredInt(value, fieldName = "integer", fallback = undefined) {
  if (value === null || value === undefined || value === "") {
    if (fallback !== undefined) return fallback;
    throw new RebuildAdminError(`Inteiro obrigatório ausente em ${fieldName}`);
  }
  return toNullableInt(value, fieldName);
}

function toNullableString(value) {
  if (value === null || value === undefined) return null;
  return String(value);
}

function toRequiredNonEmptyString(value, fieldName) {
  if (typeof value !== "string" && value !== null && value !== undefined) {
    value = String(value);
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new RebuildAdminError(`Texto obrigatório vazio em ${fieldName}`);
  }
  return value.trim();
}

export function convertCatalogAnimeRow(raw, options = {}) {
  const hasShowInRecentColumn = options.hasShowInRecentColumn !== false;
  const id = toRequiredNonEmptyString(raw.id, "catalog_anime.id");
  const title = toRequiredNonEmptyString(raw.title, `catalog_anime(${id}).title`);
  const createdAt = toPgTimestamp(raw.createdAt, {
    required: true,
    fieldName: `catalog_anime(${id}).createdAt`,
  });
  const updatedAt = toPgTimestamp(raw.updatedAt, {
    required: true,
    fieldName: `catalog_anime(${id}).updatedAt`,
  });

  return {
    id,
    title,
    anilistId: toNullableInt(raw.anilistId, `catalog_anime(${id}).anilistId`),
    malId: toNullableInt(raw.malId, `catalog_anime(${id}).malId`),
    kitsuId: toNullableInt(raw.kitsuId, `catalog_anime(${id}).kitsuId`),
    titleRomaji: toNullableString(raw.titleRomaji),
    titleEnglish: toNullableString(raw.titleEnglish),
    titleNative: toNullableString(raw.titleNative),
    cover: toNullableString(raw.cover),
    banner: toNullableString(raw.banner),
    synopsis: toNullableString(raw.synopsis),
    format: toNullableString(raw.format),
    status: toNullableString(raw.status),
    episodesCount: toNullableInt(raw.episodesCount, `catalog_anime(${id}).episodesCount`),
    year: toNullableInt(raw.year, `catalog_anime(${id}).year`),
    season: toNullableString(raw.season),
    genres: parseGenresToTextArray(raw.genres),
    trailerId: toNullableString(raw.trailerId),
    title_norm: toNullableString(raw.title_norm),
    search_blob: toNullableString(raw.search_blob),
    hidden: toPgBoolean(raw.hidden, false, `catalog_anime(${id}).hidden`),
    score: toNullableInt(raw.score, `catalog_anime(${id}).score`),
    popularity: toNullableInt(raw.popularity, `catalog_anime(${id}).popularity`),
    trending: toNullableInt(raw.trending, `catalog_anime(${id}).trending`),
    manual_fields: [],
    archived_at: toPgTimestamp(raw.archived_at, {
      required: false,
      fieldName: `catalog_anime(${id}).archived_at`,
    }),
    episode_history: toPgJsonbString(
      raw.episode_history,
      "[]",
      `catalog_anime(${id}).episode_history`,
    ),
    country_of_origin: toNullableString(raw.country_of_origin),
    duplicate_of_id: toNullableString(raw.duplicate_of_id),
    show_in_recent: hasShowInRecentColumn
      ? toPgBoolean(raw.show_in_recent, false, `catalog_anime(${id}).show_in_recent`)
      : false,
    createdAt,
    updatedAt,
  };
}

export function convertCatalogSeasonRow(raw) {
  const animeId = toRequiredNonEmptyString(raw.animeId, "catalog_season.animeId");
  const number = toRequiredInt(raw.number, `catalog_season(${animeId}).number`);
  return {
    animeId,
    number,
    title: toNullableString(raw.title),
    position: toRequiredInt(raw.position, `catalog_season(${animeId}#${number}).position`, 0),
    createdAt: toPgTimestamp(raw.createdAt, {
      required: true,
      fieldName: `catalog_season(${animeId}#${number}).createdAt`,
    }),
  };
}

export function convertCatalogEpisodeRow(raw) {
  const id = toRequiredNonEmptyString(raw.id, "catalog_episode.id");
  const animeId = toRequiredNonEmptyString(raw.animeId, `catalog_episode(${id}).animeId`);
  const rawAudio = toNullableString(raw.audio);
  const audio = rawAudio === null || rawAudio.trim() === "" ? null : rawAudio.trim();
  if (audio !== null && audio !== "sub" && audio !== "dub") {
    throw new RebuildAdminError(
      `Valor inválido em catalog_episode(${id}).audio: "${audio}" (esperado 'sub', 'dub' ou NULL).`,
    );
  }
  return {
    id,
    animeId,
    seasonNumber: toRequiredInt(raw.seasonNumber, `catalog_episode(${id}).seasonNumber`, 1),
    number: toRequiredInt(raw.number, `catalog_episode(${id}).number`),
    title: toNullableString(raw.title),
    thumbnail: toNullableString(raw.thumbnail),
    duration: toNullableString(raw.duration),
    synopsis: toNullableString(raw.synopsis),
    videoUrl: toNullableString(raw.videoUrl),
    videoUrl2: toNullableString(raw.videoUrl2),
    videoUrl3: toNullableString(raw.videoUrl3),
    videoUrl4: toNullableString(raw.videoUrl4),
    videoUrl5: toNullableString(raw.videoUrl5),
    hikari_player_episode_id: toNullableString(raw.hikari_player_episode_id),
    audio,
    opening_start_seconds: toNullableInt(
      raw.opening_start_seconds,
      `catalog_episode(${id}).opening_start_seconds`,
    ),
    opening_end_seconds: toNullableInt(
      raw.opening_end_seconds,
      `catalog_episode(${id}).opening_end_seconds`,
    ),
    badge_lancamento: toPgBoolean(
      raw.badge_lancamento,
      false,
      `catalog_episode(${id}).badge_lancamento`,
    ),
    badge_novo: toPgBoolean(raw.badge_novo, false, `catalog_episode(${id}).badge_novo`),
    badge_final: toPgBoolean(raw.badge_final, false, `catalog_episode(${id}).badge_final`),
    authorId: null,
    published: toPgBoolean(raw.published, true, `catalog_episode(${id}).published`),
    publishedAt: toPgTimestamp(raw.publishedAt, {
      required: false,
      fieldName: `catalog_episode(${id}).publishedAt`,
    }),
    createdAt: toPgTimestamp(raw.createdAt, {
      required: true,
      fieldName: `catalog_episode(${id}).createdAt`,
    }),
    updatedAt: toPgTimestamp(raw.updatedAt, {
      required: true,
      fieldName: `catalog_episode(${id}).updatedAt`,
    }),
  };
}

export function convertEpisodeSourceRow(raw) {
  const idRaw = toRequiredNonEmptyString(raw.id, "episode_sources.id");
  if (!isValidUuid(idRaw)) {
    throw new RebuildAdminError(`UUID inválido em episode_sources.id: "${idRaw}"`, {
      kind: "invalid_uuid",
      id: idRaw,
    });
  }
  const id = idRaw.toLowerCase();
  const episode_id = toRequiredNonEmptyString(raw.episode_id, `episode_sources(${id}).episode_id`);
  const provider = toRequiredNonEmptyString(raw.provider, `episode_sources(${id}).provider`);
  return {
    id,
    episode_id,
    provider,
    external_id: raw.external_id === null || raw.external_id === undefined ? "" : String(raw.external_id),
    lang: raw.lang === null || raw.lang === undefined || String(raw.lang).trim() === "" ? "sub" : String(raw.lang),
    quality: toNullableString(raw.quality),
    priority: toRequiredInt(raw.priority, `episode_sources(${id}).priority`, 0),
    status: raw.status === null || raw.status === undefined || String(raw.status).trim() === "" ? "active" : String(raw.status),
    fail_count: toRequiredInt(raw.fail_count, `episode_sources(${id}).fail_count`, 0),
    last_checked_at: toPgTimestamp(raw.last_checked_at, {
      required: false,
      fieldName: `episode_sources(${id}).last_checked_at`,
    }),
    name_path: toNullableString(raw.name_path),
    url_path: toNullableString(raw.url_path),
    img_url: toNullableString(raw.img_url),
    page_url: toNullableString(raw.page_url),
    direct_url: toNullableString(raw.direct_url),
    resolved_at: toPgTimestamp(raw.resolved_at, {
      required: false,
      fieldName: `episode_sources(${id}).resolved_at`,
    }),
    created_at: toPgTimestamp(raw.created_at, {
      required: true,
      fieldName: `episode_sources(${id}).created_at`,
    }),
  };
}

export function convertCatalogAnimeIdAliasRow(raw) {
  const old_id = toRequiredNonEmptyString(raw.old_id, "catalog_anime_id_alias.old_id");
  const rawCurrentId = toNullableString(raw.current_id);
  const current_id = rawCurrentId === null || rawCurrentId.trim() === "" ? null : rawCurrentId.trim();
  if (current_id !== null && current_id === old_id) {
    throw new RebuildAdminError(
      `Ciclo direto detectado em catalog_anime_id_alias: "${old_id}" aponta para si mesmo.`,
      { kind: "alias_cycle", old_id, current_id },
    );
  }
  return {
    old_id,
    current_id,
    anilist_id: toNullableInt(raw.anilist_id, `catalog_anime_id_alias(${old_id}).anilist_id`),
    mal_id: toNullableInt(raw.mal_id, `catalog_anime_id_alias(${old_id}).mal_id`),
    kitsu_id: toNullableInt(raw.kitsu_id, `catalog_anime_id_alias(${old_id}).kitsu_id`),
    title_norm: toNullableString(raw.title_norm),
    format: toNullableString(raw.format),
    year: toNullableInt(raw.year, `catalog_anime_id_alias(${old_id}).year`),
    is_dubbed: toPgBoolean(raw.is_dubbed, false, `catalog_anime_id_alias(${old_id}).is_dubbed`),
    episode_history: toPgJsonbString(
      raw.episode_history,
      "[]",
      `catalog_anime_id_alias(${old_id}).episode_history`,
    ),
    archived_at: toPgTimestamp(raw.archived_at, {
      required: false,
      fieldName: `catalog_anime_id_alias(${old_id}).archived_at`,
    }),
    created_at: toPgTimestamp(raw.created_at, {
      required: true,
      fieldName: `catalog_anime_id_alias(${old_id}).created_at`,
    }),
    updated_at: toPgTimestamp(raw.updated_at, {
      required: true,
      fieldName: `catalog_anime_id_alias(${old_id}).updated_at`,
    }),
  };
}

export function convertAnimeAliasRow(raw) {
  return {
    anime_id: toRequiredNonEmptyString(raw.anime_id, "anime_alias.anime_id"),
    alias: raw.alias === null || raw.alias === undefined ? "" : String(raw.alias),
    alias_norm: toRequiredNonEmptyString(raw.alias_norm, "anime_alias.alias_norm"),
  };
}

export function detectAliasCycles(aliasRows) {
  const nextByOldId = new Map();
  for (const row of aliasRows) {
    nextByOldId.set(row.old_id, row.current_id ?? null);
  }

  const cycles = [];
  const reportedKeys = new Set();

  for (const startId of nextByOldId.keys()) {
    const visited = [];
    const seenIndex = new Map();
    let cursor = startId;

    while (cursor !== null && nextByOldId.has(cursor)) {
      if (seenIndex.has(cursor)) {
        const cycleSlice = visited.slice(seenIndex.get(cursor));
        const normalizedKey = [...cycleSlice].sort().join("->");
        if (!reportedKeys.has(normalizedKey)) {
          reportedKeys.add(normalizedKey);
          cycles.push([...cycleSlice, cursor]);
        }
        break;
      }
      seenIndex.set(cursor, visited.length);
      visited.push(cursor);
      cursor = nextByOldId.get(cursor) ?? null;
    }
  }

  return cycles;
}

function stableNormalizeValue(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "string") return value;
  return value;
}

function canonicalizeJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalizeJsonValue(value[key]);
    }
    return out;
  }
  return value;
}

function normalizeJsonForCompare(value) {
  if (value === null || value === undefined || value === "") return "[]";
  if (typeof value === "string") {
    try {
      return JSON.stringify(canonicalizeJsonValue(JSON.parse(value)));
    } catch {
      return value;
    }
  }
  return JSON.stringify(canonicalizeJsonValue(value));
}

function diffRowFields(incoming, existing, columns) {
  const diffs = [];
  for (const col of columns) {
    let a = incoming[col];
    let b = existing[col];
    if (col === "episode_history") {
      a = normalizeJsonForCompare(a);
      b = normalizeJsonForCompare(b);
    } else if (col === "archived_at" || col === "publishedAt" || col === "last_checked_at" || col === "resolved_at") {
      a = a ? toPgTimestamp(a, { required: false, fieldName: col }) : null;
      b = b ? toPgTimestamp(b, { required: false, fieldName: col }) : null;
    } else {
      a = stableNormalizeValue(a);
      b = stableNormalizeValue(b);
    }
    if (a !== b) {
      diffs.push(col);
    }
  }
  return diffs;
}

async function inspectTursoSchema(tursoClient) {
  const tablesRes = await tursoClient.execute(
    `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%' ORDER BY "name" ASC`,
  );
  const allTables = tablesRes.rows.map((r) => String(r.name ?? "")).filter(Boolean);
  const tableSet = new Set(allTables);
  const ignoredTursoInternalTables = allTables.filter((name) =>
    IGNORED_TURSO_INTERNAL_PATTERNS.some((pattern) => pattern.test(name)),
  );

  const missingTables = [];
  const missingColumns = {};
  const missingOptionalColumns = {};
  const availableOptionalColumns = {};

  for (const table of REBUILD_ENTITY_ORDER) {
    if (!tableSet.has(table)) {
      missingTables.push(table);
      continue;
    }
    const infoRes = await tursoClient.execute(`PRAGMA table_info("${table}")`);
    const cols = new Set(infoRes.rows.map((r) => String(r.name ?? "")).filter(Boolean));
    const missing = TURSO_REQUIRED_COLUMNS[table].filter((col) => !cols.has(col));
    if (missing.length > 0) missingColumns[table] = missing;

    const optionals = TURSO_OPTIONAL_COLUMNS[table] ?? [];
    for (const optCol of optionals) {
      if (cols.has(optCol)) {
        availableOptionalColumns[`${table}.${optCol}`] = true;
      } else {
        availableOptionalColumns[`${table}.${optCol}`] = false;
        if (!missingOptionalColumns[table]) missingOptionalColumns[table] = [];
        missingOptionalColumns[table].push(optCol);
      }
    }
  }

  return {
    missingTables,
    missingColumns,
    missingOptionalColumns,
    availableOptionalColumns,
    ignoredTursoInternalTables,
  };
}

async function inspectAdminSchema(adminClient) {
  const tableRes = await adminClient.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
  );
  const tableSet = new Set(tableRes.rows.map((r) => r.table_name));
  const missingTables = REBUILD_ENTITY_ORDER.filter((t) => !tableSet.has(t));

  const colRes = await adminClient.query(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [REBUILD_ENTITY_ORDER],
  );
  const colsByTable = new Map();
  for (const row of colRes.rows) {
    if (!colsByTable.has(row.table_name)) colsByTable.set(row.table_name, new Set());
    colsByTable.get(row.table_name).add(row.column_name);
  }
  const missingColumns = {};
  for (const table of REBUILD_ENTITY_ORDER) {
    if (!tableSet.has(table)) continue;
    const cols = colsByTable.get(table) ?? new Set();
    const missing = ADMIN_REQUIRED_COLUMNS[table].filter((c) => !cols.has(c));
    if (missing.length > 0) missingColumns[table] = missing;
  }

  let antiCycleTriggerInstalled = false;
  if (tableSet.has("catalog_anime_id_alias")) {
    const trgRes = await adminClient.query(
      `SELECT EXISTS (
         SELECT 1
         FROM pg_trigger trg
         JOIN pg_class rel ON rel.oid = trg.tgrelid
         JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
         WHERE nsp.nspname = 'public'
           AND rel.relname = 'catalog_anime_id_alias'
           AND trg.tgname = 'trg_prevent_catalog_anime_alias_cycle'
           AND NOT trg.tgisinternal
       ) AS installed`,
    );
    antiCycleTriggerInstalled = Boolean(trgRes.rows[0]?.installed);
  }

  return {
    missingTables,
    missingColumns,
    antiCycleTriggerInstalled,
  };
}

async function fetchTursoTableRows(tursoClient, table, selectColumns, orderBySql) {
  const colsSql = selectColumns.map((c) => quoteIdent(c)).join(", ");
  const res = await tursoClient.execute(
    `SELECT ${colsSql} FROM ${quoteIdent(table)} ORDER BY ${orderBySql}`,
  );
  return res.rows ?? [];
}

async function fetchAdminTableRows(adminClient, table, selectColumns) {
  const colsSql = selectColumns.map((c) => quoteIdent(c)).join(", ");
  const res = await adminClient.query(
    assertReadOnlyQuery(`SELECT ${colsSql} FROM public.${quoteIdent(table)}`),
  );
  return res.rows ?? [];
}

function emptyEntityStats() {
  return {
    tursoCount: 0,
    adminCountBefore: 0,
    plannedInserts: 0,
    inserted: 0,
    alreadyExisting: 0,
    idConflicts: 0,
    uniqueConflicts: 0,
    invalidUuids: 0,
    brokenForeignKeys: 0,
    aliasCycles: 0,
    conversionErrors: 0,
  };
}

export async function compareWithEpisodeStorage(episodeClient, dataset) {
  const report = {
    checked: false,
    missingInRebuild: {
      animes: [],
      episodes: [],
    },
    divergences: {
      showInRecent: [],
      episodes: [],
    },
    summary: {
      episodeStorageAnimeCount: 0,
      episodeStorageEpisodeCount: 0,
      missingAnimeCount: 0,
      missingEpisodeCount: 0,
      showInRecentDivergenceCount: 0,
      episodeDivergenceCount: 0,
    },
  };

  if (!episodeClient) {
    return report;
  }

  const roClient = createReadOnlyEpisodeClient(episodeClient);
  report.checked = true;

  const epAnimeRes = await roClient.query(
    `SELECT "id", "show_in_recent" FROM "catalog_anime"`,
  );
  const epEpisodeRes = await roClient.query(
    `SELECT "id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail" FROM "catalog_episode"`,
  );

  const animeMap = new Map(dataset.animes.map((a) => [a.id, a]));
  const episodeMap = new Map(dataset.episodes.map((e) => [e.id, e]));

  report.summary.episodeStorageAnimeCount = epAnimeRes.rows.length;
  report.summary.episodeStorageEpisodeCount = epEpisodeRes.rows.length;

  for (const row of epAnimeRes.rows) {
    const id = String(row.id);
    const rebuilt = animeMap.get(id);
    if (!rebuilt) {
      report.missingInRebuild.animes.push(id);
      continue;
    }
    const epShow = Boolean(row.show_in_recent);
    const rebuiltShow = Boolean(rebuilt.show_in_recent);
    if (epShow !== rebuiltShow) {
      report.divergences.showInRecent.push({
        id,
        episodeStorageValue: epShow,
        rebuildValue: rebuiltShow,
      });
    }
  }

  for (const row of epEpisodeRes.rows) {
    const id = String(row.id);
    const rebuilt = episodeMap.get(id);
    if (!rebuilt) {
      report.missingInRebuild.episodes.push(id);
      continue;
    }
    const fieldDiffs = {};
    const fields = [
      ["animeId", row.animeId, rebuilt.animeId],
      ["seasonNumber", Number(row.seasonNumber), Number(rebuilt.seasonNumber)],
      ["number", Number(row.number), Number(rebuilt.number)],
      ["audio", row.audio ?? null, rebuilt.audio ?? null],
      [
        "hikari_player_episode_id",
        row.hikari_player_episode_id ?? null,
        rebuilt.hikari_player_episode_id ?? null,
      ],
      ["thumbnail", row.thumbnail ?? null, rebuilt.thumbnail ?? null],
    ];
    for (const [field, epVal, rebVal] of fields) {
      if (epVal !== rebVal) {
        fieldDiffs[field] = {
          episodeStorageValue: epVal,
          rebuildValue: rebVal,
        };
      }
    }
    if (Object.keys(fieldDiffs).length > 0) {
      report.divergences.episodes.push({ id, diffs: fieldDiffs });
    }
  }

  report.summary.missingAnimeCount = report.missingInRebuild.animes.length;
  report.summary.missingEpisodeCount = report.missingInRebuild.episodes.length;
  report.summary.showInRecentDivergenceCount = report.divergences.showInRecent.length;
  report.summary.episodeDivergenceCount = report.divergences.episodes.length;
  return report;
}

async function insertBatch(adminClient, table, columns, rows) {
  if (rows.length === 0) return 0;
  const casts = INSERT_COLUMN_CASTS[table] ?? {};
  const colsSql = columns.map((c) => quoteIdent(c)).join(", ");
  const values = [];
  const tupleSqlList = [];

  let paramIndex = 1;
  for (const row of rows) {
    const placeholders = [];
    for (const col of columns) {
      values.push(row[col] ?? null);
      placeholders.push(`$${paramIndex}${casts[col] ?? ""}`);
      paramIndex += 1;
    }
    tupleSqlList.push(`(${placeholders.join(", ")})`);
  }

  const sql = `
    INSERT INTO public.${quoteIdent(table)} (${colsSql})
    VALUES ${tupleSqlList.join(",\n           ")}
    ON CONFLICT ${CONFLICT_TARGETS[table]} DO NOTHING
  `;
  const res = await adminClient.query(sql, values);
  return typeof res.rowCount === "number" ? res.rowCount : rows.length;
}

async function executePlanApply(adminClient, planRowsByTable, batchSize, beforeCounts) {
  const insertedCounts = {};
  for (const table of REBUILD_ENTITY_ORDER) {
    insertedCounts[table] = 0;
  }

  const columnsByTable = {
    catalog_anime: CATALOG_ANIME_INSERT_COLUMNS,
    catalog_season: CATALOG_SEASON_INSERT_COLUMNS,
    catalog_episode: CATALOG_EPISODE_INSERT_COLUMNS,
    episode_sources: EPISODE_SOURCES_INSERT_COLUMNS,
    catalog_anime_id_alias: ALIAS_ID_INSERT_COLUMNS,
    anime_alias: ANIME_ALIAS_INSERT_COLUMNS,
  };

  try {
    await adminClient.query("BEGIN");

    for (const table of REBUILD_ENTITY_ORDER) {
      const rows = planRowsByTable[table] ?? [];
      const columns = columnsByTable[table];
      for (let i = 0; i < rows.length; i += batchSize) {
        const chunk = rows.slice(i, i + batchSize);
        const added = await insertBatch(adminClient, table, columns, chunk);
        insertedCounts[table] += added;
      }
    }

    for (const table of REBUILD_ENTITY_ORDER) {
      const countRes = await adminClient.query(
        `SELECT count(*)::bigint AS total FROM public.${quoteIdent(table)}`,
      );
      const afterCount = Number(countRes.rows[0]?.total ?? 0);
      if (afterCount < (beforeCounts[table] ?? 0)) {
        throw new RebuildAdminError(
          `ALERTA DE INTEGRIDADE: contagem de "${table}" reduziu de ${beforeCounts[table]} para ${afterCount}.`,
        );
      }
    }

    await adminClient.query("COMMIT");
    return insertedCounts;
  } catch (err) {
    try {
      await adminClient.query("ROLLBACK");
    } catch {
      // preserve original error
    }
    throw err;
  }
}

export async function runRebuildAdminFromTurso({
  argv = [],
  envObj = process.env,
  tursoClientOverride = null,
  adminClientOverride = null,
  episodeClientOverride = null,
  logger = console,
} = {}) {
  const options = parseRebuildAdminArgs(argv);
  const secrets = [];

  let envValidated = null;
  if (!tursoClientOverride || !adminClientOverride) {
    envValidated = validateRebuildEnv(envObj, {
      requireTurso: !tursoClientOverride,
      requireAdmin: !adminClientOverride,
    });
    if (envValidated.tursoToken) secrets.push(envValidated.tursoToken);
    if (envValidated.adminTarget?.trimmed) secrets.push(envValidated.adminTarget.trimmed);
    if (envValidated.episodeTarget?.trimmed) secrets.push(envValidated.episodeTarget.trimmed);
  }

  let tursoPoolClient = null;
  let adminPool = null;
  let adminClient = adminClientOverride;
  let ownsAdminClient = false;
  let episodePool = null;
  let episodeClient = episodeClientOverride;
  let ownsEpisodeClient = false;
  let lockAcquired = false;

  try {
    if (!tursoClientOverride) {
      tursoPoolClient = createLibsqlClient({
        url: envValidated.tursoUrl,
        authToken: envValidated.tursoToken || undefined,
      });
    }
    const tursoClient = createReadOnlyTursoClient(tursoClientOverride ?? tursoPoolClient);

    if (!adminClient) {
      adminPool = new pg.Pool({
        connectionString: envValidated.adminTarget.trimmed,
        max: 1,
        connectionTimeoutMillis: 10000,
      });
      adminClient = await adminPool.connect();
      ownsAdminClient = true;
    }

    if (!episodeClient && envValidated?.episodeTarget) {
      episodePool = new pg.Pool({
        connectionString: envValidated.episodeTarget.trimmed,
        max: 1,
        connectionTimeoutMillis: 10000,
      });
      episodeClient = await episodePool.connect();
      ownsEpisodeClient = true;
      await episodeClient.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
    }

    const stats = Object.fromEntries(REBUILD_ENTITY_ORDER.map((t) => [t, emptyEntityStats()]));
    const issues = {
      schemaBlockers: [],
      conversionErrors: [],
      invalidUuids: [],
      brokenForeignKeys: [],
      idConflicts: [],
      uniqueConflicts: [],
      aliasCycles: [],
      warnings: [],
    };

    const tursoSchema = await inspectTursoSchema(tursoClient);
    const adminSchema = await inspectAdminSchema(adminClient);

    if (tursoSchema.missingTables.length > 0) {
      issues.schemaBlockers.push(
        `Tabelas ausentes no Turso: ${tursoSchema.missingTables.join(", ")}`,
      );
    }
    if (Object.keys(tursoSchema.missingColumns).length > 0) {
      issues.schemaBlockers.push(
        `Colunas obrigatórias ausentes no Turso: ${JSON.stringify(tursoSchema.missingColumns)}`,
      );
    }
    if (adminSchema.missingTables.length > 0) {
      issues.schemaBlockers.push(
        `Tabelas ausentes no HIKARI ADMIN: ${adminSchema.missingTables.join(", ")}`,
      );
    }
    if (Object.keys(adminSchema.missingColumns).length > 0) {
      issues.schemaBlockers.push(
        `Colunas obrigatórias ausentes no HIKARI ADMIN: ${JSON.stringify(adminSchema.missingColumns)}`,
      );
    }
    if (
      !adminSchema.missingTables.includes("catalog_anime_id_alias") &&
      !adminSchema.antiCycleTriggerInstalled
    ) {
      issues.schemaBlockers.push(
        `Trigger trg_prevent_catalog_anime_alias_cycle ausente no HIKARI ADMIN.`,
      );
    }

    const hasShowInRecentColumn =
      tursoSchema.availableOptionalColumns["catalog_anime.show_in_recent"] === true;
    if (tursoSchema.missingOptionalColumns.catalog_anime?.includes("show_in_recent")) {
      issues.warnings.push(
        `Coluna opcional catalog_anime.show_in_recent ausente no Turso; usando false conservador até reconciliação com HIKARI EPISODE STORAGE.`,
      );
    }

    const baseReport = {
      mode: options.mode,
      safeToRebuild: false,
      applied: false,
      comparedGuards: envValidated?.comparedGuards ?? [],
      ignoredTursoInternalTables: tursoSchema.ignoredTursoInternalTables,
      missingOptionalColumns: tursoSchema.missingOptionalColumns,
      unrecoverableFromTurso: UNRECOVERABLE_FROM_TURSO,
      stats,
      issues,
      episodeStorageComparison: {
        checked: false,
        missingInRebuild: { animes: [], episodes: [] },
        divergences: { showInRecent: [], episodes: [] },
        summary: {
          episodeStorageAnimeCount: 0,
          episodeStorageEpisodeCount: 0,
          missingAnimeCount: 0,
          missingEpisodeCount: 0,
          showInRecentDivergenceCount: 0,
          episodeDivergenceCount: 0,
        },
      },
    };

    if (issues.schemaBlockers.length > 0) {
      if (options.mode === "apply") {
        throw new RebuildAdminError(
          `BLOQUEIO DE SCHEMA: reconstrução interrompida (${issues.schemaBlockers.join(" | ")}).`,
          baseReport,
        );
      }
      return baseReport;
    }

    const adminIdentityRes = await adminClient.query(
      `SELECT current_database() AS db, pg_is_in_recovery() AS in_recovery`,
    );
    const adminIdentity = adminIdentityRes.rows[0] ?? {};
    if (options.mode === "apply" && adminIdentity.in_recovery) {
      throw new RebuildAdminError("BLOQUEIO: O banco HIKARI ADMIN está em modo read-only/recovery.");
    }

    const animeTursoSelectCols = hasShowInRecentColumn
      ? [...TURSO_REQUIRED_COLUMNS.catalog_anime, "show_in_recent"]
      : [...TURSO_REQUIRED_COLUMNS.catalog_anime];

    const [
      rawTursoAnimes,
      rawTursoSeasons,
      rawTursoEpisodes,
      rawTursoSources,
      rawTursoIdAliases,
      rawTursoAnimeAliases,
      rawAdminAnimes,
      rawAdminSeasons,
      rawAdminEpisodes,
      rawAdminSources,
      rawAdminIdAliases,
      rawAdminAnimeAliases,
    ] = await Promise.all([
      fetchTursoTableRows(tursoClient, "catalog_anime", animeTursoSelectCols, `"id" ASC`),
      fetchTursoTableRows(
        tursoClient,
        "catalog_season",
        TURSO_REQUIRED_COLUMNS.catalog_season,
        `"animeId" ASC, "number" ASC`,
      ),
      fetchTursoTableRows(
        tursoClient,
        "catalog_episode",
        TURSO_REQUIRED_COLUMNS.catalog_episode,
        `"id" ASC`,
      ),
      fetchTursoTableRows(
        tursoClient,
        "episode_sources",
        TURSO_REQUIRED_COLUMNS.episode_sources,
        `"id" ASC`,
      ),
      fetchTursoTableRows(
        tursoClient,
        "catalog_anime_id_alias",
        TURSO_REQUIRED_COLUMNS.catalog_anime_id_alias,
        `"old_id" ASC`,
      ),
      fetchTursoTableRows(
        tursoClient,
        "anime_alias",
        TURSO_REQUIRED_COLUMNS.anime_alias,
        `"anime_id" ASC, "alias_norm" ASC`,
      ),
      fetchAdminTableRows(adminClient, "catalog_anime", CATALOG_ANIME_INSERT_COLUMNS),
      fetchAdminTableRows(adminClient, "catalog_season", CATALOG_SEASON_INSERT_COLUMNS),
      fetchAdminTableRows(adminClient, "catalog_episode", CATALOG_EPISODE_INSERT_COLUMNS),
      fetchAdminTableRows(adminClient, "episode_sources", EPISODE_SOURCES_INSERT_COLUMNS),
      fetchAdminTableRows(adminClient, "catalog_anime_id_alias", ALIAS_ID_INSERT_COLUMNS),
      fetchAdminTableRows(adminClient, "anime_alias", ANIME_ALIAS_INSERT_COLUMNS),
    ]);

    const beforeCounts = {
      catalog_anime: rawAdminAnimes.length,
      catalog_season: rawAdminSeasons.length,
      catalog_episode: rawAdminEpisodes.length,
      episode_sources: rawAdminSources.length,
      catalog_anime_id_alias: rawAdminIdAliases.length,
      anime_alias: rawAdminAnimeAliases.length,
    };

    for (const table of REBUILD_ENTITY_ORDER) {
      stats[table].adminCountBefore = beforeCounts[table];
    }
    stats.catalog_anime.tursoCount = rawTursoAnimes.length;
    stats.catalog_season.tursoCount = rawTursoSeasons.length;
    stats.catalog_episode.tursoCount = rawTursoEpisodes.length;
    stats.episode_sources.tursoCount = rawTursoSources.length;
    stats.catalog_anime_id_alias.tursoCount = rawTursoIdAliases.length;
    stats.anime_alias.tursoCount = rawTursoAnimeAliases.length;

    const plannedInserts = Object.fromEntries(REBUILD_ENTITY_ORDER.map((t) => [t, []]));

    // 1. catalog_anime
    const adminAnimeById = new Map(rawAdminAnimes.map((r) => [String(r.id), r]));
    const extOwners = {
      anilistId: new Map(),
      malId: new Map(),
      kitsuId: new Map(),
    };
    for (const r of rawAdminAnimes) {
      for (const field of ["anilistId", "malId", "kitsuId"]) {
        if (r[field] !== null && r[field] !== undefined) {
          extOwners[field].set(Number(r[field]), String(r.id));
        }
      }
    }

    const validAnimeIds = new Set(adminAnimeById.keys());
    const effectiveAnimesForComparison = new Map(
      rawAdminAnimes.map((r) => [String(r.id), r]),
    );
    const seenTursoAnimeIds = new Set();

    for (const raw of rawTursoAnimes) {
      let converted;
      try {
        converted = convertCatalogAnimeRow(raw, { hasShowInRecentColumn });
      } catch (err) {
        stats.catalog_anime.conversionErrors += 1;
        issues.conversionErrors.push({ table: "catalog_anime", error: sanitizeMessage(err, secrets) });
        continue;
      }

      if (seenTursoAnimeIds.has(converted.id)) {
        stats.catalog_anime.idConflicts += 1;
        issues.idConflicts.push({ table: "catalog_anime", key: converted.id, reason: "ID duplicado no Turso" });
        continue;
      }
      seenTursoAnimeIds.add(converted.id);

      const existing = adminAnimeById.get(converted.id);
      if (existing) {
        const diffs = diffRowFields(converted, existing, CATALOG_ANIME_COMPARE_COLUMNS);
        if (diffs.length === 0) {
          stats.catalog_anime.alreadyExisting += 1;
        } else {
          stats.catalog_anime.idConflicts += 1;
          issues.idConflicts.push({
            table: "catalog_anime",
            key: converted.id,
            reason: "Registro existente diverge nos campos",
            fields: diffs,
          });
        }
        continue;
      }

      let hasExtConflict = false;
      for (const field of ["anilistId", "malId", "kitsuId"]) {
        const val = converted[field];
        if (val !== null && extOwners[field].has(val) && extOwners[field].get(val) !== converted.id) {
          stats.catalog_anime.uniqueConflicts += 1;
          issues.uniqueConflicts.push({
            table: "catalog_anime",
            key: converted.id,
            constraint: field,
            value: val,
            existingId: extOwners[field].get(val),
          });
          hasExtConflict = true;
        }
      }
      if (hasExtConflict) continue;

      for (const field of ["anilistId", "malId", "kitsuId"]) {
        if (converted[field] !== null) extOwners[field].set(converted[field], converted.id);
      }
      validAnimeIds.add(converted.id);
      effectiveAnimesForComparison.set(converted.id, converted);
      plannedInserts.catalog_anime.push(converted);
    }
    stats.catalog_anime.plannedInserts = plannedInserts.catalog_anime.length;

    // 2. catalog_season
    const adminSeasonByKey = new Map(
      rawAdminSeasons.map((r) => [`${r.animeId}\u0000${Number(r.number)}`, r]),
    );
    const seenTursoSeasonKeys = new Set();

    for (const raw of rawTursoSeasons) {
      let converted;
      try {
        converted = convertCatalogSeasonRow(raw);
      } catch (err) {
        stats.catalog_season.conversionErrors += 1;
        issues.conversionErrors.push({ table: "catalog_season", error: sanitizeMessage(err, secrets) });
        continue;
      }

      if (!validAnimeIds.has(converted.animeId)) {
        stats.catalog_season.brokenForeignKeys += 1;
        issues.brokenForeignKeys.push({
          table: "catalog_season",
          key: `${converted.animeId}#${converted.number}`,
          column: "animeId",
          targetTable: "catalog_anime",
          targetValue: converted.animeId,
        });
        continue;
      }

      const key = `${converted.animeId}\u0000${converted.number}`;
      if (seenTursoSeasonKeys.has(key)) {
        stats.catalog_season.idConflicts += 1;
        issues.idConflicts.push({ table: "catalog_season", key, reason: "PK duplicada no Turso" });
        continue;
      }
      seenTursoSeasonKeys.add(key);

      const existing = adminSeasonByKey.get(key);
      if (existing) {
        const diffs = diffRowFields(converted, existing, CATALOG_SEASON_COMPARE_COLUMNS);
        if (diffs.length === 0) {
          stats.catalog_season.alreadyExisting += 1;
        } else {
          stats.catalog_season.idConflicts += 1;
          issues.idConflicts.push({
            table: "catalog_season",
            key: `${converted.animeId}#${converted.number}`,
            reason: "Registro existente diverge nos campos",
            fields: diffs,
          });
        }
        continue;
      }

      plannedInserts.catalog_season.push(converted);
    }
    stats.catalog_season.plannedInserts = plannedInserts.catalog_season.length;

    // 3. catalog_episode
    const adminEpisodeById = new Map(rawAdminEpisodes.map((r) => [String(r.id), r]));
    const episodeSlotOwners = new Map(
      rawAdminEpisodes.map((r) => [
        `${r.animeId}\u0000${Number(r.seasonNumber)}\u0000${Number(r.number)}`,
        String(r.id),
      ]),
    );
    const validEpisodeIds = new Set(adminEpisodeById.keys());
    const effectiveEpisodesForComparison = new Map(
      rawAdminEpisodes.map((r) => [String(r.id), r]),
    );
    const seenTursoEpisodeIds = new Set();

    for (const raw of rawTursoEpisodes) {
      let converted;
      try {
        converted = convertCatalogEpisodeRow(raw);
      } catch (err) {
        stats.catalog_episode.conversionErrors += 1;
        issues.conversionErrors.push({ table: "catalog_episode", error: sanitizeMessage(err, secrets) });
        continue;
      }

      if (!validAnimeIds.has(converted.animeId)) {
        stats.catalog_episode.brokenForeignKeys += 1;
        issues.brokenForeignKeys.push({
          table: "catalog_episode",
          key: converted.id,
          column: "animeId",
          targetTable: "catalog_anime",
          targetValue: converted.animeId,
        });
        continue;
      }

      if (seenTursoEpisodeIds.has(converted.id)) {
        stats.catalog_episode.idConflicts += 1;
        issues.idConflicts.push({ table: "catalog_episode", key: converted.id, reason: "ID duplicado no Turso" });
        continue;
      }
      seenTursoEpisodeIds.add(converted.id);

      const existing = adminEpisodeById.get(converted.id);
      if (existing) {
        const diffs = diffRowFields(converted, existing, CATALOG_EPISODE_COMPARE_COLUMNS);
        if (diffs.length === 0) {
          stats.catalog_episode.alreadyExisting += 1;
        } else {
          stats.catalog_episode.idConflicts += 1;
          issues.idConflicts.push({
            table: "catalog_episode",
            key: converted.id,
            reason: "Registro existente diverge nos campos",
            fields: diffs,
          });
        }
        continue;
      }

      const slotKey = `${converted.animeId}\u0000${converted.seasonNumber}\u0000${converted.number}`;
      const existingSlotOwner = episodeSlotOwners.get(slotKey);
      if (existingSlotOwner && existingSlotOwner !== converted.id) {
        stats.catalog_episode.uniqueConflicts += 1;
        issues.uniqueConflicts.push({
          table: "catalog_episode",
          key: converted.id,
          constraint: "catalog_episode_anime_season_number_key",
          value: `${converted.animeId}/T${converted.seasonNumber}/E${converted.number}`,
          existingId: existingSlotOwner,
        });
        continue;
      }

      episodeSlotOwners.set(slotKey, converted.id);
      validEpisodeIds.add(converted.id);
      effectiveEpisodesForComparison.set(converted.id, converted);
      plannedInserts.catalog_episode.push(converted);
    }
    stats.catalog_episode.plannedInserts = plannedInserts.catalog_episode.length;

    // 4. episode_sources
    const adminSourceById = new Map(
      rawAdminSources.map((r) => [String(r.id).toLowerCase(), r]),
    );
    const sourceUrlPathOwners = new Map();
    for (const r of rawAdminSources) {
      if (r.url_path && String(r.url_path).trim() !== "") {
        const key = `${r.episode_id}\u0000${r.provider}\u0000${r.lang}\u0000${r.url_path}`;
        sourceUrlPathOwners.set(key, String(r.id).toLowerCase());
      }
    }
    const seenTursoSourceIds = new Set();

    for (const raw of rawTursoSources) {
      let converted;
      try {
        converted = convertEpisodeSourceRow(raw);
      } catch (err) {
        if (err instanceof RebuildAdminError && err.details?.kind === "invalid_uuid") {
          stats.episode_sources.invalidUuids += 1;
          issues.invalidUuids.push({
            table: "episode_sources",
            id: err.details.id,
            episode_id: raw.episode_id ?? null,
          });
        } else {
          stats.episode_sources.conversionErrors += 1;
          issues.conversionErrors.push({ table: "episode_sources", error: sanitizeMessage(err, secrets) });
        }
        continue;
      }

      if (!validEpisodeIds.has(converted.episode_id)) {
        stats.episode_sources.brokenForeignKeys += 1;
        issues.brokenForeignKeys.push({
          table: "episode_sources",
          key: converted.id,
          column: "episode_id",
          targetTable: "catalog_episode",
          targetValue: converted.episode_id,
        });
        continue;
      }

      if (seenTursoSourceIds.has(converted.id)) {
        stats.episode_sources.idConflicts += 1;
        issues.idConflicts.push({ table: "episode_sources", key: converted.id, reason: "UUID duplicado no Turso" });
        continue;
      }
      seenTursoSourceIds.add(converted.id);

      const existing = adminSourceById.get(converted.id);
      if (existing) {
        const diffs = diffRowFields(converted, existing, EPISODE_SOURCES_COMPARE_COLUMNS);
        if (diffs.length === 0) {
          stats.episode_sources.alreadyExisting += 1;
        } else {
          stats.episode_sources.idConflicts += 1;
          issues.idConflicts.push({
            table: "episode_sources",
            key: converted.id,
            reason: "Registro existente diverge nos campos",
            fields: diffs,
          });
        }
        continue;
      }

      if (converted.url_path !== null && converted.url_path !== "") {
        const urlKey = `${converted.episode_id}\u0000${converted.provider}\u0000${converted.lang}\u0000${converted.url_path}`;
        const owner = sourceUrlPathOwners.get(urlKey);
        if (owner && owner !== converted.id) {
          stats.episode_sources.uniqueConflicts += 1;
          issues.uniqueConflicts.push({
            table: "episode_sources",
            key: converted.id,
            constraint: "episode_sources_ep_prov_lang_url_uidx",
            value: urlKey.replaceAll("\u0000", "|"),
            existingId: owner,
          });
          continue;
        }
        sourceUrlPathOwners.set(urlKey, converted.id);
      }

      plannedInserts.episode_sources.push(converted);
    }
    stats.episode_sources.plannedInserts = plannedInserts.episode_sources.length;

    // 5. catalog_anime_id_alias
    const adminAliasIdByOldId = new Map(
      rawAdminIdAliases.map((r) => [String(r.old_id), r]),
    );
    const convertedIdAliases = [];
    const seenTursoOldIds = new Set();

    for (const raw of rawTursoIdAliases) {
      let converted;
      try {
        converted = convertCatalogAnimeIdAliasRow(raw);
      } catch (err) {
        if (err instanceof RebuildAdminError && err.details?.kind === "alias_cycle") {
          stats.catalog_anime_id_alias.aliasCycles += 1;
          issues.aliasCycles.push([err.details.old_id, err.details.current_id]);
        } else {
          stats.catalog_anime_id_alias.conversionErrors += 1;
          issues.conversionErrors.push({
            table: "catalog_anime_id_alias",
            error: sanitizeMessage(err, secrets),
          });
        }
        continue;
      }

      if (seenTursoOldIds.has(converted.old_id)) {
        stats.catalog_anime_id_alias.idConflicts += 1;
        issues.idConflicts.push({
          table: "catalog_anime_id_alias",
          key: converted.old_id,
          reason: "old_id duplicado no Turso",
        });
        continue;
      }
      seenTursoOldIds.add(converted.old_id);

      const existing = adminAliasIdByOldId.get(converted.old_id);
      if (existing) {
        const diffs = diffRowFields(converted, existing, ALIAS_ID_COMPARE_COLUMNS);
        if (diffs.length === 0) {
          stats.catalog_anime_id_alias.alreadyExisting += 1;
        } else {
          stats.catalog_anime_id_alias.idConflicts += 1;
          issues.idConflicts.push({
            table: "catalog_anime_id_alias",
            key: converted.old_id,
            reason: "Registro existente diverge nos campos",
            fields: diffs,
          });
        }
        continue;
      }

      if (converted.current_id !== null && !validAnimeIds.has(converted.current_id)) {
        issues.warnings.push(
          `catalog_anime_id_alias(${converted.old_id}) aponta para current_id "${converted.current_id}" ausente em catalog_anime.`,
        );
      }

      convertedIdAliases.push(converted);
    }

    const combinedAliasesForCycleCheck = [
      ...rawAdminIdAliases.map((r) => ({
        old_id: String(r.old_id),
        current_id: r.current_id ? String(r.current_id) : null,
      })),
      ...convertedIdAliases.map((r) => ({
        old_id: r.old_id,
        current_id: r.current_id,
      })),
    ];
    const detectedCycles = detectAliasCycles(combinedAliasesForCycleCheck);
    if (detectedCycles.length > 0) {
      for (const cycle of detectedCycles) {
        stats.catalog_anime_id_alias.aliasCycles += 1;
        issues.aliasCycles.push(cycle);
      }
    } else {
      plannedInserts.catalog_anime_id_alias.push(...convertedIdAliases);
    }
    stats.catalog_anime_id_alias.plannedInserts =
      plannedInserts.catalog_anime_id_alias.length;

    // 6. anime_alias
    const adminAnimeAliasByKey = new Map(
      rawAdminAnimeAliases.map((r) => [`${r.anime_id}\u0000${r.alias_norm}`, r]),
    );
    const seenTursoAnimeAliasKeys = new Set();

    for (const raw of rawTursoAnimeAliases) {
      let converted;
      try {
        converted = convertAnimeAliasRow(raw);
      } catch (err) {
        stats.anime_alias.conversionErrors += 1;
        issues.conversionErrors.push({ table: "anime_alias", error: sanitizeMessage(err, secrets) });
        continue;
      }

      if (!validAnimeIds.has(converted.anime_id)) {
        stats.anime_alias.brokenForeignKeys += 1;
        issues.brokenForeignKeys.push({
          table: "anime_alias",
          key: `${converted.anime_id}:${converted.alias_norm}`,
          column: "anime_id",
          targetTable: "catalog_anime",
          targetValue: converted.anime_id,
        });
        continue;
      }

      const key = `${converted.anime_id}\u0000${converted.alias_norm}`;
      if (seenTursoAnimeAliasKeys.has(key)) {
        stats.anime_alias.idConflicts += 1;
        issues.idConflicts.push({ table: "anime_alias", key, reason: "PK duplicada no Turso" });
        continue;
      }
      seenTursoAnimeAliasKeys.add(key);

      const existing = adminAnimeAliasByKey.get(key);
      if (existing) {
        const diffs = diffRowFields(converted, existing, ANIME_ALIAS_COMPARE_COLUMNS);
        if (diffs.length === 0) {
          stats.anime_alias.alreadyExisting += 1;
        } else {
          stats.anime_alias.idConflicts += 1;
          issues.idConflicts.push({
            table: "anime_alias",
            key: `${converted.anime_id}:${converted.alias_norm}`,
            reason: "Registro existente diverge nos campos",
            fields: diffs,
          });
        }
        continue;
      }

      plannedInserts.anime_alias.push(converted);
    }
    stats.anime_alias.plannedInserts = plannedInserts.anime_alias.length;

    // Comparação somente leitura com HIKARI EPISODE STORAGE
    const episodeStorageComparison = await compareWithEpisodeStorage(episodeClient, {
      animes: Array.from(effectiveAnimesForComparison.values()),
      episodes: Array.from(effectiveEpisodesForComparison.values()),
    });
    baseReport.episodeStorageComparison = episodeStorageComparison;

    const totalBlockers =
      issues.schemaBlockers.length +
      issues.conversionErrors.length +
      issues.invalidUuids.length +
      issues.brokenForeignKeys.length +
      issues.idConflicts.length +
      issues.uniqueConflicts.length +
      issues.aliasCycles.length;

    baseReport.safeToRebuild = totalBlockers === 0;

    if (options.mode === "dry-run") {
      return baseReport;
    }

    if (!baseReport.safeToRebuild) {
      throw new RebuildAdminError(
        `BLOQUEIO FAIL-CLOSED: foram encontrados ${totalBlockers} bloqueio(s) no planejamento. Nenhuma escrita foi executada.`,
        baseReport,
      );
    }

    const lockRes = await adminClient.query(
      `SELECT pg_try_advisory_lock($1::bigint) AS acquired`,
      [REBUILD_ADMIN_LOCK_ID],
    );
    if (!lockRes.rows[0]?.acquired) {
      throw new RebuildAdminError(
        "BLOQUEIO: Não foi possível adquirir o advisory lock de reconstrução no HIKARI ADMIN.",
      );
    }
    lockAcquired = true;

    const insertedCounts = await executePlanApply(
      adminClient,
      plannedInserts,
      options.batchSize,
      beforeCounts,
    );
    for (const table of REBUILD_ENTITY_ORDER) {
      stats[table].inserted = insertedCounts[table];
    }

    baseReport.applied = true;
    logger.log(
      `[rebuild-admin-from-turso] Reconstrução concluída com sucesso em lotes de ${options.batchSize}.`,
    );
    return baseReport;
  } finally {
    if (lockAcquired && adminClient) {
      try {
        await adminClient.query(`SELECT pg_advisory_unlock($1::bigint)`, [
          REBUILD_ADMIN_LOCK_ID,
        ]);
      } catch {
        // ignore unlock cleanup failure
      }
    }
    if (ownsEpisodeClient && episodeClient) {
      try {
        episodeClient.release();
      } catch {
        // ignore
      }
    }
    if (episodePool) {
      try {
        await episodePool.end();
      } catch {
        // ignore
      }
    }
    if (ownsAdminClient && adminClient) {
      try {
        adminClient.release();
      } catch {
        // ignore
      }
    }
    if (adminPool) {
      try {
        await adminPool.end();
      } catch {
        // ignore
      }
    }
    if (tursoPoolClient && typeof tursoPoolClient.close === "function") {
      try {
        tursoPoolClient.close();
      } catch {
        // ignore
      }
    }
  }
}

function isMainModule(moduleUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  runRebuildAdminFromTurso({ argv: process.argv.slice(2) })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.safeToRebuild) {
        process.exit(2);
      }
    })
    .catch((err) => {
      console.error("[rebuild-admin-from-turso] ERRO:", sanitizeMessage(err));
      if (err?.details) {
        console.error(JSON.stringify(err.details, null, 2));
      }
      process.exit(1);
    });
}

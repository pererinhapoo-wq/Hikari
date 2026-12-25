#!/usr/bin/env node

/**
 * Hikari Principal — Bootstrap e Verificação Isolada do HIKARI ADMIN (Etapa 1)
 *
 * Destino exclusivo: HIKARI_ADMIN_DATABASE_URL
 * Nunca faz fallback para DATABASE_URL, DATABASE_URL_CORE_2 ou HIKARI_EPISODE_DATABASE_URL.
 * Nunca altera, lê dados de negócio nem escreve em outros bancos do Hikari.
 *
 * USO:
 *   # Somente leitura (padrão) — valida isolamento, extensão, tabelas, colunas, índices, trigger e pendências:
 *   node scripts/bootstrap-admin-db.mjs --check
 *
 *   # Aplicação aditiva e idempotente (somente migrations pendentes de migrations/admin/):
 *   node scripts/bootstrap-admin-db.mjs --apply --confirm-target=HIKARI_ADMIN_DATABASE_URL
 */

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  ADMIN_MIGRATIONS_DIR,
  ADMIN_MIGRATIONS_TABLE,
  pendingMigrations,
} from "./migration-plan.mjs";

export class AdminDbBootstrapError extends Error {
  constructor(message) {
    super(message);
    this.name = "AdminDbBootstrapError";
  }
}

export function sanitizeMessage(raw, secrets = []) {
  if (!raw) return "Erro desconhecido";
  let message = typeof raw === "string" ? raw : raw.message || String(raw);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.trim()) {
      message = message.split(secret.trim()).join("***");
    }
  }
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgres://***")
    .replace(/(password\s*=\s*)[^\s;&'"]+/gi, "$1***")
    .replace(/(token\s*=\s*)[^\s;&'"]+/gi, "$1***")
    .replace(/(api[_-]?key\s*=\s*)[^\s;&'"]+/gi, "$1***")
    .replace(/(Bearer\s+)[a-zA-Z0-9_\-.]+/gi, "$1***")
    .slice(0, 500);
}

function urlHash(value) {
  if (!value || !String(value).trim()) return "NOT_SET";
  return createHash("sha256").update(String(value).trim()).digest("hex").slice(0, 12);
}

function extractNeonEndpointId(hostname) {
  if (typeof hostname !== "string" || !hostname.trim()) return null;
  const host = hostname.trim().toLowerCase();
  const labels = host.split(".");
  if (labels.length < 3) return null;
  if (labels[labels.length - 2] !== "neon" || labels[labels.length - 1] !== "tech") {
    return null;
  }
  for (const lbl of labels) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(lbl)) return null;
  }
  let endpointId = labels[0];
  if (endpointId.endsWith("-pooler")) {
    endpointId = endpointId.slice(0, -"-pooler".length);
  }
  return /^ep-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(endpointId) ? endpointId : null;
}

export function normalizePostgresConnection(rawUrl, label) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new AdminDbBootstrapError(`BLOQUEIO: ${label} não está definida.`);
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AdminDbBootstrapError(`BLOQUEIO: ${label} não é uma URL PostgreSQL válida.`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new AdminDbBootstrapError(
      `BLOQUEIO: ${label} deve usar protocolo postgres:// ou postgresql://.`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new AdminDbBootstrapError(`BLOQUEIO: hostname ausente em ${label}.`);
  }
  const rawPath = parsed.pathname.replace(/^\/+/, "");
  if (!rawPath || rawPath.includes("/")) {
    throw new AdminDbBootstrapError(
      `BLOQUEIO: nome do banco inválido ou ausente em ${label}.`,
    );
  }
  let databaseName;
  try {
    databaseName = decodeURIComponent(rawPath).trim().toLowerCase();
  } catch {
    throw new AdminDbBootstrapError(`BLOQUEIO: nome do banco inválido em ${label}.`);
  }
  const port = parsed.port || "5432";
  const endpointId = extractNeonEndpointId(hostname);
  const signature = endpointId
    ? `neon:${endpointId}/${databaseName}`
    : `pg:${hostname}:${port}/${databaseName}`;

  return {
    label,
    trimmed,
    hash: urlHash(trimmed),
    hostname,
    port,
    databaseName,
    endpointId,
    isNeon: Boolean(endpointId),
    signature,
  };
}

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(SCRIPTS_DIR, "..");
const DEFAULT_MIGRATIONS_DIR = join(ROOT_DIR, ADMIN_MIGRATIONS_DIR);

export const ADMIN_DB_BOOTSTRAP_LOCK_ID = "884192038480";

export const ISOLATED_ADMIN_GUARD_VARS = [
  "DATABASE_URL",
  "DATABASE_URL_CORE_2",
  "HIKARI_EPISODE_DATABASE_URL",
  "DATABASE_URL_PROFILE",
  "DATABASE_URL_SOCIAL",
  "DATABASE_URL_COMMENTS",
];

export const ADMIN_REQUIRED_TABLES = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "episode_sources",
  "catalog_anime_id_alias",
  "anime_alias",
  "admin_settings",
  "catalog_anime_recent_badges",
  "profile_report",
  "episode_report",
  "feedback",
];

export const ADMIN_REQUIRED_COLUMNS = {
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
    "manual_fields",
    "archived_at",
    "episode_history",
    "country_of_origin",
    "duplicate_of_id",
    "show_in_recent",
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
    "authorId",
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
  admin_settings: ["key", "value", "createdAt", "updatedAt"],
  catalog_anime_recent_badges: ["key", "value", "createdAt", "updatedAt"],
  profile_report: [
    "id", "reporterUserId", "reportedUserId", "reason", "description",
    "status", "adminNotes", "resolvedBy", "createdAt", "updatedAt",
  ],
  episode_report: [
    "id", "animeId", "internalAnimeId", "animeTitle", "episodeId",
    "episodeNumber", "hikariPlayerEpisodeId", "episodeKey", "reason",
    "description", "reporterUserId", "reporterKey", "status", "adminNotes",
    "resolvedBy", "createdAt", "updatedAt",
  ],
  feedback: [
    "id", "user_id", "category", "title", "description", "anime_name",
    "episode_number", "reference_link", "page_url", "status", "created_at",
    "updated_at",
  ],
};

export const ADMIN_REQUIRED_INDEXES = [
  "catalog_anime_anilist_idx",
  "catalog_anime_mal_idx",
  "catalog_anime_kitsu_idx",
  "catalog_anime_title_norm_idx",
  "catalog_anime_search_blob_trgm_idx",
  "idx_catalog_anime_hidden",
  "idx_catalog_anime_popularity",
  "idx_catalog_anime_trending",
  "idx_catalog_anime_score",
  "idx_catalog_anime_season_year",
  "catalog_anime_active_idx",
  "idx_catalog_anime_active_titles_lookup",
  "catalog_anime_country_of_origin_idx",
  "catalog_anime_duplicate_of_id_idx",
  "catalog_season_anime_position_idx",
  "catalog_episode_animeId_idx",
  "catalog_episode_published_recent_idx",
  "catalog_episode_author_idx",
  "episode_sources_ep",
  "episode_sources_ep_lang_prio_idx",
  "episode_sources_ep_prov_lang_url_uidx",
  "idx_catalog_anime_id_alias_current_id",
  "idx_catalog_anime_id_alias_anilist_id",
  "idx_catalog_anime_id_alias_mal_id",
  "idx_catalog_anime_id_alias_kitsu_id",
  "idx_catalog_anime_id_alias_title_norm",
  "idx_catalog_anime_id_alias_anilist_dub",
  "idx_catalog_anime_id_alias_mal_dub",
  "idx_catalog_anime_id_alias_kitsu_dub",
  "idx_catalog_anime_id_alias_identity_attr",
  "anime_alias_norm_idx",
  "idx_profile_report_reported_user",
  "idx_profile_report_status",
  "idx_profile_report_created",
  "idx_episode_report_status_created",
  "idx_episode_report_anime_ep",
  "idx_episode_report_dedup_window",
  "idx_episode_report_hikari_player_id",
  "feedback_category_idx",
  "feedback_status_idx",
  "feedback_created_at_idx",
];

export const ADMIN_REQUIRED_CONSTRAINTS = [
  "catalog_episode_anime_season_number_key",
  "catalog_episode_audio_check",
  "catalog_anime_id_alias_old_id_nonempty_chk",
  "catalog_anime_id_alias_current_id_nonempty_chk",
];

export const ADMIN_REQUIRED_TRIGGER = {
  table: "catalog_anime_id_alias",
  name: "trg_prevent_catalog_anime_alias_cycle",
};

function quoteIdent(ident) {
  if (typeof ident !== "string" || !/^[a-zA-Z0-9_]+$/.test(ident)) {
    throw new AdminDbBootstrapError(`Identificador SQL inválido: ${String(ident)}`);
  }
  return `"${ident}"`;
}

export function parseBootstrapAdminDbArgs(argv = []) {
  let mode = "check";
  let confirmTarget = null;
  let migrationsDir = DEFAULT_MIGRATIONS_DIR;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check" || arg === "--status") {
      mode = "check";
    } else if (arg === "--apply") {
      mode = "apply";
    } else if (arg.startsWith("--confirm-target=")) {
      confirmTarget = arg.slice("--confirm-target=".length).trim();
    } else if (arg === "--migrations-dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new AdminDbBootstrapError("Valor ausente para --migrations-dir.");
      }
      migrationsDir = next;
      i += 1;
    } else {
      throw new AdminDbBootstrapError(`Argumento desconhecido: ${arg}`);
    }
  }

  if (mode === "apply" && confirmTarget !== "HIKARI_ADMIN_DATABASE_URL") {
    throw new AdminDbBootstrapError(
      "BLOQUEIO: --apply exige --confirm-target=HIKARI_ADMIN_DATABASE_URL explicitamente.",
    );
  }

  return { mode, confirmTarget, migrationsDir };
}

export function validateAdminTargetEnv(envObj = process.env) {
  const target = normalizePostgresConnection(
    envObj.HIKARI_ADMIN_DATABASE_URL,
    "HIKARI_ADMIN_DATABASE_URL",
  );

  const comparedGuards = [];
  for (const guardVar of ISOLATED_ADMIN_GUARD_VARS) {
    const raw = envObj[guardVar];
    if (!raw || !raw.trim()) {
      throw new AdminDbBootstrapError(
        `BLOQUEIO DE ISOLAMENTO: ${guardVar} não está definida ou está vazia. Todas as variáveis de guarda (${ISOLATED_ADMIN_GUARD_VARS.join(", ")}) são obrigatórias para validação de isolamento do HIKARI ADMIN.`,
      );
    }
    const other = normalizePostgresConnection(raw, guardVar);
    comparedGuards.push(guardVar);
    if (target.trimmed === other.trimmed || target.signature === other.signature) {
      throw new AdminDbBootstrapError(
        `BLOQUEIO DE ISOLAMENTO: HIKARI_ADMIN_DATABASE_URL não pode apontar para o mesmo endpoint/banco de ${guardVar}.`,
      );
    }
  }

  return {
    ...target,
    comparedGuards,
  };
}

async function listPublicTables(client) {
  const res = await client.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);
  return new Set(res.rows.map((r) => r.table_name));
}

async function getRowCountIfExists(client, tableSet, tableName) {
  if (!tableSet.has(tableName)) return null;
  const res = await client.query(
    `SELECT count(*)::bigint AS total FROM public.${quoteIdent(tableName)}`,
  );
  return String(res.rows[0]?.total ?? "0");
}

async function inspectSchemaState(client, tableSet) {
  const missingTables = ADMIN_REQUIRED_TABLES.filter((t) => !tableSet.has(t));
  const counts = {};
  for (const table of ADMIN_REQUIRED_TABLES) {
    const count = await getRowCountIfExists(client, tableSet, table);
    if (count !== null) counts[table] = count;
  }

  const colRes = await client.query(
    `
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ANY($1::text[])
    `,
    [ADMIN_REQUIRED_TABLES],
  );
  const actualColumnsByTable = new Map();
  for (const row of colRes.rows) {
    if (!actualColumnsByTable.has(row.table_name)) {
      actualColumnsByTable.set(row.table_name, new Set());
    }
    actualColumnsByTable.get(row.table_name).add(row.column_name);
  }

  const missingColumns = {};
  for (const [table, requiredCols] of Object.entries(ADMIN_REQUIRED_COLUMNS)) {
    if (!tableSet.has(table)) continue;
    const actual = actualColumnsByTable.get(table) ?? new Set();
    const missing = requiredCols.filter((c) => !actual.has(c));
    if (missing.length > 0) missingColumns[table] = missing;
  }

  const extRes = await client.query(
    `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS installed`,
  );
  const pgTrgmInstalled = Boolean(extRes.rows[0]?.installed);

  const idxRes = await client.query(
    `
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = ANY($1::text[])
    `,
    [ADMIN_REQUIRED_TABLES],
  );
  const actualIndexes = new Set(idxRes.rows.map((r) => r.indexname));
  const missingIndexes = ADMIN_REQUIRED_INDEXES.filter((idx) => !actualIndexes.has(idx));

  const conRes = await client.query(
    `
      SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
      WHERE nsp.nspname = 'public'
        AND rel.relname = ANY($1::text[])
    `,
    [ADMIN_REQUIRED_TABLES],
  );
  const actualConstraints = new Set(conRes.rows.map((r) => r.conname));
  const missingConstraints = ADMIN_REQUIRED_CONSTRAINTS.filter(
    (c) => !actualConstraints.has(c),
  );

  const trgRes = await client.query(
    `
      SELECT EXISTS (
        SELECT 1
        FROM pg_trigger trg
        JOIN pg_class rel ON rel.oid = trg.tgrelid
        JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
        WHERE nsp.nspname = 'public'
          AND rel.relname = $1
          AND trg.tgname = $2
          AND NOT trg.tgisinternal
      ) AS installed
    `,
    [ADMIN_REQUIRED_TRIGGER.table, ADMIN_REQUIRED_TRIGGER.name],
  );
  const antiCycleTriggerInstalled = Boolean(trgRes.rows[0]?.installed);

  return {
    missingTables,
    missingColumns,
    missingIndexes,
    missingConstraints,
    pgTrgmInstalled,
    antiCycleTriggerInstalled,
    counts,
    schemaComplete:
      missingTables.length === 0 &&
      Object.keys(missingColumns).length === 0 &&
      missingIndexes.length === 0 &&
      missingConstraints.length === 0 &&
      pgTrgmInstalled &&
      antiCycleTriggerInstalled,
  };
}

async function readAppliedMigrations(client, tableSet) {
  if (!tableSet.has(ADMIN_MIGRATIONS_TABLE)) return [];
  const res = await client.query(
    `SELECT name FROM public.${quoteIdent(ADMIN_MIGRATIONS_TABLE)} ORDER BY name`,
  );
  return res.rows.map((r) => r.name);
}

export async function runBootstrapAdminDb({
  argv = [],
  envObj = process.env,
  clientOverride = null,
  logger = console,
} = {}) {
  const options = parseBootstrapAdminDbArgs(argv);
  const secrets = [];

  let target = null;
  if (!clientOverride) {
    target = validateAdminTargetEnv(envObj);
    secrets.push(target.trimmed);
    for (const v of ISOLATED_ADMIN_GUARD_VARS) {
      if (envObj[v]?.trim()) secrets.push(envObj[v].trim());
    }
  }

  let pool = null;
  let client = clientOverride;
  let ownsClient = false;
  let lockAcquired = false;

  try {
    if (!client) {
      pool = new pg.Pool({
        connectionString: target.trimmed,
        max: 1,
        connectionTimeoutMillis: 10000,
      });
      client = await pool.connect();
      ownsClient = true;
    }

    const identityRes = await client.query(
      `SELECT current_database() AS db, pg_is_in_recovery() AS in_recovery`,
    );
    const identity = identityRes.rows[0] ?? {};
    logger.log(
      `[admin-db-bootstrap] Modo: ${options.mode} | target_hash=${target?.hash ?? "override"} db=${identity.db ?? "unknown"} recovery=${identity.in_recovery ?? false} guards_checked=${target?.comparedGuards.length ?? 0}`,
    );

    if (options.mode === "apply") {
      if (identity.in_recovery) {
        throw new AdminDbBootstrapError(
          "BLOQUEIO: O banco destino está em modo read-only/recovery.",
        );
      }
      const lockRes = await client.query(
        `SELECT pg_try_advisory_lock($1::bigint) AS acquired`,
        [ADMIN_DB_BOOTSTRAP_LOCK_ID],
      );
      if (!lockRes.rows[0]?.acquired) {
        throw new AdminDbBootstrapError(
          "BLOQUEIO: Não foi possível adquirir o advisory lock do bootstrap HIKARI ADMIN.",
        );
      }
      lockAcquired = true;
    }

    const entries = await readdir(options.migrationsDir, { withFileTypes: true });
    const migrationFiles = entries
      .filter((e) => e.isFile() && e.name.endsWith(".sql"))
      .map((e) => e.name)
      .sort();

    let tableSet = await listPublicTables(client);
    const beforeState = await inspectSchemaState(client, tableSet);
    const appliedBefore = await readAppliedMigrations(client, tableSet);
    const pending = pendingMigrations(migrationFiles, appliedBefore);

    logger.log(
      `[admin-db-bootstrap] Tabelas existentes em public: ${tableSet.size} | migrations já registradas: ${appliedBefore.length} | pendentes: ${pending.length}`,
    );

    if (options.mode === "check") {
      return {
        mode: "check",
        connected: true,
        database: identity.db ?? null,
        inRecovery: Boolean(identity.in_recovery),
        comparedGuards: target?.comparedGuards ?? [],
        existingTableCount: tableSet.size,
        schemaComplete: beforeState.schemaComplete,
        pgTrgmInstalled: beforeState.pgTrgmInstalled,
        antiCycleTriggerInstalled: beforeState.antiCycleTriggerInstalled,
        missingTables: beforeState.missingTables,
        missingColumns: beforeState.missingColumns,
        missingIndexes: beforeState.missingIndexes,
        missingConstraints: beforeState.missingConstraints,
        counts: beforeState.counts,
        appliedCount: appliedBefore.length,
        pendingMigrations: pending.map((m) => m.name),
        appliedNow: [],
      };
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.${quoteIdent(ADMIN_MIGRATIONS_TABLE)} (
        "name" text PRIMARY KEY,
        "applied_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    tableSet = await listPublicTables(client);

    const appliedNow = [];

    for (const { name } of pending) {
      const sqlText = await readFile(join(options.migrationsDir, name), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sqlText);
        await client.query(
          `INSERT INTO public.${quoteIdent(ADMIN_MIGRATIONS_TABLE)} ("name") VALUES ($1) ON CONFLICT ("name") DO NOTHING`,
          [name],
        );
        await client.query("COMMIT");
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // preserve original error
        }
        throw new AdminDbBootstrapError(
          `Falha ao aplicar migration ${name}: ${sanitizeMessage(err, secrets)}`,
        );
      }

      appliedNow.push(name);
      tableSet = await listPublicTables(client);
      logger.log(`[admin-db-bootstrap] Aplicada ${name}`);
    }

    const afterState = await inspectSchemaState(client, tableSet);
    for (const [table, beforeCount] of Object.entries(beforeState.counts)) {
      const afterCount = afterState.counts[table];
      if (afterCount !== undefined && BigInt(afterCount) < BigInt(beforeCount)) {
        throw new AdminDbBootstrapError(
          `ALERTA DE INTEGRIDADE: contagem de "${table}" reduziu de ${beforeCount} para ${afterCount}.`,
        );
      }
    }

    return {
      mode: "apply",
      connected: true,
      database: identity.db ?? null,
      inRecovery: Boolean(identity.in_recovery),
      comparedGuards: target?.comparedGuards ?? [],
      existingTableCount: tableSet.size,
      schemaComplete: afterState.schemaComplete,
      pgTrgmInstalled: afterState.pgTrgmInstalled,
      antiCycleTriggerInstalled: afterState.antiCycleTriggerInstalled,
      missingTables: afterState.missingTables,
      missingColumns: afterState.missingColumns,
      missingIndexes: afterState.missingIndexes,
      missingConstraints: afterState.missingConstraints,
      counts: afterState.counts,
      appliedCount: appliedBefore.length + appliedNow.length,
      pendingMigrations: pending.map((m) => m.name),
      appliedNow,
    };
  } finally {
    if (lockAcquired && client) {
      try {
        await client.query(`SELECT pg_advisory_unlock($1::bigint)`, [
          ADMIN_DB_BOOTSTRAP_LOCK_ID,
        ]);
      } catch {
        // ignore unlock cleanup failure
      }
    }
    if (ownsClient && client) {
      try {
        client.release();
      } catch {
        // ignore release failure
      }
    }
    if (pool) {
      try {
        await pool.end();
      } catch {
        // ignore pool end failure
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
  runBootstrapAdminDb({ argv: process.argv.slice(2) })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (report.mode === "apply" && !report.schemaComplete) {
        process.exit(2);
      }
    })
    .catch((err) => {
      console.error("[admin-db-bootstrap] ERRO:", sanitizeMessage(err));
      process.exit(1);
    });
}

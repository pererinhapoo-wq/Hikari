#!/usr/bin/env node

/**
 * Hikari Principal — Preparação e Migração Segura: Neon CORE -> HIKARI CORE 2
 *
 * Origem:  DATABASE_URL
 * Destino: DATABASE_URL_CORE_2
 *
 * MODO PADRÃO (SEGURO / SOMENTE LEITURA):
 *   node scripts/migrate-core-to-core2.mjs
 *   node scripts/migrate-core-to-core2.mjs --preflight
 *
 * EXPORTAÇÃO CONSISTENTE OPCIONAL (SOMENTE LEITURA NA ORIGEM):
 *   node scripts/migrate-core-to-core2.mjs --export-dir ./backup-core-YYYYMMDD
 *   (ATENÇÃO: contém hashes de senha, sessões e tokens OAuth criptografados —
 *    NUNCA versione esse diretório no Git nem compartilhe.)
 *
 * EXECUÇÃO REAL (EXIGE CONFIRMAÇÃO EXPLÍCITA DO DESTINO):
 *   node scripts/migrate-core-to-core2.mjs --execute --confirm-target=DATABASE_URL_CORE_2
 *
 * OPÇÕES:
 *   --preflight                     Valida conexões, isolamento e destino vazio (padrão).
 *   --export-dir <dir>              Salva snapshot JSON consistente (raw Postgres text, chmod 0600).
 *   --schema-file <path>            Usa SQL de schema gerado via pg_dump --schema-only em vez de migrations/*.sql.
 *   --include-legacy-tables         Inclui também tabelas legadas de bancos separados (comment*, user_follow*).
 *   --batch-size <n>                Tamanho do lote de INSERT (padrão: 200, mín: 1, máx: 1000).
 *   --execute                       Executa estrutura + carga + verificações no destino.
 *   --confirm-target=DATABASE_URL_CORE_2  Trava obrigatória para --execute.
 *
 * GARANTIAS DE SEGURANÇA:
 *   - Nunca altera a origem (usa BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ).
 *   - Nunca exibe connection strings, senhas, tokens, e-mails ou secrets em logs.
 *   - Bloqueia execução se origem === destino ou se colidir com HIKARI_EPISODE_DATABASE_URL,
 *     DATABASE_URL_PROFILE, DATABASE_URL_SOCIAL ou DATABASE_URL_COMMENTS (quando presentes).
 *   - Bloqueia execução se o destino não estiver completamente vazio (schema public).
 *   - Preserva integralmente:
 *       * user, account, session, verification (IDs, hashes, tokens OAuth criptografados)
 *       * profile (incluindo coluna role)
 *       * catalog_episode (incluindo videoUrl..videoUrl5 e hikari_player_episode_id)
 *       * episode_sources (completo)
 *       * catalog_anime, catalog_anime_id_alias, catalog_season
 *       * catalog_airing_schedule, catalog_weekly_recurrence
 *       * demais tabelas do CORE e _migrations
 *   - Executa schema + carga + setval + verificações dentro de transação no destino,
 *     com ROLLBACK automático em qualquer erro.
 */

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(SCRIPTS_DIR, "..");
const DEFAULT_MIGRATIONS_DIR = join(ROOT_DIR, "migrations");

const CORE2_MIGRATION_LOCK_ID = "884192038479";
const DEFAULT_BATCH_SIZE = 200;
const SEED_ONLY_MIGRATIONS = new Set(["0025_seed_pererinha.sql"]);

/**
 * Tabelas legadas presentes em migrations/*.sql, mas já isoladas em bancos próprios.
 * Por padrão não são copiadas da origem para o HIKARI CORE 2.
 */
export const DEFAULT_EXCLUDED_SEPARATED_TABLES = [
  "comment",
  "comment_like",
  "comment_report",
  "comment_typing",
  "user_follow",
  "user_follow_request",
];

/**
 * Tabelas obrigatórias que devem ser preservadas quando existentes na origem.
 */
export const REQUIRED_PRESERVED_TABLES = [
  "user",
  "session",
  "account",
  "verification",
  "profile",
  "catalog_anime",
  "catalog_episode",
  "episode_sources",
  "catalog_season",
  "catalog_airing_schedule",
  "catalog_weekly_recurrence",
];

/**
 * Colunas críticas cuja contagem de valores não-nulos deve bater exatamente
 * entre origem e destino (zero perda ou limpeza silenciosa).
 */
export const CRITICAL_COLUMN_PARITY_CHECKS = [
  { table: "account", columns: ["password", "accessToken", "refreshToken", "idToken"] },
  { table: "profile", columns: ["role"] },
  {
    table: "catalog_episode",
    columns: [
      "videoUrl",
      "videoUrl2",
      "videoUrl3",
      "videoUrl4",
      "videoUrl5",
      "hikari_player_episode_id",
      "audio",
    ],
  },
  { table: "episode_sources", columns: ["direct_url", "page_url", "url_path", "external_id"] },
];

const ISOLATED_ENV_GUARD_VARS = [
  "HIKARI_EPISODE_DATABASE_URL",
  "DATABASE_URL_PROFILE",
  "DATABASE_URL_SOCIAL",
  "DATABASE_URL_COMMENTS",
];

/**
 * Type parser raw para exportação lossless em formato texto nativo do PostgreSQL
 * (preserva microssegundos em timestamptz, precisão de int8/numeric, jsonb, arrays, bytea).
 */
const RAW_TEXT_TYPE_PARSERS = {
  getTypeParser: () => (value) => value,
};

export class Core2MigrationError extends Error {
  constructor(message) {
    super(message);
    this.name = "Core2MigrationError";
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

export function urlHash(value) {
  if (!value || !String(value).trim()) return "NOT_SET";
  return createHash("sha256").update(String(value).trim()).digest("hex").slice(0, 12);
}

export function extractNeonEndpointId(hostname) {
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
    throw new Core2MigrationError(`BLOQUEIO: ${label} não está definida.`);
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Core2MigrationError(`BLOQUEIO: ${label} não é uma URL PostgreSQL válida.`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Core2MigrationError(`BLOQUEIO: ${label} deve usar protocolo postgres:// ou postgresql://.`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new Core2MigrationError(`BLOQUEIO: hostname ausente em ${label}.`);
  }
  const rawPath = parsed.pathname.replace(/^\/+/, "");
  if (!rawPath || rawPath.includes("/")) {
    throw new Core2MigrationError(`BLOQUEIO: nome do banco inválido ou ausente em ${label}.`);
  }
  let databaseName;
  try {
    databaseName = decodeURIComponent(rawPath).trim().toLowerCase();
  } catch {
    throw new Core2MigrationError(`BLOQUEIO: nome do banco inválido em ${label}.`);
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

export function validateConnectionsFromEnv(envObj = process.env) {
  const source = normalizePostgresConnection(envObj.DATABASE_URL, "DATABASE_URL (origem)");
  const target = normalizePostgresConnection(
    envObj.DATABASE_URL_CORE_2,
    "DATABASE_URL_CORE_2 (destino)",
  );

  if (source.trimmed === target.trimmed) {
    throw new Core2MigrationError(
      "BLOQUEIO DE ISOLAMENTO: DATABASE_URL e DATABASE_URL_CORE_2 são idênticas.",
    );
  }
  if (source.signature === target.signature) {
    throw new Core2MigrationError(
      "BLOQUEIO DE ISOLAMENTO: DATABASE_URL e DATABASE_URL_CORE_2 apontam para o mesmo endpoint/banco.",
    );
  }

  for (const guardVar of ISOLATED_ENV_GUARD_VARS) {
    const raw = envObj[guardVar];
    if (!raw || !raw.trim()) continue;
    const other = normalizePostgresConnection(raw, guardVar);
    if (target.trimmed === other.trimmed || target.signature === other.signature) {
      throw new Core2MigrationError(
        `BLOQUEIO DE ISOLAMENTO: DATABASE_URL_CORE_2 não pode apontar para o mesmo banco de ${guardVar}.`,
      );
    }
    if (
      guardVar === "HIKARI_EPISODE_DATABASE_URL" &&
      (source.trimmed === other.trimmed || source.signature === other.signature)
    ) {
      throw new Core2MigrationError(
        "BLOQUEIO DE ISOLAMENTO: DATABASE_URL (origem) colide com HIKARI_EPISODE_DATABASE_URL.",
      );
    }
  }

  return { source, target };
}

export function parseArgs(argv) {
  let mode = "preflight";
  let confirmTarget = null;
  let exportDir = null;
  let schemaFile = null;
  let includeLegacyTables = false;
  let batchSize = DEFAULT_BATCH_SIZE;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--preflight" || arg === "--dry-run") {
      mode = "preflight";
    } else if (arg === "--execute") {
      mode = "execute";
    } else if (arg.startsWith("--confirm-target=")) {
      confirmTarget = arg.slice("--confirm-target=".length).trim();
    } else if (arg === "--export-dir") {
      exportDir = argv[++i]?.trim() || null;
      if (!exportDir) throw new Core2MigrationError("Informe o caminho após --export-dir.");
    } else if (arg.startsWith("--export-dir=")) {
      exportDir = arg.slice("--export-dir=".length).trim() || null;
    } else if (arg === "--schema-file") {
      schemaFile = argv[++i]?.trim() || null;
      if (!schemaFile) throw new Core2MigrationError("Informe o caminho após --schema-file.");
    } else if (arg.startsWith("--schema-file=")) {
      schemaFile = arg.slice("--schema-file=".length).trim() || null;
    } else if (arg === "--include-legacy-tables") {
      includeLegacyTables = true;
    } else if (arg === "--batch-size") {
      batchSize = Number(argv[++i]);
    } else if (arg.startsWith("--batch-size=")) {
      batchSize = Number(arg.slice("--batch-size=".length));
    } else {
      throw new Core2MigrationError(`Argumento desconhecido: ${arg}`);
    }
  }

  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new Core2MigrationError("--batch-size deve ser um inteiro entre 1 e 1000.");
  }
  if (mode === "execute" && confirmTarget !== "DATABASE_URL_CORE_2") {
    throw new Core2MigrationError(
      "BLOQUEIO: --execute exige --confirm-target=DATABASE_URL_CORE_2 explicitamente.",
    );
  }

  return {
    mode,
    confirmTarget,
    exportDir,
    schemaFile,
    includeLegacyTables,
    batchSize,
  };
}

function quoteIdent(ident) {
  if (typeof ident !== "string" || !ident) {
    throw new Core2MigrationError(`Identificador SQL inválido: ${String(ident)}`);
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

function collectSecrets(envObj) {
  return [
    envObj.DATABASE_URL,
    envObj.DATABASE_URL_CORE_2,
    ...ISOLATED_ENV_GUARD_VARS.map((k) => envObj[k]),
  ].filter(Boolean);
}

async function probeServerIdentity(client) {
  const res = await client.query(`
    SELECT
      current_database() AS db,
      current_user AS usr,
      current_setting('server_version') AS version,
      inet_server_addr()::text AS server_addr,
      inet_server_port() AS server_port,
      pg_is_in_recovery() AS in_recovery
  `);
  return res.rows[0];
}

async function inspectPublicObjects(client) {
  const [tables, views, matviews, sequences, functions, types] = await Promise.all([
    client.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `),
    client.query(`
      SELECT table_name
      FROM information_schema.views
      WHERE table_schema = 'public'
      ORDER BY table_name
    `),
    client.query(`
      SELECT matviewname AS name
      FROM pg_matviews
      WHERE schemaname = 'public'
      ORDER BY matviewname
    `),
    client.query(`
      SELECT sequencename AS name
      FROM pg_sequences
      WHERE schemaname = 'public'
      ORDER BY sequencename
    `),
    client.query(`
      SELECT p.proname AS name
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.objid = p.oid AND d.deptype = 'e'
        )
      ORDER BY p.proname
    `),
    client.query(`
      SELECT t.typname AS name
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      LEFT JOIN pg_class c ON c.oid = t.typrelid
      WHERE n.nspname = 'public'
        AND (t.typtype IN ('e', 'd') OR (t.typtype = 'c' AND c.relkind = 'c'))
      ORDER BY t.typname
    `),
  ]);

  return {
    tables: tables.rows.map((r) => r.table_name),
    views: views.rows.map((r) => r.table_name),
    matviews: matviews.rows.map((r) => r.name),
    sequences: sequences.rows.map((r) => r.name),
    functions: functions.rows.map((r) => r.name),
    types: types.rows.map((r) => r.name),
  };
}

function assertDestinationIsEmpty(objects) {
  const blockers = [];
  if (objects.tables.length) blockers.push(`tabelas=${objects.tables.join(",")}`);
  if (objects.views.length) blockers.push(`views=${objects.views.join(",")}`);
  if (objects.matviews.length) blockers.push(`matviews=${objects.matviews.join(",")}`);
  if (objects.sequences.length) blockers.push(`sequences=${objects.sequences.join(",")}`);
  if (objects.functions.length) blockers.push(`funções=${objects.functions.join(",")}`);
  if (objects.types.length) blockers.push(`tipos=${objects.types.join(",")}`);

  if (blockers.length > 0) {
    throw new Core2MigrationError(
      `BLOQUEIO: O banco destino (DATABASE_URL_CORE_2) NÃO está vazio. Objetos encontrados: ${blockers.join(" | ")}`,
    );
  }
}

async function getTableColumns(client, tableName) {
  const res = await client.query(
    `
      SELECT
        a.attname AS name,
        pg_catalog.format_type(a.atttypid, a.atttypmod) AS pg_type,
        a.attnotnull AS not_null,
        a.attnum AS ordinal
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = $1
        AND a.attnum > 0
        AND NOT a.attisdropped
      ORDER BY a.attnum
    `,
    [tableName],
  );
  return res.rows;
}

async function getActiveForeignKeys(client) {
  const res = await client.query(`
    SELECT
      con.conname AS constraint_name,
      src_tbl.relname AS source_table,
      tgt_tbl.relname AS target_table,
      ARRAY(
        SELECT a.attname
        FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
        ORDER BY k.ord
      ) AS source_columns,
      ARRAY(
        SELECT a.attname
        FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
        ORDER BY k.ord
      ) AS target_columns
    FROM pg_constraint con
    JOIN pg_class src_tbl ON src_tbl.oid = con.conrelid
    JOIN pg_namespace src_ns ON src_ns.oid = src_tbl.relnamespace
    JOIN pg_class tgt_tbl ON tgt_tbl.oid = con.confrelid
    JOIN pg_namespace tgt_ns ON tgt_ns.oid = tgt_tbl.relnamespace
    WHERE con.contype = 'f'
      AND src_ns.nspname = 'public'
      AND tgt_ns.nspname = 'public'
    ORDER BY src_tbl.relname, con.conname
  `);
  return res.rows;
}

export function sortTablesTopologically(tableNames, foreignKeys) {
  const tableSet = new Set(tableNames);
  const inDegree = new Map();
  const dependents = new Map();

  for (const t of tableNames) {
    inDegree.set(t, 0);
    dependents.set(t, new Set());
  }

  for (const fk of foreignKeys) {
    const src = fk.source_table;
    const tgt = fk.target_table;
    if (!tableSet.has(src) || !tableSet.has(tgt) || src === tgt) continue;
    const deps = dependents.get(tgt);
    if (!deps.has(src)) {
      deps.add(src);
      inDegree.set(src, (inDegree.get(src) ?? 0) + 1);
    }
  }

  const queue = tableNames.filter((t) => inDegree.get(t) === 0).sort();
  const ordered = [];

  while (queue.length > 0) {
    const current = queue.shift();
    ordered.push(current);
    for (const child of dependents.get(current) ?? []) {
      const nextDeg = (inDegree.get(child) ?? 0) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) {
        queue.push(child);
        queue.sort();
      }
    }
  }

  if (ordered.length !== tableNames.length) {
    const remaining = tableNames.filter((t) => !ordered.includes(t)).sort();
    throw new Core2MigrationError(
      `Ciclo de FKs detectado entre tabelas: ${remaining.join(", ")}.`,
    );
  }

  return ordered;
}

async function getRowCounts(client, tables) {
  const counts = {};
  for (const table of tables) {
    const res = await client.query(
      `SELECT count(*)::bigint AS total FROM public.${quoteIdent(table)}`,
    );
    counts[table] = String(res.rows[0]?.total ?? "0");
  }
  return counts;
}

async function getCriticalColumnNonNullCounts(client, tableSet, schemaColsByTable) {
  const report = {};
  for (const { table, columns } of CRITICAL_COLUMN_PARITY_CHECKS) {
    if (!tableSet.has(table)) continue;
    const existingCols = new Set((schemaColsByTable[table] ?? []).map((c) => c.name));
    const checkCols = columns.filter((col) => existingCols.has(col));
    if (checkCols.length === 0) continue;

    const exprs = checkCols.map(
      (col, idx) =>
        `count(*) FILTER (WHERE ${quoteIdent(col)} IS NOT NULL)::bigint AS c_${idx}`,
    );
    const res = await client.query(
      `SELECT ${exprs.join(", ")} FROM public.${quoteIdent(table)}`,
    );
    report[table] = {};
    checkCols.forEach((col, idx) => {
      report[table][col] = String(res.rows[0]?.[`c_${idx}`] ?? "0");
    });
  }
  return report;
}

async function applySchemaToDestination(dstClient, { schemaFile, migrationsDir }) {
  if (schemaFile) {
    const absPath = resolve(schemaFile);
    const sqlText = await readFile(absPath, "utf8");
    await dstClient.query(sqlText);
    return { source: `schema-file:${absPath}`, appliedFiles: [] };
  }

  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();

  await dstClient.query(`
    CREATE TABLE IF NOT EXISTS public."_migrations" (
      "name" text PRIMARY KEY,
      "applied_at" timestamptz NOT NULL DEFAULT now()
    )
  `);

  const appliedFiles = [];
  for (const fileName of sqlFiles) {
    if (SEED_ONLY_MIGRATIONS.has(fileName)) {
      // Seed DML é ignorado para preservar apenas os dados reais vindos da origem.
      continue;
    }
    const text = await readFile(join(migrationsDir, fileName), "utf8");
    await dstClient.query(text);
    appliedFiles.push(fileName);
  }

  return { source: `migrations:${migrationsDir}`, appliedFiles };
}

function assertColumnParity(srcColsByTable, dstColsByTable, tablesToMigrate) {
  const issues = [];
  for (const table of tablesToMigrate) {
    const srcCols = srcColsByTable[table] ?? [];
    const dstCols = dstColsByTable[table] ?? [];
    if (dstCols.length === 0) {
      issues.push(`${table}: tabela ausente no schema do destino.`);
      continue;
    }
    const dstMap = new Map(dstCols.map((c) => [c.name, c]));
    for (const srcCol of srcCols) {
      const dstCol = dstMap.get(srcCol.name);
      if (!dstCol) {
        issues.push(`${table}.${srcCol.name}: coluna presente na origem mas ausente no destino.`);
      } else if (srcCol.pg_type !== dstCol.pg_type) {
        issues.push(
          `${table}.${srcCol.name}: divergência de tipo (origem=${srcCol.pg_type}, destino=${dstCol.pg_type}).`,
        );
      }
    }
  }
  if (issues.length > 0) {
    throw new Core2MigrationError(
      `BLOQUEIO DE SCHEMA: Incompatibilidade entre origem e destino:\n- ${issues.join("\n- ")}`,
    );
  }
}

function orderSelfReferencingRows(rows, idCol, parentCol) {
  const byId = new Map();
  for (const row of rows) {
    byId.set(row[idCol], row);
  }
  const ordered = [];
  const visited = new Set();

  const visit = (row, stack = new Set()) => {
    const id = row[idCol];
    if (visited.has(id)) return;
    const parentId = row[parentCol];
    if (parentId !== null && parentId !== undefined && parentId !== id && byId.has(parentId) && !stack.has(parentId)) {
      stack.add(id);
      visit(byId.get(parentId), stack);
      stack.delete(id);
    }
    if (!visited.has(id)) {
      visited.add(id);
      ordered.push(row);
    }
  };

  for (const row of rows) {
    visit(row);
  }
  return ordered;
}

async function copyTableData(srcClient, dstClient, tableName, columns, batchSize) {
  const colNames = columns.map((c) => c.name);
  const quotedCols = colNames.map(quoteIdent).join(", ");
  const colTypes = columns.map((c) => c.pg_type);

  const selectRes = await srcClient.query({
    text: `SELECT ${quotedCols} FROM public.${quoteIdent(tableName)}`,
    types: RAW_TEXT_TYPE_PARSERS,
  });

  let rows = selectRes.rows;
  if (rows.length === 0) return { table: tableName, copied: 0 };

  if (tableName === "comment" && colNames.includes("id") && colNames.includes("parentId")) {
    rows = orderSelfReferencingRows(rows, "id", "parentId");
  }

  for (let start = 0; start < rows.length; start += batchSize) {
    const chunk = rows.slice(start, start + batchSize);
    const values = [];
    const tuples = [];
    let paramIndex = 1;

    for (const row of chunk) {
      const placeholders = [];
      for (let c = 0; c < colNames.length; c += 1) {
        values.push(row[colNames[c]]);
        placeholders.push(`$${paramIndex}::${colTypes[c]}`);
        paramIndex += 1;
      }
      tuples.push(`(${placeholders.join(", ")})`);
    }

    const insertSql = `INSERT INTO public.${quoteIdent(tableName)} (${quotedCols}) VALUES ${tuples.join(", ")}`;
    await dstClient.query(insertSql, values);
  }

  return { table: tableName, copied: rows.length };
}

async function syncFeedbackSequence(dstClient, migratedSet) {
  if (!migratedSet.has("feedback")) return null;
  const res = await dstClient.query(`
    SELECT
      pg_get_serial_sequence('public."feedback"', 'id') AS seq_name,
      (SELECT COALESCE(MAX("id"), 1) FROM public."feedback") AS max_id,
      (SELECT COUNT(*) > 0 FROM public."feedback") AS has_rows
  `);
  const row = res.rows[0];
  if (!row?.seq_name) return null;
  const seqRes = await dstClient.query(
    `SELECT setval($1::regclass, $2::bigint, $3::boolean) AS new_value`,
    [row.seq_name, row.max_id, row.has_rows],
  );
  return {
    sequence: row.seq_name,
    value: String(seqRes.rows[0]?.new_value ?? row.max_id),
    isCalled: Boolean(row.has_rows),
  };
}

async function runPostMigrationVerification(dstClient, {
  tablesToMigrate,
  srcCounts,
  srcColParity,
  dstColsByTable,
  foreignKeys,
}) {
  const dstCounts = await getRowCounts(dstClient, tablesToMigrate);
  const countMismatches = [];
  for (const table of tablesToMigrate) {
    if (srcCounts[table] !== dstCounts[table]) {
      countMismatches.push(`${table}: origem=${srcCounts[table]} != destino=${dstCounts[table]}`);
    }
  }

  const migratedSet = new Set(tablesToMigrate);
  const dstColParity = await getCriticalColumnNonNullCounts(
    dstClient,
    migratedSet,
    dstColsByTable,
  );
  const colMismatches = [];
  for (const [table, cols] of Object.entries(srcColParity)) {
    for (const [col, srcVal] of Object.entries(cols)) {
      const dstVal = dstColParity[table]?.[col];
      if (srcVal !== dstVal) {
        colMismatches.push(`${table}.${col}: origem=${srcVal} != destino=${dstVal}`);
      }
    }
  }

  const orphanIssues = [];
  for (const fk of foreignKeys) {
    if (!migratedSet.has(fk.source_table) || !migratedSet.has(fk.target_table)) continue;
    const joinCond = fk.source_columns
      .map((col, idx) => `s.${quoteIdent(col)} = t.${quoteIdent(fk.target_columns[idx])}`)
      .join(" AND ");
    const nonNullCond = fk.source_columns
      .map((col) => `s.${quoteIdent(col)} IS NOT NULL`)
      .join(" AND ");
    const res = await dstClient.query(
      `SELECT count(*)::bigint AS orphans
       FROM public.${quoteIdent(fk.source_table)} s
       LEFT JOIN public.${quoteIdent(fk.target_table)} t ON ${joinCond}
       WHERE (${nonNullCond}) AND t.${quoteIdent(fk.target_columns[0])} IS NULL`,
    );
    const orphans = Number(res.rows[0]?.orphans ?? 0);
    if (orphans > 0) {
      orphanIssues.push(`${fk.constraint_name} (${fk.source_table} -> ${fk.target_table}): ${orphans}`);
    }
  }

  const duplicateChecks = {};
  if (migratedSet.has("user")) {
    const r = await dstClient.query(`SELECT (count(*) - count(DISTINCT "email"))::bigint AS d FROM public."user"`);
    duplicateChecks.user_email = Number(r.rows[0]?.d ?? 0);
  }
  if (migratedSet.has("session")) {
    const r = await dstClient.query(`SELECT (count(*) - count(DISTINCT "token"))::bigint AS d FROM public."session"`);
    duplicateChecks.session_token = Number(r.rows[0]?.d ?? 0);
  }
  if (migratedSet.has("catalog_episode")) {
    const r = await dstClient.query(`
      SELECT count(*)::bigint AS d FROM (
        SELECT "animeId", "seasonNumber", "number"
        FROM public."catalog_episode"
        GROUP BY "animeId", "seasonNumber", "number"
        HAVING count(*) > 1
      ) dup
    `);
    duplicateChecks.catalog_episode_key = Number(r.rows[0]?.d ?? 0);
  }

  const [extRes, trgRes, idxRes] = await Promise.all([
    dstClient.query(`SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'`),
    dstClient.query(
      `SELECT tgname FROM pg_trigger WHERE tgname = 'trg_prevent_catalog_anime_alias_cycle' AND NOT tgisinternal`,
    ),
    dstClient.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'catalog_anime_search_blob_trgm_idx'`,
    ),
  ]);

  const smoke = {};
  if (migratedSet.has("session") && migratedSet.has("user")) {
    await dstClient.query(
      `SELECT s."id", u."id" AS uid FROM public."session" s LEFT JOIN public."user" u ON u."id" = s."userId" LIMIT 1`,
    );
    smoke.auth_session_user_join = "ok";
  }
  if (
    migratedSet.has("catalog_episode") &&
    migratedSet.has("catalog_anime") &&
    migratedSet.has("episode_sources")
  ) {
    await dstClient.query(`
      SELECT e."id", e."videoUrl", e."videoUrl2", e."videoUrl3", e."videoUrl4", e."videoUrl5",
             e."hikari_player_episode_id",
             EXISTS (
               SELECT 1 FROM public."episode_sources" es
               WHERE es."episode_id" = e."id" AND es."lang" = 'dub'
             ) AS has_dub_source
      FROM public."catalog_episode" e
      LEFT JOIN public."catalog_anime" a ON a."id" = e."animeId"
      LIMIT 1
    `);
    smoke.recent_episodes_query = "ok";
  }
  if (
    migratedSet.has("catalog_airing_schedule") &&
    migratedSet.has("catalog_weekly_recurrence") &&
    migratedSet.has("catalog_anime") &&
    migratedSet.has("catalog_episode") &&
    migratedSet.has("catalog_season")
  ) {
    await dstClient.query(`
      SELECT s."id", a."id" AS aid
      FROM public."catalog_airing_schedule" s
      JOIN public."catalog_anime" a ON a."id" = s."animeId"
      LIMIT 1
    `);
    await dstClient.query(`
      SELECT r."id", a."id" AS aid
      FROM public."catalog_weekly_recurrence" r
      JOIN public."catalog_anime" a ON a."id" = r."animeId"
      LIMIT 1
    `);
    smoke.today_schedule_query = "ok";
  }

  const duplicateFailures = Object.entries(duplicateChecks)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k}=${v}`);

  const verification = {
    dstCounts,
    dstColParity,
    countMismatches,
    colMismatches,
    orphanIssues,
    duplicateChecks,
    duplicateFailures,
    pgTrgmInstalled: extRes.rows.length > 0,
    aliasCycleTriggerInstalled: trgRes.rows.length > 0,
    searchTrgmIndexInstalled: idxRes.rows.length > 0,
    smoke,
  };

  if (countMismatches.length > 0) {
    throw new Core2MigrationError(`Divergência de contagem:\n- ${countMismatches.join("\n- ")}`);
  }
  if (colMismatches.length > 0) {
    throw new Core2MigrationError(
      `Divergência de colunas críticas (valores não-nulos):\n- ${colMismatches.join("\n- ")}`,
    );
  }
  if (orphanIssues.length > 0) {
    throw new Core2MigrationError(`Integridade referencial violada:\n- ${orphanIssues.join("\n- ")}`);
  }
  if (duplicateFailures.length > 0) {
    throw new Core2MigrationError(`Duplicatas detectadas: ${duplicateFailures.join(", ")}`);
  }

  return verification;
}

async function exportSnapshotToDir(srcClient, exportDir, orderedTables, colsByTable, counts) {
  const absDir = resolve(exportDir);
  await mkdir(absDir, { recursive: true, mode: 0o700 });

  const manifest = {
    exportedAt: new Date().toISOString(),
    tables: [],
    note: "Contém dados sensíveis de autenticação (hashes e tokens criptografados). Não commitar no Git.",
  };

  for (const table of orderedTables) {
    const columns = colsByTable[table] ?? [];
    const colNames = columns.map((c) => c.name);
    const quotedCols = colNames.map(quoteIdent).join(", ");
    const res = await srcClient.query({
      text: `SELECT ${quotedCols} FROM public.${quoteIdent(table)}`,
      types: RAW_TEXT_TYPE_PARSERS,
    });

    const fileName = `${table}.json`;
    await writeFile(
      join(absDir, fileName),
      JSON.stringify({ table, columns, rowCount: res.rows.length, rows: res.rows }),
      { encoding: "utf8", mode: 0o600 },
    );
    manifest.tables.push({ table, file: fileName, rowCount: res.rows.length, expected: counts[table] });
  }

  await writeFile(join(absDir, "_manifest.json"), JSON.stringify(manifest, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });

  return absDir;
}

async function acquireAdvisoryLock(client, lockId) {
  const res = await client.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [lockId]);
  return Boolean(res.rows[0]?.acquired);
}

async function releaseAdvisoryLock(client, lockId) {
  await client.query("SELECT pg_advisory_unlock($1::bigint)", [lockId]);
}

export async function runCoreToCore2Migration({
  argv = process.argv.slice(2),
  envObj = process.env,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
  logger = console,
  createPool,
} = {}) {
  const options = parseArgs(argv);
  const secrets = collectSecrets(envObj);
  const { source, target } = validateConnectionsFromEnv(envObj);

  logger.log("[core->core2] Modo:", options.mode);
  logger.log(
    `[core->core2] Origem  (DATABASE_URL):        hash=${source.hash} db=${source.databaseName} neon=${source.isNeon}`,
  );
  logger.log(
    `[core->core2] Destino (DATABASE_URL_CORE_2): hash=${target.hash} db=${target.databaseName} neon=${target.isNeon}`,
  );
  if (!envObj.BETTER_AUTH_SECRET || !String(envObj.BETTER_AUTH_SECRET).trim()) {
    logger.log(
      "[core->core2] AVISO: BETTER_AUTH_SECRET não definida neste ambiente — lembre-se de mantê-la idêntica na Vercel ao apontar para o HIKARI CORE 2.",
    );
  }

  const makePool =
    typeof createPool === "function"
      ? createPool
      : (connectionString) =>
          new pg.Pool({
            connectionString,
            max: 1,
            connectionTimeoutMillis: 10000,
            idleTimeoutMillis: 10000,
          });

  const srcPool = makePool(source.trimmed, "source");
  const dstPool = makePool(target.trimmed, "target");

  let srcClient;
  let dstClient;
  let srcTxOpen = false;
  let dstTxOpen = false;
  let dstLockAcquired = false;

  try {
    srcClient = await srcPool.connect();
    dstClient = await dstPool.connect();

    // 1. Validar identidades reais nos servidores
    const [srcId, dstId] = await Promise.all([
      probeServerIdentity(srcClient),
      probeServerIdentity(dstClient),
    ]);
    logger.log(`[core->core2] Origem conectada:  db=${srcId.db} recovery=${srcId.in_recovery}`);
    logger.log(`[core->core2] Destino conectado: db=${dstId.db} recovery=${dstId.in_recovery}`);

    if (
      srcId.server_addr &&
      dstId.server_addr &&
      srcId.server_addr === dstId.server_addr &&
      srcId.server_port === dstId.server_port &&
      srcId.db === dstId.db
    ) {
      throw new Core2MigrationError(
        "BLOQUEIO DE ISOLAMENTO: origem e destino resolveram para o mesmo servidor/porta/banco.",
      );
    }

    // 2. Garantir destino vazio
    const dstObjects = await inspectPublicObjects(dstClient);
    assertDestinationIsEmpty(dstObjects);
    logger.log("[core->core2] Destino confirmado vazio (0 tabelas/views/funções/sequências/tipos em public).");

    // 3. Snapshot consistente SOMENTE LEITURA na origem
    await srcClient.query("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
    srcTxOpen = true;

    const srcObjects = await inspectPublicObjects(srcClient);
    const excludedSet = new Set(
      options.includeLegacyTables ? [] : DEFAULT_EXCLUDED_SEPARATED_TABLES,
    );
    const tablesToMigrate = srcObjects.tables.filter((t) => !excludedSet.has(t));
    const skippedTables = srcObjects.tables.filter((t) => excludedSet.has(t));

    const missingRequired = REQUIRED_PRESERVED_TABLES.filter((t) => !tablesToMigrate.includes(t));
    if (missingRequired.length > 0) {
      throw new Core2MigrationError(
        `BLOQUEIO: Tabelas obrigatórias ausentes na origem: ${missingRequired.join(", ")}`,
      );
    }

    const foreignKeys = await getActiveForeignKeys(srcClient);
    const orderedTables = sortTablesTopologically(tablesToMigrate, foreignKeys);

    const srcColsByTable = {};
    for (const table of orderedTables) {
      srcColsByTable[table] = await getTableColumns(srcClient, table);
    }

    const srcCounts = await getRowCounts(srcClient, orderedTables);
    const srcColParity = await getCriticalColumnNonNullCounts(
      srcClient,
      new Set(orderedTables),
      srcColsByTable,
    );

    logger.log(`[core->core2] Tabelas selecionadas (${orderedTables.length}):`, orderedTables.join(", "));
    if (skippedTables.length > 0) {
      logger.log(`[core->core2] Tabelas legadas separadas ignoradas (${skippedTables.length}):`, skippedTables.join(", "));
    }
    logger.log("[core->core2] Contagens na origem (snapshot REPEATABLE READ):", JSON.stringify(srcCounts));
    logger.log("[core->core2] Paridade de colunas críticas (não-nulos na origem):", JSON.stringify(srcColParity));

    let exportedTo = null;
    if (options.exportDir) {
      exportedTo = await exportSnapshotToDir(
        srcClient,
        options.exportDir,
        orderedTables,
        srcColsByTable,
        srcCounts,
      );
      logger.log(`[core->core2] Snapshot consistente salvo em: ${exportedTo}`);
    }

    if (options.mode === "preflight") {
      await srcClient.query("COMMIT");
      srcTxOpen = false;
      logger.log("[core->core2] PREFLIGHT CONCLUÍDO — nenhuma escrita realizada no destino.");
      return {
        mode: "preflight",
        sourceHash: source.hash,
        targetHash: target.hash,
        orderedTables,
        skippedTables,
        srcCounts,
        srcColParity,
        exportedTo,
      };
    }

    // 4. Advisory lock no destino
    dstLockAcquired = await acquireAdvisoryLock(dstClient, CORE2_MIGRATION_LOCK_ID);
    if (!dstLockAcquired) {
      throw new Core2MigrationError(
        "BLOQUEIO: Não foi possível adquirir advisory lock no destino (outra migração em andamento).",
      );
    }

    // 5. Transação atômica no destino: schema + verificação de colunas + carga + setval + verificações
    await dstClient.query("BEGIN");
    dstTxOpen = true;

    const schemaResult = await applySchemaToDestination(dstClient, {
      schemaFile: options.schemaFile,
      migrationsDir,
    });
    logger.log(`[core->core2] Schema aplicado a partir de: ${schemaResult.source}`);

    const dstColsByTable = {};
    for (const table of orderedTables) {
      dstColsByTable[table] = await getTableColumns(dstClient, table);
    }
    assertColumnParity(srcColsByTable, dstColsByTable, orderedTables);
    logger.log("[core->core2] Paridade de colunas e tipos confirmada entre origem e destino.");

    const copyResults = [];
    for (const table of orderedTables) {
      const copied = await copyTableData(
        srcClient,
        dstClient,
        table,
        srcColsByTable[table],
        options.batchSize,
      );
      copyResults.push(copied);
      logger.log(`[core->core2] Copiada ${table}: ${copied.copied} registro(s).`);
    }

    const sequenceSync = await syncFeedbackSequence(dstClient, new Set(orderedTables));
    if (sequenceSync) {
      logger.log(
        `[core->core2] Sequência ajustada: ${sequenceSync.sequence} -> ${sequenceSync.value} (is_called=${sequenceSync.isCalled})`,
      );
    }

    const verification = await runPostMigrationVerification(dstClient, {
      tablesToMigrate: orderedTables,
      srcCounts,
      srcColParity,
      dstColsByTable,
      foreignKeys,
    });

    await dstClient.query("COMMIT");
    dstTxOpen = false;
    await srcClient.query("COMMIT");
    srcTxOpen = false;

    logger.log("[core->core2] MIGRAÇÃO CONCLUÍDA E VERIFICADA COM SUCESSO.");
    logger.log("[core->core2] Smoke checks:", JSON.stringify(verification.smoke));
    logger.log(
      `[core->core2] Extensão/Trigger/GIN: pg_trgm=${verification.pgTrgmInstalled} trigger=${verification.aliasCycleTriggerInstalled} gin=${verification.searchTrgmIndexInstalled}`,
    );

    return {
      mode: "execute",
      sourceHash: source.hash,
      targetHash: target.hash,
      orderedTables,
      skippedTables,
      copyResults,
      sequenceSync,
      verification,
      exportedTo,
    };
  } catch (err) {
    if (dstTxOpen && dstClient) {
      try {
        await dstClient.query("ROLLBACK");
      } catch {
        // ignore rollback error
      }
    }
    if (srcTxOpen && srcClient) {
      try {
        await srcClient.query("ROLLBACK");
      } catch {
        // ignore rollback error
      }
    }
    throw new Core2MigrationError(sanitizeMessage(err, secrets));
  } finally {
    if (dstLockAcquired && dstClient) {
      try {
        await releaseAdvisoryLock(dstClient, CORE2_MIGRATION_LOCK_ID);
      } catch {
        // ignore unlock error
      }
    }
    if (dstClient) {
      try {
        dstClient.release();
      } catch {
        // ignore
      }
    }
    if (srcClient) {
      try {
        srcClient.release();
      } catch {
        // ignore
      }
    }
    await Promise.allSettled([dstPool.end(), srcPool.end()]);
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
  console.error("[core->core2] BLOQUEADO: O banco Neon CORE antigo (DATABASE_URL) foi desativado operacionalmente. Nenhuma conexão, consulta, migration, backfill ou sincronização é permitida.");
  process.exit(1);
  runCoreToCore2Migration().catch((err) => {
    console.error("[core->core2] ERRO:", sanitizeMessage(err));
    process.exit(1);
  });
}

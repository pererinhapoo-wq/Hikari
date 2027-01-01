#!/usr/bin/env node

/**
 * Transferência controlada das seis tabelas de dados do usuário: CORE -> PROFILE.
 * CORE permanece estritamente READ ONLY. Escrita só ocorre no PROFILE, dentro
 * de transação e protegida por advisory lock. Nenhum registro é sobrescrito.
 */

import pg from "pg";
import { fileURLToPath } from "node:url";

export const PROFILE_USER_DATA_LOCK_ID = "884192038475";
export const REQUIRED_MIGRATION = "0002_profile_user_data.sql";

export const TABLES = Object.freeze([
  { name: "user_favorite", columns: ["id","userId","targetType","animeId","characterId","studioId","companyId","personId","position","createdAt","animeSnapshot"], key: ["id"] },
  { name: "user_anime_tracking", columns: ["userId","animeId","status","score","episodesWatched","animeSnapshot","startedAt","completedAt","createdAt","updatedAt"], key: ["userId","animeId"] },
  { name: "user_custom_list", columns: ["id","userId","title","description","isPublic","createdAt","updatedAt"], key: ["id"] },
  { name: "user_custom_list_item", columns: ["listId","animeId","position","animeSnapshot","addedAt"], key: ["listId","animeId"] },
  { name: "user_episode_progress", columns: ["userId","animeId","episodeId","episodeNumber","currentTime","duration","accumulatedTime","accumulatedRemainderMs","autoCompleteSuppressed","playbackSessionId","updatedAt"], key: ["userId","animeId","episodeId"] },
  { name: "user_watched_episode", columns: ["userId","animeId","episodeId","episodeNumber","origin","watchedAt"], key: ["userId","animeId","episodeId"] },
]);

export class TransferError extends Error {
  constructor(message) { super(message); this.name = "TransferError"; }
}

function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalize(value[key])]));
  }
  return value;
}

export function stableRow(value) {
  return JSON.stringify(normalize(value));
}

export function analyzeTableRows({ table, sourceRows = [], destinationRows = [] }) {
  const keyOf = (row) => JSON.stringify(table.key.map((key) => row[key] ?? null));
  const source = new Map();
  const destination = new Map();
  const duplicates = [];
  const conflicts = [];
  for (const row of sourceRows) {
    const key = keyOf(row);
    if (source.has(key)) duplicates.push(key);
    else source.set(key, row);
  }
  for (const row of destinationRows) {
    const key = keyOf(row);
    if (destination.has(key)) duplicates.push(key);
    else destination.set(key, row);
  }
  const toInsert = [];
  const alreadyPresent = [];
  for (const [key, row] of source) {
    const existing = destination.get(key);
    if (!existing) toInsert.push(row);
    else if (stableRow(existing) === stableRow(row)) alreadyPresent.push(key);
    else conflicts.push(key);
  }
  return { sourceCount: sourceRows.length, destinationCount: destinationRows.length, insertCount: toInsert.length, alreadyPresentCount: alreadyPresent.length, toInsert, duplicates, conflicts };
}

function connectionIdentity(raw, label) {
  if (typeof raw !== "string" || !raw.trim()) throw new TransferError(`${label} ausente.`);
  let url;
  try { url = new URL(raw.trim()); } catch { throw new TransferError(`${label} inválida.`); }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new TransferError(`${label} precisa ser PostgreSQL.`);
  return { host: url.hostname.toLowerCase(), port: url.port || "5432", database: url.pathname.replace(/^\/+/, "") || "postgres", value: raw.trim() };
}

export function validateConnections(coreUrl, profileUrl) {
  const core = connectionIdentity(coreUrl, "DATABASE_URL (CORE)");
  const profile = connectionIdentity(profileUrl, "DATABASE_URL_PROFILE (PROFILE)");
  if (core.value === profile.value || (core.host === profile.host && core.port === profile.port && core.database === profile.database)) {
    throw new TransferError("Bloqueio de isolamento: CORE e PROFILE apontam para o mesmo banco.");
  }
  return { core, profile };
}

async function verifySchema(client, label) {
  if (label === "PROFILE") {
    const migration = await client.query('SELECT name FROM "_profile_migrations" WHERE name = $1', [REQUIRED_MIGRATION]);
    if (migration.rowCount !== 1) throw new TransferError('Migration PROFILE 0002 não encontrada.');
  }
  const result = await client.query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1::text[])",
    [TABLES.map((table) => table.name)],
  );
  const actual = new Map();
  for (const row of result.rows) {
    const columns = actual.get(row.table_name) ?? new Set();
    columns.add(row.column_name);
    actual.set(row.table_name, columns);
  }
  for (const table of TABLES) {
    const columns = actual.get(table.name);
    if (!columns) throw new TransferError(`Tabela ${label}.${table.name} não encontrada.`);
    for (const column of table.columns) {
      if (!columns.has(column)) throw new TransferError(`Coluna ${label}.${table.name}.${column} não encontrada.`);
    }
  }
}

async function readTable(client, table) {
  const order = table.key.map((column) => `"${column}" ASC`).join(", ");
  const result = await client.query(`SELECT to_jsonb(row_data)::text AS payload FROM "${table.name}" AS row_data ORDER BY ${order}`);
  return result.rows.map((row) => JSON.parse(row.payload));
}

async function insertRow(client, table, row) {
  const columns = table.columns;
  const placeholders = columns.map((_, index) => `$${index + 1}`).join(", ");
  const quotedColumns = columns.map((column) => `"${column}"`).join(", ");
  const values = columns.map((column) => row[column] ?? null);
  await client.query(`INSERT INTO "${table.name}" (${quotedColumns}) VALUES (${placeholders})`, values);
}

export async function runProfileUserDataTransfer({
  mode = "dry-run",
  coreUrl = process.env.DATABASE_URL,
  profileUrl = process.env.DATABASE_URL_PROFILE,
  logger = console,
  poolFactory = (url) => new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10000 }),
} = {}) {
  if (!["dry-run", "apply"].includes(mode)) throw new TransferError("Modo inválido.");
  const identity = validateConnections(coreUrl, profileUrl);
  const log = typeof logger?.log === "function" ? logger.log.bind(logger) : () => {};
  const corePool = poolFactory(identity.core.value);
  const profilePool = poolFactory(identity.profile.value);
  let coreClient;
  let profileClient;
  let profileTransaction = false;
  let lockAcquired = false;
  try {
    coreClient = await corePool.connect();
    profileClient = await profilePool.connect();
    await coreClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    if (mode === "apply") {
      const lock = await profileClient.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [PROFILE_USER_DATA_LOCK_ID]);
      if (!lock.rows?.[0]?.acquired) throw new TransferError("PROFILE ocupado por outra operação; transferência cancelada.");
      lockAcquired = true;
      await profileClient.query("BEGIN");
    } else {
      await profileClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    }
    profileTransaction = true;

    await verifySchema(coreClient, "CORE");
    await verifySchema(profileClient, "PROFILE");

    const report = { success: false, mode, sourceReadOnly: true, destinationWritten: false, tables: {} };
    for (const table of TABLES) {
      const [sourceRows, destinationRows] = await Promise.all([
        readTable(coreClient, table),
        readTable(profileClient, table),
      ]);
      const plan = analyzeTableRows({ table, sourceRows, destinationRows });
      if (plan.duplicates.length || plan.conflicts.length) {
        throw new TransferError(`Conflito em ${table.name}: duplicatas=${plan.duplicates.length}, divergências=${plan.conflicts.length}. Nenhum dado foi sobrescrito.`);
      }
      report.tables[table.name] = {
        source: plan.sourceCount,
        destinationBefore: plan.destinationCount,
        toInsert: plan.insertCount,
        alreadyPresent: plan.alreadyPresentCount,
      };
      if (mode === "apply") {
        for (const row of plan.toInsert) await insertRow(profileClient, table, row);
      }
    }

    if (mode === "apply") {
      for (const table of TABLES) {
        const [sourceRows, destinationRows] = await Promise.all([
          readTable(coreClient, table),
          readTable(profileClient, table),
        ]);
        const check = analyzeTableRows({ table, sourceRows, destinationRows });
        if (check.conflicts.length || check.duplicates.length || check.insertCount !== 0) {
          throw new TransferError(`Validação pós-cópia falhou em ${table.name}; transação será revertida.`);
        }
        report.tables[table.name].destinationAfter = check.destinationCount;
      }
      await profileClient.query("COMMIT");
      profileTransaction = false;
      report.destinationWritten = Object.values(report.tables).some((table) => table.toInsert > 0);
    } else {
      await profileClient.query("ROLLBACK");
      profileTransaction = false;
    }
    await coreClient.query("ROLLBACK");
    report.success = true;
    log("[profile-user-data] Relatório:", JSON.stringify(report));
    return report;
  } catch (error) {
    if (profileTransaction && profileClient) {
      try { await profileClient.query("ROLLBACK"); } catch {}
    }
    if (coreClient) {
      try { await coreClient.query("ROLLBACK"); } catch {}
    }
    const message = error instanceof Error ? error.message : "Erro desconhecido";
    log("[profile-user-data] Falha:", message.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_POSTGRES_URL]"));
    throw error;
  } finally {
    if (lockAcquired && profileClient) {
      try { await profileClient.query("SELECT pg_advisory_unlock($1::bigint)", [PROFILE_USER_DATA_LOCK_ID]); } catch {}
    }
    if (coreClient) coreClient.release();
    if (profileClient) profileClient.release();
    await corePool.end();
    await profilePool.end();
  }
}

const invokedPath = process.argv[1] ? fileURLToPath(import.meta.url) === process.argv[1] : false;
if (invokedPath) {
  const mode = process.argv.includes("--apply") ? "apply" : process.argv.includes("--dry-run") ? "dry-run" : null;
  const cliArgs = process.argv.slice(2);
  if (!mode || cliArgs.some((arg) => !["--apply", "--dry-run"].includes(arg)) || cliArgs.length !== 1) {
    console.error("Uso: node scripts/backfill-profile-user-data.mjs --dry-run|--apply");
    process.exitCode = 2;
  } else {
    runProfileUserDataTransfer({ mode }).catch(() => { process.exitCode = 1; });
  }
}

#!/usr/bin/env node

/**
 * Hikari Principal — Bootstrap e Verificação Segura do HIKARI CORE 2 (Sem Neon CORE antigo)
 *
 * Destino exclusivo: DATABASE_URL_CORE_2
 * Nunca conecta, lê ou depende do Neon CORE antigo (DATABASE_URL).
 *
 * USO:
 *   # Somente leitura (padrão) — verifica conexão, schema existente, migrations pendentes e contagens:
 *   node scripts/bootstrap-core2.mjs --check
 *
 *   # Aplicação aditiva e idempotente (somente migrations pendentes, sem seeds fictícios e sem apagar dados):
 *   node scripts/bootstrap-core2.mjs --apply --confirm-target=DATABASE_URL_CORE_2
 */

import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  CORE2_MIGRATIONS_DIR,
  CORE2_MIGRATIONS_TABLE,
} from "./migration-plan.mjs";

export class Core2BootstrapError extends Error {
  constructor(message) {
    super(message);
    this.name = "Core2BootstrapError";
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
    throw new Core2BootstrapError(`BLOQUEIO: ${label} não está definida.`);
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Core2BootstrapError(`BLOQUEIO: ${label} não é uma URL PostgreSQL válida.`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Core2BootstrapError(
      `BLOQUEIO: ${label} deve usar protocolo postgres:// ou postgresql://.`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new Core2BootstrapError(`BLOQUEIO: hostname ausente em ${label}.`);
  }
  const rawPath = parsed.pathname.replace(/^\/+/, "");
  if (!rawPath || rawPath.includes("/")) {
    throw new Core2BootstrapError(
      `BLOQUEIO: nome do banco inválido ou ausente em ${label}.`,
    );
  }
  let databaseName;
  try {
    databaseName = decodeURIComponent(rawPath).trim().toLowerCase();
  } catch {
    throw new Core2BootstrapError(`BLOQUEIO: nome do banco inválido em ${label}.`);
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
const DEFAULT_MIGRATIONS_DIR = join(ROOT_DIR, CORE2_MIGRATIONS_DIR);

export const CORE2_BOOTSTRAP_LOCK_ID = "884192038479";

export const CORE2_MIGRATION_MANIFEST = Object.freeze({
  "0001_auth.sql": Object.freeze({ dependencies: Object.freeze([]) }),
  "0002_calendar_schedule.sql": Object.freeze({ dependencies: Object.freeze([]) }),
  "0003_recent_episodes_minimal.sql": Object.freeze({ dependencies: Object.freeze([]) }),
});
const CORE2_INITIAL_MIGRATIONS = Object.freeze([
  "0001_auth.sql",
  "0002_calendar_schedule.sql",
  "0003_recent_episodes_minimal.sql",
]);

const ISOLATED_ENV_GUARD_VARS = [
  "DATABASE_URL",
  "HIKARI_EPISODE_DATABASE_URL",
  "DATABASE_URL_PROFILE",
  "DATABASE_URL_SOCIAL",
  "DATABASE_URL_COMMENTS",
];

/**
 * Escopo estrito das 4 funcionalidades do HIKARI CORE 2:
 * 1. Login administrativo (Better Auth)
 * 2. Calendário
 * 3. Episódios de Hoje
 * 4. Episódios Recentes (identificação mínima + hikari_player_episode_id)
 */
export const CORE2_REQUIRED_TABLE_GROUPS = {
  auth: ["user", "session", "account", "verification"],
  calendar: ["catalog_airing_schedule", "catalog_weekly_recurrence", "admin_settings"],
  recent_episodes: ["catalog_episode"],
};

function quoteIdent(ident) {
  if (typeof ident !== "string" || !/^[a-zA-Z0-9_]+$/.test(ident)) {
    throw new Core2BootstrapError(`Identificador SQL inválido: ${String(ident)}`);
  }
  return `"${ident}"`;
}

export function parseBootstrapCore2Args(argv = []) {
  let mode = "check";
  let confirmTarget = null;
  let migrations = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check" || arg === "--status") {
      mode = "check";
    } else if (arg === "--apply") {
      mode = "apply";
    } else if (arg.startsWith("--confirm-target=")) {
      confirmTarget = arg.slice("--confirm-target=".length).trim();
    } else if (arg === "--migrations" || arg.startsWith("--migrations=")) {
      if (migrations !== null) {
        throw new Core2BootstrapError("--migrations pode ser informado apenas uma vez.");
      }
      let value = arg === "--migrations" ? argv[i + 1] : arg.slice("--migrations=".length);
      if (arg === "--migrations") i += 1;
      if (!value || value.startsWith("-")) {
        throw new Core2BootstrapError("Valor ausente para --migrations.");
      }
      migrations = value.split(",").map((name) => name.trim());
    } else {
      throw new Core2BootstrapError(`Argumento desconhecido: ${arg}`);
    }
  }

  migrations ??= [...CORE2_INITIAL_MIGRATIONS];
  if (migrations.length === 0 || migrations.some((name) => !name)) {
    throw new Core2BootstrapError("--migrations exige uma lista não vazia de migrations.");
  }
  if (new Set(migrations).size !== migrations.length) {
    throw new Core2BootstrapError("--migrations não pode conter nomes duplicados.");
  }
  for (const name of migrations) {
    if (
      name.includes("/") ||
      name.includes("\\") ||
      !Object.hasOwn(CORE2_MIGRATION_MANIFEST, name)
    ) {
      throw new Core2BootstrapError(
        `BLOQUEIO: migration fora da allowlist do CORE 2: ${name}`,
      );
    }
  }

  if (mode === "apply" && confirmTarget !== "DATABASE_URL_CORE_2") {
    throw new Core2BootstrapError(
      "BLOQUEIO: --apply exige --confirm-target=DATABASE_URL_CORE_2 explicitamente.",
    );
  }

  return { mode, confirmTarget, migrations };
}

function isPathWithin(rootPath, candidatePath) {
  const relativePath = relative(rootPath, candidatePath);
  return (
    relativePath === "" ||
    (relativePath !== ".." &&
      !relativePath.startsWith(`..${sep}`) &&
      !isAbsolute(relativePath))
  );
}

export async function resolveCore2PathWithinRoot(rootPath, candidatePath) {
  if (typeof rootPath !== "string" || typeof candidatePath !== "string") {
    throw new Core2BootstrapError("Raiz ou caminho de migration inválido.");
  }
  if (candidatePath.split(/[\\/]+/).includes("..")) {
    throw new Core2BootstrapError("Traversal de caminho de migration não permitido.");
  }

  let canonicalRoot;
  let canonicalPath;
  try {
    canonicalRoot = await realpath(rootPath);
    canonicalPath = await realpath(candidatePath);
  } catch {
    throw new Core2BootstrapError(
      `Caminho de migration inexistente ou inválido: ${candidatePath}`,
    );
  }

  const rootInfo = await stat(canonicalRoot);
  if (!rootInfo.isDirectory()) {
    throw new Core2BootstrapError("A raiz autorizada de migrations não é um diretório.");
  }
  if (!isPathWithin(canonicalRoot, canonicalPath)) {
    throw new Core2BootstrapError(
      `Caminho de migration fora da raiz autorizada: ${candidatePath}`,
    );
  }

  const fileInfo = await stat(canonicalPath);
  if (!fileInfo.isFile()) {
    throw new Core2BootstrapError(
      `O caminho de migration não é um arquivo regular: ${candidatePath}`,
    );
  }
  return canonicalPath;
}

export async function validateOfficialMigrationRoot(repoRootPath, migrationsDirPath) {
  let canonicalRepoRoot;
  let canonicalMigrationsDir;
  try {
    canonicalRepoRoot = await realpath(repoRootPath);
    canonicalMigrationsDir = await realpath(migrationsDirPath);
  } catch {
    throw new Core2BootstrapError(
      "O diretório oficial de migrations do repositório não existe ou é inválido.",
    );
  }

  const expectedMigrationsDir = resolve(canonicalRepoRoot, CORE2_MIGRATIONS_DIR);
  if (canonicalMigrationsDir !== expectedMigrationsDir) {
    throw new Core2BootstrapError(
      "O diretório migrations não corresponde ao diretório oficial do repositório.",
    );
  }
  const directoryInfo = await stat(canonicalMigrationsDir);
  if (!directoryInfo.isDirectory()) {
    throw new Core2BootstrapError(
      "O diretório oficial de migrations não é um diretório.",
    );
  }
  return canonicalMigrationsDir;
}

async function resolveOfficialMigrationsDir() {
  return validateOfficialMigrationRoot(ROOT_DIR, DEFAULT_MIGRATIONS_DIR);
}

export async function resolveCore2MigrationPath(name) {
  if (
    typeof name !== "string" ||
    name.includes("/") ||
    name.includes("\\") ||
    !Object.hasOwn(CORE2_MIGRATION_MANIFEST, name)
  ) {
    throw new Core2BootstrapError(
      `BLOQUEIO: migration fora da allowlist do CORE 2: ${String(name)}`,
    );
  }
  const root = await resolveOfficialMigrationsDir();
  return resolveCore2PathWithinRoot(root, resolve(root, name));
}

export function resolveCore2MigrationPlan({
  requestedMigrations,
  availableMigrationNames,
  appliedMigrationNames = [],
  manifest = CORE2_MIGRATION_MANIFEST,
} = {}) {
  const manifestNames = new Set(Object.keys(manifest));
  const requested = [...(requestedMigrations ?? [])];
  const requestedSet = new Set(requested);
  const available = new Set(availableMigrationNames ?? []);
  const applied = new Set(appliedMigrationNames);

  if (requested.length === 0) {
    throw new Core2BootstrapError("A lista de migrations do CORE 2 está vazia.");
  }
  if (requestedSet.size !== requested.length) {
    throw new Core2BootstrapError("A lista de migrations contém nomes duplicados.");
  }

  for (const name of requested) {
    if (!manifestNames.has(name)) {
      throw new Core2BootstrapError(
        `BLOQUEIO: migration fora da allowlist do CORE 2: ${name}`,
      );
    }
    if (!available.has(name)) {
      throw new Core2BootstrapError(
        `Migration autorizada não encontrada no diretório: ${name}`,
      );
    }
  }

  const visitState = new Map();
  const orderedNames = [];
  const visit = (name) => {
    const state = visitState.get(name);
    if (state === "visiting") {
      throw new Core2BootstrapError(`Dependência cíclica detectada em ${name}.`);
    }
    if (state === "visited") return;

    visitState.set(name, "visiting");
    const dependencies = manifest[name]?.dependencies;
    if (!Array.isArray(dependencies)) {
      throw new Core2BootstrapError(
        `Dependências inválidas no manifesto da migration ${name}.`,
      );
    }

    for (const dependency of dependencies) {
      if (!manifestNames.has(dependency)) {
        throw new Core2BootstrapError(
          `Dependência desconhecida ou não autorizada: ${name} requer ${dependency}.`,
        );
      }
      if (!applied.has(dependency) && !requestedSet.has(dependency)) {
        throw new Core2BootstrapError(
          `Dependência não aplicada nem selecionada: ${name} requer ${dependency}.`,
        );
      }
      if (requestedSet.has(dependency)) visit(dependency);
    }

    visitState.set(name, "visited");
    orderedNames.push(name);
  };

  for (const name of requested) visit(name);

  const selectedMigrations = [...new Set(orderedNames)];
  return {
    selectedMigrations,
    pendingMigrations: selectedMigrations
      .filter((name) => !applied.has(name))
      .map((name) => ({ name, path: name })),
  };
}

export function validateCore2TargetEnv(envObj = process.env) {
  const target = normalizePostgresConnection(
    envObj.DATABASE_URL_CORE_2,
    "DATABASE_URL_CORE_2",
  );

  for (const guardVar of ISOLATED_ENV_GUARD_VARS) {
    const raw = envObj[guardVar];
    if (!raw || !raw.trim()) continue;
    const other = normalizePostgresConnection(raw, guardVar);
    if (target.trimmed === other.trimmed || target.signature === other.signature) {
      throw new Core2BootstrapError(
        `BLOQUEIO DE ISOLAMENTO: DATABASE_URL_CORE_2 não pode apontar para o mesmo endpoint/banco de ${guardVar}.`,
      );
    }
  }

  return target;
}

async function listPublicTables(client) {
  const monitoredTables = [
    CORE2_MIGRATIONS_TABLE,
    ...Object.values(CORE2_REQUIRED_TABLE_GROUPS).flat(),
  ];
  const res = await client.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_type = 'BASE TABLE'
      AND table_name = ANY($1::text[])
    ORDER BY table_name
  `, [monitoredTables]);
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
  const missingByGroup = {};
  const counts = {};
  for (const [group, tables] of Object.entries(CORE2_REQUIRED_TABLE_GROUPS)) {
    const missing = tables.filter((t) => !tableSet.has(t));
    if (missing.length > 0) missingByGroup[group] = missing;
    for (const table of tables) {
      const count = await getRowCountIfExists(client, tableSet, table);
      if (count !== null) counts[table] = count;
    }
  }
  return { missingByGroup, counts };
}

async function readAppliedMigrations(client, tableSet) {
  if (!tableSet.has(CORE2_MIGRATIONS_TABLE)) return [];
  const res = await client.query(
    `SELECT name FROM public.${quoteIdent(CORE2_MIGRATIONS_TABLE)} ORDER BY name`,
  );
  return res.rows.map((r) => r.name);
}

export async function runBootstrapCore2({
  argv = [],
  envObj = process.env,
  clientOverride = null,
  logger = console,
} = {}) {
  const options = parseBootstrapCore2Args(argv);
  const migrationsDir = await resolveOfficialMigrationsDir();
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const migrationFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();
  for (const name of options.migrations) {
    if (!migrationFiles.includes(name)) {
      throw new Core2BootstrapError(
        `Migration autorizada não encontrada no diretório oficial: ${name}`,
      );
    }
    await resolveCore2MigrationPath(name);
  }

  const secrets = [];

  let target = null;
  if (!clientOverride) {
    target = validateCore2TargetEnv(envObj);
    secrets.push(target.trimmed);
    for (const v of ISOLATED_ENV_GUARD_VARS) {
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
      `[core2-bootstrap] Modo: ${options.mode} | target_hash=${target?.hash ?? "override"} db=${identity.db ?? "unknown"} recovery=${identity.in_recovery ?? false}`,
    );

    if (options.mode === "apply") {
      if (identity.in_recovery) {
        throw new Core2BootstrapError(
          "BLOQUEIO: O banco destino está em modo read-only/recovery.",
        );
      }
      const lockRes = await client.query(
        `SELECT pg_try_advisory_lock($1::bigint) AS acquired`,
        [CORE2_BOOTSTRAP_LOCK_ID],
      );
      if (!lockRes.rows[0]?.acquired) {
        throw new Core2BootstrapError(
          "BLOQUEIO: Não foi possível adquirir o advisory lock do bootstrap CORE 2.",
        );
      }
      lockAcquired = true;
    }

    let tableSet = await listPublicTables(client);
    const beforeState = await inspectSchemaState(client, tableSet);
    const appliedBefore = await readAppliedMigrations(client, tableSet);
    const migrationPlan = resolveCore2MigrationPlan({
      requestedMigrations: options.migrations,
      availableMigrationNames: migrationFiles,
      appliedMigrationNames: appliedBefore,
    });
    const candidates = migrationPlan.pendingMigrations;

    logger.log(
      `[core2-bootstrap] Tabelas CORE 2 monitoradas em public: ${tableSet.size} | migrations já registradas: ${appliedBefore.length} | selecionadas: ${migrationPlan.selectedMigrations.join(", ")} | pendentes: ${candidates.length}`,
    );

    if (options.mode === "check") {
      return {
        mode: "check",
        connected: true,
        database: identity.db ?? null,
        existingTableCount: tableSet.size,
        missingByGroup: beforeState.missingByGroup,
        counts: beforeState.counts,
        appliedCount: appliedBefore.length,
        selectedMigrations: migrationPlan.selectedMigrations,
        pendingMigrations: candidates.map((m) => m.name),
        skippedSeeds: [],
        appliedNow: [],
        skippedDueToExistingData: [],
      };
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.${quoteIdent(CORE2_MIGRATIONS_TABLE)} (
        "name" text PRIMARY KEY,
        "applied_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    tableSet = await listPublicTables(client);

    const appliedNow = [];
    const skippedDueToExistingData = [];

    for (const { name } of candidates) {
      const migrationPath = await resolveCore2MigrationPath(name);
      const sqlText = await readFile(migrationPath, "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sqlText);
        await client.query(
          `INSERT INTO public.${quoteIdent(CORE2_MIGRATIONS_TABLE)} ("name") VALUES ($1) ON CONFLICT ("name") DO NOTHING`,
          [name],
        );
        await client.query("COMMIT");
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // preserve original error
        }
        throw new Core2BootstrapError(
          `Falha ao aplicar migration ${name}: ${sanitizeMessage(err, secrets)}`,
        );
      }

      appliedNow.push(name);
      tableSet = await listPublicTables(client);
      logger.log(`[core2-bootstrap] Aplicada ${name}`);
    }

    const afterState = await inspectSchemaState(client, tableSet);
    for (const [table, beforeCount] of Object.entries(beforeState.counts)) {
      const afterCount = afterState.counts[table];
      if (afterCount !== undefined && BigInt(afterCount) < BigInt(beforeCount)) {
        throw new Core2BootstrapError(
          `ALERTA DE INTEGRIDADE: contagem de "${table}" reduziu de ${beforeCount} para ${afterCount}.`,
        );
      }
    }

    return {
      mode: "apply",
      connected: true,
      database: identity.db ?? null,
      existingTableCount: tableSet.size,
      missingByGroup: afterState.missingByGroup,
      counts: afterState.counts,
      appliedCount: appliedBefore.length + appliedNow.length,
      selectedMigrations: migrationPlan.selectedMigrations,
      pendingMigrations: candidates.map((m) => m.name),
      skippedSeeds: [],
      appliedNow,
      skippedDueToExistingData,
    };
  } finally {
    if (lockAcquired && client) {
      try {
        await client.query(`SELECT pg_advisory_unlock($1::bigint)`, [
          CORE2_BOOTSTRAP_LOCK_ID,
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
  runBootstrapCore2({ argv: process.argv.slice(2) })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (report.mode === "apply" && Object.keys(report.missingByGroup).length > 0) {
        process.exit(2);
      }
    })
    .catch((err) => {
      console.error("[core2-bootstrap] ERRO:", sanitizeMessage(err));
      process.exit(1);
    });
}

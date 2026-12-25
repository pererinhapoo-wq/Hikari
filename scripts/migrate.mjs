#!/usr/bin/env node

/**
 * Explicit database migrator & schema state verifier (node-postgres, `pg`).
 * Includes session-level PostgreSQL advisory locks for true mutual exclusion.
 */

import { readdir, readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import pg from "pg";
import { pendingMigrations } from "./migration-plan.mjs";

export const CORE_ADVISORY_LOCK_ID = "884192038471";
export const ADVISORY_LOCK_TIMEOUT_MS = 60000;
export const ADVISORY_LOCK_POLL_INTERVAL_MS = 1000;

export function getDatabaseHash(value) {
  if (!value || !String(value).trim()) {
    return "DATABASE_URL_NOT_SET";
  }

  return createHash("sha256")
    .update(String(value).trim())
    .digest("hex")
    .slice(0, 12);
}

export function parseMigrateArgs(argv, availableMigrations = null) {
  let mode = "apply";
  let only = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      if (mode !== "apply") {
        throw new Error(`Cannot combine multiple mode flags: ${arg}`);
      }
      if (only.length > 0) {
        throw new Error("Cannot combine --only with --check");
      }
      mode = "check";
    } else if (arg === "--status") {
      if (mode !== "apply") {
        throw new Error(`Cannot combine multiple mode flags: ${arg}`);
      }
      if (only.length > 0) {
        throw new Error("Cannot combine --only with --status");
      }
      mode = "status";
    } else if (arg === "--precheck-0053-0054") {
      if (mode !== "apply") {
        throw new Error(`Cannot combine multiple mode flags: ${arg}`);
      }
      if (only.length > 0) {
        throw new Error("Cannot combine --only with --precheck-0053-0054");
      }
      mode = "precheck-0053-0054";
    } else if (arg === "--only") {
      if (mode !== "apply") {
        throw new Error(`Cannot combine --only with --${mode}`);
      }
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --only argument");
      }
      if (next.includes("/") || next.includes("\\") || next.includes("..")) {
        throw new Error(
          "Invalid migration name for --only: path traversal characters are prohibited.",
        );
      }
      if (only.includes(next)) {
        throw new Error(`Duplicate --only argument: "${next}"`);
      }
      if (availableMigrations && !availableMigrations.includes(next)) {
        throw new Error(
          `Specified migration "${next}" not found in local migrations.`,
        );
      }
      only.push(next);
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    mode,
    only: only.length === 1 ? only[0] : only.length > 1 ? only : null,
  };
}

export function verifyCore00530054Precheck({
  applied = [],
  pending = [],
  migrationEntries = [],
} = {}) {
  // 1. 0055 must be registered in history
  if (!applied.includes("0055_core_block_outbox.sql")) {
    throw new Error(
      'Validação fail-closed CORE 0053/0054: migration "0055_core_block_outbox.sql" must be registered in _migrations.',
    );
  }

  // 2. No unexpected migrations in history (if migrationEntries provided)
  if (migrationEntries.length > 0) {
    const unexpectedHistory = applied.filter(
      (name) => !migrationEntries.includes(name),
    );
    if (unexpectedHistory.length > 0) {
      throw new Error(
        `Validação fail-closed CORE 0053/0054: unexpected migration(s) found in history: ${unexpectedHistory.join(", ")}`,
      );
    }
  }

  // 3. No unexpected migrations pending
  const targetMigrations = [
    "0053_profile_badges.sql",
    "0054_profile_blue_verified.sql",
  ];
  const unexpectedPending = pending.filter(
    (name) => !targetMigrations.includes(name),
  );
  if (unexpectedPending.length > 0) {
    throw new Error(
      `Validação fail-closed CORE 0053/0054: unexpected pending migration(s): ${unexpectedPending.join(", ")}. Execução abortada antes de qualquer DDL.`,
    );
  }

  const p53 = pending.includes("0053_profile_badges.sql");
  const p54 = pending.includes("0054_profile_blue_verified.sql");
  const a53 = applied.includes("0053_profile_badges.sql");
  const a54 = applied.includes("0054_profile_blue_verified.sql");

  // Estado A — aplicação necessária: 0055 registrada, 0053 e 0054 pendentes, nenhuma outra pendente
  const isStateA = p53 && p54 && !a53 && !a54 && pending.length === 2;

  // Estado B — aplicação parcial: 0055 registrada, 0053 aplicada, 0054 pendente, nenhuma outra pendente
  const isStateB = a53 && p54 && !p53 && !a54 && pending.length === 1;

  // Estado C — já concluído: 0055, 0053 e 0054 registradas, nenhuma pendente
  const isStateC = a53 && a54 && !p53 && !p54 && pending.length === 0;

  if (isStateA) {
    return {
      valid: true,
      state: "A",
      description: "Estado A — aplicação necessária: 0053 e 0054 pendentes, 0055 registrada.",
    };
  }

  if (isStateB) {
    return {
      valid: true,
      state: "B",
      description: "Estado B — aplicação parcial: 0053 aplicada, 0054 pendente, 0055 registrada.",
    };
  }

  if (isStateC) {
    return {
      valid: true,
      state: "C",
      description: "Estado C — já concluído: 0053, 0054 e 0055 registradas (nenhuma pendente).",
    };
  }

  throw new Error(
    `Validação fail-closed CORE 0053/0054 falhou: estado do banco não corresponde a nenhum estado permitido (Estado A: 0053 e 0054 pendentes; Estado B: 0053 aplicada e 0054 pendente; Estado C: 0053, 0054 e 0055 registradas). Estado encontrado: pending=[${pending.join(", ")}], applied=[0053: ${a53}, 0054: ${a54}, 0055: true]. Execução abortada antes de qualquer DDL.`,
  );
}

export const verifyCore00530054State = verifyCore00530054Precheck;

async function acquireAdvisoryLock(
  client,
  lockId,
  timeoutMs = ADVISORY_LOCK_TIMEOUT_MS,
  pollIntervalMs = ADVISORY_LOCK_POLL_INTERVAL_MS,
) {
  const start = Date.now();
  while (true) {
    const res = await client.query(
      "SELECT pg_try_advisory_lock($1::bigint) AS acquired",
      [lockId],
    );
    if (res.rows[0]?.acquired) {
      return true;
    }
    if (Date.now() - start >= timeoutMs) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

async function releaseAdvisoryLock(client, lockId) {
  await client.query("SELECT pg_advisory_unlock($1::bigint)", [lockId]);
}

export async function runMigrations({
  databaseUrl,
  migrationsDir,
  mode = "apply",
  only = null,
  createPool = (url) =>
    new pg.Pool({
      connectionString: url,
      max: 1,
      connectionTimeoutMillis: 10000,
    }),
  logger = console,
  lockId = CORE_ADVISORY_LOCK_ID,
  timeoutMs = ADVISORY_LOCK_TIMEOUT_MS,
} = {}) {
  const cleanUrl = typeof databaseUrl === "string" ? databaseUrl.trim() : "";
  logger.log(`[migrate] mode: ${mode}`);
  if (only) {
    logger.log(`[migrate] only: ${only}`);
  }
  logger.log(`[migrate] database hash: ${getDatabaseHash(cleanUrl)}`);

  if (!cleanUrl) {
    throw new Error(
      "DATABASE_URL is required — cannot verify schema state or apply migrations without a database connection.",
    );
  }

  let entries;
  try {
    entries = await readdir(migrationsDir, { withFileTypes: true });
  } catch (err) {
    logger.error("[migrate] failed to read migrations directory.");
    logger.error(err?.message || err);
    throw err;
  }

  const migrationEntries = entries.map((entry) => entry.name).sort();
  logger.log("[migrate] migrations directory:", migrationsDir);
  logger.log("[migrate] files found:", migrationEntries);

  const localMigrations = pendingMigrations(migrationEntries, []);
  logger.log(
    "[migrate] local migrations discovered:",
    localMigrations.map(({ name }) => name),
  );

  const pool = createPool(cleanUrl);
  const client = await pool.connect();
  let lockAcquired = false;

  try {
    // 1. Acquire advisory lock BEFORE querying or creating history table
    logger.log("[migrate] acquiring advisory lock for CORE...");
    const acquired = await acquireAdvisoryLock(client, lockId, timeoutMs);
    if (!acquired) {
      throw new Error(
        "BLOQUEIO: Não foi possível adquirir o advisory lock do migrator CORE dentro do tempo limite de 60 segundos.",
      );
    }
    lockAcquired = true;
    logger.log("[migrate] advisory lock acquired successfully.");

    let applied = [];
    if (mode === "apply") {
      await client.query(
        `
          CREATE TABLE IF NOT EXISTS _migrations (
            name TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `,
      );
      const appliedRows = await client.query(
        "SELECT name FROM _migrations ORDER BY name",
      );
      applied = appliedRows.rows.map((row) => row.name);
    } else {
      const regRes = await client.query(
        "SELECT to_regclass('_migrations') AS table_name",
      );
      const exists = Boolean(regRes.rows?.[0]?.table_name);
      if (exists) {
        const appliedRows = await client.query(
          "SELECT name FROM _migrations ORDER BY name",
        );
        applied = appliedRows.rows.map((row) => row.name);
      }
    }

    logger.log("[migrate] migrations already registered:", applied);

    let pending = pendingMigrations(migrationEntries, applied);

    const onlyList = only ? (Array.isArray(only) ? only : [only]) : null;
    const isTargeting00530054 =
      mode === "precheck-0053-0054" ||
      (onlyList &&
        (onlyList.includes("0053_profile_badges.sql") ||
          onlyList.includes("0054_profile_blue_verified.sql")));

    if (isTargeting00530054) {
      // Regra crítica: validar lista COMPLETA de pendências sob o advisory lock antes de filtrar
      const precheckResult = verifyCore00530054Precheck({
        applied,
        pending: pending.map((p) => p.name),
        migrationEntries,
      });
      logger.log(`[migrate] ${precheckResult.description}`);

      if (mode === "precheck-0053-0054") {
        return {
          mode,
          applied,
          pending: pending.map((p) => p.name),
          appliedCount: 0,
          precheckState: precheckResult.state,
        };
      }
    }

    if (onlyList) {
      for (const name of onlyList) {
        if (name.includes("/") || name.includes("\\") || name.includes("..")) {
          throw new Error(
            `Invalid migration name for --only: path traversal characters are prohibited.`,
          );
        }
        const found = localMigrations.find((m) => m.name === name);
        if (!found) {
          throw new Error(
            `Specified migration "${name}" not found in local migrations.`,
          );
        }
        if (applied.includes(name)) {
          logger.log(`[migrate] notice: migration "${name}" specified via --only is already applied.`);
        }
      }
      pending = pending.filter((m) => onlyList.includes(m.name));
      pending.sort((a, b) => onlyList.indexOf(a.name) - onlyList.indexOf(b.name));
      logger.log(`[migrate] restricted to migrations via --only: ${onlyList.join(", ")}`);
    }

    logger.log(
      "[migrate] migrations pending after database check:",
      pending.map(({ name }) => name),
    );

    if (mode === "status") {
      logger.log(
        pending.length > 0
          ? `[migrate] status: ${pending.length} pending migration(s).`
          : "[migrate] status: up to date.",
      );
      return { mode, applied, pending: pending.map((p) => p.name), appliedCount: 0 };
    }

    if (mode === "check") {
      if (pending.length > 0) {
        const names = pending.map((p) => p.name).join(", ");
        throw new Error(
          `Database schema is behind: ${pending.length} pending migration(s) (${names}). Run "npm run db:migrate" before deploying incompatible code.`,
        );
      }
      logger.log("[migrate] check passed — database schema is up to date.");
      return { mode, applied, pending: [], appliedCount: 0 };
    }

    if (pending.length === 0) {
      logger.log("[migrate] up to date.");
      return { mode, applied, pending: [], appliedCount: 0 };
    }

    let count = 0;
    for (const { name } of pending) {
      const migrationPath = join(migrationsDir, name);
      logger.log(`[migrate] applying ${name}`);
      const text = await readFile(migrationPath, "utf8");

      try {
        await client.query("BEGIN");
        await client.query(text);
        await client.query("INSERT INTO _migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (err) {
        logger.error(`[migrate] error applying ${name}`);
        try {
          await client.query("ROLLBACK");
        } catch {
          // Keep original error.
        }
        throw err;
      }

      logger.log(`[migrate] applied ${name}`);
      count += 1;
    }

    logger.log(`[migrate] done — ${count} migration(s) applied.`);
    return {
      mode,
      applied,
      pending: pending.map((p) => p.name),
      appliedCount: count,
    };
  } finally {
    if (lockAcquired) {
      try {
        await releaseAdvisoryLock(client, lockId);
      } catch {
        try {
          client.release(true);
        } catch {
          // Ignore connection destroy failure during lock cleanup.
        }
      }
    }
    try {
      client.release();
    } catch {
      // Ignore release failure during pool cleanup.
    }
    try {
      await pool.end();
    } catch {
      // Ignore pool termination failure.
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
  console.error("[migrate] BLOQUEADO: O banco Neon CORE antigo (DATABASE_URL) foi desativado operacionalmente. Nenhuma conexão, consulta, migration, backfill ou sincronização é permitida.");
  process.exit(1);
  const migrationsDir = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "migrations",
  );
  const { mode, only } = parseMigrateArgs(process.argv.slice(2));

  runMigrations({
    databaseUrl: process.env.DATABASE_URL,
    migrationsDir,
    mode,
    only,
  }).catch((err) => {
    console.error("[migrate] failed:", err?.message || err);

    for (const key of ["code", "detail", "hint", "position", "where"]) {
      if (err?.[key] != null) {
        console.error(`[migrate]   ${key}: ${err[key]}`);
      }
    }

    process.exit(1);
  });
}

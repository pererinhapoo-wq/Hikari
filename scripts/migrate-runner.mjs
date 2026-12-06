#!/usr/bin/env node

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import pg from "pg";
import { pendingMigrations } from "./migration-plan.mjs";
import { resolveDatabaseTarget } from "./db-targets.mjs";

export const ADVISORY_LOCK_TIMEOUT_MS = 60000;
export const ADVISORY_LOCK_POLL_INTERVAL_MS = 1000;

export function getDatabaseUrlHash(value, envVar = "DATABASE_URL") {
  if (!value || !String(value).trim()) {
    return `${envVar}_NOT_SET`;
  }
  return createHash("sha256")
    .update(String(value).trim())
    .digest("hex")
    .slice(0, 12);
}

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

export async function runTargetMigrations({
  targetId,
  targetOverride,
  databaseUrl,
  migrationsDir,
  mode = "apply",
  logger = console,
  lockId,
  timeoutMs = ADVISORY_LOCK_TIMEOUT_MS,
  envObj = process.env,
  createPool,
} = {}) {
  const target = targetOverride ?? resolveDatabaseTarget(targetId);
  const resolvedEnvVar = target.envVar;
  const resolvedUrl =
    databaseUrl !== undefined ? databaseUrl : envObj?.[resolvedEnvVar];
  const cleanUrl = typeof resolvedUrl === "string" ? resolvedUrl.trim() : "";
  const resolvedDir = migrationsDir ?? target.migrationsDir;
  const resolvedLockId = lockId ?? target.advisoryLockId;
  const table = target.migrationsTable;
  const prefix = target.logPrefix ?? `[${target.id}-migrate]`;

  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
    throw new Error(`Invalid migrations table name: ${table}`);
  }

  logger.log(`${prefix} mode: ${mode}`);
  logger.log(
    `${prefix} database hash: ${getDatabaseUrlHash(cleanUrl, resolvedEnvVar)}`,
  );

  if (!cleanUrl) {
    throw new Error(
      `${resolvedEnvVar} is required — cannot verify schema state or apply ${target.label} migrations without ${resolvedEnvVar}.`,
    );
  }

  let entries;
  try {
    entries = await readdir(resolvedDir, { withFileTypes: true });
  } catch (err) {
    logger.error(`${prefix} failed to read ${target.label} migrations directory.`);
    logger.error(err?.message || err);
    throw err;
  }

  const migrationEntries = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();
  logger.log(`${prefix} migrations directory:`, resolvedDir);
  logger.log(`${prefix} files found:`, migrationEntries);

  const pool =
    typeof createPool === "function"
      ? createPool(cleanUrl)
      : new pg.Pool({
          connectionString: cleanUrl,
          max: 1,
          connectionTimeoutMillis: 10000,
        });
  const client = await pool.connect();
  let lockAcquired = false;

  try {
    logger.log(`${prefix} acquiring advisory lock for ${target.label}...`);
    const acquired = await acquireAdvisoryLock(client, resolvedLockId, timeoutMs);
    if (!acquired) {
      throw new Error(
        `BLOQUEIO: Não foi possível adquirir o advisory lock do migrator ${target.label} dentro do tempo limite de 60 segundos.`,
      );
    }
    lockAcquired = true;
    logger.log(`${prefix} advisory lock acquired successfully.`);

    let applied = [];
    if (mode === "apply") {
      await client.query(
        `
          CREATE TABLE IF NOT EXISTS "${table}" (
            name TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `,
      );
      const appliedRows = await client.query(
        `SELECT name FROM "${table}" ORDER BY name`,
      );
      applied = appliedRows.rows.map((row) => row.name);
    } else {
      const regRes = await client.query(
        `SELECT to_regclass($1) AS table_name`,
        [table],
      );
      const exists = Boolean(regRes.rows?.[0]?.table_name);
      if (exists) {
        const appliedRows = await client.query(
          `SELECT name FROM "${table}" ORDER BY name`,
        );
        applied = appliedRows.rows.map((row) => row.name);
      }
    }

    logger.log(`${prefix} migrations already registered:`, applied);

    const pending = pendingMigrations(migrationEntries, applied);
    logger.log(
      `${prefix} pending migrations:`,
      pending.map(({ name }) => name),
    );

    if (mode === "status" || mode === "check") {
      if (mode === "check" && pending.length > 0) {
        throw new Error(
          `${prefix} schema out of date for ${target.label}: ${pending.length} pending migration(s).`,
        );
      }
      return {
        target: target.id,
        mode,
        applied,
        pending: pending.map((p) => p.name),
        appliedCount: 0,
      };
    }

    if (pending.length === 0) {
      logger.log(`${prefix} ${target.id} schema is up to date.`);
      return {
        target: target.id,
        mode,
        applied,
        pending: [],
        appliedCount: 0,
      };
    }

    let count = 0;
    for (const { name } of pending) {
      const migrationPath = join(resolvedDir, name);
      logger.log(`${prefix} applying ${name}`);
      const text = await readFile(migrationPath, "utf8");

      try {
        await client.query("BEGIN");
        await client.query(text);
        await client.query(`INSERT INTO "${table}" (name) VALUES ($1)`, [name]);
        await client.query("COMMIT");
      } catch (err) {
        logger.error(`${prefix} error applying ${name}`);
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }
      logger.log(`${prefix} applied ${name}`);
      count += 1;
    }

    logger.log(`${prefix} done — ${count} migration(s) applied.`);
    return {
      target: target.id,
      mode,
      applied,
      pending: pending.map((p) => p.name),
      appliedCount: count,
    };
  } finally {
    if (lockAcquired) {
      try {
        await releaseAdvisoryLock(client, resolvedLockId);
      } catch {
        try {
          client.release(true);
        } catch {
          // ignore
        }
      }
    }
    try {
      client.release();
    } catch {
      // ignore
    }
    try {
      await pool.end();
    } catch {
      // ignore
    }
  }
}

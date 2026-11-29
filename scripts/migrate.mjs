#!/usr/bin/env node

/**
 * Explicit database migrator & schema state verifier (node-postgres, `pg`).
 *
 * Decoupled from `npm run build`: must be invoked explicitly via
 * `npm run db:migrate`, `npm run db:migrate:status`, or `npm run db:migrate:check`.
 *
 * Guarantees:
 * - Never claims there are no pending migrations without verifying the real DB.
 * - Never swallows connection/quota errors (e.g. Neon code 53000) as success.
 * - Preserves `_migrations` history and applies each pending `.sql` atomically.
 */

import { readdir, readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import pg from "pg";
import { pendingMigrations } from "./migration-plan.mjs";

export function getDatabaseHash(value) {
  if (!value || !String(value).trim()) {
    return "DATABASE_URL_NOT_SET";
  }

  return createHash("sha256")
    .update(String(value).trim())
    .digest("hex")
    .slice(0, 12);
}

export function parseMigrateArgs(argv) {
  let mode = "apply";
  for (const arg of argv) {
    if (arg === "--check") {
      mode = "check";
    } else if (arg === "--status") {
      mode = "status";
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { mode };
}

export async function runMigrations({
  databaseUrl,
  migrationsDir,
  mode = "apply",
  createPool = (url) =>
    new pg.Pool({
      connectionString: url,
      max: 1,
      connectionTimeoutMillis: 10000,
    }),
  logger = console,
} = {}) {
  const cleanUrl = typeof databaseUrl === "string" ? databaseUrl.trim() : "";
  logger.log(`[migrate] mode: ${mode}`);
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

  try {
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

    const pending = pendingMigrations(migrationEntries, applied);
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
    client.release();
    await pool.end();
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
  const migrationsDir = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "migrations",
  );
  const { mode } = parseMigrateArgs(process.argv.slice(2));

  runMigrations({
    databaseUrl: process.env.DATABASE_URL,
    migrationsDir,
    mode,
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

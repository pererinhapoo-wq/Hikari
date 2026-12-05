#!/usr/bin/env node

/**
 * Independent Social Database Migrator (`scripts/migrate-social.mjs`).
 * Uses exclusively `DATABASE_URL_SOCIAL` (no fallback to `DATABASE_URL`).
 * Tracks applied migrations in `_social_migrations`.
 * Applies migrations from `migrations/social/`.
 */

import { readdir, readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import pg from "pg";
import { pendingMigrations } from "./migration-plan.mjs";

function getDatabaseHash(value) {
  if (!value || !String(value).trim()) {
    return "DATABASE_URL_SOCIAL_NOT_SET";
  }
  return createHash("sha256")
    .update(String(value).trim())
    .digest("hex")
    .slice(0, 12);
}

export async function runSocialMigrations({
  databaseUrl = process.env.DATABASE_URL_SOCIAL,
  migrationsDir,
  mode = "apply",
  logger = console,
} = {}) {
  const cleanUrl = typeof databaseUrl === "string" ? databaseUrl.trim() : "";
  logger.log(`[social-migrate] mode: ${mode}`);
  logger.log(`[social-migrate] database hash: ${getDatabaseHash(cleanUrl)}`);

  if (!cleanUrl) {
    throw new Error(
      "DATABASE_URL_SOCIAL is required — cannot verify schema state or apply social migrations without DATABASE_URL_SOCIAL.",
    );
  }

  let entries;
  try {
    entries = await readdir(migrationsDir, { withFileTypes: true });
  } catch (err) {
    logger.error("[social-migrate] failed to read social migrations directory.");
    logger.error(err?.message || err);
    throw err;
  }

  const migrationEntries = entries.map((entry) => entry.name).sort();
  logger.log("[social-migrate] migrations directory:", migrationsDir);
  logger.log("[social-migrate] files found:", migrationEntries);

  const pool = new pg.Pool({
    connectionString: cleanUrl,
    max: 1,
    connectionTimeoutMillis: 10000,
  });
  const client = await pool.connect();

  try {
    let applied = [];
    if (mode === "apply") {
      await client.query(
        `
          CREATE TABLE IF NOT EXISTS _social_migrations (
            name TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `,
      );
      const appliedRows = await client.query(
        "SELECT name FROM _social_migrations ORDER BY name",
      );
      applied = appliedRows.rows.map((row) => row.name);
    } else {
      const regRes = await client.query(
        "SELECT to_regclass('_social_migrations') AS table_name",
      );
      const exists = Boolean(regRes.rows?.[0]?.table_name);
      if (exists) {
        const appliedRows = await client.query(
          "SELECT name FROM _social_migrations ORDER BY name",
        );
        applied = appliedRows.rows.map((row) => row.name);
      }
    }

    logger.log("[social-migrate] migrations already registered:", applied);

    const pending = pendingMigrations(migrationEntries, applied);
    logger.log(
      "[social-migrate] pending migrations:",
      pending.map(({ name }) => name),
    );

    if (mode === "status") {
      return { mode, applied, pending: pending.map((p) => p.name), appliedCount: 0 };
    }

    if (pending.length === 0) {
      logger.log("[social-migrate] social schema is up to date.");
      return { mode, applied, pending: [], appliedCount: 0 };
    }

    let count = 0;
    for (const { name } of pending) {
      const migrationPath = join(migrationsDir, name);
      logger.log(`[social-migrate] applying ${name}`);
      const text = await readFile(migrationPath, "utf8");

      try {
        await client.query("BEGIN");
        await client.query(text);
        await client.query("INSERT INTO _social_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (err) {
        logger.error(`[social-migrate] error applying ${name}`);
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }
      logger.log(`[social-migrate] applied ${name}`);
      count += 1;
    }

    logger.log(`[social-migrate] done — ${count} migration(s) applied.`);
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
    "social",
  );
  const mode = process.argv.includes("--status") ? "status" : "apply";
  runSocialMigrations({
    migrationsDir,
    mode,
  }).catch((err) => {
    console.error("[social-migrate] failed:", err?.message || err);
    process.exit(1);
  });
}

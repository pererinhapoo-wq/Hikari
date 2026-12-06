#!/usr/bin/env node

/**
 * Independent Social Database Migrator (`scripts/migrate-social.mjs`).
 * Uses exclusively `DATABASE_URL_SOCIAL` (no fallback to `DATABASE_URL`).
 * Tracks applied migrations in `_social_migrations`.
 * Includes session-level PostgreSQL advisory locks for true mutual exclusion.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DATABASE_TARGETS } from "./db-targets.mjs";
import {
  ADVISORY_LOCK_POLL_INTERVAL_MS,
  ADVISORY_LOCK_TIMEOUT_MS,
  runTargetMigrations,
} from "./migrate-runner.mjs";

export const SOCIAL_ADVISORY_LOCK_ID = DATABASE_TARGETS.social.advisoryLockId;
export { ADVISORY_LOCK_POLL_INTERVAL_MS, ADVISORY_LOCK_TIMEOUT_MS };

export async function runSocialMigrations({
  databaseUrl = process.env.DATABASE_URL_SOCIAL,
  migrationsDir,
  mode = "apply",
  logger = console,
  lockId = SOCIAL_ADVISORY_LOCK_ID,
  timeoutMs = ADVISORY_LOCK_TIMEOUT_MS,
} = {}) {
  return runTargetMigrations({
    targetId: "social",
    databaseUrl,
    migrationsDir,
    mode,
    logger,
    lockId,
    timeoutMs,
  });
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
  const mode = process.argv.includes("--check")
    ? "check"
    : process.argv.includes("--status")
      ? "status"
      : "apply";
  runSocialMigrations({
    migrationsDir,
    mode,
  }).catch((err) => {
    console.error("[social-migrate] failed:", err?.message || err);
    process.exit(1);
  });
}

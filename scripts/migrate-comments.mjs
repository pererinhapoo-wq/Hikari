#!/usr/bin/env node

/**
 * Independent Comments Database Migrator (`scripts/migrate-comments.mjs`).
 * Uses exclusively `DATABASE_URL_COMMENTS` (no fallback to `DATABASE_URL`).
 * Tracks applied migrations in `_comments_migrations`.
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

export const COMMENTS_ADVISORY_LOCK_ID = DATABASE_TARGETS.comments.advisoryLockId;
export { ADVISORY_LOCK_POLL_INTERVAL_MS, ADVISORY_LOCK_TIMEOUT_MS };

export async function runCommentsMigrations({
  databaseUrl = process.env.DATABASE_URL_COMMENTS,
  migrationsDir,
  mode = "apply",
  logger = console,
  lockId = COMMENTS_ADVISORY_LOCK_ID,
  timeoutMs = ADVISORY_LOCK_TIMEOUT_MS,
  createPool,
} = {}) {
  return runTargetMigrations({
    targetId: "comments",
    databaseUrl,
    migrationsDir,
    mode,
    logger,
    lockId,
    timeoutMs,
    createPool,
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
    "comments",
  );
  const mode = process.argv.includes("--check")
    ? "check"
    : process.argv.includes("--status")
      ? "status"
      : "apply";
  runCommentsMigrations({
    migrationsDir,
    mode,
  }).catch((err) => {
    console.error("[comments-migrate] failed:", err?.message || err);
    process.exit(1);
  });
}

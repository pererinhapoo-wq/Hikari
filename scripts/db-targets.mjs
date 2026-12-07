#!/usr/bin/env node

import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(SCRIPTS_DIR, "..");

/**
 * Centralized database target definitions shared by CLI migrators.
 * Preserves existing advisory locks and zero silent fallback between databases.
 */
export const DATABASE_TARGETS = {
  core: {
    id: "core",
    label: "CORE",
    envVar: "DATABASE_URL",
    migrationsDir: join(ROOT_DIR, "migrations"),
    migrationsTable: "_migrations",
    advisoryLockId: "884192038471",
    logPrefix: "[migrate]",
  },
  social: {
    id: "social",
    label: "SOCIAL",
    envVar: "DATABASE_URL_SOCIAL",
    migrationsDir: join(ROOT_DIR, "migrations", "social"),
    migrationsTable: "_social_migrations",
    advisoryLockId: "884192038472",
    logPrefix: "[social-migrate]",
  },
  comments: {
    id: "comments",
    label: "COMMENTS",
    envVar: "DATABASE_URL_COMMENTS",
    migrationsDir: join(ROOT_DIR, "migrations", "comments"),
    migrationsTable: "_comments_migrations",
    advisoryLockId: "884192038473",
    logPrefix: "[comments-migrate]",
  },
  profile: {
    id: "profile",
    label: "PROFILE",
    envVar: "DATABASE_URL_PROFILE",
    migrationsDir: join(ROOT_DIR, "migrations", "profile"),
    migrationsTable: "_profile_migrations",
    advisoryLockId: "884192038474",
    logPrefix: "[profile-migrate]",
  },
};

export function resolveDatabaseTarget(targetId, customTargets = {}) {
  const cleanId = typeof targetId === "string" ? targetId.trim().toLowerCase() : "";
  const target = customTargets[cleanId] ?? DATABASE_TARGETS[cleanId];
  if (!target) {
    const known = [
      ...Object.keys(DATABASE_TARGETS),
      ...Object.keys(customTargets),
    ];
    throw new Error(
      `Unknown database target "${targetId}". Registered targets: ${known.join(", ")}`,
    );
  }
  return target;
}

export function listDatabaseTargets(customTargets = {}) {
  return Object.values({
    ...DATABASE_TARGETS,
    ...customTargets,
  });
}

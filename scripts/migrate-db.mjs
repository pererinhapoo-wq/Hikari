#!/usr/bin/env node

/**
 * Parameterized multi-database migrator CLI:
 *   node scripts/migrate-db.mjs --target <core|social|comments|profile|all> [--apply|--status|--check]
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { listDatabaseTargets, resolveDatabaseTarget } from "./db-targets.mjs";
import { runTargetMigrations } from "./migrate-runner.mjs";

export function parseMigrateDbArgs(argv) {
  let target = null;
  let mode = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --target argument");
      }
      target = next.trim().toLowerCase();
      i += 1;
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length).trim().toLowerCase();
    } else if (arg === "--apply") {
      if (mode !== null && mode !== "apply") {
        throw new Error(`Cannot combine multiple mode flags: ${arg}`);
      }
      mode = "apply";
    } else if (arg === "--status") {
      if (mode !== null && mode !== "status") {
        throw new Error(`Cannot combine multiple mode flags: ${arg}`);
      }
      mode = "status";
    } else if (arg === "--check") {
      if (mode !== null && mode !== "check") {
        throw new Error(`Cannot combine multiple mode flags: ${arg}`);
      }
      mode = "check";
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!target) {
    throw new Error(
      "Argument --target <core|social|comments|profile|all> is required.",
    );
  }

  return { target, mode: mode ?? "apply" };
}

export async function runMigrateDbCli({
  argv = process.argv.slice(2),
  envObj = process.env,
  logger = console,
  createPool,
} = {}) {
  const { target, mode } = parseMigrateDbArgs(argv);

  if (target === "all") {
    const results = [];
    for (const spec of listDatabaseTargets()) {
      results.push(
        await runTargetMigrations({
          targetId: spec.id,
          mode,
          logger,
          envObj,
          createPool,
        }),
      );
    }
    return results;
  }

  resolveDatabaseTarget(target);
  return [
    await runTargetMigrations({
      targetId: target,
      mode,
      logger,
      envObj,
      createPool,
    }),
  ];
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
  runMigrateDbCli().catch((err) => {
    console.error("[migrate-db] failed:", err?.message || err);
    process.exit(1);
  });
}

import {
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
} from "../src/lib/turso-schema.server";

const envOverride = {
  TURSO_CATALOG_PRIMARY_DATABASE_URL:
    process.env.TURSO_CATALOG_PRINCIPAL_2_DATABASE_URL,
  TURSO_CATALOG_PRIMARY_AUTH_TOKEN:
    process.env.TURSO_CATALOG_PRINCIPAL_2_AUTH_TOKEN,
};

function assertNewCatalogCredentials(): void {
  if (!envOverride.TURSO_CATALOG_PRIMARY_DATABASE_URL?.trim()) {
    throw new Error("TURSO_CATALOG_PRINCIPAL_2_DATABASE_URL is missing.");
  }
  if (!envOverride.TURSO_CATALOG_PRIMARY_AUTH_TOKEN?.trim()) {
    throw new Error("TURSO_CATALOG_PRINCIPAL_2_AUTH_TOKEN is missing.");
  }
}

async function inspect(): Promise<void> {
  assertNewCatalogCredentials();
  const result = await inspectTursoCatalogSchema({ catalogPrimary: true, envOverride });
  console.log("[catalog-principal-2] inspection:", JSON.stringify({
    schemaValid: result.schemaValid,
    currentVersion: result.currentVersion,
    expectedVersion: result.expectedVersion,
    missingTables: result.missingTables,
    missingIndexes: result.missingIndexes,
    missingTriggers: result.missingTriggers,
    pendingMigrations: result.pendingMigrations,
  }));
}

async function applySchema(): Promise<void> {
  assertNewCatalogCredentials();
  const before = await inspectTursoCatalogSchema({ catalogPrimary: true, envOverride });
  console.log("[catalog-principal-2] before:", JSON.stringify({
    schemaValid: before.schemaValid,
    currentVersion: before.currentVersion,
    expectedVersion: before.expectedVersion,
    pendingMigrations: before.pendingMigrations,
  }));

  const applied = await ensureTursoCatalogSchema({ catalogPrimary: true, envOverride });
  const after = await inspectTursoCatalogSchema({ catalogPrimary: true, envOverride });
  console.log("[catalog-principal-2] after:", JSON.stringify({
    appliedVersions: applied.appliedVersions,
    currentVersion: applied.currentVersion,
    alreadyUpToDate: applied.alreadyUpToDate,
    schemaValid: after.schemaValid,
    missingTables: after.missingTables,
    missingIndexes: after.missingIndexes,
    missingTriggers: after.missingTriggers,
  }));
  if (!after.schemaValid) throw new Error("New catalog schema is not valid after migrations.");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--apply-schema")) {
    if (!args.includes("--confirm")) throw new Error("Schema changes require --apply-schema --confirm.");
    await applySchema();
    return;
  }
  await inspect();
}

main().catch((error) => {
  console.error("[catalog-principal-2] failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});

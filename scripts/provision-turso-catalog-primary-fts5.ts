import { createClient } from "@libsql/client/web";
import {
  TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS,
  findTursoCatalogPrimaryLegacyMigrationConflict,
  verifyTursoCatalogPrimaryReadiness,
} from "../src/lib/turso-catalog-config";
import { TURSO_CATALOG_PRIMARY_MIGRATIONS } from "../src/lib/turso-schema.server";

const TARGET_CONFIRMATION = "HIKARI_CATALOG_PRINCIPAL";

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function readFlagValue(prefix: string): string | undefined {
  const value = process.argv.find((arg) => arg.startsWith(prefix));
  return value?.slice(prefix.length);
}

function validateTarget(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url.replace(/^libsql:\/\//i, "https://"));
  } catch {
    throw new Error("URL do Turso catálogo principal inválida.");
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname.includes("hikari-catalog-principal")) {
    throw new Error("Destino recusado: a URL não identifica hikari-catalog-principal.");
  }
  return hostname;
}

async function main(): Promise<void> {
  const apply = hasFlag("--apply");
  const confirm = hasFlag("--confirm");
  const targetConfirmation = readFlagValue("--target-confirm=");

  if (apply && (!confirm || targetConfirmation !== TARGET_CONFIRMATION)) {
    throw new Error(
      "Aplicação bloqueada. Exige --apply --confirm --target-confirm=HIKARI_CATALOG_PRINCIPAL.",
    );
  }

  const url = process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL?.trim();
  const authToken = process.env.TURSO_CATALOG_PRIMARY_AUTH_TOKEN?.trim();
  if (!url || !authToken) {
    throw new Error("Credenciais do catálogo principal ausentes.");
  }

  const hostname = validateTarget(url);
  console.log(`[catalog-principal-schema] Destino validado: ${hostname}`);
  console.log(`[catalog-principal-schema] Modo: ${apply ? "APPLY_SCHEMA" : "PLAN_READ_ONLY"}`);
  console.log(
    `[catalog-principal-schema] Migrations alvo: ${TURSO_CATALOG_PRIMARY_MIGRATIONS
      .map((migration) => `v${migration.version}=${migration.name}`)
      .join(", ")}`,
  );

  const client = createClient({ url, authToken });
  try {
    const ping = await client.execute("SELECT 1 AS ok");
    if (Number(ping.rows[0]?.ok) !== 1) {
      throw new Error("O destino do catálogo principal não respondeu corretamente.");
    }

    const tableResult = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const existingTables = tableResult.rows.map((row) => String(row.name));
    const hasMigrationTable = existingTables.includes("_turso_migrations");
    const nonMigrationTables = existingTables.filter((name) => name !== "_turso_migrations");

    if (!hasMigrationTable && nonMigrationTables.length > 0) {
      throw new Error(
        `Schema existente sem histórico _turso_migrations; recusando bootstrap ambíguo. Tabelas encontradas: ${nonMigrationTables.join(", ")}.`,
      );
    }

    if (!hasMigrationTable && !apply) {
      console.log(
        "[catalog-principal-schema] Banco sem schema. O plano aplicará migrations v1-v5 e criará _turso_migrations; nenhuma alteração foi feita.",
      );
      return;
    }

    if (apply && !hasMigrationTable) {
      await client.execute(`
        CREATE TABLE IF NOT EXISTS "_turso_migrations" (
          "version" INTEGER NOT NULL PRIMARY KEY,
          "name" TEXT NOT NULL,
          "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        )
      `);
    }

    const migrationRows = hasMigrationTable
      ? await client.execute(
          'SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version"',
        )
      : { rows: [] as Array<Record<string, unknown>> };

    const applied = new Map<number, string>();
    for (const row of migrationRows.rows) {
      const version = Number(row.version);
      const name = String(row.name ?? "");
      if (Number.isInteger(version) && version > 0) applied.set(version, name);
    }

    if (applied.size === 0 && nonMigrationTables.length > 0) {
      throw new Error(
        `Tabelas existentes sem histórico de migrations; recusando bootstrap ambíguo: ${nonMigrationTables.join(", ")}.`,
      );
    }

    for (const migration of TURSO_CATALOG_PRIMARY_MIGRATIONS) {
      const recorded = applied.get(migration.version);
      if (recorded !== undefined && recorded !== migration.name) {
        throw new Error(
          `Conflito de migration v${migration.version}: encontrada "${recorded}", esperada "${migration.name}". Nenhuma migration adicional será aplicada.`,
        );
      }
    }

    const legacyConflict = findTursoCatalogPrimaryLegacyMigrationConflict(applied);
    if (legacyConflict) {
      const allowed = TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS
        .map((migration) => `"${migration.name}"`)
        .join(" ou ");
      throw new Error(
        `Conflito de migration legada v${legacyConflict.version}: "${legacyConflict.name}". Nomes aceitos: ${allowed}.`,
      );
    }

    const pending = TURSO_CATALOG_PRIMARY_MIGRATIONS.filter(
      (migration) => applied.get(migration.version) !== migration.name,
    );
    console.log(
      `[catalog-principal-schema] Pendentes: ${pending.map((migration) => `v${migration.version}=${migration.name}`).join(", ") || "nenhuma"}`,
    );

    if (apply) {
      for (const migration of pending) {
        console.log(
          `[catalog-principal-schema] Aplicando v${migration.version} (${migration.name})...`,
        );
        for (const statement of migration.statements) {
          await client.execute(statement);
        }
        await client.execute({
          sql: 'INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
          args: [migration.version, migration.name],
        });
        applied.set(migration.version, migration.name);
      }
    }

    const readiness = await verifyTursoCatalogPrimaryReadiness({
      clientOverride: client,
      searchModeOverride: "fts5_hybrid",
      bypassCache: true,
    });

    console.log(
      JSON.stringify({
        ready: readiness.ready,
        currentVersion: readiness.currentVersion,
        expectedVersion: readiness.expectedVersion,
        missingTables: readiness.missingTables,
        missingIndexes: readiness.missingIndexes,
        missingSearchTables: readiness.missingSearchTables,
        missingTriggers: readiness.missingTriggers,
        pendingMigrations: readiness.pendingMigrations,
        errorMessage: readiness.errorMessage ?? null,
      }, null, 2),
    );

    if (!readiness.ready) {
      throw new Error("Schema do hikari-catalog-principal continua incompleto.");
    }

    console.log("[catalog-principal-schema] Schema v1-v5 e FTS5 verificados. Nenhum dado de catálogo foi importado.");
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(
    "[catalog-principal-schema] Falha:",
    error instanceof Error ? error.message : "erro desconhecido",
  );
  process.exitCode = 1;
});

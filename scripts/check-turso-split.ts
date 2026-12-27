import { createClient } from "@libsql/client/web";
import {
  TURSO_CATALOG_PRIMARY_REQUIRED_TABLES,
  TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES,
  TURSO_CATALOG_PRIMARY_MIGRATION_MANIFEST,
  TURSO_EPISODES_REQUIRED_TABLES,
  TURSO_EPISODES_EXPECTED_INDEXES,
  TURSO_EPISODES_MIGRATION_MANIFEST,
  TURSO_PUBLIC_READ_REQUIRED_TABLES,
  TURSO_PUBLIC_READ_EXPECTED_INDEXES,
  TURSO_PUBLIC_READ_MIGRATION_MANIFEST,
  TURSO_SEARCH_INDEX_TABLES,
  TURSO_EXPECTED_SEARCH_TRIGGERS,
  TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS,
  findTursoCatalogPrimaryLegacyMigrationConflict,
} from "../src/lib/turso-catalog-config";

type Migration = {
  version: number;
  name: string;
};

type Target = {
  name: string;
  urlEnv: string;
  tokenEnv: string;
  requiredTables: readonly string[];
  requiredIndexes: readonly string[];
  migrations: readonly Migration[];
  requiredSearchTables?: readonly string[];
  requiredTriggers?: readonly string[];
};

const targets: readonly Target[] = [
  {
    name: "hikari-catalog",
    urlEnv: "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    tokenEnv: "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
    requiredTables: TURSO_CATALOG_PRIMARY_REQUIRED_TABLES,
    requiredIndexes: TURSO_CATALOG_PRIMARY_EXPECTED_INDEXES,
    migrations: TURSO_CATALOG_PRIMARY_MIGRATION_MANIFEST,
    requiredSearchTables: TURSO_SEARCH_INDEX_TABLES,
    requiredTriggers: TURSO_EXPECTED_SEARCH_TRIGGERS,
  },
  {
    name: "hikari-episodes",
    urlEnv: "TURSO_EPISODES_DATABASE_URL",
    tokenEnv: "TURSO_EPISODES_AUTH_TOKEN",
    requiredTables: TURSO_EPISODES_REQUIRED_TABLES,
    requiredIndexes: TURSO_EPISODES_EXPECTED_INDEXES,
    migrations: TURSO_EPISODES_MIGRATION_MANIFEST,
  },
  {
    name: "hikari-public-read",
    urlEnv: "TURSO_PUBLIC_READ_DATABASE_URL",
    tokenEnv: "TURSO_PUBLIC_READ_AUTH_TOKEN",
    requiredTables: TURSO_PUBLIC_READ_REQUIRED_TABLES,
    requiredIndexes: TURSO_PUBLIC_READ_EXPECTED_INDEXES,
    migrations: TURSO_PUBLIC_READ_MIGRATION_MANIFEST,
  },
];

async function inspectTarget(target: Target): Promise<boolean> {
  const url = process.env[target.urlEnv]?.trim();
  const authToken = process.env[target.tokenEnv]?.trim();

  if (!url || !authToken) {
    console.error(
      `[turso-split:check] ${target.name}: credenciais ausentes (${target.urlEnv}, ${target.tokenEnv}).`,
    );
    return false;
  }

  const client = createClient({ url, authToken });
  try {
    const ping = await client.execute("SELECT 1 AS ok");
    if (Number(ping.rows[0]?.ok) !== 1) {
      throw new Error("SELECT 1 não retornou o resultado esperado.");
    }

    const master = await client.execute(
      "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')",
    );
    const tables = new Set<string>();
    const indexes = new Set<string>();
    const triggers = new Set<string>();

    for (const row of master.rows) {
      const type = String(row.type ?? "");
      const name = String(row.name ?? "");
      if (!name) continue;
      if (type === "table") tables.add(name);
      if (type === "index") indexes.add(name);
      if (type === "trigger") triggers.add(name);
    }

    const missingTables = target.requiredTables.filter((name) => !tables.has(name));
    const missingIndexes = target.requiredIndexes.filter((name) => !indexes.has(name));
    const missingSearchTables = (target.requiredSearchTables ?? []).filter(
      (name) => !tables.has(name),
    );
    const missingTriggers = (target.requiredTriggers ?? []).filter(
      (name) => !triggers.has(name),
    );

    const applied = new Map<number, string>();
    if (tables.has("_turso_migrations")) {
      const rows = await client.execute(
        'SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version"',
      );
      for (const row of rows.rows) {
        const version = Number(row.version);
        if (Number.isInteger(version) && version > 0) {
          applied.set(version, String(row.name ?? ""));
        }
      }
    }

    const missingMigrations = target.migrations.filter(
      (migration) => applied.get(migration.version) !== migration.name,
    );
    const migrationConflicts = target.migrations.filter((migration) => {
      const recorded = applied.get(migration.version);
      return recorded !== undefined && recorded !== migration.name;
    });

    const legacyMigrationConflict =
      target.name === "hikari-catalog"
        ? findTursoCatalogPrimaryLegacyMigrationConflict(applied)
        : null;

    const ready =
      missingTables.length === 0 &&
      missingIndexes.length === 0 &&
      missingSearchTables.length === 0 &&
      missingTriggers.length === 0 &&
      missingMigrations.length === 0 &&
      !legacyMigrationConflict;

    console.log(
      `[turso-split:check] ${target.name}: conectado; SELECT 1 OK; tabelas=${tables.size}; índices=${indexes.size}; triggers=${triggers.size}; schema=${ready ? "OK" : "INCOMPLETO"}.`,
    );

    if (missingTables.length > 0) {
      console.error(`[turso-split:check] ${target.name}: tabelas ausentes: ${missingTables.join(", ")}.`);
    }
    if (missingIndexes.length > 0) {
      console.error(`[turso-split:check] ${target.name}: índices ausentes: ${missingIndexes.join(", ")}.`);
    }
    if (missingSearchTables.length > 0) {
      console.error(`[turso-split:check] ${target.name}: tabelas FTS ausentes: ${missingSearchTables.join(", ")}.`);
    }
    if (missingTriggers.length > 0) {
      console.error(`[turso-split:check] ${target.name}: triggers ausentes: ${missingTriggers.join(", ")}.`);
    }
    if (missingMigrations.length > 0) {
      console.error(
        `[turso-split:check] ${target.name}: migrations pendentes/divergentes: ${missingMigrations.map((item) => `v${item.version}=${item.name}`).join(", ")}.`,
      );
    }
    if (migrationConflicts.length > 0) {
      console.error(
        `[turso-split:check] ${target.name}: conflito de identidade de migration; não aplique schema antes de corrigir.`,
      );
    }
    if (legacyMigrationConflict) {
      const allowedNames = TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS
        .map((migration) => `"${migration.name}"`)
        .join(" ou ");
      console.error(
        `[turso-split:check] ${target.name}: conflito de migration legada v${legacyMigrationConflict.version}; encontrada "${legacyMigrationConflict.name}", permitidos apenas estes nomes conhecidos: ${allowedNames}.`,
      );
    }

    return ready;
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "erro desconhecido";
    console.error(
      `[turso-split:check] ${target.name}: falha de conexão/consulta: ${message}`,
    );
    return false;
  } finally {
    await client.close();
  }
}

async function main(): Promise<void> {
  let failed = false;
  for (const target of targets) {
    const ready = await inspectTarget(target);
    if (!ready) failed = true;
  }

  if (failed) {
    console.error(
      "[turso-split:check] Auditoria incompleta. Nenhuma tabela, migration ou dado foi alterado.",
    );
    process.exitCode = 1;
  } else {
    console.log(
      "[turso-split:check] Os três schemas estão íntegros. Auditoria somente leitura; nenhum dado foi alterado.",
    );
  }
}

main().catch((error) => {
  console.error(
    "[turso-split:check] erro inesperado:",
    error instanceof Error ? error.message : "erro desconhecido",
  );
  process.exitCode = 1;
});

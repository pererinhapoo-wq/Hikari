import { createClient } from "@libsql/client/web";
import {
  TURSO_CATALOG_PRIMARY_ENTITY_TABLES,
  TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS,
  findTursoCatalogPrimaryLegacyMigrationConflict,
} from "../src/lib/turso-catalog-config";
import { createOfflineFourDbSchemaPlan, TURSO_PUBLIC_READ_MIGRATIONS } from "../src/lib/turso-four-db-migrations.server";

type Target = {
  name: string;
  urlEnv: string;
  tokenEnv: string;
};

type Migration = {
  version: number;
  name: string;
  statements: readonly string[];
};

const TARGETS: readonly Target[] = [
  {
    name: "hikari-catalog",
    urlEnv: "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    tokenEnv: "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
  },
  {
    name: "hikari-episodes",
    urlEnv: "TURSO_EPISODES_DATABASE_URL",
    tokenEnv: "TURSO_EPISODES_AUTH_TOKEN",
  },
  {
    name: "hikari-public-read",
    urlEnv: "TURSO_PUBLIC_READ_DATABASE_URL",
    tokenEnv: "TURSO_PUBLIC_READ_AUTH_TOKEN",
  },
];

const EPISODE_TABLES = new Set([
  "catalog_season",
  "catalog_episode",
  "episode_sources",
]);
const SHARED_CONTROL_TABLES = new Set(["turso_sync_state"]);

const EXPECTED_TABLES: Record<string, readonly string[]> = {
  "hikari-catalog": [
    "_turso_migrations",
    "catalog_anime",
    "catalog_anime_id_alias",
    "anime_alias",
    "catalog_anime_fts",
    "turso_sync_state",
  ],
  "hikari-episodes": [
    "_turso_migrations",
    "catalog_season",
    "catalog_episode",
    "episode_sources",
    "turso_sync_state",
  ],
  "hikari-public-read": [
    "_turso_migrations",
    "public_anime_projection",
    "public_episode_projection",
    "public_anime_alias_projection",
  ],
};

const MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS "_turso_migrations" (
    "version" INTEGER NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )
`;

const CATALOG_SYNC_STATE_SQL = `
  CREATE TABLE IF NOT EXISTS "turso_sync_state" (
    "entity" TEXT NOT NULL PRIMARY KEY,
    "cursor_ts" TEXT,
    "cursor_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'idle',
    "last_run_started_at" TEXT,
    "last_run_finished_at" TEXT,
    "total_inserted" INTEGER NOT NULL DEFAULT 0,
    "total_updated" INTEGER NOT NULL DEFAULT 0,
    "total_skipped" INTEGER NOT NULL DEFAULT 0,
    "total_failed" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )
`;

function buildCanonicalMigrations(): {
  catalog: Migration[];
  episodes: Migration[];
} {
  const plan = createOfflineFourDbSchemaPlan();
  return {
    catalog: plan.catalog.map((migration) => ({ ...migration, statements: [...migration.statements] })),
    episodes: plan.episodes.map((migration) => ({ ...migration, statements: [...migration.statements] })),
  };
}

function buildPlans(): Record<string, readonly Migration[]> {
  const canonical = buildCanonicalMigrations();
  const catalogSql = canonical.catalog.flatMap((migration) => migration.statements);
  const episodeSql = canonical.episodes.flatMap((migration) => migration.statements);
  const catalogObjects = new Set(
    catalogSql.map(statementObjectName).filter((name): name is string => Boolean(name)),
  );
  const episodeObjects = new Set(
    episodeSql.map(statementObjectName).filter((name): name is string => Boolean(name)),
  );

  for (const table of EPISODE_TABLES) {
    if (catalogObjects.has(table)) {
      throw new Error(`Tabela exclusiva de episódios apareceu no plano de catálogo: ${table}`);
    }
  }
  for (const table of TURSO_CATALOG_PRIMARY_ENTITY_TABLES) {
    if (catalogObjects.has(table)) {
      throw new Error(`Tabela exclusiva de entidades apareceu no plano de catálogo: ${table}`);
    }
  }
  for (const table of [
    "catalog_anime",
    "catalog_anime_id_alias",
    "anime_alias",
    "catalog_anime_fts",
    "turso_sync_state",
  ]) {
    if (!catalogObjects.has(table)) {
      throw new Error(`Tabela obrigatória ausente no plano de catálogo: ${table}`);
    }
  }
  for (const table of EPISODE_TABLES) {
    if (!episodeObjects.has(table)) {
      throw new Error(`Tabela obrigatória ausente no plano de episódios: ${table}`);
    }
  }

  const catalogCreateSql = catalogSql.filter((statement) => /^\s*CREATE\s+TABLE/i.test(statement)).join("\n");
  const episodeCreateSql = episodeSql.filter((statement) => /^\s*CREATE\s+TABLE/i.test(statement)).join("\n");
  if (/show_in_recent/i.test(catalogCreateSql)) {
    throw new Error("show_in_recent não pode ser armazenado no Turso; pertence ao Neon de episódios.");
  }
  if (/\b(?:thumbnail|hikari_player_episode_id)\b/i.test(episodeCreateSql)) {
    throw new Error("Thumbnail e Hikari Player ID pertencem ao Neon CORE e não podem ser duplicados no Turso.");
  }
  if (/REFERENCES\s+"catalog_anime"/i.test(episodeCreateSql)) {
    throw new Error("O schema de episódios não pode declarar FK para uma tabela do banco de catálogo.");
  }

  return {
    "hikari-catalog": canonical.catalog,
    "hikari-episodes": canonical.episodes,
    "hikari-public-read": TURSO_PUBLIC_READ_MIGRATIONS,
  };
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

async function inspectTarget(target: Target, apply: boolean, migrations: readonly Migration[]): Promise<void> {
  const url = process.env[target.urlEnv]?.trim();
  const authToken = process.env[target.tokenEnv]?.trim();

  if (!url || !authToken) {
    throw new Error(
      `${target.name}: credenciais ausentes (${target.urlEnv}, ${target.tokenEnv}).`,
    );
  }

  const client = createClient({ url, authToken });
  try {
    const ping = await client.execute("SELECT 1 AS ok");
    if (Number(ping.rows[0]?.ok) !== 1) {
      throw new Error(`${target.name}: SELECT 1 não retornou 1.`);
    }

    if (apply) {
      await client.execute(MIGRATIONS_TABLE_SQL);

      // Catalog FTS backfill/sync also persists its cursor in this database.
      // Keep the operational state local to each store; it is not shared across databases.
      if (target.name === "hikari-catalog") {
        await client.execute(CATALOG_SYNC_STATE_SQL);
      }
    }

    let appliedMigrations = new Map<number, string>();
    if (apply) {
      const migrationRows = await client.execute(
        'SELECT "version", "name" FROM "_turso_migrations"',
      );
      appliedMigrations = new Map(
        migrationRows.rows
          .map((row) => [Number(row.version), String(row.name ?? "")] as const)
          .filter(([version]) => Number.isInteger(version) && version > 0),
      );
    } else {
      const migrationTable = await client.execute(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_turso_migrations'`,
      );
      if (migrationTable.rows.length > 0) {
        const migrationRows = await client.execute(
          'SELECT "version", "name" FROM "_turso_migrations"',
        );
        appliedMigrations = new Map(
          migrationRows.rows
            .map((row) => [Number(row.version), String(row.name ?? "")] as const)
            .filter(([version]) => Number.isInteger(version) && version > 0),
        );
      }
    }

    // Detecta colisão de identidade da migration também no plano somente leitura.
    for (const migration of migrations) {
      if (!appliedMigrations.has(migration.version)) continue;
      const recordedName = appliedMigrations.get(migration.version);
      if (recordedName !== migration.name) {
        throw new Error(
          `${target.name}: conflito de migration v${migration.version}; encontrada "${recordedName}", esperada "${migration.name}".`,
        );
      }
    }
    if (target.name === "hikari-catalog") {
      const legacyConflict = findTursoCatalogPrimaryLegacyMigrationConflict(appliedMigrations);
      if (legacyConflict) {
        const allowedNames = TURSO_CATALOG_PRIMARY_LEGACY_MIGRATIONS
          .map((migration) => `"${migration.name}"`)
          .join(" ou ");
        throw new Error(
          `${target.name}: conflito de migration legada v${legacyConflict.version}; encontrada "${legacyConflict.name}", permitidos apenas estes nomes conhecidos: ${allowedNames}.`,
        );
      }
    }

    let appliedNow = 0;
    if (apply) {
      for (const migration of migrations) {
        if (appliedMigrations.has(migration.version)) continue;

        for (const statement of migration.statements) {
          await client.execute(statement);
        }

        await client.execute({
          sql: 'INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
          args: [migration.version, migration.name],
        });
        appliedMigrations.set(migration.version, migration.name);
        appliedNow += 1;
        console.log(
          `[turso-split:provision] ${target.name}: migration ${migration.version} aplicada (${migration.name}).`,
        );
      }
    }

    const tableResult = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const tables = tableResult.rows
      .map((row) => String(row.name))
      .filter(Boolean);

    const expectedTables = EXPECTED_TABLES[target.name] ?? [];
    const missingTables = expectedTables.filter((table) => !tables.includes(table));
    const missingMigrations = migrations.filter(
      (migration) => appliedMigrations.get(migration.version) !== migration.name,
    );

    if (missingTables.length > 0 || missingMigrations.length > 0) {
      const details = [
        missingTables.length > 0 ? `tabelas ausentes: ${missingTables.join(", ")}` : null,
        missingMigrations.length > 0
          ? `migrations pendentes: ${missingMigrations.map((migration) => `v${migration.version}=${migration.name}`).join(", ")}`
          : null,
      ].filter(Boolean).join("; ");
      throw new Error(`${target.name}: schema incompleto; ${details}.`);
    }

    const indexResult = await client.execute(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'",
    );
    const indexCount = Number(indexResult.rows[0]?.count ?? 0);

    const finalMigrationResult = tables.includes("_turso_migrations")
      ? await client.execute('SELECT "version" FROM "_turso_migrations" ORDER BY "version"')
      : null;
    const versions = finalMigrationResult?.rows.map((row) => Number(row.version)) ?? [];

    console.log(
      `[turso-split:provision] ${target.name}: conectado; tabelas=${tables.length}; índices=${indexCount}; versões=[${versions.join(",")}]; novas_migrations=${appliedNow}; pendentes=0; modo=${apply ? "APPLY_SCHEMA" : "PLAN_READ_ONLY"}.`,
    );
    if (tables.length > 0) {
      console.log(`[turso-split:provision] ${target.name}: ${tables.join(", ")}`);
    }
  } finally {
    await client.close();
  }
}

async function main(): Promise<void> {
  const apply = hasFlag("--apply");
  const confirm = hasFlag("--confirm");

  if (apply && !confirm) {
    throw new Error("Aplicação bloqueada: use --apply --confirm.");
  }

  const plans = buildPlans();
  for (const target of TARGETS) {
    const migrations = plans[target.name] ?? [];
    const statements = migrations.reduce(
      (total, migration) => total + migration.statements.length,
      0,
    );
    console.log(
      `[turso-split:plan] ${target.name}: ${migrations.length} migrations; ${statements} statements; tabelas previstas: ${target.name === "hikari-catalog" ? "catalog_anime, catalog_anime_id_alias, anime_alias, catalog_anime_fts, turso_sync_state, _turso_migrations" : target.name === "hikari-episodes" ? "catalog_season, catalog_episode, episode_sources, turso_sync_state" : "public_anime_projection, public_episode_projection, public_anime_alias_projection"}.`,
    );
  }

  for (const target of TARGETS) {
    await inspectTarget(target, apply, plans[target.name] ?? []);
  }

  console.log(
    apply
      ? "[turso-split:provision] Schemas aplicados. Nenhum dado de catálogo foi copiado; produção e o Turso antigo permanecem inalterados."
      : "[turso-split:provision] Plano verificado em modo somente leitura. Nenhuma tabela ou dado foi alterado.",
  );
}

main().catch((error) => {
  console.error(
    "[turso-split:provision] falha:",
    error instanceof Error ? error.message : "erro desconhecido",
  );
  process.exitCode = 1;
});

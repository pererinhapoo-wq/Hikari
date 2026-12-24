import { createClient } from "@libsql/client/web";
import { TURSO_CATALOG_MIGRATIONS } from "../src/lib/turso-schema.server";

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

const MIGRATIONS_TABLE_SQL = \`
  CREATE TABLE IF NOT EXISTS "_turso_migrations" (
    "version" INTEGER NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )
\`;

const PUBLIC_READ_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "0001_public_read_projection",
    statements: [
      \`CREATE TABLE IF NOT EXISTS "public_anime_projection" (
        "anime_id" TEXT NOT NULL PRIMARY KEY,
        "title" TEXT NOT NULL,
        "title_romaji" TEXT,
        "title_english" TEXT,
        "title_native" TEXT,
        "cover" TEXT,
        "banner" TEXT,
        "synopsis" TEXT,
        "format" TEXT,
        "status" TEXT,
        "episodes_count" INTEGER,
        "year" INTEGER,
        "season" TEXT,
        "genres" TEXT NOT NULL DEFAULT '[]',
        "score" REAL,
        "popularity" INTEGER,
        "trending" INTEGER,
        "hidden" INTEGER NOT NULL DEFAULT 0 CHECK ("hidden" IN (0, 1)),
        "archived_at" TEXT,
        "country_of_origin" TEXT,
        "duplicate_of_id" TEXT,
        "published_episode_count" INTEGER NOT NULL DEFAULT 0,
        "first_episode_published_at" TEXT,
        "latest_episode_published_at" TEXT,
        "updated_at" TEXT
      )\`,
      \`CREATE INDEX IF NOT EXISTS "public_anime_projection_popularity_idx"
        ON "public_anime_projection" ("hidden", "archived_at", "popularity" DESC)\`,
      \`CREATE INDEX IF NOT EXISTS "public_anime_projection_trending_idx"
        ON "public_anime_projection" ("hidden", "archived_at", "trending" DESC)\`,
      \`CREATE INDEX IF NOT EXISTS "public_anime_projection_season_year_idx"
        ON "public_anime_projection" ("season", "year")\`,
      \`CREATE INDEX IF NOT EXISTS "public_anime_projection_updated_idx"
        ON "public_anime_projection" ("updated_at" DESC)\`,
      \`CREATE TABLE IF NOT EXISTS "public_episode_projection" (
        "episode_id" TEXT NOT NULL PRIMARY KEY,
        "anime_id" TEXT NOT NULL,
        "season_number" INTEGER NOT NULL DEFAULT 1,
        "episode_number" INTEGER NOT NULL,
        "title" TEXT,
        "audio" TEXT CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub')),
        "published" INTEGER NOT NULL DEFAULT 1 CHECK ("published" IN (0, 1)),
        "published_at" TEXT,
        "badge_lancamento" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_lancamento" IN (0, 1)),
        "badge_novo" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_novo" IN (0, 1)),
        "badge_final" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_final" IN (0, 1)),
        "source_count" INTEGER NOT NULL DEFAULT 0,
        "has_playable_source" INTEGER NOT NULL DEFAULT 0 CHECK ("has_playable_source" IN (0, 1)),
        "updated_at" TEXT
      )\`,
      \`CREATE INDEX IF NOT EXISTS "public_episode_projection_anime_order_idx"
        ON "public_episode_projection" ("anime_id", "published", "season_number", "episode_number")\`,
      \`CREATE INDEX IF NOT EXISTS "public_episode_projection_recent_idx"
        ON "public_episode_projection" ("published", "published_at" DESC)\`,
      \`CREATE INDEX IF NOT EXISTS "public_episode_projection_playable_idx"
        ON "public_episode_projection" ("published", "has_playable_source", "published_at" DESC)\`,
      \`CREATE TABLE IF NOT EXISTS "public_anime_alias_projection" (
        "old_id" TEXT NOT NULL PRIMARY KEY,
        "current_id" TEXT,
        "anilist_id" INTEGER,
        "mal_id" INTEGER,
        "kitsu_id" INTEGER,
        "title_norm" TEXT,
        "format" TEXT,
        "year" INTEGER,
        "is_dubbed" INTEGER NOT NULL DEFAULT 0 CHECK ("is_dubbed" IN (0, 1))
      )\`,
      \`CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_current_idx"
        ON "public_anime_alias_projection" ("current_id")\`,
      \`CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_anilist_idx"
        ON "public_anime_alias_projection" ("anilist_id", "is_dubbed")\`,
      \`CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_mal_idx"
        ON "public_anime_alias_projection" ("mal_id", "is_dubbed")\`,
      \`CREATE INDEX IF NOT EXISTS "public_anime_alias_projection_kitsu_idx"
        ON "public_anime_alias_projection" ("kitsu_id", "is_dubbed")\`,
    ],
  },
];

function statementObjectName(sql: string): string | null {
  const createMatch = sql.match(
    /^\\s*CREATE\\s+(?:UNIQUE\\s+)?(?:VIRTUAL\\s+)?(?:TABLE|INDEX)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?["']([^"']+)["']/i,
  );
  if (createMatch?.[1]) return createMatch[1];

  const tableMatch = sql.match(/\\bON\\s+["']([^"']+)["']/i);
  if (tableMatch?.[1]) return tableMatch[1];

  return null;
}

function belongsToEpisodeStore(sql: string): boolean {
  const objectName = statementObjectName(sql);
  if (!objectName) return false;
  return EPISODE_TABLES.has(objectName) || SHARED_CONTROL_TABLES.has(objectName);
}

function sanitizeCatalogStatement(sql: string): string {
  // This flag belongs to Neon HIKARI_EPISODE_DATABASE_URL, not Turso.
  return sql.replace(
    /^\\s*"show_in_recent" INTEGER NOT NULL DEFAULT 1 CHECK \\("show_in_recent" IN \\(0, 1\\)\\),\\s*\\r?\\n/gm,
    "",
  );
}

function sanitizeEpisodeStatement(sql: string): string {
  let statement = sql;

  // These fields belong to the dedicated Neon CORE database.
  statement = statement.replace(/^\\s*"thumbnail" TEXT,\\s*\\r?\\n/gm, "");
  statement = statement.replace(/^\\s*"hikari_player_episode_id" TEXT,\\s*\\r?\\n/gm, "");

  // A Turso database cannot enforce a foreign key into another Turso database.
  statement = statement.replace(
    /"animeId" TEXT NOT NULL REFERENCES "catalog_anime" \\("id"\\) ON DELETE CASCADE/g,
    '"animeId" TEXT NOT NULL',
  );

  return statement;
}

function buildCanonicalMigrations(): {
  catalog: Migration[];
  episodes: Migration[];
} {
  const catalog: Migration[] = [];
  const episodes: Migration[] = [];

  for (const migration of TURSO_CATALOG_MIGRATIONS) {
    // Migration 6 adds show_in_recent, whose source of truth is Neon episodes.
    if (migration.version === 6) continue;

    const catalogStatements = migration.statements
      .filter((statement) => !belongsToEpisodeStore(statement))
      .map(sanitizeCatalogStatement);

    const episodeStatements = migration.statements
      .filter(belongsToEpisodeStore)
      .map(sanitizeEpisodeStatement);

    if (catalogStatements.length > 0) {
      catalog.push({ ...migration, statements: catalogStatements });
    }
    if (episodeStatements.length > 0) {
      episodes.push({ ...migration, statements: episodeStatements });
    }
  }

  return { catalog, episodes };
}

function buildPlans(): Record<string, readonly Migration[]> {
  const canonical = buildCanonicalMigrations();
  return {
    "hikari-catalog": canonical.catalog,
    "hikari-episodes": canonical.episodes,
    "hikari-public-read": PUBLIC_READ_MIGRATIONS,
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
      \`\${target.name}: credenciais ausentes (\${target.urlEnv}, \${target.tokenEnv}).\`,
    );
  }

  const client = createClient({ url, authToken });
  try {
    const ping = await client.execute("SELECT 1 AS ok");
    if (Number(ping.rows[0]?.ok) !== 1) {
      throw new Error(\`\${target.name}: SELECT 1 não retornou 1.\`);
    }

    if (apply) {
      await client.execute(MIGRATIONS_TABLE_SQL);
    }

    let appliedVersions = new Set<number>();
    if (apply) {
      const migrationRows = await client.execute(
        'SELECT "version" FROM "_turso_migrations"',
      );
      appliedVersions = new Set(
        migrationRows.rows.map((row) => Number(row.version)).filter(Number.isFinite),
      );
    } else {
      const migrationTable = await client.execute(
        \`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_turso_migrations'\`,
      );
      if (migrationTable.rows.length > 0) {
        const migrationRows = await client.execute(
          'SELECT "version" FROM "_turso_migrations"',
        );
        appliedVersions = new Set(
          migrationRows.rows.map((row) => Number(row.version)).filter(Number.isFinite),
        );
      }
    }

    let appliedNow = 0;
    if (apply) {
      for (const migration of migrations) {
        if (appliedVersions.has(migration.version)) continue;

        for (const statement of migration.statements) {
          await client.execute(statement);
        }

        await client.execute({
          sql: 'INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
          args: [migration.version, migration.name],
        });
        appliedNow += 1;
        console.log(
          \`[turso-split:provision] \${target.name}: migration \${migration.version} aplicada (\${migration.name}).\`,
        );
      }
    }

    const tableResult = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const tables = tableResult.rows
      .map((row) => String(row.name))
      .filter(Boolean);

    const finalMigrationResult = tables.includes("_turso_migrations")
      ? await client.execute('SELECT "version" FROM "_turso_migrations" ORDER BY "version"')
      : null;
    const versions = finalMigrationResult?.rows.map((row) => Number(row.version)) ?? [];

    console.log(
      \`[turso-split:provision] \${target.name}: conectado; tabelas=\${tables.length}; versões=[\${versions.join(",")}]; novas_migrations=\${appliedNow}; modo=\${apply ? "APPLY_SCHEMA" : "PLAN_READ_ONLY"}.\`,
    );
    if (tables.length > 0) {
      console.log(\`[turso-split:provision] \${target.name}: \${tables.join(", ")}\`);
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
      \`[turso-split:plan] \${target.name}: \${migrations.length} migrations; \${statements} statements; tabelas previstas: \${target.name === "hikari-catalog" ? "catalog_anime, catalog_anime_id_alias, anime_alias, catalog_anime_fts, turso_sync_state" : target.name === "hikari-episodes" ? "catalog_season, catalog_episode, episode_sources, turso_sync_state" : "public_anime_projection, public_episode_projection, public_anime_alias_projection"}.\`,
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

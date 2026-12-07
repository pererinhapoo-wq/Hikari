import type { Client, InStatement } from "@libsql/client/web";
import {
  executeTursoCatalogBatch,
  executeTursoCatalogQuery,
  type TursoCatalogEnvInput,
} from "@/lib/turso-catalog";
import {
  TURSO_PUBLIC_CATALOG_TABLES,
  TURSO_CONTROL_TABLES,
  TURSO_EXPECTED_CATALOG_INDEXES,
  LATEST_TURSO_CATALOG_SCHEMA_VERSION,
  type TursoPendingMigrationInfo,
} from "@/lib/turso-catalog-config";

export {
  TURSO_PUBLIC_CATALOG_TABLES,
  TURSO_CONTROL_TABLES,
  TURSO_EXPECTED_CATALOG_INDEXES,
  LATEST_TURSO_CATALOG_SCHEMA_VERSION,
};

export type TursoPublicCatalogTable =
  (typeof TURSO_PUBLIC_CATALOG_TABLES)[number];

export interface TursoSchemaMigration {
  version: number;
  name: string;
  statements: readonly string[];
}

/**
 * Migrations versionadas e idempotentes do catálogo público no Turso (libSQL/SQLite).
 * Contém exclusivamente dados públicos de catálogo + tabelas internas de controle/cursor.
 * Nunca inclui tabelas ou colunas privadas/autenticação/usuários (ex.: authorId, manual_fields).
 */
export const TURSO_CATALOG_MIGRATIONS: readonly TursoSchemaMigration[] = [
  {
    version: 1,
    name: "0001_turso_public_catalog_core",
    statements: [
      `CREATE TABLE IF NOT EXISTS "catalog_anime" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "title" TEXT NOT NULL,
        "anilistId" INTEGER UNIQUE,
        "malId" INTEGER UNIQUE,
        "kitsuId" INTEGER UNIQUE,
        "titleRomaji" TEXT,
        "titleEnglish" TEXT,
        "titleNative" TEXT,
        "cover" TEXT,
        "banner" TEXT,
        "synopsis" TEXT,
        "format" TEXT,
        "status" TEXT,
        "episodesCount" INTEGER,
        "year" INTEGER,
        "season" TEXT,
        "genres" TEXT NOT NULL DEFAULT '[]',
        "trailerId" TEXT,
        "title_norm" TEXT,
        "search_blob" TEXT,
        "hidden" INTEGER NOT NULL DEFAULT 0 CHECK ("hidden" IN (0, 1)),
        "score" INTEGER,
        "popularity" INTEGER,
        "trending" INTEGER,
        "archived_at" TEXT,
        "episode_history" TEXT NOT NULL DEFAULT '[]',
        "country_of_origin" TEXT,
        "duplicate_of_id" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_season" (
        "animeId" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "number" INTEGER NOT NULL,
        "title" TEXT,
        "position" INTEGER NOT NULL DEFAULT 0,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "number")
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_episode" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "animeId" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "seasonNumber" INTEGER NOT NULL DEFAULT 1,
        "number" INTEGER NOT NULL,
        "title" TEXT,
        "thumbnail" TEXT,
        "duration" TEXT,
        "synopsis" TEXT,
        "videoUrl" TEXT,
        "videoUrl2" TEXT,
        "videoUrl3" TEXT,
        "videoUrl4" TEXT,
        "videoUrl5" TEXT,
        "hikari_player_episode_id" TEXT,
        "audio" TEXT CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub')),
        "opening_start_seconds" INTEGER,
        "opening_end_seconds" INTEGER,
        "badge_lancamento" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_lancamento" IN (0, 1)),
        "badge_novo" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_novo" IN (0, 1)),
        "badge_final" INTEGER NOT NULL DEFAULT 0 CHECK ("badge_final" IN (0, 1)),
        "published" INTEGER NOT NULL DEFAULT 1 CHECK ("published" IN (0, 1)),
        "publishedAt" TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE ("animeId", "seasonNumber", "number")
      )`,
      `CREATE TABLE IF NOT EXISTS "episode_sources" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "episode_id" TEXT NOT NULL,
        "provider" TEXT NOT NULL,
        "external_id" TEXT NOT NULL DEFAULT '',
        "lang" TEXT NOT NULL DEFAULT 'sub',
        "quality" TEXT,
        "priority" INTEGER NOT NULL DEFAULT 0,
        "status" TEXT NOT NULL DEFAULT 'active',
        "fail_count" INTEGER NOT NULL DEFAULT 0,
        "last_checked_at" TEXT,
        "name_path" TEXT,
        "url_path" TEXT,
        "img_url" TEXT,
        "page_url" TEXT,
        "direct_url" TEXT,
        "resolved_at" TEXT,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_anime_id_alias" (
        "old_id" TEXT NOT NULL PRIMARY KEY CHECK (trim("old_id") <> ''),
        "current_id" TEXT CHECK ("current_id" IS NULL OR (trim("current_id") <> '' AND "current_id" <> "old_id")),
        "anilist_id" INTEGER,
        "mal_id" INTEGER,
        "kitsu_id" INTEGER,
        "title_norm" TEXT,
        "format" TEXT,
        "year" INTEGER,
        "is_dubbed" INTEGER NOT NULL DEFAULT 0 CHECK ("is_dubbed" IN (0, 1)),
        "episode_history" TEXT NOT NULL DEFAULT '[]',
        "archived_at" TEXT,
        "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "anime_alias" (
        "anime_id" TEXT NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "alias" TEXT NOT NULL,
        "alias_norm" TEXT NOT NULL,
        PRIMARY KEY ("anime_id", "alias_norm")
      )`,
      `CREATE TABLE IF NOT EXISTS "turso_sync_state" (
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
      )`,
    ],
  },
  {
    version: 2,
    name: "0002_turso_public_catalog_indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS "catalog_anime_anilist_idx" ON "catalog_anime" ("anilistId") WHERE "anilistId" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_mal_idx" ON "catalog_anime" ("malId") WHERE "malId" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_kitsu_idx" ON "catalog_anime" ("kitsuId") WHERE "kitsuId" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_title_norm_idx" ON "catalog_anime" ("title_norm")`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_hidden" ON "catalog_anime" ("hidden")`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_active_idx" ON "catalog_anime" ("archived_at") WHERE "archived_at" IS NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_popularity" ON "catalog_anime" ("popularity" DESC)`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_trending" ON "catalog_anime" ("trending" DESC)`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_score" ON "catalog_anime" ("score" DESC)`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_season_year" ON "catalog_anime" ("season", "year")`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_country_of_origin_idx" ON "catalog_anime" ("country_of_origin") WHERE "country_of_origin" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_duplicate_of_id_idx" ON "catalog_anime" ("duplicate_of_id") WHERE "duplicate_of_id" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "catalog_anime_updated_id_idx" ON "catalog_anime" ("updatedAt", "id")`,
      `CREATE INDEX IF NOT EXISTS "catalog_season_anime_position_idx" ON "catalog_season" ("animeId", "position")`,
      `CREATE INDEX IF NOT EXISTS "catalog_episode_animeId_idx" ON "catalog_episode" ("animeId")`,
      `CREATE INDEX IF NOT EXISTS "catalog_episode_published_recent_idx" ON "catalog_episode" ("published", "publishedAt" DESC, "createdAt" DESC)`,
      `CREATE INDEX IF NOT EXISTS "catalog_episode_updated_id_idx" ON "catalog_episode" ("updatedAt", "id")`,
      `CREATE INDEX IF NOT EXISTS "episode_sources_ep" ON "episode_sources" ("episode_id", "priority")`,
      `CREATE INDEX IF NOT EXISTS "episode_sources_ep_lang_prio_idx" ON "episode_sources" ("episode_id", "lang", "priority", "created_at")`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "episode_sources_ep_prov_lang_url_uidx" ON "episode_sources" ("episode_id", "provider", "lang", "url_path") WHERE "url_path" IS NOT NULL AND "url_path" <> ''`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_current_id" ON "catalog_anime_id_alias" ("current_id") WHERE "current_id" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_anilist_dub" ON "catalog_anime_id_alias" ("anilist_id", "is_dubbed") WHERE "anilist_id" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_mal_dub" ON "catalog_anime_id_alias" ("mal_id", "is_dubbed") WHERE "mal_id" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_kitsu_dub" ON "catalog_anime_id_alias" ("kitsu_id", "is_dubbed") WHERE "kitsu_id" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "idx_catalog_anime_id_alias_identity_attr" ON "catalog_anime_id_alias" ("title_norm", "format", "year", "is_dubbed") WHERE "title_norm" IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS "anime_alias_norm_idx" ON "anime_alias" ("alias_norm")`,
    ],
  },
  {
    version: 3,
    name: "0003_turso_catalog_additional_indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS "catalog_anime_year_upper_season_active_idx" ON "catalog_anime" ("year", UPPER(TRIM("season"))) WHERE "archived_at" IS NULL AND COALESCE("hidden", 0) = 0`,
      `CREATE INDEX IF NOT EXISTS "catalog_episode_pub_anime_order_idx" ON "catalog_episode" ("published", "animeId", "seasonNumber", "number")`,
      `CREATE INDEX IF NOT EXISTS "catalog_episode_pub_jday_anime_idx" ON "catalog_episode" ("published", julianday(COALESCE("publishedAt", "createdAt")), "animeId")`,
      `CREATE INDEX IF NOT EXISTS "episode_sources_ep_lang_status_idx" ON "episode_sources" ("episode_id", "lang", "status")`,
    ],
  },
] as const;

export interface TursoSchemaEnsureResult {
  appliedVersions: number[];
  currentVersion: number;
  alreadyUpToDate: boolean;
}

export interface TursoSchemaInspectionResult {
  schemaValid: boolean;
  currentVersion: number;
  expectedVersion: number;
  appliedMigrations: Array<{ version: number; name: string; appliedAt: string }>;
  pendingMigrations: TursoPendingMigrationInfo[];
  existingTables: string[];
  missingTables: string[];
  existingIndexes: string[];
  missingIndexes: string[];
  counts: Record<TursoPublicCatalogTable, number>;
}

const CREATE_MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS "_turso_migrations" (
    "version" INTEGER NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )
`;

export interface TursoSchemaClientOptions {
  clientOverride?: Client | null;
  envOverride?: TursoCatalogEnvInput;
  timeoutMs?: number;
}

/**
 * Aplica de forma idempotente e versionada todas as migrations do catálogo público no Turso.
 */
export async function ensureTursoCatalogSchema(
  options?: TursoSchemaClientOptions,
): Promise<TursoSchemaEnsureResult> {
  const queryOpts = {
    clientOverride: options?.clientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
  };

  await executeTursoCatalogQuery(CREATE_MIGRATIONS_TABLE_SQL, [], queryOpts);

  const existingRows = await executeTursoCatalogQuery(
    `SELECT "version" FROM "_turso_migrations" ORDER BY "version" ASC`,
    [],
    queryOpts,
  );
  const appliedSet = new Set<number>(
    existingRows.rows
      .map((row) => Number((row as Record<string, unknown>).version))
      .filter((v) => Number.isInteger(v) && v > 0),
  );

  const appliedVersions: number[] = [];
  for (const migration of TURSO_CATALOG_MIGRATIONS) {
    if (appliedSet.has(migration.version)) {
      continue;
    }

    const statements: InStatement[] = [
      ...migration.statements,
      {
        sql: `INSERT OR IGNORE INTO "_turso_migrations" ("version", "name", "applied_at") VALUES (?, ?, ?)`,
        args: [migration.version, migration.name, new Date().toISOString()],
      },
    ];

    await executeTursoCatalogBatch(statements, {
      clientOverride: options?.clientOverride,
      envOverride: options?.envOverride,
      timeoutMs: options?.timeoutMs,
    });
    appliedVersions.push(migration.version);
    appliedSet.add(migration.version);
  }

  const currentVersion =
    appliedSet.size > 0 ? Math.max(...Array.from(appliedSet)) : 0;

  return {
    appliedVersions,
    currentVersion,
    alreadyUpToDate: appliedVersions.length === 0,
  };
}

/**
 * Inspeciona somente o Turso (somente leitura) para diagnosticar versão de migration,
 * presença das tabelas públicas e contagens atuais. Nunca consulta o Neon.
 */
export async function inspectTursoCatalogSchema(
  options?: TursoSchemaClientOptions,
): Promise<TursoSchemaInspectionResult> {
  const queryOpts = {
    clientOverride: options?.clientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
  };

  const masterRows = await executeTursoCatalogQuery(
    `SELECT "type", "name" FROM "sqlite_master" WHERE "type" IN ('table', 'index') AND "name" NOT LIKE 'sqlite_%' ORDER BY "name" ASC`,
    [],
    queryOpts,
  );
  const existingTables: string[] = [];
  const existingIndexes: string[] = [];
  for (const r of masterRows.rows) {
    const rec = r as Record<string, unknown>;
    const kind = String(rec.type ?? "");
    const name = String(rec.name ?? "");
    if (!name) continue;
    if (kind === "table") existingTables.push(name);
    if (kind === "index") existingIndexes.push(name);
  }
  const tableSet = new Set(existingTables);
  const indexSet = new Set(existingIndexes);

  const expectedAll = [
    ...TURSO_PUBLIC_CATALOG_TABLES,
    ...TURSO_CONTROL_TABLES,
  ];
  const missingTables = expectedAll.filter((name) => !tableSet.has(name));
  const missingIndexes = TURSO_EXPECTED_CATALOG_INDEXES.filter(
    (name) => !indexSet.has(name),
  );

  let appliedMigrations: Array<{
    version: number;
    name: string;
    appliedAt: string;
  }> = [];
  if (tableSet.has("_turso_migrations")) {
    const migRows = await executeTursoCatalogQuery(
      `SELECT "version", "name", "applied_at" FROM "_turso_migrations" ORDER BY "version" ASC`,
      [],
      queryOpts,
    );
    appliedMigrations = migRows.rows.map((row) => {
      const r = row as Record<string, unknown>;
      return {
        version: Number(r.version ?? 0),
        name: String(r.name ?? ""),
        appliedAt: String(r.applied_at ?? ""),
      };
    });
  }

  const appliedVersionSet = new Set(
    appliedMigrations.map((m) => m.version).filter((v) => Number.isInteger(v) && v > 0),
  );
  const pendingMigrations: TursoPendingMigrationInfo[] = TURSO_CATALOG_MIGRATIONS
    .filter((m) => !appliedVersionSet.has(m.version))
    .map((m) => ({ version: m.version, name: m.name }));

  const currentVersion =
    appliedMigrations.length > 0
      ? Math.max(...appliedMigrations.map((m) => m.version))
      : 0;

  const counts = {
    catalog_anime: 0,
    catalog_season: 0,
    catalog_episode: 0,
    episode_sources: 0,
    catalog_anime_id_alias: 0,
    anime_alias: 0,
  } satisfies Record<TursoPublicCatalogTable, number>;

  for (const table of TURSO_PUBLIC_CATALOG_TABLES) {
    if (!tableSet.has(table)) continue;
    const countRes = await executeTursoCatalogQuery(
      `SELECT COUNT(*) AS total FROM "${table}"`,
      [],
      queryOpts,
    );
    const totalVal = (countRes.rows[0] as Record<string, unknown> | undefined)
      ?.total;
    counts[table] = Number(totalVal ?? 0) || 0;
  }

  const schemaValid =
    missingTables.length === 0 &&
    missingIndexes.length === 0 &&
    pendingMigrations.length === 0 &&
    currentVersion >= LATEST_TURSO_CATALOG_SCHEMA_VERSION;

  return {
    schemaValid,
    currentVersion,
    expectedVersion: LATEST_TURSO_CATALOG_SCHEMA_VERSION,
    appliedMigrations,
    pendingMigrations,
    existingTables,
    missingTables,
    existingIndexes,
    missingIndexes,
    counts,
  };
}

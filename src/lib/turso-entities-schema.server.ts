import type { Client } from "@libsql/client/web";
import {
  executeTursoEntitiesBatch,
  executeTursoEntitiesQuery,
  type TursoEntitiesEnv,
} from "./turso-entities";

export const TURSO_ENTITIES_SCHEMA_VERSION = 2;
export const TURSO_ENTITIES_MIGRATIONS = [
  {
    version: 1,
    name: "0001_hikari_entities_core",
    statements: [
      `CREATE TABLE IF NOT EXISTS "catalog_character" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "nativeName" TEXT,
        "imageUrl" TEXT,
        "description" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_studio" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL UNIQUE,
        "logoUrl" TEXT,
        "establishedYear" INTEGER,
        "description" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_company" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL UNIQUE,
        "logoUrl" TEXT,
        "website" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "catalog_person" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "nativeName" TEXT,
        "imageUrl" TEXT,
        "biography" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      `CREATE TABLE IF NOT EXISTS "anime_character" (
        "animeId" TEXT NOT NULL,
        "characterId" TEXT NOT NULL REFERENCES "catalog_character" ("id") ON DELETE CASCADE,
        "role" TEXT NOT NULL DEFAULT 'main' CHECK ("role" IN ('main', 'supporting', 'background')),
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "characterId")
      )`,
      `CREATE TABLE IF NOT EXISTS "character_voice_actor" (
        "animeId" TEXT NOT NULL,
        "characterId" TEXT NOT NULL,
        "personId" TEXT NOT NULL REFERENCES "catalog_person" ("id") ON DELETE CASCADE,
        "language" TEXT NOT NULL DEFAULT 'Japanese',
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "characterId", "personId", "language"),
        FOREIGN KEY ("animeId", "characterId") REFERENCES "anime_character" ("animeId", "characterId") ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS "anime_studio" (
        "animeId" TEXT NOT NULL,
        "studioId" TEXT NOT NULL REFERENCES "catalog_studio" ("id") ON DELETE CASCADE,
        "isMain" INTEGER NOT NULL DEFAULT 1 CHECK ("isMain" IN (0, 1)),
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "studioId")
      )`,
      `CREATE TABLE IF NOT EXISTS "anime_company" (
        "animeId" TEXT NOT NULL,
        "companyId" TEXT NOT NULL REFERENCES "catalog_company" ("id") ON DELETE CASCADE,
        "role" TEXT NOT NULL DEFAULT 'producer' CHECK ("role" IN ('producer', 'licensor', 'distributor')),
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "companyId", "role")
      )`,
      `CREATE TABLE IF NOT EXISTS "anime_staff" (
        "animeId" TEXT NOT NULL,
        "personId" TEXT NOT NULL REFERENCES "catalog_person" ("id") ON DELETE CASCADE,
        "role" TEXT NOT NULL,
        "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY ("animeId", "personId", "role")
      )`,
      `CREATE INDEX IF NOT EXISTS "anime_character_characterId_idx" ON "anime_character" ("characterId")`,
      `CREATE INDEX IF NOT EXISTS "character_voice_actor_personId_idx" ON "character_voice_actor" ("personId")`,
      `CREATE INDEX IF NOT EXISTS "character_voice_actor_lookup_idx" ON "character_voice_actor" ("animeId", "characterId")`,
      `CREATE INDEX IF NOT EXISTS "anime_studio_studioId_idx" ON "anime_studio" ("studioId")`,
      `CREATE INDEX IF NOT EXISTS "anime_company_companyId_idx" ON "anime_company" ("companyId")`,
      `CREATE INDEX IF NOT EXISTS "anime_staff_personId_idx" ON "anime_staff" ("personId")`,
    ],
  },
  {
    version: 2,
    name: "0002_hikari_entities_name_lookup_indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS "catalog_person_name_nocase_idx" ON "catalog_person" ("name" COLLATE NOCASE)`,
      `CREATE INDEX IF NOT EXISTS "catalog_studio_name_nocase_idx" ON "catalog_studio" ("name" COLLATE NOCASE)`,
      `CREATE INDEX IF NOT EXISTS "catalog_company_name_nocase_idx" ON "catalog_company" ("name" COLLATE NOCASE)`,
    ],
  },
] as const;

const MIGRATIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS "_turso_migrations" (
  "version" INTEGER NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)`;

export async function ensureTursoEntitiesSchema(options?: {
  envOverride?: TursoEntitiesEnv;
  clientOverride?: Client | null;
}): Promise<{ appliedVersions: number[]; currentVersion: number; alreadyUpToDate: boolean }> {
  await executeTursoEntitiesQuery(MIGRATIONS_TABLE_SQL, [], options);
  const rows = await executeTursoEntitiesQuery(
    'SELECT "version", "name" FROM "_turso_migrations" ORDER BY "version"',
    [],
    options,
  );
  const applied = new Map<number, string>();
  for (const row of rows.rows) applied.set(Number(row.version), String(row.name ?? ""));
  const appliedVersions: number[] = [];
  for (const migration of TURSO_ENTITIES_MIGRATIONS) {
    const existingName = applied.get(migration.version);
    if (existingName) {
      if (existingName !== migration.name) throw new Error(`Migration hikari-entities v${migration.version} conflict: ${existingName}`);
      continue;
    }
    await executeTursoEntitiesBatch(migration.statements, options);
    await executeTursoEntitiesQuery(
      'INSERT INTO "_turso_migrations" ("version", "name") VALUES (?, ?)',
      [migration.version, migration.name],
      options,
    );
    appliedVersions.push(migration.version);
  }
  const currentVersion = applied.size || appliedVersions.length
    ? Math.max(...[...applied.keys(), ...appliedVersions])
    : 0;
  return { appliedVersions, currentVersion, alreadyUpToDate: appliedVersions.length === 0 };
}

export async function inspectTursoEntitiesSchema(options?: {
  envOverride?: TursoEntitiesEnv;
  clientOverride?: Client | null;
}): Promise<{ currentVersion: number; tables: string[]; missingTables: string[]; schemaReady: boolean }> {
  const result = await executeTursoEntitiesQuery(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    [],
    options,
  );
  const tables = result.rows.map((row) => String(row.name));
  const expected = [
    "_turso_migrations", "catalog_character", "catalog_studio", "catalog_company",
    "catalog_person", "anime_character", "character_voice_actor", "anime_studio",
    "anime_company", "anime_staff",
  ];
  const missingTables = expected.filter((name) => !tables.includes(name));
  let currentVersion = 0;
  if (tables.includes("_turso_migrations")) {
    const versions = await executeTursoEntitiesQuery('SELECT MAX("version") AS version FROM "_turso_migrations"', [], options);
    currentVersion = Number(versions.rows[0]?.version ?? 0);
  }
  return { currentVersion, tables, missingTables, schemaReady: missingTables.length === 0 && currentVersion >= TURSO_ENTITIES_SCHEMA_VERSION };
}

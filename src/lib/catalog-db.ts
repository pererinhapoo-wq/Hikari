import {
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
  registerDatabaseSpec,
} from "./db-registry";
import type { Sql } from "./db";

/**
 * Leitura isolada do catálogo histórico no Neon CORE.
 * Nunca usa DATABASE_URL e nunca participa dos módulos privados do CORE.
 */
const CORE_CATALOG_DATABASE_ID = "coreCatalog";

registerDatabaseSpec({
  id: CORE_CATALOG_DATABASE_ID,
  label: "Hikari CORE CATALOG (read-only)",
  envVar: "HIKARI_CORE_CATALOG_DATABASE_URL",
  allowPgliteFallbackInDev: false,
  migrationsDir: "",
  migrationsTable: "_migrations",
  advisoryLockId: "884192038478",
  requiredTables: [
    "anime_alias",
    "anime_character",
    "anime_company",
    "anime_staff",
    "anime_studio",
    "catalog_airing_schedule",
    "catalog_anime",
    "catalog_anime_id_alias",
    "catalog_character",
    "catalog_company",
    "catalog_episode",
    "catalog_person",
    "catalog_season",
    "catalog_studio",
    "catalog_weekly_recurrence",
    "character_voice_actor",
    "episode_sources",
  ],
  poolMax: 2,
});

/**
 * Dedicated catalog connection. This never reads DATABASE_URL and never
 * falls back to the retired legacy CORE or an embedded database.
 */
export function isCatalogDatabaseConfigured(
  envObj: Record<string, string | undefined> =
    typeof process !== "undefined" ? process.env : {},
): boolean {
  return Boolean(readDatabaseEnvUrl("catalog", envObj));
}

export async function getCatalogSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/catalog-db is server-only — call getCatalogSql() from server code.",
    );
  }
  return getNeonDatabaseSql("catalog");
}

/** True only when the dedicated, restricted legacy catalog secret exists. */
export function isCoreCatalogDatabaseConfigured(
  envObj: Record<string, string | undefined> =
    typeof process !== "undefined" ? process.env : {},
): boolean {
  return Boolean(readDatabaseEnvUrl(CORE_CATALOG_DATABASE_ID, envObj));
}

/** Read-only CORE catalog access. Never expose this handle to mutations. */
export async function getCoreCatalogSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/catalog-db is server-only — call getCoreCatalogSql() from server code.",
    );
  }
  return getNeonDatabaseSql(CORE_CATALOG_DATABASE_ID);
}

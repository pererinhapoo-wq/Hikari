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

/**
 * CORE 1 is intentionally disabled for all public site reads.
 * Keep the connection registration only for controlled maintenance/recovery;
 * never let public catalog code treat its configured URL as an active source.
 */
export function isCoreCatalogDatabaseConfigured(
  _envObj: Record<string, string | undefined> =
    typeof process !== "undefined" ? process.env : {},
): boolean {
  return false;
}

/** Public code must not open a connection to the retired CORE 1 catalog. */
export async function getCoreCatalogSql(): Promise<Sql> {
  throw new Error("CORE 1 catalog reads are disabled for the public Hikari site.");
}

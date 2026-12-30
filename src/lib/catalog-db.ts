import {
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
} from "./db-registry";
import type { Sql } from "./db";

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

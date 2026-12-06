import type { Sql } from "./db";
import {
  assertTransactionalDbOverride,
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
  verifyDatabaseIntegrity,
  withDatabaseTransaction,
} from "./db-registry";
import type { DatabaseIntegrityResult } from "./db-types";

export function readSocialDatabaseUrl(
  envObj: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): string | undefined {
  return readDatabaseEnvUrl("social", envObj);
}

/**
 * Get the server-only SQL client for the independent Neon Social database.
 * Requires `DATABASE_URL_SOCIAL`. Does not share pools with CORE (`DATABASE_URL`).
 */
export async function getSocialSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/social-db is server-only — call getSocialSql() from a server function or route loader, never from client code.",
    );
  }
  return getNeonDatabaseSql("social");
}

/**
 * Validate that any custom `socialSqlOverride` supports `.transaction()` so tests
 * or callers can never silently bypass transactional atomicity.
 */
export function assertTransactionalSocialOverride(
  socialSqlOverride?: Sql,
): void {
  assertTransactionalDbOverride("socialSqlOverride", socialSqlOverride);
}

/**
 * Execute `fn` inside a social database transaction (`BEGIN` / `COMMIT` / `ROLLBACK`).
 * If `socialSqlOverride` is supplied (e.g. PGlite in tests), delegates to its
 * mandatory `.transaction()` implementation instead of bypassing transactions.
 */
export async function withSocialTransaction<T>(
  fn: (tx: Sql) => Promise<T>,
  socialSqlOverride?: Sql,
): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/social-db is server-only — call withSocialTransaction() on the server.",
    );
  }
  return withDatabaseTransaction("social", fn, socialSqlOverride);
}

export async function verifySocialDbIntegrity(options?: {
  sqlOverride?: Sql;
  envObj?: Record<string, string | undefined>;
}): Promise<DatabaseIntegrityResult> {
  return verifyDatabaseIntegrity("social", options);
}

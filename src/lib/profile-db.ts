import type { Sql } from "./db";
import {
  assertTransactionalDbOverride,
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
  verifyDatabaseIntegrity,
  withDatabaseTransaction,
} from "./db-registry";
import type { DatabaseIntegrityResult } from "./db-types";

export function readProfileDatabaseUrl(
  envObj: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): string | undefined {
  return readDatabaseEnvUrl("profile", envObj);
}

/**
 * Get the server-only SQL client for the independent Neon Profile database.
 * Requires `DATABASE_URL_PROFILE`. Does not fall back to `DATABASE_URL`.
 */
export async function getProfileSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/profile-db is server-only — call getProfileSql() from a server function or route handler, never from client code.",
    );
  }
  return getNeonDatabaseSql("profile");
}

export function assertTransactionalProfileOverride(
  profileSqlOverride?: Sql,
): void {
  assertTransactionalDbOverride("profileSqlOverride", profileSqlOverride);
}

export async function withProfileTransaction<T>(
  fn: (tx: Sql) => Promise<T>,
  profileSqlOverride?: Sql,
): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/profile-db is server-only — call withProfileTransaction() on the server.",
    );
  }
  return withDatabaseTransaction("profile", fn, profileSqlOverride);
}

export async function verifyProfileDbIntegrity(options?: {
  sqlOverride?: Sql;
  envObj?: Record<string, string | undefined>;
}): Promise<DatabaseIntegrityResult> {
  return verifyDatabaseIntegrity("profile", options);
}

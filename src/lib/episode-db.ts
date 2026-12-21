import type { Sql } from "./db";
import {
  assertTransactionalDbOverride,
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
  verifyDatabaseIntegrity,
  withDatabaseTransaction,
} from "./db-registry";
import type { DatabaseIntegrityResult } from "./db-types";

export function readEpisodeDatabaseUrl(
  envObj: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): string | undefined {
  return readDatabaseEnvUrl("episodes", envObj);
}

export function isEpisodeDatabaseConfigured(
  envObj: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): boolean {
  return Boolean(readEpisodeDatabaseUrl(envObj));
}

/**
 * Get the server-only SQL client for the independent new Neon Episodes database.
 * Requires `HIKARI_EPISODE_DATABASE_URL`. Never falls back to `DATABASE_URL` or PGLite.
 */
export async function getEpisodeSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/episode-db is server-only — call getEpisodeSql() from a server function or route handler, never from client code.",
    );
  }
  return getNeonDatabaseSql("episodes");
}

/**
 * Validate that any custom `episodeSqlOverride` supports `.transaction()` so tests
 * or callers can never silently bypass transactional atomicity.
 */
export function assertTransactionalEpisodeOverride(
  episodeSqlOverride?: Sql,
): void {
  assertTransactionalDbOverride("episodeSqlOverride", episodeSqlOverride);
}

/**
 * Execute `fn` inside an Episodes database transaction (`BEGIN` / `COMMIT` / `ROLLBACK`).
 * Uses the isolated pool bound exclusively to `HIKARI_EPISODE_DATABASE_URL`.
 */
export async function withEpisodeTransaction<T>(
  fn: (tx: Sql) => Promise<T>,
  episodeSqlOverride?: Sql,
): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/episode-db is server-only — call withEpisodeTransaction() on the server.",
    );
  }
  return withDatabaseTransaction("episodes", fn, episodeSqlOverride);
}

export async function verifyEpisodeDbIntegrity(options?: {
  sqlOverride?: Sql;
  envObj?: Record<string, string | undefined>;
}): Promise<DatabaseIntegrityResult> {
  return verifyDatabaseIntegrity("episodes", options);
}

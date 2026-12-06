import type { Sql } from "./db";
import {
  assertTransactionalDbOverride,
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
  verifyDatabaseIntegrity,
  withDatabaseTransaction,
} from "./db-registry";
import type { DatabaseIntegrityResult } from "./db-types";

export function readCommentsDatabaseUrl(
  envObj: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): string | undefined {
  return readDatabaseEnvUrl("comments", envObj);
}

/**
 * Get the server-only SQL client for the independent Neon Comments database.
 * Requires `DATABASE_URL_COMMENTS`. Does not fall back to `DATABASE_URL`.
 */
export async function getCommentsSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/comments-db is server-only — call getCommentsSql() from a server function or route handler, never from client code.",
    );
  }
  return getNeonDatabaseSql("comments");
}

export function assertTransactionalCommentsOverride(
  commentsSqlOverride?: Sql,
): void {
  assertTransactionalDbOverride("commentsSqlOverride", commentsSqlOverride);
}

export async function withCommentsTransaction<T>(
  fn: (tx: Sql) => Promise<T>,
  commentsSqlOverride?: Sql,
): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/comments-db is server-only — call withCommentsTransaction() on the server.",
    );
  }
  return withDatabaseTransaction("comments", fn, commentsSqlOverride);
}

export async function verifyCommentsDbIntegrity(options?: {
  sqlOverride?: Sql;
  envObj?: Record<string, string | undefined>;
}): Promise<DatabaseIntegrityResult> {
  return verifyDatabaseIntegrity("comments", options);
}

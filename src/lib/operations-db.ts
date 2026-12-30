import type { Sql } from "./db";
import {
  assertTransactionalDbOverride,
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
  verifyDatabaseIntegrity,
  withDatabaseTransaction,
} from "./db-registry";
import type { DatabaseIntegrityResult } from "./db-types";

export function readOperationsDatabaseUrl(
  envObj: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): string | undefined {
  return readDatabaseEnvUrl("operations", envObj);
}

/** Server-only SQL client for the independent Neon OPERATIONS database. */
export async function getOperationsSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error("@/lib/operations-db is server-only — call getOperationsSql() from a server function or route handler.");
  }
  return getNeonDatabaseSql("operations");
}

export function assertTransactionalOperationsOverride(operationsSqlOverride?: Sql): void {
  assertTransactionalDbOverride("operationsSqlOverride", operationsSqlOverride);
}

export async function withOperationsTransaction<T>(
  fn: (tx: Sql) => Promise<T>,
  operationsSqlOverride?: Sql,
): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error("@/lib/operations-db is server-only — call withOperationsTransaction() on the server.");
  }
  return withDatabaseTransaction("operations", fn, operationsSqlOverride);
}

export async function verifyOperationsDbIntegrity(options?: {
  sqlOverride?: Sql;
  envObj?: Record<string, string | undefined>;
}): Promise<DatabaseIntegrityResult> {
  return verifyDatabaseIntegrity("operations", options);
}

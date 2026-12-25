import type { Sql } from "./db";
import {
  assertTransactionalDbOverride,
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
  verifyDatabaseIntegrity,
  withDatabaseTransaction,
} from "./db-registry";
import type { DatabaseIntegrityResult } from "./db-types";

/**
 * Chaves de `admin_settings` que pertencem EXCLUSIVAMENTE ao banco Hikari OPERATIONS.
 * Nenhuma leitura ou escrita dessas chaves deve cair para o CORE.
 */
export const OPERATIONS_MAINTENANCE_KEYS = [
  "maintenance_mode",
  "maintenance_message",
  "maintenance_allow_admin_bypass",
] as const;

export type OperationsMaintenanceKey = (typeof OPERATIONS_MAINTENANCE_KEYS)[number];

const OPERATIONS_MAINTENANCE_KEY_SET = new Set<string>(OPERATIONS_MAINTENANCE_KEYS);

export const OPERATIONS_COMMENT_BAN_PREFIX = "comment_ban:";
export const OPERATIONS_COMMENT_BAN_LOG_PREFIX = "comment_ban_log:";

export function isOperationsMaintenanceKey(key: string): boolean {
  return OPERATIONS_MAINTENANCE_KEY_SET.has(key);
}

export function isOperationsOwnedSettingKey(key: string): boolean {
  return (
    isOperationsMaintenanceKey(key) ||
    key.startsWith(OPERATIONS_COMMENT_BAN_PREFIX) ||
    key.startsWith(OPERATIONS_COMMENT_BAN_LOG_PREFIX)
  );
}

export function readOperationsDatabaseUrl(
  envObj: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): string | undefined {
  return readDatabaseEnvUrl("operations", envObj);
}

/**
 * Get the server-only SQL client for the independent Neon OPERATIONS database.
 * Requires `DATABASE_URL_OPERATIONS`. Does NOT fall back to `DATABASE_URL` (CORE).
 */
export async function getOperationsSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/operations-db is server-only — call getOperationsSql() from a server function or route handler, never from client code.",
    );
  }
  return getNeonDatabaseSql("operations");
}

/**
 * Resolve o cliente SQL do banco OPERATIONS.
 * Aceita apenas override explícito (para testes isolados) ou `getOperationsSql()`.
 * Nunca faz fallback silencioso para CORE.
 */
export async function resolveOperationsSql(
  operationsSqlOverride?: Sql,
): Promise<Sql> {
  if (operationsSqlOverride) {
    return operationsSqlOverride;
  }
  return getOperationsSql();
}

export function assertTransactionalOperationsOverride(
  operationsSqlOverride?: Sql,
): void {
  assertTransactionalDbOverride("operationsSqlOverride", operationsSqlOverride);
}

export async function withOperationsTransaction<T>(
  fn: (tx: Sql) => Promise<T>,
  operationsSqlOverride?: Sql,
): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/operations-db is server-only — call withOperationsTransaction() on the server.",
    );
  }
  return withDatabaseTransaction("operations", fn, operationsSqlOverride);
}

export async function verifyOperationsDbIntegrity(options?: {
  sqlOverride?: Sql;
  envObj?: Record<string, string | undefined>;
}): Promise<DatabaseIntegrityResult> {
  return verifyDatabaseIntegrity("operations", options);
}

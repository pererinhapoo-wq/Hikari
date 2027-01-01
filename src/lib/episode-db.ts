import { getDbRuntimeEnv, getSql, withTransaction, type Sql } from "./db";
import {
  assertTransactionalDbOverride,
  getNeonDatabaseSql,
  readDatabaseEnvUrl,
  verifyDatabaseIntegrity,
  withDatabaseTransaction,
} from "./db-registry";
import type { DatabaseIntegrityResult } from "./db-types";

export function readEpisodeDatabaseUrl(
  envObj?: Record<string, unknown> & { HYPERDRIVE?: { connectionString?: string } },
): string | undefined {
  const runtimeEnv = envObj ?? (getDbRuntimeEnv() as Record<string, unknown> & { HYPERDRIVE?: { connectionString?: string } });
  const hyperdriveUrl = runtimeEnv.HYPERDRIVE?.connectionString?.trim();
  if (hyperdriveUrl) return hyperdriveUrl;
  return readDatabaseEnvUrl("episodes", runtimeEnv as Record<string, string | undefined>);
}

export function isEpisodeDatabaseConfigured(
  envObj?: Record<string, unknown> & { HYPERDRIVE?: { connectionString?: string } },
): boolean {
  return Boolean(readEpisodeDatabaseUrl(envObj));
}

/**
 * CORE 1 Hyperdrive is authoritative in Cloudflare. Local development may still
 * use the isolated HIKARI_EPISODE_DATABASE_URL until it is intentionally retired.
 */
export async function getEpisodeSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/episode-db is server-only — call getEpisodeSql() from a server function or route handler, never from client code.",
    );
  }
  return getDbRuntimeEnv().HYPERDRIVE?.connectionString?.trim()
    ? getSql()
    : getNeonDatabaseSql("episodes");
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
 * Execute the episode transaction on CORE 1 Hyperdrive in Cloudflare; preserve
 * the isolated Episodes database for local development and explicit overrides.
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
  if (episodeSqlOverride) {
    return withDatabaseTransaction("episodes", fn, episodeSqlOverride);
  }
  return getDbRuntimeEnv().HYPERDRIVE?.connectionString?.trim()
    ? withTransaction(fn)
    : withDatabaseTransaction("episodes", fn);
}

export async function verifyEpisodeDbIntegrity(options?: {
  sqlOverride?: Sql;
  envObj?: Record<string, string | undefined>;
}): Promise<DatabaseIntegrityResult> {
  if (getDbRuntimeEnv().HYPERDRIVE?.connectionString?.trim()) {
    return verifyDatabaseIntegrity("episodes", {
      ...options,
      sqlOverride: options?.sqlOverride ?? (await getSql()),
    });
  }
  return verifyDatabaseIntegrity("episodes", options);
}

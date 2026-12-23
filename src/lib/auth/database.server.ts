import { Pool } from "pg";
import { getPglite } from "../db";
import { resolveAuthDatabaseBackend } from "./database-config.server";
import { pgliteDialect } from "./pglite-dialect";

export { resolveAuthDatabaseBackend } from "./database-config.server";

const authPoolRegistry = globalThis as typeof globalThis & {
  __hikariAuthPools__?: Map<string, Pool>;
};

function getAuthPool(connectionString: string): Pool {
  authPoolRegistry.__hikariAuthPools__ ??= new Map();
  let pool = authPoolRegistry.__hikariAuthPools__.get(connectionString);
  if (!pool) {
    pool = new Pool({
      connectionString,
      max: 2,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
    });
    authPoolRegistry.__hikariAuthPools__.set(connectionString, pool);
  }
  return pool;
}

export function getAuthDatabase() {
  const backend = resolveAuthDatabaseBackend();
  if (backend.source === "pglite") {
    return {
      dialect: pgliteDialect(() => getPglite()),
      type: "postgres" as const,
    };
  }
  return getAuthPool(backend.connectionString);
}


/**
 * Creates a PostgreSQL pool scoped to one incoming Better Auth request.
 * PGLite keeps its existing shared instance in preview; only the deployed
 * PostgreSQL backend receives a disposable request-scoped pool.
 */
export function createRequestAuthDatabase():
  | { database: Pool; close: () => Promise<void> }
  | null {
  const backend = resolveAuthDatabaseBackend();
  if (backend.source === "pglite") return null;

  const pool = new Pool({
    connectionString: backend.connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  });

  pool.on("error", (error) => {
    console.warn(
      "[auth] Erro inesperado no pool PostgreSQL da requisição:",
      error?.message || error,
    );
  });

  return {
    database: pool,
    close: () => pool.end(),
  };
}

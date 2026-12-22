import { DatabaseConfigurationError, type Sql } from "./db";

export interface AdminDbRuntimeEnv {
  HIKARI_ADMIN_DATABASE_URL?: string | undefined;
  HIKARI_ADMIN_DB_ENABLED?: string | undefined;
}

const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

function currentEnv(
  envObj?: AdminDbRuntimeEnv | NodeJS.ProcessEnv,
): AdminDbRuntimeEnv | NodeJS.ProcessEnv {
  return envObj ?? (typeof process !== "undefined" ? process.env : {});
}

function isFlagTrue(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === "true";
}

/**
 * Reads ONLY `HIKARI_ADMIN_DATABASE_URL`.
 * Never falls back to `DATABASE_URL`, `DATABASE_URL_CORE_2`, or `HIKARI_EPISODE_DATABASE_URL`.
 */
export function readAdminDatabaseUrl(
  envObj?: AdminDbRuntimeEnv | NodeJS.ProcessEnv,
): string | undefined {
  const raw = currentEnv(envObj).HIKARI_ADMIN_DATABASE_URL;
  return raw && raw.trim() ? raw.trim() : undefined;
}

export function isAdminDatabaseConfigured(
  envObj?: AdminDbRuntimeEnv | NodeJS.ProcessEnv,
): boolean {
  return Boolean(readAdminDatabaseUrl(envObj));
}

/**
 * Explicit opt-in gate for HIKARI ADMIN.
 * Disabled (`false`) by default, even when `HIKARI_ADMIN_DATABASE_URL` is set.
 */
export function isAdminDbEnabled(
  envObj?: AdminDbRuntimeEnv | NodeJS.ProcessEnv,
): boolean {
  const env = currentEnv(envObj);
  if (!readAdminDatabaseUrl(env)) return false;
  return isFlagTrue(env.HIKARI_ADMIN_DB_ENABLED);
}

function toSql(run: <T>(text: string, params: unknown[]) => Promise<T[]>): Sql {
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1]}`;
    }
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return sql;
}

const globalAdminRef = globalThis as typeof globalThis & {
  __hikariAdminPool__?: import("pg").Pool;
  __hikariAdminPoolUrl__?: string;
  __hikariAdminSqlPromise__?: Promise<Sql>;
  __hikariAdminSqlUrl__?: string;
};

/**
 * Returns a cached `pg.Pool` strictly connected to `HIKARI_ADMIN_DATABASE_URL`.
 * Throws explicitly if `HIKARI_ADMIN_DATABASE_URL` is missing.
 */
export async function getAdminPool(): Promise<import("pg").Pool> {
  if (typeof window !== "undefined") {
    throw new Error("@/lib/admin-db is server-only.");
  }
  const connectionString = readAdminDatabaseUrl();
  if (!connectionString) {
    throw new DatabaseConfigurationError(
      "HIKARI_ADMIN_DATABASE_URL não está configurada. Conexão exclusiva ao HIKARI ADMIN indisponível.",
    );
  }
  if (
    globalAdminRef.__hikariAdminPool__ &&
    globalAdminRef.__hikariAdminPoolUrl__ === connectionString
  ) {
    return globalAdminRef.__hikariAdminPool__;
  }
  const { Pool, types } = await import("pg");
  types.setTypeParser(OID_INT8, Number);
  types.setTypeParser(OID_DATE, identity);
  types.setTypeParser(OID_INTERVAL, identity);
  const pool = new Pool({
    connectionString,
    max: 3,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  });
  pool.on("error", (err) => {
    console.warn(
      "[admin-db] Erro inesperado em cliente ocioso do pool HIKARI ADMIN:",
      err?.message || err,
    );
  });
  globalAdminRef.__hikariAdminPool__ = pool;
  globalAdminRef.__hikariAdminPoolUrl__ = connectionString;
  return pool;
}

/**
 * Returns a cached `Sql` client strictly bound to `HIKARI_ADMIN_DATABASE_URL`.
 * Never redirects `getSql()` or falls back to `DATABASE_URL`.
 */
export async function getAdminSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error("@/lib/admin-db is server-only.");
  }
  const connectionString = readAdminDatabaseUrl();
  if (!connectionString) {
    throw new DatabaseConfigurationError(
      "HIKARI_ADMIN_DATABASE_URL não está configurada. Conexão exclusiva ao HIKARI ADMIN indisponível.",
    );
  }
  if (
    globalAdminRef.__hikariAdminSqlPromise__ &&
    globalAdminRef.__hikariAdminSqlUrl__ === connectionString
  ) {
    return globalAdminRef.__hikariAdminSqlPromise__;
  }
  globalAdminRef.__hikariAdminSqlUrl__ = connectionString;
  globalAdminRef.__hikariAdminSqlPromise__ = getAdminPool()
    .then((pool) => {
      const sql = toSql(async <T>(text: string, params: unknown[]) => {
        const res = await pool.query(text, params);
        return res.rows as T[];
      });
      sql.transaction = async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const txSql = toSql(async <R>(text: string, params: unknown[]) => {
            const res = await client.query(text, params);
            return res.rows as R[];
          });
          const result = await fn(txSql);
          await client.query("COMMIT");
          return result;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      };
      return sql;
    })
    .catch((err) => {
      if (globalAdminRef.__hikariAdminSqlUrl__ === connectionString) {
        globalAdminRef.__hikariAdminSqlPromise__ = undefined;
        globalAdminRef.__hikariAdminSqlUrl__ = undefined;
      }
      throw err;
    });
  return globalAdminRef.__hikariAdminSqlPromise__;
}

/**
 * Convenience gate for Stage 2+: returns `null` unless BOTH
 * `HIKARI_ADMIN_DATABASE_URL` is configured AND `HIKARI_ADMIN_DB_ENABLED === "true"`.
 */
export async function getAdminSqlIfEnabled(
  envObj?: AdminDbRuntimeEnv | NodeJS.ProcessEnv,
): Promise<Sql | null> {
  if (!isAdminDbEnabled(envObj)) return null;
  if (envObj && envObj !== process.env) {
    throw new Error(
      "getAdminSqlIfEnabled com envObj customizado não suporta sobrescrever process.env em runtime.",
    );
  }
  return getAdminSql();
}

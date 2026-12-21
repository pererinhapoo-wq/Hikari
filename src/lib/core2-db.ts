import { DatabaseConfigurationError, type Sql } from "./db";

export type Core2Feature = "auth" | "calendar" | "recent_episodes";

export interface Core2RuntimeEnv {
  DATABASE_URL_CORE_2?: string | undefined;
  CORE2_RUNTIME_ENABLED?: string | undefined;
  CORE2_AUTH_ENABLED?: string | undefined;
  CORE2_CALENDAR_ENABLED?: string | undefined;
  CORE2_RECENT_EPISODES_ENABLED?: string | undefined;
}

const FEATURE_ENV_FLAG: Record<Core2Feature, keyof Core2RuntimeEnv> = {
  auth: "CORE2_AUTH_ENABLED",
  calendar: "CORE2_CALENDAR_ENABLED",
  recent_episodes: "CORE2_RECENT_EPISODES_ENABLED",
};

const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

function currentEnv(envObj?: Core2RuntimeEnv | NodeJS.ProcessEnv): Core2RuntimeEnv | NodeJS.ProcessEnv {
  return envObj ?? (typeof process !== "undefined" ? process.env : {});
}

function isFlagTrue(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === "true";
}

/**
 * Reads ONLY `DATABASE_URL_CORE_2`. Never falls back to `DATABASE_URL`.
 */
export function readCore2DatabaseUrl(
  envObj?: Core2RuntimeEnv | NodeJS.ProcessEnv,
): string | undefined {
  const raw = currentEnv(envObj).DATABASE_URL_CORE_2;
  return raw && raw.trim() ? raw.trim() : undefined;
}

export function isCore2Configured(
  envObj?: Core2RuntimeEnv | NodeJS.ProcessEnv,
): boolean {
  return Boolean(readCore2DatabaseUrl(envObj));
}

/**
 * Opt-in gate so `DATABASE_URL_CORE_2` can be present in Vercel without
 * switching live traffic prematurely before bootstrap validation.
 */
export function isCore2FeatureEnabled(
  feature: Core2Feature,
  envObj?: Core2RuntimeEnv | NodeJS.ProcessEnv,
): boolean {
  const env = currentEnv(envObj);
  if (!readCore2DatabaseUrl(env)) return false;
  if (isFlagTrue(env.CORE2_RUNTIME_ENABLED)) return true;
  return isFlagTrue(env[FEATURE_ENV_FLAG[feature]]);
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

const globalCore2Ref = globalThis as typeof globalThis & {
  __hikariCore2Pool__?: import("pg").Pool;
  __hikariCore2PoolUrl__?: string;
  __hikariCore2SqlPromise__?: Promise<Sql>;
  __hikariCore2SqlUrl__?: string;
};

/**
 * Returns a cached `pg.Pool` strictly connected to `DATABASE_URL_CORE_2`.
 * Throws explicitly if `DATABASE_URL_CORE_2` is missing.
 */
export async function getCore2Pool(): Promise<import("pg").Pool> {
  if (typeof window !== "undefined") {
    throw new Error("@/lib/core2-db is server-only.");
  }
  const connectionString = readCore2DatabaseUrl();
  if (!connectionString) {
    throw new DatabaseConfigurationError(
      "DATABASE_URL_CORE_2 não está configurada. Conexão exclusiva ao HIKARI CORE 2 indisponível.",
    );
  }
  if (
    globalCore2Ref.__hikariCore2Pool__ &&
    globalCore2Ref.__hikariCore2PoolUrl__ === connectionString
  ) {
    return globalCore2Ref.__hikariCore2Pool__;
  }
  const { Pool, types } = await import("pg");
  types.setTypeParser(OID_INT8, Number);
  types.setTypeParser(OID_DATE, identity);
  types.setTypeParser(OID_INTERVAL, identity);
  const pool = new Pool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  });
  pool.on("error", (err) => {
    console.warn(
      "[core2-db] Erro inesperado em cliente ocioso do pool CORE 2:",
      err?.message || err,
    );
  });
  globalCore2Ref.__hikariCore2Pool__ = pool;
  globalCore2Ref.__hikariCore2PoolUrl__ = connectionString;
  return pool;
}

/**
 * Returns a cached `Sql` client strictly bound to `DATABASE_URL_CORE_2`.
 * Never redirects `getSql()` or falls back to `DATABASE_URL`.
 */
export async function getCore2Sql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error("@/lib/core2-db is server-only.");
  }
  const connectionString = readCore2DatabaseUrl();
  if (!connectionString) {
    throw new DatabaseConfigurationError(
      "DATABASE_URL_CORE_2 não está configurada. Conexão exclusiva ao HIKARI CORE 2 indisponível.",
    );
  }
  if (
    globalCore2Ref.__hikariCore2SqlPromise__ &&
    globalCore2Ref.__hikariCore2SqlUrl__ === connectionString
  ) {
    return globalCore2Ref.__hikariCore2SqlPromise__;
  }
  globalCore2Ref.__hikariCore2SqlUrl__ = connectionString;
  globalCore2Ref.__hikariCore2SqlPromise__ = getCore2Pool()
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
      if (globalCore2Ref.__hikariCore2SqlUrl__ === connectionString) {
        globalCore2Ref.__hikariCore2SqlPromise__ = undefined;
        globalCore2Ref.__hikariCore2SqlUrl__ = undefined;
      }
      throw err;
    });
  return globalCore2Ref.__hikariCore2SqlPromise__;
}

/**
 * Convenience helper for consumers that should only switch to CORE 2 when the
 * feature flag and `DATABASE_URL_CORE_2` are both explicitly enabled.
 */
export async function getCore2SqlIfEnabled(
  feature: Core2Feature,
): Promise<Sql | null> {
  if (!isCore2FeatureEnabled(feature)) return null;
  return getCore2Sql();
}

export function resolveCore2AuthDatabaseUrl(
  envObj?: Core2RuntimeEnv | NodeJS.ProcessEnv,
): string | undefined {
  if (!isCore2FeatureEnabled("auth", envObj)) return undefined;
  return readCore2DatabaseUrl(envObj);
}

import { DatabaseConfigurationError, type Sql } from "./db";

export function readSocialDatabaseUrl(
  envObj: Record<string, string | undefined> = typeof process !== "undefined"
    ? process.env
    : {},
): string | undefined {
  const raw = envObj.DATABASE_URL_SOCIAL;
  return raw && raw.trim() ? raw.trim() : undefined;
}

const globalSocialRef = globalThis as typeof globalThis & {
  __socialPgSqlPromise__?: Promise<Sql>;
  __socialPgPool__?: import("pg").Pool;
  __socialPgPoolUrl__?: string;
};

const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

function toSql(run: <T>(text: string, params: unknown[]) => Promise<T[]>): Sql {
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return sql;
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
  const connectionString = readSocialDatabaseUrl();
  if (!connectionString) {
    throw new DatabaseConfigurationError(
      "DATABASE_URL_SOCIAL não está configurada. A conexão com o banco social requer DATABASE_URL_SOCIAL.",
    );
  }

  if (
    globalSocialRef.__socialPgSqlPromise__ &&
    globalSocialRef.__socialPgPoolUrl__ === connectionString
  ) {
    return globalSocialRef.__socialPgSqlPromise__;
  }

  globalSocialRef.__socialPgPoolUrl__ = connectionString;
  globalSocialRef.__socialPgSqlPromise__ = (async () => {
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
        "[social-db] Erro inesperado em cliente ocioso do pool Social Neon:",
        err?.message || err,
      );
    });
    globalSocialRef.__socialPgPool__ = pool;
    return toSql(async <T>(text: string, params: unknown[]) => {
      const res = await pool.query(text, params);
      return res.rows as T[];
    });
  })().catch((err) => {
    globalSocialRef.__socialPgSqlPromise__ = undefined;
    globalSocialRef.__socialPgPool__ = undefined;
    globalSocialRef.__socialPgPoolUrl__ = undefined;
    throw err;
  });

  return globalSocialRef.__socialPgSqlPromise__;
}

/**
 * Validate that any custom `socialSqlOverride` supports `.transaction()` so tests
 * or callers can never silently bypass transactional atomicity.
 */
export function assertTransactionalSocialOverride(
  socialSqlOverride?: Sql,
): void {
  if (
    socialSqlOverride !== undefined &&
    typeof socialSqlOverride.transaction !== "function"
  ) {
    throw new Error(
      "socialSqlOverride deve implementar .transaction() para garantir atomicidade transacional.",
    );
  }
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
  assertTransactionalSocialOverride(socialSqlOverride);
  if (socialSqlOverride) {
    return socialSqlOverride.transaction!(fn);
  }
  await getSocialSql();
  const pool = globalSocialRef.__socialPgPool__;
  if (!pool) {
    throw new Error(
      "Social Neon pool failed to initialize before withSocialTransaction()",
    );
  }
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
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback failure
    }
    throw err;
  } finally {
    client.release();
  }
}

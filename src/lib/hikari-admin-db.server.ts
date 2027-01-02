import { getDbRuntimeEnv, type Sql } from "@/lib/db";

export interface HikariAdminDatabaseEnv {
  HIKARI_ADMIN_DB_ENABLED?: string;
  HIKARI_ADMIN_DATABASE_URL?: string;
  DATABASE_URL?: string;
  HYPERDRIVE?: { connectionString?: string };
}

export class HikariAdminDatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HikariAdminDatabaseConfigurationError";
  }
}

export function isHikariAdminDatabaseEnabled(
  env: HikariAdminDatabaseEnv = getDbRuntimeEnv() as HikariAdminDatabaseEnv,
): boolean {
  return (
    env.HIKARI_ADMIN_DB_ENABLED?.trim().toLowerCase() === "true" &&
    Boolean(env.HIKARI_ADMIN_DATABASE_URL?.trim())
  );
}

export function resolveHikariAdminDatabaseUrl(
  env: HikariAdminDatabaseEnv = getDbRuntimeEnv() as HikariAdminDatabaseEnv,
): string {
  if (env.HIKARI_ADMIN_DB_ENABLED?.trim().toLowerCase() !== "true") {
    throw new HikariAdminDatabaseConfigurationError(
      "HIKARI_ADMIN_DB_ENABLED não está habilitado.",
    );
  }

  // O Admin usa exclusivamente seu PostgreSQL dedicado. CORE 1/Hyperdrive não participa deste fluxo.
  const url = env.HIKARI_ADMIN_DATABASE_URL?.trim();
  if (!url) {
    throw new HikariAdminDatabaseConfigurationError(
      "HIKARI_ADMIN_DATABASE_URL não está configurado.",
    );
  }

  return url;
}

type AdminDatabaseTestAdapter = {
  getSql: () => Promise<Sql>;
  withTransaction: <T>(fn: (tx: Sql) => Promise<T>) => Promise<T>;
};

let testAdapter: AdminDatabaseTestAdapter | undefined;

export function setHikariAdminDatabaseTestAdapter(
  adapter?: AdminDatabaseTestAdapter,
): void {
  testAdapter = adapter;
}

type AdminDatabaseGlobal = typeof globalThis & {
  __hikariAdminPool__?: import("pg").Pool;
  __hikariAdminPoolUrl__?: string;
  __hikariAdminPoolPromise__?: Promise<import("pg").Pool>;
  __hikariAdminPoolPromiseUrl__?: string;
  __hikariAdminSql__?: Sql;
};

const globalRef = globalThis as AdminDatabaseGlobal;

function toSql(
  run: <T>(text: string, params: unknown[]) => Promise<T[]>,
): Sql {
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

  sql.query = <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ) => run<T>(text, params);
  return sql;
}

function useNeonPooledEndpoint(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    const labels = url.hostname.split(".");
    const endpoint = labels[0];
    if (endpoint?.startsWith("ep-") && !endpoint.endsWith("-pooler")) {
      labels[0] = `${endpoint}-pooler`;
      url.hostname = labels.join(".");
    }
    return url.toString();
  } catch {
    return connectionString;
  }
}

async function getPool(): Promise<import("pg").Pool> {
  const connectionString = useNeonPooledEndpoint(resolveHikariAdminDatabaseUrl());
  if (
    globalRef.__hikariAdminPool__ &&
    globalRef.__hikariAdminPoolUrl__ === connectionString
  ) {
    return globalRef.__hikariAdminPool__;
  }
  if (
    globalRef.__hikariAdminPoolPromise__ &&
    globalRef.__hikariAdminPoolPromiseUrl__ === connectionString
  ) {
    return globalRef.__hikariAdminPoolPromise__;
  }

  globalRef.__hikariAdminPoolUrl__ = connectionString;
  globalRef.__hikariAdminPoolPromiseUrl__ = connectionString;
  globalRef.__hikariAdminPoolPromise__ = (async () => {
    const { Pool, types } = await import("pg");
    const pool = new Pool({
      connectionString,
      max: 4,
      // Workers podem suspender isolates e deixar sockets ociosos obsoletos.
      // Um client é usado por checkout (inclusive toda a transação) e descartado
      // ao ser devolvido ao pool, evitando reutilizar conexões já fechadas.
      maxUses: 1,
      connectionTimeoutMillis: 30000,
      idleTimeoutMillis: 30000,
      types: {
        getTypeParser(oid, format) {
          if (oid === 20) return Number;
          if (oid === 1082 || oid === 1186) return (value: string) => value;
          return types.getTypeParser(oid, format);
        },
      },
    });
    pool.on("error", (err) => {
      console.warn(
        "[hikari-admin-db] Erro inesperado em cliente ocioso do pool:",
        err?.message || err,
      );
    });
    globalRef.__hikariAdminPool__ = pool;
    globalRef.__hikariAdminSql__ = toSql(async <T>(
      text: string,
      params: unknown[],
    ) => {
      const result = await pool.query(text, params);
      return result.rows as T[];
    });
    return pool;
  })().catch((err) => {
    globalRef.__hikariAdminPoolPromise__ = undefined;
    globalRef.__hikariAdminPoolPromiseUrl__ = undefined;
    globalRef.__hikariAdminPoolUrl__ = undefined;
    globalRef.__hikariAdminSql__ = undefined;
    throw err;
  });
  return globalRef.__hikariAdminPoolPromise__;
}

export async function measureHikariAdminDatabaseProbe(): Promise<{
  connectionLatencyMs: number;
  queryLatencyMs: number;
  row: { version: string; db_name: string; now_str: string } | undefined;
}> {
  if (typeof window !== "undefined") {
    throw new Error("@/lib/hikari-admin-db.server is server-only.");
  }
  if (testAdapter) {
    const sql = await testAdapter.getSql();
    const startedAt = performance.now();
    const [row] = await sql.query<{ version: string; db_name: string; now_str: string }>(
      "SELECT version() as version, current_database() as db_name, now()::text as now_str;",
    );
    return { connectionLatencyMs: 0, queryLatencyMs: Math.round(performance.now() - startedAt), row };
  }
  const pool = await getPool();
  const connectionStartedAt = performance.now();
  const client = await pool.connect();
  const connectionLatencyMs = Math.round(performance.now() - connectionStartedAt);
  try {
    const queryStartedAt = performance.now();
    const result = await client.query(
      "SELECT version() as version, current_database() as db_name, now()::text as now_str;",
    );
    return {
      connectionLatencyMs,
      queryLatencyMs: Math.round(performance.now() - queryStartedAt),
      row: result.rows[0] as { version: string; db_name: string; now_str: string } | undefined,
    };
  } finally {
    client.release();
  }
}

export async function getHikariAdminSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/hikari-admin-db.server is server-only — use it only in server code.",
    );
  }
  if (testAdapter) return testAdapter.getSql();
  await getPool();
  if (!globalRef.__hikariAdminSql__) {
    throw new Error("HIKARI ADMIN SQL client failed to initialize.");
  }
  return globalRef.__hikariAdminSql__;
}

export async function withHikariAdminTransaction<T>(
  fn: (tx: Sql) => Promise<T>,
): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/hikari-admin-db.server is server-only — transactions must run on the server.",
    );
  }
  if (testAdapter) return testAdapter.withTransaction(fn);

  const pool = await getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const txSql = toSql(async <R>(text: string, params: unknown[]) => {
      const result = await client.query(text, params);
      return result.rows as R[];
    });
    const result = await fn(txSql);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      console.warn(
        "[hikari-admin-db] Rollback da transação falhou:",
        rollbackErr instanceof Error ? rollbackErr.message : rollbackErr,
      );
    }
    throw err;
  } finally {
    client.release();
  }
}

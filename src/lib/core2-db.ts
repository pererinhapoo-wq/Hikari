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

/**
 * SQL client estritamente ligado a DATABASE_URL_CORE_2.
 * O Client é aberto e encerrado por consulta para não manter sockets TCP
 * entre invocações independentes do Cloudflare Worker.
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

  const { Client, types } = await import("pg");
  types.setTypeParser(OID_INT8, Number);
  types.setTypeParser(OID_DATE, identity);
  types.setTypeParser(OID_INTERVAL, identity);

  const createClient = () => new Client({
    connectionString,
    connectionTimeoutMillis: 8000,
    query_timeout: 12000,
    statement_timeout: 10000,
    keepAlive: false,
  });

  const sql = toSql(async <T>(text: string, params: unknown[]) => {
    const client = createClient();
    try {
      await client.connect();
      const result = await client.query(text, params);
      return result.rows as T[];
    } finally {
      await client.end().catch(() => undefined);
    }
  });

  sql.transaction = async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> => {
    const client = createClient();
    try {
      await client.connect();
      await client.query("BEGIN");
      const txSql = toSql(async <R>(text: string, params: unknown[]) => {
        const result = await client.query(text, params);
        return result.rows as R[];
      });
      const result = await fn(txSql);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      await client.end().catch(() => undefined);
    }
  };

  return sql;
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

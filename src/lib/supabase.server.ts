/**
 * Gerenciamento seguro da conexão com o Supabase ("hikari-calendar")
 * Utiliza o driver PostgreSQL nativo (`pg`) reusando a infraestrutura de db.ts,
 * lendo exclusivamente da variável de ambiente SUPABASE_DB_URL.
 */
import type { Sql } from "@/lib/db";

function readSupabaseUrl(): string | undefined {
  const raw =
    typeof process !== "undefined" ? process.env.SUPABASE_DB_URL : undefined;
  return raw && raw.trim() ? raw.trim() : undefined;
}

export function sanitizeSupabaseErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[REDACTED_URL]")
    .replace(/https?:\/\/[^\s"'@]+@[^\s"']+/gi, "[REDACTED_URL]")
    .replace(/password=[^\s&"']+/gi, "password=[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
}

export interface SupabaseConfigStatus {
  configured: boolean;
  hasUrl: boolean;
  hostHash?: string;
}

export function getSupabaseConfigStatus(): SupabaseConfigStatus {
  const supabaseUrl = readSupabaseUrl();
  if (!supabaseUrl) {
    return { configured: false, hasUrl: false };
  }
  try {
    const parsed = new URL(supabaseUrl);
    const hostHash = Buffer.from(parsed.hostname).toString("base64").slice(0, 8);
    return {
      configured: true,
      hasUrl: true,
      hostHash,
    };
  } catch {
    return { configured: false, hasUrl: true };
  }
}

const globalSupabaseRef = globalThis as typeof globalThis & {
  __supabaseSqlPromise__?: Promise<Sql>;
  __supabaseSqlKey__?: string;
  __supabasePool__?: import("pg").Pool;
};

export async function getSupabaseSql(): Promise<Sql> {
  const supabaseUrl = readSupabaseUrl();
  if (!supabaseUrl) {
    throw new Error("SUPABASE_DB_URL não está configurada no runtime.");
  }

  if (
    globalSupabaseRef.__supabaseSqlKey__ &&
    globalSupabaseRef.__supabaseSqlKey__ !== supabaseUrl
  ) {
    globalSupabaseRef.__supabaseSqlPromise__ = undefined;
    globalSupabaseRef.__supabasePool__ = undefined;
  }

  globalSupabaseRef.__supabaseSqlKey__ = supabaseUrl;
  globalSupabaseRef.__supabaseSqlPromise__ ??= (async () => {
    const { Pool, types } = await import("pg");
    types.setTypeParser(20, Number); // int8 -> number

    const pool = new Pool({
      connectionString: supabaseUrl,
      max: 2,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
    });

    pool.on("error", (err) => {
      console.warn(
        "[supabase] Erro inesperado no pool do Supabase:",
        sanitizeSupabaseErrorMessage(err),
      );
    });

    globalSupabaseRef.__supabasePool__ = pool;

    const run = async <T>(text: string, params: unknown[]): Promise<T[]> => {
      const res = await pool.query(text, params);
      return res.rows as T[];
    };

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

    sql.transaction = async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const txRun = async <R>(text: string, params: unknown[]): Promise<R[]> => {
          const res = await client.query(text, params);
          return res.rows as R[];
        };
        const txSql = (async <R = Record<string, unknown>>(
          strings: TemplateStringsArray,
          ...values: unknown[]
        ): Promise<R[]> => {
          let text = strings[0];
          for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
          return txRun<R>(text, values);
        }) as unknown as Sql;
        txSql.query = <R = Record<string, unknown>>(text: string, params: unknown[] = []) =>
          txRun<R>(text, params);
        const result = await fn(txSql);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Ignora erro de rollback se a conexão já falhou
        }
        throw err;
      } finally {
        client.release();
      }
    };

    return sql;
  })().catch((err) => {
    globalSupabaseRef.__supabaseSqlPromise__ = undefined;
    globalSupabaseRef.__supabaseSqlKey__ = undefined;
    globalSupabaseRef.__supabasePool__ = undefined;
    throw err;
  });

  return globalSupabaseRef.__supabaseSqlPromise__;
}

export async function testSupabaseConnection(): Promise<{
  ok: boolean;
  latencyMs: number;
  error?: string;
}> {
  const start = performance.now();
  try {
    const sql = await getSupabaseSql();
    await sql.query("SELECT 1 AS ok;");
    const latencyMs = Math.round(performance.now() - start);
    return { ok: true, latencyMs };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - start);
    return { ok: false, latencyMs, error: sanitizeSupabaseErrorMessage(err) };
  }
}

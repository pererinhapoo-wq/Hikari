/**
 * Gerenciamento seguro da conexão com o Supabase ("hikari-calendar")
 * Utiliza o driver PostgreSQL nativo (`pg`) reusando a infraestrutura de db.ts,
 * lendo exclusivamente da variável de ambiente SUPABASE_DB_URL.
 */
import type { Sql } from "@/lib/db";

const rawSupabaseUrl =
  typeof process !== "undefined" ? process.env.SUPABASE_DB_URL : undefined;
const supabaseUrl =
  rawSupabaseUrl && rawSupabaseUrl.trim() ? rawSupabaseUrl.trim() : undefined;

export interface SupabaseConfigStatus {
  configured: boolean;
  hasUrl: boolean;
  hostHash?: string;
}

export function getSupabaseConfigStatus(): SupabaseConfigStatus {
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
  __supabasePool__?: import("pg").Pool;
};

export async function getSupabaseSql(): Promise<Sql> {
  if (!supabaseUrl) {
    throw new Error("SUPABASE_DB_URL não está configurada no runtime.");
  }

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
        err?.message || err,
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

    return sql;
  })().catch((err) => {
    globalSupabaseRef.__supabaseSqlPromise__ = undefined;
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
    const message = err instanceof Error ? err.message : String(err);
    const sanitized = message
      .replace(/postgres:\/\/[^\s"]+/gi, "[REDACTED_URL]")
      .replace(/password=[^\s&]+/gi, "password=[REDACTED]");
    return { ok: false, latencyMs, error: sanitized };
  }
}

import { pendingMigrations } from "../../scripts/migration-plan.mjs";

/** Which database backend is active. */
export type DbSource = "neon" | "pglite";

export class DatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigurationError";
  }
}

export interface DbRuntimeEnv {
  DATABASE_URL?: string | undefined;
  NODE_ENV?: string | undefined;
  VERCEL_ENV?: string | undefined;
}

export function readDatabaseUrl(
  envObj: DbRuntimeEnv | NodeJS.ProcessEnv = typeof process !== "undefined"
    ? process.env
    : {},
): string | undefined {
  const raw = envObj.DATABASE_URL;
  return raw && raw.trim() ? raw.trim() : undefined;
}

export function isNeonProductionEnvironment(
  envObj: DbRuntimeEnv | NodeJS.ProcessEnv = typeof process !== "undefined"
    ? process.env
    : {},
): boolean {
  const nodeEnv = envObj.NODE_ENV?.trim().toLowerCase();
  const vercelEnv = envObj.VERCEL_ENV?.trim().toLowerCase();
  return nodeEnv === "production" || vercelEnv === "production";
}

export function resolveDbBackend(
  envObj: DbRuntimeEnv | NodeJS.ProcessEnv = typeof process !== "undefined"
    ? process.env
    : {},
): { source: DbSource; databaseUrl?: string; isProduction: boolean } {
  const databaseUrl = readDatabaseUrl(envObj);
  const isProduction = isNeonProductionEnvironment(envObj);

  if (databaseUrl) {
    return { source: "neon", databaseUrl, isProduction };
  }

  if (isProduction) {
    throw new DatabaseConfigurationError(
      "DATABASE_URL não está configurada em ambiente de produção. O fallback automático para PGLite está desabilitado para impedir inicialização com banco em memória.",
    );
  }

  return { source: "pglite", isProduction };
}

const initialDbConfig =
  typeof window === "undefined"
    ? resolveDbBackend()
    : ({ source: "pglite", isProduction: false } as const);

/**
 * Active backend: real **Neon** when `DATABASE_URL` is set (deployed / configured
 * sandbox), otherwise a local embedded **PGLite** (Postgres compiled to WASM) in
 * development/tests only. In production (`NODE_ENV === "production"` or
 * `VERCEL_ENV === "production"`), missing `DATABASE_URL` fails explicitly.
 */
export const dbSource: DbSource = initialDbConfig.source;

/**
 * Minimal shared SQL surface, satisfied by both Neon and PGLite. Both the
 * tagged-template and `.query()` forms resolve to an array of row objects:
 *
 *   const sql = await getSql();
 *   const rows = await sql`select * from todos where id = ${id}`; // parameterized
 *   const rows2 = await sql.query("select * from todos where id = $1", [id]);
 */
export interface Sql {
  <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]>;
  transaction?<T>(fn: (tx: Sql) => Promise<T>): Promise<T>;
}

/**
 * Init state lives on globalThis as promises: dev HMR creates new instances of
 * this module, and two instances racing module-level state would open a second
 * pool or run two concurrent PGLite migration passes (whose duplicate
 * `_migrations` insert rejects — and would get memoized, poisoning every later
 * `getSql()`). A failed init clears its slot so the next call retries.
 */
const globalRef = globalThis as typeof globalThis & {
  __pgSqlPromise__?: Promise<Sql>;
  __pgPool__?: import("pg").Pool;
  __pgPoolUrl__?: string;
  __pgliteInstance__?: Promise<import("@electric-sql/pglite").PGlite>;
  __pgliteMigrateChain__?: Promise<void>;
};

/**
 * Result-type parity: Postgres sends every value as text plus a type OID — the
 * JS value is the DRIVER's parsing choice, and pg and PGLite disagree (pg:
 * int8 -> string, date -> local-midnight Date; PGLite: int8 -> BigInt, which
 * JSON.stringify rejects, date -> UTC Date). Normalize both so preview and
 * production return identical, JSON-safe shapes:
 *   int8/bigint (incl. count(*)) -> number (past 2^53 loses precision — cast
 *                                   `::text` if you ever need huge integers)
 *   date                         -> 'YYYY-MM-DD' string
 *   interval                     -> Postgres interval text
 * numeric already comes back as a string on both (arbitrary precision).
 */
const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

type Run = <T>(text: string, params: unknown[]) => Promise<T[]>;

/** Wrap a query runner in the tagged-template + `.query()` `Sql` surface. */
function toSql(run: Run): Sql {
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    // Rebuild with $1, $2, … placeholders so values stay parameterized.
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return sql;
}

function createNeonSql(connectionString: string): Promise<Sql> {
  if (globalRef.__pgSqlPromise__ && globalRef.__pgPoolUrl__ === connectionString) {
    return globalRef.__pgSqlPromise__;
  }
  globalRef.__pgPoolUrl__ = connectionString;
  globalRef.__pgSqlPromise__ = (async () => {
    // Regular Postgres driver: node-postgres (`pg`) — works directly with Neon's
    // pooled endpoint. One pool per process; warm serverless instances reuse it.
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
        "[db] Erro inesperado em cliente ocioso do pool Neon:",
        err?.message || err,
      );
    });
    globalRef.__pgPool__ = pool;
    return toSql(async <T>(text: string, params: unknown[]) => {
      const res = await pool.query(text, params);
      return res.rows as T[];
    });
  })().catch((err) => {
    globalRef.__pgSqlPromise__ = undefined;
    globalRef.__pgPool__ = undefined;
    globalRef.__pgPoolUrl__ = undefined;
    throw err;
  });
  return globalRef.__pgSqlPromise__;
}

async function createPgliteSql(): Promise<Sql> {
  if (isNeonProductionEnvironment()) {
    throw new DatabaseConfigurationError(
      "DATABASE_URL não está configurada em ambiente de produção. O fallback automático para PGLite está desabilitado para impedir inicialização com banco em memória.",
    );
  }
  // Embedded Postgres, imported on demand so it never loads on the Neon path.
  // One in-memory instance per process, shared across HMR module instances, so
  // data survives source edits (it resets on dev-server restart).
  globalRef.__pgliteInstance__ ??= (async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");

    let pgliteWasmModule: WebAssembly.Module | undefined;
    let initdbWasmModule: WebAssembly.Module | undefined;
    let fsBundle: Blob | undefined;
    let resolvedPgTrgm = pg_trgm;

    try {
      const { existsSync, readFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { pathToFileURL } = await import("node:url");
      const distDir = join(
        process.cwd(),
        "node_modules",
        "@electric-sql",
        "pglite",
        "dist",
      );
      const wasmPath = join(distDir, "pglite.wasm");
      const initdbWasmPath = join(distDir, "initdb.wasm");
      const dataPath = join(distDir, "pglite.data");
      const trgmPath = join(distDir, "pg_trgm.tar.gz");

      if (existsSync(wasmPath)) {
        pgliteWasmModule = await WebAssembly.compile(readFileSync(wasmPath));
      }
      if (existsSync(initdbWasmPath)) {
        initdbWasmModule = await WebAssembly.compile(readFileSync(initdbWasmPath));
      }
      if (existsSync(dataPath)) {
        fsBundle = new Blob([readFileSync(dataPath)]);
      }
      if (existsSync(trgmPath)) {
        resolvedPgTrgm = {
          name: "pg_trgm",
          setup: async () => ({
            bundlePath: pathToFileURL(trgmPath),
          }),
        };
      }
    } catch {
      // Fallback to default relative URL resolution when local node_modules assets are unavailable
    }

    const pg = new PGlite({
      ...(pgliteWasmModule ? { pgliteWasmModule } : {}),
      ...(initdbWasmModule ? { initdbWasmModule } : {}),
      ...(fsBundle ? { fsBundle } : {}),
      extensions: { pg_trgm: resolvedPgTrgm },
      parsers: {
        [OID_INT8]: Number,
        [OID_DATE]: identity,
        [OID_INTERVAL]: identity,
      },
    });
    await pg.waitReady;
    await pg.exec(
      "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    return pg;
  })().catch((err) => {
    globalRef.__pgliteInstance__ = undefined;
    throw err;
  });
  const pg = await globalRef.__pgliteInstance__;

  // Apply migrations/ (the single schema source) so preview matches production.
  // SQL is inlined by the bundler via import.meta.glob (no runtime fs); applied
  // files are tracked in _migrations. The glob does not descend, so the opt-in
  // auth schema under migrations/auth/ stays out. Runs once per module instance
  // — so an HMR reload after adding a migration file applies it live — with
  // passes serialized on a global chain so concurrent callers never
  // double-apply.
  const migrate = async (): Promise<void> => {
    let migrations: Record<string, string> = {};
    if (typeof (import.meta as { glob?: unknown }).glob === "function") {
      migrations = (
        import.meta as unknown as {
          glob: (
            pattern: string,
            opts: Record<string, unknown>,
          ) => Record<string, string>;
        }
      ).glob("/migrations/*.sql", {
        query: "?raw",
        import: "default",
        eager: true,
      });
    } else {
      try {
        const { readdirSync, readFileSync } = await import("node:fs");
        const { join } = await import("node:path");
        const dir = join(process.cwd(), "migrations");
        const files = readdirSync(dir).filter((f) => f.endsWith(".sql"));
        for (const file of files) {
          migrations[`/migrations/${file}`] = readFileSync(join(dir, file), "utf8");
        }
      } catch {
        // migrations dir not accessible in current environment
      }
    }
    const doneRows = await pg.query<{ name: string }>(
      "select name from _migrations",
    );
    const done = doneRows.rows.map((r) => r.name);
    for (const { name, path } of pendingMigrations(Object.keys(migrations), done)) {
      // Apply + record atomically (parity with scripts/migrate.mjs) so a failed
      // statement can't leave a file half-applied but untracked.
      await pg.transaction(async (tx) => {
        await tx.exec(migrations[path]);
        await tx.query("insert into _migrations (name) values ($1)", [name]);
      });
    }
  };
  const pass = (globalRef.__pgliteMigrateChain__ ?? Promise.resolve())
    .catch(() => undefined) // an earlier failed pass must not wedge the chain
    .then(migrate);
  globalRef.__pgliteMigrateChain__ = pass;
  await pass;

  return toSql(async <T>(text: string, params: unknown[]) => {
    const result = await pg.query<T>(text, params);
    return result.rows;
  });
}

let sqlPromise: Promise<Sql> | null = null;
let sqlPromiseKey: string | null = null;

async function createSql(
  backend: ReturnType<typeof resolveDbBackend>,
): Promise<Sql> {
  const client = await (backend.source === "neon"
    ? createNeonSql(backend.databaseUrl!)
    : createPgliteSql());
  import("./profile-provision.ts")
    .then(({ provisionMissingProfiles }) => provisionMissingProfiles(client))
    .catch((err) => {
      console.error("[db] Background profile provisioning warning:", err);
    });
  return client;
}

/**
 * Get the shared, **server-only** SQL client. Neon when `DATABASE_URL` is set,
 * otherwise the local PGLite fallback (development/tests only). Memoized — safe to call per request.
 *
 * Schema comes from `migrations/*.sql`, auto-applied before the first query on
 * both backends — define tables there, never inline in server functions.
 */
export async function getSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db is server-only — call getSql() from a createServerFn handler " +
        "or a server route loader, never from client code.",
    );
  }
  const backend = resolveDbBackend();
  const cacheKey =
    backend.source === "neon" ? `neon:${backend.databaseUrl}` : "pglite";
  if (!sqlPromise || sqlPromiseKey !== cacheKey) {
    sqlPromiseKey = cacheKey;
    sqlPromise = createSql(backend).catch((err) => {
      if (sqlPromiseKey === cacheKey) {
        sqlPromise = null; // don't memoize failures — let the next call retry
        sqlPromiseKey = null;
      }
      throw err;
    });
  }
  return sqlPromise;
}

/**
 * The shared PGLite instance (preview/dev/test only), with `migrations/*.sql` applied.
 * Lets Better Auth persist to the SAME embedded DB as app data in preview (via a
 * Kysely dialect). Throws when `DATABASE_URL` is set or in production.
 */
export async function getPglite(): Promise<import("@electric-sql/pglite").PGlite> {
  const backend = resolveDbBackend();
  if (backend.source !== "pglite") {
    throw new Error("getPglite() is only available on the PGLite fallback (no DATABASE_URL)");
  }
  await getSql();
  const pg = await globalRef.__pgliteInstance__;
  if (!pg) throw new Error("PGLite instance failed to initialize");
  return pg;
}

/**
 * Execute `fn` inside a database transaction (`BEGIN` / `COMMIT` / `ROLLBACK`).
 * Uses a single checked-out `PoolClient` on Neon (`pg`) and `pg.transaction`
 * on PGLite so every query inside `fn` runs on the same connection.
 */
export async function withTransaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error("@/lib/db is server-only — call withTransaction() on the server.");
  }
  const backend = resolveDbBackend();
  if (backend.source === "neon") {
    await getSql();
    const pool = globalRef.__pgPool__;
    if (!pool) {
      throw new Error("Neon pool failed to initialize before withTransaction()");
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
        // Ignore rollback failure when the underlying connection already errored
      }
      throw err;
    } finally {
      client.release();
    }
  }

  const pg = await getPglite();
  return pg.transaction(async (tx) => {
    const txSql = toSql(async <R>(text: string, params: unknown[]) => {
      const res = await tx.query<R>(text, params);
      return res.rows;
    });
    return fn(txSql);
  });
}

/**
 * Finish DB bootstrap before the server handles traffic.
 *
 * - **PGLite** (preview / dev / test, no `DATABASE_URL`): open the in-memory DB and apply
 *   `migrations/*.sql`. Idempotent — concurrent callers share one promise.
 * - **Neon**: no-op (pool is created lazily on first query).
 * - **Production without `DATABASE_URL`**: rejects with `DatabaseConfigurationError`.
 *
 * Vite `configureServer` awaits this at dev startup; production imports of this
 * module fail immediately at module load if `DATABASE_URL` is absent.
 */
export async function ensureDbReady(): Promise<void> {
  if (typeof window !== "undefined") return;
  const backend = resolveDbBackend();
  if (backend.source !== "pglite") return;
  await getSql();
}

// Server-only eager start: kick PGLite bootstrap as soon as this module loads in
// Node (development/test only). In production without DATABASE_URL, resolveDbBackend()
// above has already thrown synchronously before reaching this block.
const globalBoot = globalThis as typeof globalThis & {
  __pgBootstrapPromise__?: Promise<void>;
};
if (typeof window === "undefined" && initialDbConfig.source === "pglite") {
  globalBoot.__pgBootstrapPromise__ ??= ensureDbReady().catch((err) => {
    globalBoot.__pgBootstrapPromise__ = undefined;
    console.error("[db] PGLite bootstrap failed:", err);
    throw err;
  });
}

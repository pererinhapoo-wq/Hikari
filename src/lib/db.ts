import { pendingMigrations } from "../../scripts/migration-plan.mjs";

/** Which database backend is active. */
export type DbSource = "neon" | "pglite" | "disabled";

export class DatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigurationError";
  }
}

export class LegacyCoreDisabledError extends DatabaseConfigurationError {
  constructor(
    message = "O banco Neon CORE legado (DATABASE_URL) foi desativado operacionalmente. Os dados históricos permanecem preservados para recuperação futura.",
  ) {
    super(message);
    this.name = "LegacyCoreDisabledError";
  }
}

export interface DbRuntimeEnv {
  DATABASE_URL?: string | undefined;
  HYPERDRIVE?: { connectionString?: string | undefined } | undefined;
  HIKARI_ADMIN_DB_ENABLED?: string | undefined;
  HIKARI_ADMIN_DATABASE_URL?: string | undefined;
  NODE_ENV?: string | undefined;
  VERCEL_ENV?: string | undefined;
}

/** Lê a conexão Hyperdrive carregada pelo entrypoint Cloudflare. */
export function getDbRuntimeEnv(): DbRuntimeEnv {
  const processEnv = typeof process !== "undefined" ? process.env : {};
  const runtime = globalThis as typeof globalThis & {
    __hikariCore1HyperdriveConnectionString?: string;
    __hikariAdminDbEnabled?: string;
    __hikariAdminDatabaseUrl?: string;
  };
  return {
    ...processEnv,
    HYPERDRIVE: runtime.__hikariCore1HyperdriveConnectionString
      ? { connectionString: runtime.__hikariCore1HyperdriveConnectionString }
      : undefined,
    HIKARI_ADMIN_DB_ENABLED: runtime.__hikariAdminDbEnabled ?? processEnv.HIKARI_ADMIN_DB_ENABLED,
    HIKARI_ADMIN_DATABASE_URL: runtime.__hikariAdminDatabaseUrl ?? processEnv.HIKARI_ADMIN_DATABASE_URL,
  };
}

/** CORE 1 usa Hyperdrive em produção; DATABASE_URL é fallback local. */
export function readDatabaseUrl(
  envObj?: DbRuntimeEnv | NodeJS.ProcessEnv,
): string | undefined {
  const runtimeEnv = envObj ?? getDbRuntimeEnv();
  const hyperdriveUrl = (runtimeEnv as DbRuntimeEnv).HYPERDRIVE?.connectionString?.trim();
  const value = hyperdriveUrl || runtimeEnv.DATABASE_URL?.trim();
  return value || undefined;
}

export function isNeonProductionEnvironment(
  envObj: DbRuntimeEnv | NodeJS.ProcessEnv = getDbRuntimeEnv(),
): boolean {
  const nodeEnv = envObj.NODE_ENV?.trim().toLowerCase();
  const vercelEnv = envObj.VERCEL_ENV?.trim().toLowerCase();
  return nodeEnv === "production" || vercelEnv === "production";
}

export function resolveDbBackend(
  envObj: DbRuntimeEnv | NodeJS.ProcessEnv = getDbRuntimeEnv(),
): {
  source: DbSource;
  databaseUrl?: string;
  isProduction: boolean;
} {
  const isProduction = isNeonProductionEnvironment(envObj);

  const databaseUrl = readDatabaseUrl(envObj);
  if (databaseUrl) {
    return { source: "neon", databaseUrl, isProduction };
  }
  if (isProduction) {
    return { source: "disabled", isProduction: true };
  }

  // Desenvolvimento/testes locais sem DATABASE_URL continuam usando PGLite.
  return { source: "pglite", isProduction: false };
}

export function isLegacyCoreDisabled(
  envObj: DbRuntimeEnv | NodeJS.ProcessEnv = getDbRuntimeEnv(),
): boolean {
  return resolveDbBackend(envObj).source === "disabled";
}

/**
 * Guard controlado para módulos que ainda não possuem banco separado.
 * Impede qualquer tentativa de acesso ao Neon CORE antigo e retorna uma
 * indisponibilidade explícita sem derrubar o restante da aplicação.
 */
export function assertLegacyCoreEnabled(
  featureLabel?: string,
  envObj: DbRuntimeEnv | NodeJS.ProcessEnv = getDbRuntimeEnv(),
): void {
  if (isLegacyCoreDisabled(envObj)) {
    const label = featureLabel?.trim();
    throw new LegacyCoreDisabledError(
      label
        ? `${label} temporariamente indisponível: o banco Neon CORE legado (DATABASE_URL) foi desativado operacionalmente e os dados permanecem preservados.`
        : undefined,
    );
  }
}

export async function getLegacyCoreSql(featureLabel?: string): Promise<Sql> {
  assertLegacyCoreEnabled(featureLabel);
  return getSql();
}

const initialDbConfig =
  typeof window === "undefined"
    ? resolveDbBackend()
    : ({ source: "disabled", isProduction: false } as const);

/**
 * Active backend: in production this is always `"disabled"` (legacy Neon CORE
 * `DATABASE_URL` has been operationally deactivated). In local dev/tests only,
 * an embedded **PGLite** instance may be used without ever touching Neon CORE.
 */
export let dbSource: DbSource = initialDbConfig.source;

/** Atualiza o estado do CORE conforme o binding disponível na requisição Cloudflare. */
export function setRuntimeDbSource(source: DbSource): void {
  dbSource = source;
}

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

async function createPgliteSql(): Promise<Sql> {
  if (isNeonProductionEnvironment()) {
    throw new LegacyCoreDisabledError(
      "O banco Neon CORE legado (DATABASE_URL) foi desativado em produção. O fallback automático para PGLite está desabilitado.",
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
  if (backend.source === "neon" && backend.databaseUrl) {
    const { Client, types } = await import("pg");
    types.setTypeParser(OID_INT8, Number);
    types.setTypeParser(OID_DATE, identity);
    types.setTypeParser(OID_INTERVAL, identity);
    // Hyperdrive mantém o pool na origem; o Worker abre um Client por operação.
    return toSql(async <T>(text: string, params: unknown[]) => {
      const client = new Client({ connectionString: backend.databaseUrl });
      await client.connect();
      try {
        const result = await client.query(text, params);
        return result.rows as T[];
      } finally {
        await client.end();
      }
    });
  }
  if (backend.source === "pglite") return createPgliteSql();
  throw new LegacyCoreDisabledError(
    "PostgreSQL CORE 1 indisponível: configure DATABASE_URL com a conexão do CORE 1.",
  );
}

/** PostgreSQL CORE 1 em produção; PGLite apenas no desenvolvimento sem URL. */
export async function getSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db is server-only — call getSql() from a createServerFn handler " +
        "or a server route loader, never from client code.",
    );
  }
  const backend = resolveDbBackend();
  if (backend.source === "disabled") {
    throw new LegacyCoreDisabledError(
      "PostgreSQL CORE 1 não configurado: DATABASE_URL está ausente.",
    );
  }
  const cacheKey = backend.source === "neon"
    ? `neon:${backend.databaseUrl}`
    : "pglite";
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
 */
export async function getPglite(): Promise<import("@electric-sql/pglite").PGlite> {
  const backend = resolveDbBackend();
  if (backend.source !== "pglite") {
    throw new LegacyCoreDisabledError(
      "getPglite() está disponível somente em desenvolvimento/testes com PGLite.",
    );
  }
  await getSql();
  const pg = await globalRef.__pgliteInstance__;
  if (!pg) throw new Error("PGLite instance failed to initialize");
  return pg;
}

/**
 * Execute `fn` inside a database transaction (`BEGIN` / `COMMIT` / `ROLLBACK`).
 * Throws `LegacyCoreDisabledError` in production because the legacy Neon CORE is disabled.
 */
export async function withTransaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error("@/lib/db is server-only — call withTransaction() on the server.");
  }
  const backend = resolveDbBackend();
  if (backend.source === "neon" && backend.databaseUrl) {
    const { Client, types } = await import("pg");
    types.setTypeParser(OID_INT8, Number);
    types.setTypeParser(OID_DATE, identity);
    types.setTypeParser(OID_INTERVAL, identity);
    const client = new Client({ connectionString: backend.databaseUrl });
    await client.connect();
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
      try { await client.query("ROLLBACK"); } catch { /* rollback best-effort */ }
      throw err;
    } finally {
      await client.end();
    }
  }
  if (backend.source !== "pglite") throw new LegacyCoreDisabledError();

  const pg = await getPglite();
  return pg.transaction(async (tx) => {
    const txSql = toSql(async <R>(text: string, params: unknown[]) => {
      const res = await tx.query<R>(text, params);
      return res.rows;
    });
    return fn(txSql);
  });
}

/** Inicializa a conexão CORE 1; em dev sem URL aplica migrations no PGLite local. */
export async function ensureDbReady(): Promise<void> {
  if (typeof window !== "undefined") return;
  const backend = resolveDbBackend();
  if (backend.source === "neon") {
    const sql = await getSql();
    await sql.query("select 1");
    return;
  }
  if (backend.source === "pglite") await getSql();
}

// Server-only eager start: kick PGLite bootstrap only in dev/test mode.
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

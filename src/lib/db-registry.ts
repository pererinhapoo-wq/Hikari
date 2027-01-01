import {
  DatabaseConfigurationError,
  getDbRuntimeEnv,
  getSql,
  isLegacyCoreDisabled,
  readDatabaseUrl,
  resolveDbBackend,
  withTransaction,
  type DbSource,
  type Sql,
} from "./db";
import type {
  AllDatabasesIntegrityReport,
  DatabaseId,
  DatabaseIntegrityResult,
  DatabaseSpec,
  HikariModuleId,
} from "./db-types";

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
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1]}`;
    }
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return sql;
}

export const CORE_DATABASE_SPEC: DatabaseSpec = {
  id: "core",
  label: "Hikari CORE",
  envVar: "DATABASE_URL",
  allowPgliteFallbackInDev: true,
  migrationsDir: "migrations",
  migrationsTable: "_migrations",
  advisoryLockId: "884192038471",
  requiredTables: [
    "user",
    "session",
    "profile",
    "user_block",
    "notification",
    "catalog_anime",
    "catalog_episode",
    "progress",
  ],
  poolMax: 2,
};

export const SOCIAL_DATABASE_SPEC: DatabaseSpec = {
  id: "social",
  label: "Hikari SOCIAL",
  envVar: "DATABASE_URL_SOCIAL",
  allowPgliteFallbackInDev: false,
  migrationsDir: "migrations/social",
  migrationsTable: "_social_migrations",
  advisoryLockId: "884192038472",
  requiredTables: [
    "user_follow",
    "user_follow_request",
    "social_outbox_events",
    "social_ledger_events",
    "social_checkpoints",
    "social_block_fences",
  ],
  poolMax: 10,
};

export const COMMENTS_DATABASE_SPEC: DatabaseSpec = {
  id: "comments",
  label: "Hikari COMMENTS",
  envVar: "DATABASE_URL_COMMENTS",
  allowPgliteFallbackInDev: false,
  migrationsDir: "migrations/comments",
  migrationsTable: "_comments_migrations",
  advisoryLockId: "884192038473",
  requiredTables: [
    "comment",
    "comment_like",
    "comment_report",
    "comment_typing",
  ],
  poolMax: 2,
};

export const PROFILE_DATABASE_SPEC: DatabaseSpec = {
  id: "profile",
  label: "Hikari PROFILE",
  envVar: "DATABASE_URL_PROFILE",
  allowPgliteFallbackInDev: false,
  migrationsDir: "migrations/profile",
  migrationsTable: "_profile_migrations",
  advisoryLockId: "884192038474",
  requiredTables: [
    "profile",
    "user_favorite",
    "user_anime_tracking",
    "user_custom_list",
    "user_custom_list_item",
    "user_episode_progress",
    "user_watched_episode",
  ],
  poolMax: 2,
};

export const CATALOG_DATABASE_SPEC: DatabaseSpec = {
  id: "catalog",
  label: "Hikari CATALOG",
  envVar: "HIKARI_CATALOG_DATABASE_URL",
  allowPgliteFallbackInDev: false,
  migrationsDir: "",
  migrationsTable: "_catalog_migrations",
  advisoryLockId: "884192038477",
  requiredTables: ["catalog_anime", "catalog_episode", "catalog_season"],
  poolMax: 2,
};

export const EPISODES_DATABASE_SPEC: DatabaseSpec = {
  id: "episodes",
  label: "Hikari EPISODES",
  envVar: "HIKARI_EPISODE_DATABASE_URL",
  allowPgliteFallbackInDev: false,
  migrationsDir: "",
  migrationsTable: "_migrations",
  advisoryLockId: "884192038475",
  requiredTables: ["catalog_anime", "catalog_episode"],
  poolMax: 2,
};

export const OPERATIONS_DATABASE_SPEC: DatabaseSpec = {
  id: "operations",
  label: "Hikari OPERATIONS",
  envVar: "DATABASE_URL_OPERATIONS",
  allowPgliteFallbackInDev: false,
  migrationsDir: "migrations/operations",
  migrationsTable: "_operations_migrations",
  advisoryLockId: "884192038476",
  requiredTables: ["admin_settings", "notification"],
  poolMax: 2,
};

const BUILTIN_DATABASE_SPECS: Record<string, DatabaseSpec> = {
  core: CORE_DATABASE_SPEC,
  social: SOCIAL_DATABASE_SPEC,
  comments: COMMENTS_DATABASE_SPEC,
  profile: PROFILE_DATABASE_SPEC,
  episodes: EPISODES_DATABASE_SPEC,
  catalog: CATALOG_DATABASE_SPEC,
  operations: OPERATIONS_DATABASE_SPEC,
};

const BUILTIN_MODULE_DATABASE_MAP: Record<string, DatabaseId> = {
  // Better Auth já opera em HIKARI CORE 2 (DATABASE_URL_CORE_2) via auth/database-config.server.ts.
  // Mantido em "core" apenas como referência legada deste registry até migração formal de DatabaseSpec.
  auth: "core",
  profile: "profile",
  // Bloqueios e relações sociais usam exclusivamente SOCIAL.
  blocks: "social",
  // Conteúdo das notificações pertence a OPERATIONS; identidades são resolvidas separadamente em CORE2.
  notifications: "operations",
  // Leituras públicas de catálogo operam via Turso; escrita/admin via HIKARI ADMIN (hikari-admin-db.server.ts).
  catalog: "catalog",
  episodes: "episodes",
  // Dados privados de tracking, favoritos, listas e progresso pertencem ao PROFILE.
  progress: "profile",
  // Operações administrativas e admin_settings usam HIKARI ADMIN via getHikariAdminSql() (sem fallback para CORE antigo).
  admin: "core",
  settings: "core",
  social: "social",
  comments: "comments",
};

interface NeonPoolSlot {
  url: string;
  promise: Promise<Sql>;
  pool?: import("pg").Pool;
}

const globalRegistryRef = globalThis as typeof globalThis & {
  __hikariCustomDbSpecs__?: Map<string, DatabaseSpec>;
  __hikariCustomModuleMap__?: Map<string, DatabaseId>;
  __hikariNeonPools__?: Map<string, NeonPoolSlot>;
};

function getCustomSpecsMap(): Map<string, DatabaseSpec> {
  globalRegistryRef.__hikariCustomDbSpecs__ ??= new Map();
  return globalRegistryRef.__hikariCustomDbSpecs__;
}

function getCustomModuleMap(): Map<string, DatabaseId> {
  globalRegistryRef.__hikariCustomModuleMap__ ??= new Map();
  return globalRegistryRef.__hikariCustomModuleMap__;
}

function getNeonPoolsMap(): Map<string, NeonPoolSlot> {
  globalRegistryRef.__hikariNeonPools__ ??= new Map();
  return globalRegistryRef.__hikariNeonPools__;
}

export function registerDatabaseSpec(spec: DatabaseSpec): DatabaseSpec {
  const id = spec.id.trim();
  if (!id) {
    throw new Error("DatabaseSpec.id não pode ser vazio.");
  }
  if (id in BUILTIN_DATABASE_SPECS) {
    throw new Error(
      `Banco nativo "${id}" não pode ser sobrescrito dinamicamente.`,
    );
  }
  const envVar = spec.envVar.trim();
  if (!envVar || envVar === "DATABASE_URL") {
    throw new Error(
      `Banco "${id}" deve usar sua própria variável de ambiente (não pode reutilizar DATABASE_URL silenciosamente).`,
    );
  }
  const normalized: DatabaseSpec = {
    ...spec,
    id,
    envVar,
    allowPgliteFallbackInDev: false,
  };
  getCustomSpecsMap().set(id, normalized);
  return normalized;
}

export function unregisterCustomDatabaseSpec(id: DatabaseId): void {
  getCustomSpecsMap().delete(id);
  getNeonPoolsMap().delete(id);
  const moduleMap = getCustomModuleMap();
  for (const [mod, targetId] of moduleMap.entries()) {
    if (targetId === id) {
      moduleMap.delete(mod);
    }
  }
}

export function getDatabaseSpec(id: DatabaseId): DatabaseSpec {
  const spec = BUILTIN_DATABASE_SPECS[id] ?? getCustomSpecsMap().get(id);
  if (!spec) {
    throw new DatabaseConfigurationError(
      `Banco de dados "${id}" não está registrado no registry centralizado.`,
    );
  }
  return spec;
}

export function listDatabaseSpecs(): DatabaseSpec[] {
  return [
    ...Object.values(BUILTIN_DATABASE_SPECS),
    ...Array.from(getCustomSpecsMap().values()),
  ];
}

export function registerModuleDatabase(
  moduleId: HikariModuleId,
  databaseId: DatabaseId,
): void {
  const cleanModule = moduleId.trim();
  if (!cleanModule) {
    throw new Error("moduleId não pode ser vazio.");
  }
  getDatabaseSpec(databaseId);
  getCustomModuleMap().set(cleanModule, databaseId);
}

export function getDatabaseIdForModule(moduleId: HikariModuleId): DatabaseId {
  const cleanModule = moduleId.trim();
  const mapped =
    getCustomModuleMap().get(cleanModule) ?? BUILTIN_MODULE_DATABASE_MAP[cleanModule];
  if (!mapped) {
    throw new DatabaseConfigurationError(
      `Módulo "${moduleId}" não possui banco de dados mapeado. Nenhum fallback silencioso para CORE é permitido.`,
    );
  }
  return mapped;
}

export function readDatabaseEnvUrl(
  id: DatabaseId,
  envObj: Record<string, unknown> = getDbRuntimeEnv(),
): string | undefined {
  const spec = getDatabaseSpec(id);
  if (id === "core") {
    return readDatabaseUrl(envObj as Parameters<typeof readDatabaseUrl>[0]);
  }
  const raw = envObj[spec.envVar];
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

export async function getNeonDatabaseSql(id: DatabaseId): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db-registry is server-only — call getNeonDatabaseSql() only on the server.",
    );
  }

  const spec = getDatabaseSpec(id);
  const connectionString = readDatabaseEnvUrl(id);
  if (!connectionString) {
    throw new DatabaseConfigurationError(
      `${spec.envVar} não está configurada. A conexão com o banco "${spec.label}" requer ${spec.envVar} (sem fallback silencioso entre bancos).`,
    );
  }

  const pools = getNeonPoolsMap();
  const existing = pools.get(id);
  if (existing && existing.url === connectionString) {
    return existing.promise;
  }

  const slot: NeonPoolSlot = {
    url: connectionString,
    promise: Promise.resolve() as any,
  };

  slot.promise = (async () => {
    const { Pool, types } = await import("pg");
    types.setTypeParser(OID_INT8, Number);
    types.setTypeParser(OID_DATE, identity);
    types.setTypeParser(OID_INTERVAL, identity);
    const pool = new Pool({
      connectionString,
      max: spec.poolMax ?? 2,
      connectionTimeoutMillis: 8000,
      // Cloudflare Workers podem suspender isolates entre requisições. Encerra
      // clientes ociosos rapidamente e recicla conexões antigas antes que
      // sockets suspensos/encerrados sejam reutilizados em outra Server Function.
      idleTimeoutMillis: 5000,
      maxLifetimeSeconds: 60,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    });
    pool.on("error", (err) => {
      console.warn(
        `[db-registry:${id}] Erro inesperado em cliente ocioso do pool Neon:`,
        err?.message || err,
      );
    });
    slot.pool = pool;
    return toSql(async <T>(text: string, params: unknown[]) => {
      const res = await pool.query(text, params);
      return res.rows as T[];
    });
  })().catch((err) => {
    if (pools.get(id) === slot) {
      pools.delete(id);
    }
    throw err;
  });

  pools.set(id, slot);
  return slot.promise;
}

export async function getDatabaseSql(id: DatabaseId): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db-registry is server-only — call getDatabaseSql() only on the server.",
    );
  }
  if (id === "core") {
    return getSql();
  }
  return getNeonDatabaseSql(id);
}

export async function getSqlForModule(moduleId: HikariModuleId): Promise<Sql> {
  const databaseId = getDatabaseIdForModule(moduleId);
  return getDatabaseSql(databaseId);
}

export function assertTransactionalDbOverride(
  label: string,
  sqlOverride?: Sql,
): void {
  if (
    sqlOverride !== undefined &&
    typeof sqlOverride.transaction !== "function"
  ) {
    throw new Error(
      `${label} deve implementar .transaction() para garantir atomicidade transacional.`,
    );
  }
}

export async function withDatabaseTransaction<T>(
  id: DatabaseId,
  fn: (tx: Sql) => Promise<T>,
  sqlOverride?: Sql,
): Promise<T> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db-registry is server-only — call withDatabaseTransaction() only on the server.",
    );
  }

  const spec = getDatabaseSpec(id);
  assertTransactionalDbOverride(`${id}SqlOverride`, sqlOverride);
  if (sqlOverride) {
    return sqlOverride.transaction!(fn);
  }

  if (id === "core") {
    return withTransaction(fn);
  }

  await getNeonDatabaseSql(id);
  const slot = getNeonPoolsMap().get(id);
  const pool = slot?.pool;
  if (!pool) {
    throw new Error(
      `Neon pool for "${spec.label}" failed to initialize before withDatabaseTransaction()`,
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

function sanitizeDbErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Erro desconhecido");
  return raw
    .replace(/(postgres(?:ql)?:\/\/[^:]+:)[^@]+(@)/gi, "$1***$2")
    .slice(0, 240);
}

export async function verifyDatabaseIntegrity(
  id: DatabaseId,
  options?: {
    sqlOverride?: Sql;
    envObj?: Record<string, string | undefined>;
  },
): Promise<DatabaseIntegrityResult> {
  const spec = getDatabaseSpec(id);
  const envUrl = readDatabaseEnvUrl(id, options?.envObj);
  const hasOverride = Boolean(options?.sqlOverride);

  if (!hasOverride && id === "core" && isLegacyCoreDisabled(options?.envObj)) {
    return {
      id,
      label: spec.label,
      envVar: spec.envVar,
      configured: false,
      backend: "disabled",
      connected: false,
      status: "degraded",
      latencyMs: 0,
      missingTables: [],
      checkedTables: [...spec.requiredTables],
      migrationsTablePresent: null,
      appliedMigrationsCount: null,
      error: "Neon CORE legado (DATABASE_URL) desativado operacionalmente.",
    };
  }

  if (!hasOverride && id !== "core" && !envUrl) {
    return {
      id,
      label: spec.label,
      envVar: spec.envVar,
      configured: false,
      backend: "unconfigured",
      connected: false,
      status: "error",
      latencyMs: null,
      missingTables: [...spec.requiredTables],
      checkedTables: [...spec.requiredTables],
      migrationsTablePresent: false,
      appliedMigrationsCount: null,
      error: `${spec.envVar} não está configurada.`,
    };
  }

  const backend: DbSource =
    id === "core"
      ? hasOverride
        ? "pglite"
        : resolveDbBackend(options?.envObj).source
      : envUrl
        ? "neon"
        : "pglite";

  const startedAt = Date.now();
  try {
    const sql = options?.sqlOverride ?? (await getDatabaseSql(id));

    const tableRows = await sql.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[]);`,
      [[...spec.requiredTables, spec.migrationsTable]],
    );

    const existing = new Set(tableRows.map((r) => r.table_name));
    const missingTables = spec.requiredTables.filter((t) => !existing.has(t));
    const migrationsTablePresent = existing.has(spec.migrationsTable);

    let appliedMigrationsCount: number | null = null;
    if (migrationsTablePresent) {
      const migRows = await sql.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM "${spec.migrationsTable}";`,
      );
      appliedMigrationsCount = Number(migRows[0]?.total ?? 0);
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const status = missingTables.length > 0 ? "degraded" : "ok";

    return {
      id,
      label: spec.label,
      envVar: spec.envVar,
      configured: Boolean(envUrl) || hasOverride || id === "core",
      backend,
      connected: true,
      status,
      latencyMs,
      missingTables,
      checkedTables: [...spec.requiredTables],
      migrationsTablePresent,
      appliedMigrationsCount,
      error:
        missingTables.length > 0
          ? `Tabelas obrigatórias ausentes em ${spec.label}: ${missingTables.join(", ")}`
          : null,
    };
  } catch (err) {
    return {
      id,
      label: spec.label,
      envVar: spec.envVar,
      configured: Boolean(envUrl) || hasOverride || id === "core",
      backend,
      connected: false,
      status: "error",
      latencyMs: Math.max(0, Date.now() - startedAt),
      missingTables: [...spec.requiredTables],
      checkedTables: [...spec.requiredTables],
      migrationsTablePresent: null,
      appliedMigrationsCount: null,
      error: sanitizeDbErrorMessage(err),
    };
  }
}

export async function verifyAllDatabasesIntegrity(options?: {
  overrides?: Partial<Record<DatabaseId, Sql>>;
  envObj?: Record<string, string | undefined>;
  ids?: DatabaseId[];
}): Promise<AllDatabasesIntegrityReport> {
  const targetIds =
    options?.ids ?? listDatabaseSpecs().map((spec) => spec.id);

  const results = await Promise.all(
    targetIds.map((id) =>
      verifyDatabaseIntegrity(id, {
        sqlOverride: options?.overrides?.[id],
        envObj: options?.envObj,
      }),
    ),
  );

  const databases: Record<string, DatabaseIntegrityResult> = {};
  let ok = true;
  for (const res of results) {
    databases[res.id] = res;
    if (res.status !== "ok") {
      ok = false;
    }
  }

  return {
    ok,
    checkedAt: new Date().toISOString(),
    databases,
  };
}
